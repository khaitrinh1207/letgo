// Storage side of the hub's budgets: raw verification data leaves the working tree once it is
// history, and lint reports what has outgrown its budget. Git keeps every byte, so nothing is lost.

import { existsSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { checkpoint, hasHistory } from './history.mjs';

const RAW_AGE_DAYS = 14;
// Captured output only. Scripts, request fixtures and QC tools stay in the tree, because they are
// how the evidence is reproduced.
const RAW_DATA_EXTENSIONS = new Set(['.json', '.jsonl', '.ndjson', '.log', '.txt', '.csv', '.tsv', '.out', '.err', '.exit', '.har', '.png', '.jpg', '.jpeg', '.gif', '.webp']);
const SCRATCH_AGE_DAYS = 14;
const DEFAULT_HUB_BUDGET_MEGABYTES = 20;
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

// The owner sets the hub's storage budget in `_config/project.json` → `budgets.hubMegabytes`.
function hubBudgetMegabytes(hub) {
  const config = path.join(hub, '_config', 'project.json');
  if (!existsSync(config)) return DEFAULT_HUB_BUDGET_MEGABYTES;
  return Number(JSON.parse(readFileSync(config, 'utf8')).budgets?.hubMegabytes) || DEFAULT_HUB_BUDGET_MEGABYTES;
}

export function storageFindings(hub, slugs) {
  const findings = [];
  const maintenance = (message) => findings.push({ severity: 'maintenance', message });
  for (const slug of slugs) {
    const raw = rawVerificationFiles(hub, slug);
    if (!raw.length) continue;
    const bytes = raw.reduce((sum, candidate) => sum + candidate.bytes, 0);
    maintenance(`plans/${slug}/verification: ${raw.length} raw file(s) (${megabytes(bytes)} MB) older than ${RAW_AGE_DAYS} days are still in the working tree — hub.mjs compact ${slug} --apply moves them into history`);
  }
  for (const scratch of staleScratchDirectories(hub)) {
    maintenance(`${scratch.relative}: run scratch untouched for ${scratch.days} days — move its task reports and rulings next to plan.md, then delete .sdd/`);
  }
  const hubBytes = filesUnder(hub).reduce((sum, file) => sum + statSync(file).size, 0);
  const budget = hubBudgetMegabytes(hub);
  if (hubBytes > budget * MEGABYTE) {
    maintenance(`the hub holds ${megabytes(hubBytes)} MB of files outside .git, over ${budget} MB — compact raw verification data, archive finished work, and prune only with owner approval`);
  }
  return findings;
}
