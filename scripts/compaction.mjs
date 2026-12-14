// Storage side of the hub's budgets: raw agent output lives in git-ignored draft/ folders that
// expire, compact moves tracked raw files there, and lint reports what has outgrown its budget.
// A draft is deleted for good after its lifetime, so only promoted evidence outlives it.

import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { checkpoint, hasHistory } from './history.mjs';
import { citationCandidates, contentScopes, globMatches, isCitationScanned, isExemptPath, isRawOutput, RAW_DATA_EXTENSIONS, rawCitations, rawFileExemptions } from './rawfiles.mjs';

const SCRATCH_AGE_DAYS = 14;
const DEFAULT_HUB_BUDGET_MEGABYTES = 20;
const DEFAULT_WORK_RUN_MEGABYTES = 50;
const DEFAULT_EVIDENCE_FILE_KILOBYTES = 512;
const DEFAULT_EVIDENCE_FOLDER_MEGABYTES = 5;
const LISTED_PATHS = 10;
const DAY_MS = 86_400_000;
const MEGABYTE = 1024 * 1024;
const GIT_OPTIONS = ['-c', 'core.quotePath=false', '--literal-pathspecs'];
// check-ignore has no pathspecs and is not run with GIT_OPTIONS here.

const ageInDays = (milliseconds) => Math.floor((Date.now() - milliseconds) / DAY_MS);
const megabytes = (bytes) => Math.round(bytes / MEGABYTE);
const toHubPath = (hub, file) => path.relative(hub, file).split(path.sep).join('/');

function git(hub, gitArgs) {
  const result = spawnSync('git', ['-C', hub, ...GIT_OPTIONS, ...gitArgs], { encoding: 'utf8', maxBuffer: 256 * MEGABYTE });
  if (result.status !== 0) throw new Error(result.stderr.trim() || `git ${gitArgs.join(' ')} failed`);
  return result.stdout.trim();
}

export const DRAFT_AGE_DAYS = 30;
const TRACKED_DRAFT_NOTE = 'holds tracked files, not pruned — move them out of draft/ or untrack them';

// True when any `/`-separated segment of a hub-relative path is `draft`. graph.mjs and search.mjs
// are standalone and skip a directory named `draft` by name instead of importing this.
export const isDraftPath = (relative) => relative.split('/').includes('draft');

// Raw agent output lives in `draft/` folders that git must never see. Null when the hub has no git
// repository or the probe path is ignored; otherwise the line doctor reports.
export function draftIgnoreProblem(hub) {
  const top = spawnSync('git', ['-C', hub, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (top.status !== 0) return null;
  const repoRoot = top.stdout.trim();
  // A run-level, a feature-level and a hub-level draft/ must all be ignored.
  const probes = [
    path.join(hub, 'plans', '_probe', 'work', '01-probe', 'draft', '_probe', 'probe.png'),
    path.join(hub, 'plans', '_probe', 'draft', '_probe', 'probe.png'),
    path.join(hub, 'draft', '_probe', 'probe.png'),
  ];
  const ignored = probes.every((probe) => spawnSync('git', ['-C', repoRoot, 'check-ignore', '-q', probe], { encoding: 'utf8' }).status === 0);
  return ignored ? null : `draft/ is not git-ignored in ${repoRoot} — add draft/ to .gitignore`;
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

function removeEmptyParents(file, stopAt) {
  for (let directory = path.dirname(file); directory.startsWith(stopAt) && directory !== stopAt; directory = path.dirname(directory)) {
    if (readdirSync(directory).length) return;
    rmdirSync(directory);
  }
}

// plans/<slug>/work/<NN>-<name>/<rest> keeps its draft inside the run; anything else under a feature
// gets the feature-level draft/.
export function draftTarget(relative) {
  const run = relative.match(/^(plans\/[^/]+\/work\/\d+-[^/]+)\/(.+)$/);
  if (run) return `${run[1]}/draft/${run[2]}`;
  const feature = relative.match(/^(plans\/[^/]+)\/(.+)$/);
  if (!feature) throw new Error(`${relative} is not under a feature in plans/`);
  return `${feature[1]}/draft/${feature[2]}`;
}

// Untracked, non-ignored files under a feature: with git, compaction would otherwise leave them
// where the next checkpoint commits them.
function untrackedRawFiles(hub, slug) {
  const listed = spawnSync('git', ['-C', hub, ...GIT_OPTIONS, 'ls-files', '--others', '--exclude-standard', '-z', '--', `plans/${slug}`], { encoding: 'utf8', maxBuffer: 256 * MEGABYTE });
  if (listed.status !== 0) return [];
  return listed.stdout.split('\0').filter(Boolean).flatMap((relative) => {
    const file = path.join(hub, relative);
    return existsSync(file) && statSync(file).isFile() ? [{ relative, bytes: statSync(file).size }] : [];
  });
}

// Raw files per git, tracked or not; without git the working tree is the only record, so scan it,
// leaving draft/ and .sdd/ run scratch alone. A tracked file already inside draft/ is not moved: it
// is untracked and stays where it is.
function rawCandidates(hub, slug) {
  const { entries } = rawFileExemptions(hub);
  const movable = ({ relative }) => !isExemptPath(relative, entries);
  if (hasHistory(hub)) {
    const tracked = trackedRawFiles(hub, slug).map(({ relative, bytes }) => {
      const inDraft = isDraftPath(relative);
      return { relative, bytes, file: path.join(hub, relative), target: inDraft ? relative : draftTarget(relative), untrack: inDraft, tracked: true };
    });
    const untracked = untrackedRawFiles(hub, slug)
      .filter(isRawOutput)
      .filter(movable)
      .filter(({ relative }) => !isDraftPath(relative) && !relative.split('/').includes('.sdd'))
      .map(({ relative, bytes }) => ({ relative, bytes, file: path.join(hub, relative), target: draftTarget(relative), untrack: false, tracked: false }));
    return [...tracked, ...untracked];
  }
  return filesUnder(path.join(hub, 'plans', slug))
    .map((file) => ({ relative: toHubPath(hub, file), bytes: statSync(file).size }))
    .filter(isRawOutput)
    .filter(movable)
    .filter(({ relative }) => !isDraftPath(relative) && !relative.split('/').includes('.sdd'))
    .map(({ relative, bytes }) => ({ relative, bytes, file: path.join(hub, relative), target: draftTarget(relative), untrack: false }));
}

function lastCommitHolding(hub, relative) {
  if (!hasHistory(hub)) return '-';
  try {
    return git(hub, ['log', '-1', '--format=%h', '--', relative]) || '-';
  } catch {
    return '-';
  }
}

function appendToIndex(hub, slug, candidates) {
  const index = path.join(hub, 'plans', slug, 'verification', 'raw-index.md');
  const header = `# Raw verification data moved to draft/\n\nRaw files moved to git-ignored draft/; the last commit holding each is listed; draft/ is prunable after ${budgets(hub).draftDays} days.\n`;
  const spec5Header = /^# Raw verification data kept in hub history\n\n(?:.+\n)*/;
  const current = existsSync(index) ? readFileSync(index, 'utf8').replace(/\n*$/, '\n').replace(spec5Header, header) : header;
  const section = [
    `## ${candidates.length} raw file(s) moved on ${new Date().toISOString().slice(0, 10)}`,
    '',
    '| Old path | New draft path | Last commit holding it |',
    '|---|---|---|',
    ...candidates.map((candidate) => `| \`${candidate.relative}\` | \`${candidate.target}\` | ${candidate.commit} |`),
    '',
  ].join('\n');
  mkdirSync(path.dirname(index), { recursive: true });
  writeFileSync(index, `${current}\n${section}`);
}

export function compact(hub, slug, { apply }) {
  if (!slug || !existsSync(path.join(hub, 'plans', slug, 'feature.yml'))) throw new Error('compact requires a feature: hub.mjs compact <feature> [--apply]');
  const candidates = rawCandidates(hub, slug);
  if (!candidates.length) {
    console.log(`plans/${slug} holds no raw file outside draft/.`);
    return;
  }
  const total = candidates.reduce((sum, candidate) => sum + candidate.bytes, 0);
  if (!apply) {
    const featureRoot = `plans/${slug}/`;
    const shown = (relative) => relative.slice(featureRoot.length);
    for (const candidate of candidates) {
      console.log(candidate.untrack
        ? `${shown(candidate.relative)} (untrack, stays in draft/)  ${candidate.bytes} B`
        : `${shown(candidate.relative)} → ${shown(candidate.target)}  ${candidate.bytes} B`);
    }
    console.log(`\n${candidates.length} raw file(s), ${total} B. Run hub.mjs compact ${slug} --apply to move them into draft/.`);
    return;
  }
  const problem = draftIgnoreProblem(hub);
  if (problem) throw new Error('draft/ is not git-ignored, so compaction moved nothing; add draft/ to .gitignore first');
  const alreadyStaged = hasHistory(hub) ? git(hub, ['diff', '--cached', '--name-only']) : '';
  if (alreadyStaged) throw new Error(`the index already holds staged changes (${listPaths(alreadyStaged.split('\n'))}), so compaction moved nothing; commit or unstage them first`);
  const moving = candidates.filter((candidate) => !candidate.untrack);
  const taken = moving.find((candidate) => existsSync(path.join(hub, candidate.target)));
  if (taken) throw new Error(`${taken.target} already exists, so compaction moved nothing.`);
  for (const candidate of candidates) candidate.commit = lastCommitHolding(hub, candidate.relative);
  // Moving keeps a file's mtime, but a draft is aged by its newest file: stamp each arrival so an
  // old file is not prunable the moment it lands.
  const now = new Date();
  for (const candidate of moving) {
    const destination = path.join(hub, candidate.target);
    mkdirSync(path.dirname(destination), { recursive: true });
    renameSync(candidate.file, destination);
    utimesSync(destination, now, now);
    removeEmptyParents(candidate.file, path.join(hub, 'plans', slug));
  }
  const untracked = candidates.filter((entry) => entry.untrack);
  try {
    for (const candidate of untracked) git(hub, ['rm', '--cached', '-q', '--', candidate.relative]);
  } catch (error) {
    throw new Error(`git rm --cached failed (${error.message}); ${moving.length} file(s) already moved to draft/ (${listPaths(moving.map((entry) => entry.target))}), and raw-index.md does not list them yet. Once git works, finish by hand: git rm --cached the originals of the moved files and ${listPaths(untracked.map((entry) => entry.relative))}, then commit only those paths (a bare checkpoint would also commit unrelated changes)`);
  }
  appendToIndex(hub, slug, candidates);
  if (hasHistory(hub)) {
    const indexRelative = `plans/${slug}/verification/raw-index.md`;
    const paths = [...candidates.filter((entry) => entry.tracked).map((entry) => entry.relative), indexRelative];
    try {
      checkpoint(hub, { message: `compact ${slug}: ${candidates.length} raw file(s) moved to draft/`, paths });
    } catch (error) {
      throw new Error(`The raw files already moved to draft/ and plans/${slug}/verification/raw-index.md was written, but the checkpoint failed: ${error.message}`);
    }
  }
  console.log(`${candidates.length} raw file(s), ${total} B, moved to draft/; plans/${slug}/verification/raw-index.md lists them.`);
}

const formatBytes = (bytes) => bytes >= MEGABYTE ? `${(bytes / MEGABYTE).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;

// Deletes only the draft/ entries staleDrafts lists (request folders and loose files); the draft/
// folder itself and everything else in the hub are untouched.
export function pruneDrafts(hub, { apply, olderThanDays }) {
  const { stale, nested, tracked } = scanDrafts(hub, olderThanDays);
  const limit = olderThanDays ?? budgets(hub).draftDays;
  for (const draft of nested) console.log(`${draft.relative}  holds a nested repository, not pruned (untouched for ${draft.days} days) — remove it by hand`);
  for (const draft of tracked) console.log(`${draft.relative}  ${TRACKED_DRAFT_NOTE} (untouched for ${draft.days} days)`);
  if (!stale.length) {
    console.log(`No draft request is older than ${limit} days.`);
    return;
  }
  const citations = citationsOfEntries(hub, stale);
  for (const draft of stale) {
    console.log(`${draft.relative}  ${formatBytes(draft.bytes)}, untouched for ${draft.days} days`);
    for (const place of citations.get(draft.relative)) console.log(`  cited by ${place}`);
  }
  const dropCitations = () => {
    if ([...citations.values()].some((places) => places.length)) console.log(DROP_CITATIONS_NOTE);
  };
  if (!apply) {
    console.log(`\n${stale.length} draft request(s) older than ${limit} days. Run hub.mjs drafts prune --apply to delete them.`);
    dropCitations();
    return;
  }
  // Backstop: never delete anything that resolves outside the hub or outside a draft/ folder.
  const hubReal = realpathSync(hub);
  for (const draft of stale) {
    const target = path.join(hub, draft.relative);
    const real = realpathSync(target);
    if (!isDraftPath(draft.relative) || !real.startsWith(hubReal + path.sep)) throw new Error(`Refusing to delete ${draft.relative}: it resolves outside the hub's draft/ folders`);
    rmSync(target, { recursive: true, force: true });
  }
  console.log(`\nDeleted ${stale.length} draft request(s) or file(s).`);
  dropCitations();
}

const DROP_CITATIONS_NOTE = 'Drop these citations in the same change (hub.mjs lint reports the ones left).';

// Each entry's `<document>:<line>` places that cite a path inside it, from the hub's tracked
// documents (or every document when the hub has no git), sorted by document and line.
function citationsOfEntries(hub, entries) {
  const root = path.resolve(hub);
  const citations = new Map(entries.map((entry) => [entry.relative, []]));
  const inside = (candidate, entry) => candidate === path.join(root, entry) || candidate.startsWith(path.join(root, entry) + path.sep);
  const cites = (candidate, entry) => candidate.includes('*') ? globMatches(candidate).some((match) => inside(match, entry.relative)) : inside(candidate, entry.relative);
  const listed = spawnSync('git', ['-C', hub, ...GIT_OPTIONS, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 256 * MEGABYTE });
  const documents = listed.status === 0 ? listed.stdout.split('\0').filter(Boolean) : filesUnder(hub).map((file) => toHubPath(hub, file));
  for (const document of documents.filter(isCitationScanned).sort()) {
    if (!existsSync(path.join(hub, document))) continue;
    for (const { line, path: cited } of rawCitations(readFileSync(path.join(hub, document), 'utf8'))) {
      const candidates = citationCandidates(hub, document, cited) ?? [];
      for (const entry of entries) {
        const place = `${document}:${line}`;
        if (candidates.some((candidate) => cites(candidate, entry)) && !citations.get(entry.relative).includes(place)) citations.get(entry.relative).push(place);
      }
    }
  }
  return citations;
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

// A tracked file inside draft/ still counts: git keeps what it already tracks after the folder is ignored.
// Files under a declared rawFileExemptions path are not raw output for lint, compact or checkpoint.
export function trackedRawFiles(hub, slug) {
  const { entries } = rawFileExemptions(hub);
  return trackedFiles(hub, slug ? [`plans/${slug}`] : contentScopes(hub)).filter(isRawOutput).filter(({ relative }) => !isExemptPath(relative, entries));
}

// Every `draft/` under plans/ and the hub-root `draft/`, as the directories to inspect.
function draftFolders(hub) {
  const found = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(directory, entry.name);
      if (isOutsideHubContent(full)) continue;
      if (entry.name === 'draft') found.push(full);
      else walk(full);
    }
  };
  const plans = path.join(hub, 'plans');
  if (existsSync(plans)) walk(plans);
  // lstat: a symlinked hub-root draft/ would point prune at files outside the hub.
  const rootDraft = path.join(hub, 'draft');
  const rootStat = lstatSync(rootDraft, { throwIfNoEntry: false });
  if (rootStat && !rootStat.isSymbolicLink() && rootStat.isDirectory() && !isOutsideHubContent(rootDraft)) found.push(rootDraft);
  return found;
}

// Every file and directory under a root, nested repositories and their `.git` included.
function everythingUnder(root) {
  const found = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      found.push({ full, name: entry.name, directory: entry.isDirectory(), file: entry.isFile() });
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(root);
  return found;
}

// INVARIANT: one entry per child of a draft/, aged by its newest file (a directory's own mtime
// is not reliable). A request holding a nested repository is never in `stale`; it goes to `nested`,
// aged with every file counted.
function scanDrafts(hub, olderThanDays) {
  const limit = olderThanDays ?? budgets(hub).draftDays;
  const stale = [];
  const nested = [];
  const tracked = [];
  const listed = spawnSync('git', ['-C', hub, ...GIT_OPTIONS, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 256 * MEGABYTE });
  const trackedPaths = listed.status === 0 ? listed.stdout.split('\0').filter(Boolean) : [];
  const holdsTracked = (relative) => trackedPaths.some((file) => file === relative || file.startsWith(`${relative}/`));
  for (const folder of draftFolders(hub)) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (!entry.isDirectory() && !entry.isFile()) continue;
      const inside = entry.isDirectory() ? everythingUnder(full) : [];
      const hasRepository = inside.some((item) => item.name === '.git') || (entry.isDirectory() && entry.name === '.git');
      const stats = (entry.isDirectory() ? inside.filter((item) => item.file).map((item) => item.full) : [full]).map((file) => statSync(file));
      const newest = stats.length ? Math.max(...stats.map((stat) => stat.mtimeMs)) : statSync(full).mtimeMs;
      if (ageInDays(newest) <= limit) continue;
      const item = { relative: toHubPath(hub, full), kind: entry.isDirectory() ? 'request' : 'file', days: ageInDays(newest), bytes: stats.reduce((sum, stat) => sum + stat.size, 0) };
      (hasRepository ? nested : holdsTracked(item.relative) ? tracked : stale).push(item);
    }
  }
  return { stale, nested, tracked };
}

export const staleDrafts = (hub, olderThanDays) => scanDrafts(hub, olderThanDays).stale;
export const nestedRepositoryDrafts = (hub, olderThanDays) => scanDrafts(hub, olderThanDays).nested;
export const trackedDrafts = (hub, olderThanDays) => scanDrafts(hub, olderThanDays).tracked;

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
  const { entries: exemptions } = rawFileExemptions(hub);
  const tracked = files.filter(isRawOutput).filter(({ relative }) => !isExemptPath(relative, exemptions));
  if (hasHistory(hub) && exemptions.length) {
    const everyTracked = trackedFiles(hub, ['.']);
    for (const { path: exempt } of exemptions) {
      if (!everyTracked.some(({ relative }) => isExemptPath(relative, [{ path: exempt }]))) maintenance(`stale exemption: rawFileExemptions path ${exempt} matches no tracked file — remove it from _config/project.json`);
    }
  }
  const inFeature = new Set();
  for (const slug of slugs) {
    const own = tracked.filter(({ relative }) => relative.startsWith(`plans/${slug}/`));
    own.forEach(({ relative }) => inFeature.add(relative));
    if (!own.length) continue;
    const bytes = own.reduce((sum, file) => sum + file.bytes, 0);
    maintenance(`plans/${slug}: ${own.length} raw file(s) tracked by git (${megabytes(bytes)} MB), they belong in draft/ — hub.mjs compact ${slug} --apply moves them: ${listPaths(own.map((file) => file.relative))}`);
  }
  const loose = tracked.filter(({ relative }) => !inFeature.has(relative));
  const looseInDraft = loose.filter(({ relative }) => isDraftPath(relative));
  const looseOutside = loose.filter(({ relative }) => !isDraftPath(relative));
  if (looseOutside.length) maintenance(`${looseOutside.length} raw file(s) tracked by git outside any feature, hub.mjs compact cannot reach them; move each into a draft/ (the hub's draft/<YYYY-MM-DD>-<slug>/ or the owning feature's draft/), then untrack it with git rm --cached <path>, or the next checkpoint adds it again: ${listPaths(looseOutside.map((file) => file.relative))}`);
  if (looseInDraft.length) maintenance(`${looseInDraft.length} raw file(s) tracked by git inside draft/, they already sit in the right place; untrack each with git rm --cached <path> (the file stays on disk): ${listPaths(looseInDraft.map((file) => file.relative))}`);
  for (const draft of staleDrafts(hub)) {
    maintenance(`${draft.relative}: draft ${draft.kind} untouched for ${draft.days} days (${megabytes(draft.bytes)} MB) — hub.mjs drafts prune lists what expired, --apply deletes it`);
  }
  for (const draft of nestedRepositoryDrafts(hub)) {
    maintenance(`${draft.relative}: draft request holds a nested repository, not pruned (untouched for ${draft.days} days) — remove it by hand`);
  }
  for (const draft of trackedDrafts(hub)) {
    maintenance(`${draft.relative}: ${TRACKED_DRAFT_NOTE} (untouched for ${draft.days} days)`);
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
