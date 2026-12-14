// Storage side of the hub's budgets: raw verification data leaves the working tree once it is
// history, and lint reports what has outgrown its budget. Git keeps every byte, so nothing is lost.

import { existsSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { checkpoint, hasHistory } from './history.mjs';

const RAW_AGE_DAYS = 14;
// Captured output only. Scripts, request fixtures and QC tools stay in the tree, because they are
// how the evidence is reproduced.
const RAW_DATA_EXTENSIONS = new Set(['.json', '.jsonl', '.ndjson', '.log', '.txt', '.csv', '.tsv', '.out', '.err', '.exit', '.har', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf', '.mp4', '.webm', '.zip']);
const SCRATCH_AGE_DAYS = 14;
const DEFAULT_HUB_BUDGET_MEGABYTES = 20;
const DEFAULT_WORK_RUN_MEGABYTES = 50;
const DEFAULT_EVIDENCE_FILE_KILOBYTES = 512;
const DEFAULT_EVIDENCE_FOLDER_MEGABYTES = 5;
const LISTED_PATHS = 10;
const DAY_MS = 86_400_000;
const MEGABYTE = 1024 * 1024;
const GIT_OPTIONS = ['-c', 'core.quotePath=false'];

const ageInDays = (milliseconds) => Math.floor((Date.now() - milliseconds) / DAY_MS);
const megabytes = (bytes) => Math.round(bytes / MEGABYTE);
const toHubPath = (hub, file) => path.relative(hub, file).split(path.sep).join('/');

function git(hub, gitArgs) {
  const result = spawnSync('git', ['-C', hub, ...GIT_OPTIONS, ...gitArgs], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr.trim() || `git ${gitArgs.join(' ')} failed`);
  return result.stdout.trim();
}

export const DRAFT_AGE_DAYS = 30;

// True when any `/`-separated segment of a hub-relative path is `draft`. graph.mjs and search.mjs
// are standalone and skip a directory named `draft` by name instead of importing this.
export const isDraftPath = (relative) => relative.split('/').includes('draft');

// Raw agent output lives in `draft/` folders that git must never see. Null when the hub has no git
// repository or the probe path is ignored; otherwise the line doctor reports.
export function draftIgnoreProblem(hub) {
  const top = spawnSync('git', ['-C', hub, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (top.status !== 0) return null;
  const repoRoot = top.stdout.trim();
  const probe = path.join(hub, 'plans', '_probe', 'work', '01-probe', 'draft', 'probe.png');
  const check = spawnSync('git', ['-C', repoRoot, 'check-ignore', '-q', probe], { encoding: 'utf8' });
  return check.status === 0 ? null : `draft/ is not git-ignored in ${repoRoot} — add draft/ to .gitignore`;
}

// A directory holding its own `.git` is a vendored repository with its own history, not hub content.
const isOutsideHubContent = (directory) => path.basename(directory) === '.git' || existsSync(path.join(directory, '.git'));

function filesUnder(root) {
  const found = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!isOutsideHubContent(full)) walk(full);
      } else if (entry.isFile()) found.push(full);
    }
  };
  if (existsSync(root)) walk(root);
  return found;
}

function rawVerificationFiles(hub, slug) {
  return filesUnder(path.join(hub, 'plans', slug, 'verification'))
    .filter((file) => RAW_DATA_EXTENSIONS.has(path.extname(file).toLowerCase()))
    .map((file) => ({ file, relative: toHubPath(hub, file), stat: statSync(file) }))
    .filter(({ stat }) => ageInDays(stat.mtimeMs) > RAW_AGE_DAYS)
    .map(({ file, relative, stat }) => ({ file, relative, bytes: stat.size }));
}

// A file is removed only when the commit holds exactly the bytes on disk; anything git ignores or
// that changed after the checkpoint stops the whole compaction before a single file is deleted.
function assertCommitted(hub, candidates) {
  for (const candidate of candidates) {
    const committed = spawnSync('git', ['-C', hub, ...GIT_OPTIONS, 'rev-parse', '--verify', '--quiet', `HEAD:${candidate.relative}`], { encoding: 'utf8' });
    if (committed.status !== 0) throw new Error(`${candidate.relative} is not in the hub history (git ignores it?), so compaction removed nothing.`);
    if (committed.stdout.trim() !== git(hub, ['hash-object', candidate.file])) {
      throw new Error(`${candidate.relative} changed after the checkpoint, so compaction removed nothing.`);
    }
  }
}

function removeEmptyParents(file, stopAt) {
  for (let directory = path.dirname(file); directory.startsWith(stopAt) && directory !== stopAt; directory = path.dirname(directory)) {
    if (readdirSync(directory).length) return;
    rmdirSync(directory);
  }
}

function indexSection({ slug, commit, candidates }) {
  const verification = `plans/${slug}/verification/`;
  const rows = candidates.map((candidate) => `| \`${candidate.relative.slice(verification.length)}\` | ${candidate.bytes} |`);
  return [
    `## ${candidates.length} raw file(s) moved into history on ${new Date().toISOString().slice(0, 10)}`,
    '',
    `Read at commit \`${commit}\`; paths are relative to \`${verification}\`.`,
    '',
    '```bash',
    `node .agents/_tools/hub.mjs show ${commit} ${verification}<file>                  # numbered, paged`,
    `node .agents/_tools/hub.mjs show ${commit} ${verification}<file> --out /tmp/<file>  # exact bytes`,
    '```',
    '',
    '| File | Bytes |',
    '|---|---|',
    ...rows,
    '',
  ].join('\n');
}

function appendToIndex(hub, slug, section) {
  const index = path.join(hub, 'plans', slug, 'verification', 'raw-index.md');
  const header = '# Raw verification data kept in hub history\n\nRaw files older than 14 days leave the working tree so the hub stays small; git history keeps\nthem byte for byte. Each section names the commit to read them from.\n';
  const current = existsSync(index) ? readFileSync(index, 'utf8').replace(/\n*$/, '\n') : header;
  writeFileSync(index, `${current}\n${section}`);
}

export function compact(hub, slug, { apply }) {
  if (!slug || !existsSync(path.join(hub, 'plans', slug, 'feature.yml'))) throw new Error('compact requires a feature: hub.mjs compact <feature> [--apply]');
  const candidates = rawVerificationFiles(hub, slug);
  if (!candidates.length) {
    console.log(`plans/${slug}/verification holds no raw file older than ${RAW_AGE_DAYS} days.`);
    return;
  }
  const total = candidates.reduce((sum, candidate) => sum + candidate.bytes, 0);
  if (!apply) {
    for (const candidate of candidates) console.log(`${candidate.relative}  ${candidate.bytes} B`);
    console.log(`\n${candidates.length} raw file(s), ${total} B, older than ${RAW_AGE_DAYS} days. Run hub.mjs compact ${slug} --apply to move them into history.`);
    return;
  }
  if (!hasHistory(hub)) throw new Error(`The hub at ${hub} has no history, so removing files would lose them. Initialise it once with: git -C "${hub}" init`);
  checkpoint(hub, { message: `checkpoint before compacting ${slug}` });
  assertCommitted(hub, candidates);
  const commit = git(hub, ['rev-parse', '--short', 'HEAD']);
  const verificationRoot = path.join(hub, 'plans', slug, 'verification');
  for (const candidate of candidates) {
    rmSync(candidate.file);
    removeEmptyParents(candidate.file, verificationRoot);
  }
  appendToIndex(hub, slug, indexSection({ slug, commit, candidates }));
  checkpoint(hub, { message: `compact ${slug}: ${candidates.length} raw file(s) into history, readable at ${commit}` });
  console.log(`${candidates.length} raw file(s), ${total} B, now live in history at ${commit}; plans/${slug}/verification/raw-index.md lists them.`);
}

function staleScratchDirectories(hub) {
  const found = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(directory, entry.name);
      if (isOutsideHubContent(full)) continue;
      if (entry.name !== '.sdd') {
        walk(full);
        continue;
      }
      // Creating a directory stamps it with the current time, so a scratch folder is aged by the
      // newest file it holds; an empty one falls back to its own time.
      const times = filesUnder(full).map((file) => statSync(file).mtimeMs);
      const newest = times.length ? Math.max(...times) : statSync(full).mtimeMs;
      if (ageInDays(newest) > SCRATCH_AGE_DAYS) found.push({ relative: toHubPath(hub, full), days: ageInDays(newest) });
    }
  };
  const plans = path.join(hub, 'plans');
  if (existsSync(plans)) walk(plans);
  return found;
}

// The owner sets the hub's budgets in `_config/project.json` → `budgets`; each falls back to its default.
export function budgets(hub) {
  const config = path.join(hub, '_config', 'project.json');
  const set = existsSync(config) ? JSON.parse(readFileSync(config, 'utf8')).budgets ?? {} : {};
  const pick = (name, fallback) => Number(set[name]) || fallback;
  return {
    hubMegabytes: pick('hubMegabytes', DEFAULT_HUB_BUDGET_MEGABYTES),
    draftDays: pick('draftDays', DRAFT_AGE_DAYS),
    workRunMegabytes: pick('workRunMegabytes', DEFAULT_WORK_RUN_MEGABYTES),
    evidenceFileKilobytes: pick('evidenceFileKilobytes', DEFAULT_EVIDENCE_FILE_KILOBYTES),
    evidenceFolderMegabytes: pick('evidenceFolderMegabytes', DEFAULT_EVIDENCE_FOLDER_MEGABYTES),
  };
}

// Tracked files per git; empty without a git repository.
function trackedFiles(hub, scopes) {
  const listed = spawnSync('git', ['-C', hub, ...GIT_OPTIONS, 'ls-files', '-z', '--', ...scopes], { encoding: 'utf8', maxBuffer: 256 * MEGABYTE });
  if (listed.status !== 0) return [];
  return listed.stdout.split('\0').filter(Boolean).flatMap((relativeToHub) => {
    const file = path.join(hub, relativeToHub);
    return existsSync(file) ? [{ relative: relativeToHub, bytes: statSync(file).size }] : [];
  });
}

// Where agent output can land: plans/ and the folders the hub declares in topLevelExtensions. Config,
// package manifests and docs elsewhere are source, not raw output.
function contentScopes(hub) {
  const config = path.join(hub, '_config', 'project.json');
  const declared = existsSync(config) ? JSON.parse(readFileSync(config, 'utf8')).topLevelExtensions ?? [] : [];
  return ['plans', ...declared.filter((name) => typeof name === 'string' && name)];
}

const isRawOutput = ({ relative }) => RAW_DATA_EXTENSIONS.has(path.extname(relative).toLowerCase())
  && !relative.split('/').includes('evidence') && relative.split('/')[0] !== 'skills';

// A tracked file inside draft/ still counts: git keeps what it already tracks after the folder is ignored.
export function trackedRawFiles(hub, slug) {
  return trackedFiles(hub, slug ? [`plans/${slug}`] : contentScopes(hub)).filter(isRawOutput);
}

// A draft is aged by its newest file, because creating a directory stamps it with the current time.
export function staleDrafts(hub) {
  const limit = budgets(hub).draftDays;
  const found = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(directory, entry.name);
      if (isOutsideHubContent(full)) continue;
      if (entry.name !== 'draft') {
        walk(full);
        continue;
      }
      const files = filesUnder(full).map((file) => statSync(file));
      const newest = files.length ? Math.max(...files.map((stat) => stat.mtimeMs)) : statSync(full).mtimeMs;
      if (ageInDays(newest) > limit) found.push({ relative: toHubPath(hub, full), days: ageInDays(newest), bytes: files.reduce((sum, stat) => sum + stat.size, 0) });
    }
  };
  const plans = path.join(hub, 'plans');
  if (existsSync(plans)) walk(plans);
  return found;
}

const listPaths = (paths) => paths.slice(0, LISTED_PATHS).join(', ') + (paths.length > LISTED_PATHS ? ` and ${paths.length - LISTED_PATHS} more` : '');

function evidenceFindings(hub, limits) {
  const messages = [];
  const folders = new Map();
  for (const file of filesUnder(path.join(hub, 'plans'))) {
    const relative = toHubPath(hub, file);
    const segments = relative.split('/');
    const folder = segments.indexOf('evidence');
    if (folder < 0 || isDraftPath(relative) || !RAW_DATA_EXTENSIONS.has(path.extname(file).toLowerCase())) continue;
    const bytes = statSync(file).size;
    const root = segments.slice(0, folder + 1).join('/');
    folders.set(root, (folders.get(root) ?? 0) + bytes);
    if (bytes > limits.evidenceFileKilobytes * 1024) messages.push(`${relative}: ${Math.round(bytes / 1024)} KB, over ${limits.evidenceFileKilobytes} KB for one evidence file — keep a smaller capture or leave it in draft/`);
  }
  for (const [root, bytes] of folders) {
    if (bytes > limits.evidenceFolderMegabytes * MEGABYTE) messages.push(`${root}: ${megabytes(bytes)} MB of evidence, over ${limits.evidenceFolderMegabytes} MB for one folder — keep fewer captures`);
  }
  return messages;
}

function workRunFindings(files, limits) {
  const runs = new Map();
  for (const { relative, bytes } of files) {
    const match = relative.match(/^(plans\/[^/]+\/work\/[^/]+)\//);
    if (match && !isDraftPath(relative)) runs.set(match[1], (runs.get(match[1]) ?? 0) + bytes);
  }
  return [...runs]
    .filter(([, bytes]) => bytes > limits.workRunMegabytes * MEGABYTE)
    .map(([run, bytes]) => `${run}: ${megabytes(bytes)} MB tracked, over ${limits.workRunMegabytes} MB — move raw output into draft/ and keep only promoted evidence`);
}

export function storageFindings(hub, slugs) {
  const findings = [];
  const maintenance = (message) => findings.push({ severity: 'maintenance', message });
  const limits = budgets(hub);
  const files = trackedFiles(hub, contentScopes(hub));
  const tracked = files.filter(isRawOutput);
  const inFeature = new Set();
  for (const slug of slugs) {
    const own = tracked.filter(({ relative }) => relative.startsWith(`plans/${slug}/`));
    own.forEach(({ relative }) => inFeature.add(relative));
    if (!own.length) continue;
    const bytes = own.reduce((sum, file) => sum + file.bytes, 0);
    maintenance(`plans/${slug}: ${own.length} raw file(s) tracked by git (${megabytes(bytes)} MB), they belong in draft/ — hub.mjs compact ${slug} --apply moves them: ${listPaths(own.map((file) => file.relative))}`);
  }
  const loose = tracked.filter(({ relative }) => !inFeature.has(relative));
  if (loose.length) maintenance(`${loose.length} raw file(s) tracked by git outside any feature, they belong in draft/: ${listPaths(loose.map((file) => file.relative))}`);
  for (const draft of staleDrafts(hub)) {
    maintenance(`${draft.relative}: draft untouched for ${draft.days} days (${megabytes(draft.bytes)} MB) — hub.mjs drafts prune lists what expired, --apply deletes it`);
  }
  for (const message of evidenceFindings(hub, limits)) maintenance(message);
  for (const message of workRunFindings(files, limits)) maintenance(message);
  for (const scratch of staleScratchDirectories(hub)) {
    maintenance(`${scratch.relative}: run scratch untouched for ${scratch.days} days — move its task reports and rulings next to plan.md, then delete .sdd/`);
  }
  const hubBytes = filesUnder(hub).filter((file) => !isDraftPath(toHubPath(hub, file))).reduce((sum, file) => sum + statSync(file).size, 0);
  if (hubBytes > limits.hubMegabytes * MEGABYTE) {
    maintenance(`the hub holds ${megabytes(hubBytes)} MB of files outside .git, over ${limits.hubMegabytes} MB — move raw output into draft/, archive finished work, and prune only with owner approval`);
  }
  return findings;
}
