// The hub's own git history: checkpoint commits, and reading any earlier state back without the
// agent having to compose git commands.

import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { contentScopes, isExemptPath, isRawOutput, rawFileExemptions } from './rawfiles.mjs';

// Harnesses replace long shell output with a truncated preview (Claude Code past ~30 KB, Codex at
// its token limit), so every response stays under this budget and pages instead.
const OUTPUT_BUDGET_BYTES = 20_000;
const PAGE_LINES = 300;
const FILES_PER_COMMIT = 15;
const DEFAULT_HISTORY_LIMIT = 20;
const UNCOMMITTED_LIMIT_HOURS = 24;
const STRAY_RAW_LISTED = 10;
const BLOCKED_MARKER = 'letgo-checkpoint-blocked.json';

const JWT = /eyJ[A-Za-z0-9_-]{10,}\.([A-Za-z0-9_-]{10,})\.[A-Za-z0-9_-]{5,}/g;
const CREDENTIAL_URI = /[a-z][a-z0-9+.-]*:\/\/[^\s/:@"'`]+:([^\s@"'`]+)@/gi;
const PRIVATE_KEY = /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/;
const PLACEHOLDER_SECRET = /^(?:<[^>]*>|\*+|\$\{[^}]*\}|\$[A-Z_][A-Z0-9_]*|\{\{[^}]*\}\}|%[^%]*%|x+|pwd|pass|password|changeme|redacted)$/i;

// WHY: git octal-escapes and quotes non-ASCII paths by default, which would hide a Vietnamese file
// name from the diff parser and let its secrets through. `-c` applies to this call only.
const GIT_OPTIONS = ['-c', 'core.quotePath=false'];

// File names are literal, never patterns (`[ab].json` must not match `a.json`); check-ignore has no pathspecs.
function git(hub, gitArgs) {
  const literal = gitArgs[0] === 'check-ignore' ? [] : ['--literal-pathspecs'];
  return spawnSync('git', ['-C', hub, ...GIT_OPTIONS, ...literal, ...gitArgs], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

function gitOrThrow(hub, gitArgs) {
  const result = git(hub, gitArgs);
  if (result.status !== 0) throw new Error(result.stderr.trim() || `git ${gitArgs.join(' ')} failed`);
  return result.stdout;
}

export const hasHistory = (hub) => existsSync(path.join(hub, '.git'));
const gitDirectory = (hub) => path.join(hub, '.git');
const blockedMarkerPath = (hub) => path.join(gitDirectory(hub), BLOCKED_MARKER);

// An expired token grants nothing, and exported API collections are full of them.
function isLiveJwt(payloadSegment) {
  try {
    const payload = JSON.parse(Buffer.from(payloadSegment, 'base64url').toString('utf8'));
    return !payload.exp || payload.exp * 1000 > Date.now();
  } catch {
    return true;
  }
}

export function secretKinds(line) {
  const kinds = [];
  for (const match of line.matchAll(JWT)) if (isLiveJwt(match[1])) kinds.push('live JWT');
  for (const match of line.matchAll(CREDENTIAL_URI)) if (!PLACEHOLDER_SECRET.test(match[1])) kinds.push('connection string with a password');
  if (PRIVATE_KEY.test(line)) kinds.push('private key');
  return kinds;
}

function stagedSecretFindings(hub) {
  const diff = gitOrThrow(hub, ['diff', '--cached', '--unified=0', '--no-color', '--no-ext-diff']);
  const findings = [];
  let file = null;
  let lineNumber = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line.startsWith('+++ b/') ? line.slice(6) : null;
      continue;
    }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
    if (hunk) {
      lineNumber = Number(hunk[1]);
      continue;
    }
    if (!file || !line.startsWith('+')) continue;
    for (const kind of secretKinds(line.slice(1))) findings.push({ file, line: lineNumber, kind });
    lineNumber += 1;
  }
  return findings;
}

function changedAreas(nameStatus) {
  const areas = new Set();
  for (const entry of nameStatus) {
    const parts = entry.path.split('/');
    areas.add(parts[0] === 'plans' && parts.length > 2 ? `plans/${parts[1]}` : parts[0]);
  }
  return [...areas].sort();
}

function stagedNameStatus(hub) {
  return gitOrThrow(hub, ['diff', '--cached', '--name-status', '--no-renames'])
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [status, ...rest] = line.split('\t');
      return { status, path: rest.join('\t') };
    });
}

function automaticMessage(nameStatus) {
  const areas = changedAreas(nameStatus);
  const shownAreas = areas.length > 4 ? `${areas.slice(0, 4).join(', ')} and ${areas.length - 4} more` : areas.join(', ');
  const subject = `checkpoint: ${nameStatus.length} file(s) in ${shownAreas}`;
  const body = nameStatus.slice(0, 50).map((entry) => `${entry.status} ${entry.path}`);
  if (nameStatus.length > 50) body.push(`… ${nameStatus.length - 50} more`);
  return `${subject}\n\n${body.join('\n')}`;
}

// Index update for exactly `paths`: on-disk, non-ignored paths get staged; tracked paths missing from
// disk are dropped from the index; the rest stay as the caller set them. Returns an error text or null.
function stagePaths(hub, paths) {
  const onDisk = paths.filter((relative) => existsSync(path.join(hub, relative)) && git(hub, ['check-ignore', '-q', '--', relative]).status !== 0);
  const gone = paths.filter((relative) => !existsSync(path.join(hub, relative)) && git(hub, ['ls-files', '--error-unmatch', '--', relative]).status === 0);
  for (const [gitArgs, files] of [[['add', '--all', '--'], onDisk], [['rm', '--cached', '--quiet', '--'], gone]]) {
    if (!files.length) continue;
    const result = git(hub, [...gitArgs, ...files]);
    if (result.status !== 0) return result.stderr.trim() || `git ${gitArgs[0]} failed`;
  }
  return null;
}

function writeBlockedMarker(hub, { secrets = [], rawFiles = [], failure }) {
  writeFileSync(blockedMarkerPath(hub), `${JSON.stringify({ blockedAt: new Date().toISOString(), secrets, rawFiles, ...(failure ? { failure } : {}) }, null, 2)}\n`);
}

// Staged changes outside `paths`, which belong to someone else's work in progress.
function stagedOutside(hub, paths) {
  const allowed = new Set(paths);
  return gitOrThrow(hub, ['diff', '--cached', '--name-only', '-z']).split('\0').filter((relative) => relative && !allowed.has(relative));
}

// Added (not modified) raw files, by lint's definition, that sit outside draft/ and evidence/ and
// are not exempt. A file already in history may keep changing.
function newRawFilesOutsideDrafts(hub, nameStatus) {
  const { entries } = rawFileExemptions(hub);
  const scopes = contentScopes(hub);
  return nameStatus
    .filter((entry) => entry.status === 'A' && scopes.some((scope) => entry.path === scope || entry.path.startsWith(`${scope}/`)))
    .map((entry) => entry.path)
    .filter((relative) => isRawOutput({ relative }) && !relative.split('/').includes('draft') && !isExemptPath(relative, entries));
}

// WHY: a Stop hook runs this after every agent turn. It must never block the turn, print into the
// transcript, or fail loudly, so every refusal in automatic mode is silent and recorded instead.
// `paths` (hub-relative) limits the commit to those files; the secret scan covers whatever is committed.
export function checkpoint(hub, { message, automatic, paths }) {
  const refuse = (reason) => {
    if (automatic) return;
    throw new Error(reason);
  };
  if (!hasHistory(hub)) return refuse(`The hub at ${hub} has no history yet. Initialise it once with: git -C "${hub}" init`);
  if (existsSync(path.join(gitDirectory(hub), 'index.lock'))) return refuse('Another agent is committing to the hub right now; run checkpoint again in a moment.');
  if (paths) {
    const foreign = stagedOutside(hub, paths);
    if (foreign.length) return refuse(`Checkpoint refused: the index already holds staged changes outside the requested paths (${foreign.slice(0, 5).join(', ')}); commit or unstage them first.`);
  }
  if (paths) {
    const failure = stagePaths(hub, paths);
    if (failure) return refuse(failure);
  } else {
    const staged = git(hub, ['add', '--all']);
    if (staged.status !== 0) return refuse(staged.stderr.trim());
  }
  let nameStatus = stagedNameStatus(hub);
  if (!nameStatus.length) {
    rmSync(blockedMarkerPath(hub), { force: true });
    if (!automatic) console.log('Nothing to checkpoint: the hub matches its last commit.');
    return;
  }
  const strayRaw = newRawFilesOutsideDrafts(hub, nameStatus);
  if (strayRaw.length && automatic) {
    // Only the refused paths leave the index; the rest still commits, and the marker says what was left out.
    const unstaged = git(hub, ['rm', '--cached', '--quiet', '--force', '--', ...strayRaw]);
    if (unstaged.status !== 0) {
      git(hub, ['reset', '--quiet']);
      writeBlockedMarker(hub, { rawFiles: strayRaw, failure: unstaged.stderr.trim() || 'git rm --cached failed' });
      return;
    }
    nameStatus = stagedNameStatus(hub);
    if (!nameStatus.length) {
      writeBlockedMarker(hub, { rawFiles: strayRaw });
      return;
    }
  } else if (strayRaw.length) {
    git(hub, ['reset', '--quiet']);
    const shown = strayRaw.slice(0, STRAY_RAW_LISTED).map((relative) => `  ${relative}`).join('\n');
    const more = strayRaw.length > STRAY_RAW_LISTED ? `\n  … ${strayRaw.length - STRAY_RAW_LISTED} more` : '';
    return refuse(`Checkpoint refused: ${strayRaw.length} new raw file(s) would enter history.\n${shown}${more}\nMove them under the request's draft/<YYYY-MM-DD>-<slug>/, or into evidence/ if a document cites them, or declare rawFileExemptions with a reason in _config/project.json; then run checkpoint again.`);
  }
  const secretEnvFiles = nameStatus
    .filter((entry) => entry.status !== 'D' && /(?:^|\/)\.env\.agents$/.test(entry.path))
    .map((entry) => ({ file: entry.path, line: 1, kind: 'hub secret env file (.env.agents)' }));
  const secrets = [...secretEnvFiles, ...stagedSecretFindings(hub)];
  if (secrets.length) {
    git(hub, ['reset', '--quiet']);
    writeBlockedMarker(hub, { secrets, rawFiles: automatic ? strayRaw : [] });
    return refuse(`Checkpoint refused: ${secrets.length} secret-shaped value(s) would enter history.\n${secrets.map((finding) => `  ${finding.file}:${finding.line} ${finding.kind}`).join('\n')}\nMove each value into a git-ignored .env.agents or *.local.* file, ensure .env.agents is in .gitignore, then run checkpoint again.`);
  }
  const committed = git(hub, ['commit', '--quiet', '-m', message ? message : automaticMessage(nameStatus)]);
  if (committed.status !== 0) return refuse(committed.stderr.trim() || 'git commit failed');
  if (automatic && strayRaw.length) writeBlockedMarker(hub, { rawFiles: strayRaw });
  else rmSync(blockedMarkerPath(hub), { force: true });
  if (!automatic) console.log(gitOrThrow(hub, ['log', '-1', '--format=%h %s']).trim());
}

// Agents cite hub files from inside a repository (`.agents/plans/x.md`) or by feature slug; both
// name the same hub-relative path.
export function hubRelativeTarget(hub, target) {
  if (!target) return '';
  if (existsSync(path.join(hub, 'plans', target, 'feature.yml'))) return `plans/${target}`;
  if (path.isAbsolute(target)) {
    const real = existsSync(target) ? realpathSync(target) : target;
    const relative = path.relative(hub, real);
    if (relative.startsWith('..')) throw new Error(`${target} is outside the hub at ${hub}`);
    return relative.split(path.sep).join('/');
  }
  return target.replace(/^\.\//, '').replace(/^\.agents\//, '');
}

function commitBlocks(logOutput) {
  const blocks = [];
  for (const line of logOutput.split('\n')) {
    if (!line.trim()) continue;
    const header = line.split('\x1f');
    if (header.length === 3) blocks.push({ hash: header[0], date: header[1], subject: header[2], files: [] });
    else if (blocks.length) blocks.at(-1).files.push(line.trim());
  }
  return blocks;
}

function printWithinBudget(lines, overflowHint) {
  let used = 0;
  for (let index = 0; index < lines.length; index += 1) {
    used += Buffer.byteLength(lines[index]) + 1;
    if (used > OUTPUT_BUDGET_BYTES) {
      console.log(`… output stopped at ${OUTPUT_BUDGET_BYTES} bytes. ${overflowHint}`);
      return;
    }
    console.log(lines[index]);
  }
}

export function history(hub, target, { limit, deletedOnly }) {
  if (!hasHistory(hub)) throw new Error(`The hub at ${hub} has no history yet. Initialise it once with: git -C "${hub}" init`);
  const relative = hubRelativeTarget(hub, target);
  const isFile = relative && existsSync(path.join(hub, relative)) && statSync(path.join(hub, relative)).isFile();
  const logArgs = ['log', `-n${limit ?? DEFAULT_HISTORY_LIMIT}`, '--format=%h\x1f%cs\x1f%s', '--name-status'];
  if (deletedOnly) logArgs.push('--diff-filter=D');
  if (isFile) logArgs.push('--follow');
  logArgs.push('--', relative || '.');
  const blocks = commitBlocks(gitOrThrow(hub, logArgs));
  if (!blocks.length) {
    console.log(`No ${deletedOnly ? 'deletions' : 'commits'} touch ${relative || 'the hub'}.`);
    return;
  }
  const lines = [];
  for (const block of blocks) {
    lines.push(`${block.hash}  ${block.date}  ${block.subject}`);
    for (const file of block.files.slice(0, FILES_PER_COMMIT)) lines.push(`    ${file}`);
    if (block.files.length > FILES_PER_COMMIT) lines.push(`    … ${block.files.length - FILES_PER_COMMIT} more file(s)`);
  }
  lines.push('', `Read an earlier version: hub.mjs show <hash> <path>${deletedOnly ? ' (a deleted file resolves to its last version automatically)' : ''}`);
  printWithinBudget(lines, 'Narrow with a path or --limit.');
}

function commitExists(hub, revision) {
  return git(hub, ['rev-parse', '--verify', '--quiet', `${revision}^{commit}`]).status === 0;
}

const blobExists = (hub, revision, relative) => git(hub, ['cat-file', '-e', `${revision}:${relative}`]).status === 0;

// A file removed by a commit no longer exists at that commit, yet that commit is exactly what a
// pointer left behind by the removal names. Its parent still holds the content.
function readableRevision(hub, revision, relative) {
  if (blobExists(hub, revision, relative)) return { revision, note: '' };
  if (blobExists(hub, `${revision}^`, relative)) return { revision: `${revision}^`, note: ` — deleted in ${revision}; showing the version just before it` };
  throw new Error(`${relative} does not exist at ${revision}. List the commits that touched it with: hub.mjs history ${relative}`);
}

function showCommitSummary(hub, revision) {
  const header = gitOrThrow(hub, ['show', '--no-patch', '--format=%h  %cs  %an%n%n%B', revision]).trimEnd();
  const files = gitOrThrow(hub, ['show', '--format=', '--name-status', revision]).split('\n').filter(Boolean);
  printWithinBudget([header, '', `${files.length} file(s):`, ...files.map((file) => `    ${file}`), '', `Read one file as it was: hub.mjs show ${revision} <path>`], 'Pass a path to read one file.');
}

function showPage({ lines, page, title, nextCommand }) {
  const pages = [];
  let start = 0;
  while (start < lines.length) {
    let end = start;
    let bytes = 0;
    while (end < lines.length && end - start < PAGE_LINES && bytes + Buffer.byteLength(lines[end]) + 8 <= OUTPUT_BUDGET_BYTES) {
      bytes += Buffer.byteLength(lines[end]) + 8;
      end += 1;
    }
    if (end === start) end += 1;
    pages.push([start, end]);
    start = end;
  }
  const count = Math.max(pages.length, 1);
  const index = Math.min(Math.max(page, 1), count) - 1;
  const [first, last] = pages[index] ?? [0, 0];
  console.log(`${title} — lines ${first + 1}–${last} of ${lines.length}, page ${index + 1}/${count}`);
  for (let line = first; line < last; line += 1) console.log(`${String(line + 1).padStart(6)}\t${lines[line].slice(0, 2_000)}`);
  if (index + 1 < count) console.log(`… next page: ${nextCommand} --page ${index + 2}`);
}

export function show(hub, revision, target, { page, diff, out }) {
  if (!hasHistory(hub)) throw new Error(`The hub at ${hub} has no history yet. Initialise it once with: git -C "${hub}" init`);
  if (!revision) throw new Error('show requires a commit hash: hub.mjs show <hash> [path]');
  if (!commitExists(hub, revision)) throw new Error(`${revision} is not a commit in the hub history. List commits with: hub.mjs history [path]`);
  if (!target) return showCommitSummary(hub, revision);
  const relative = hubRelativeTarget(hub, target);
  if (diff) {
    const patch = gitOrThrow(hub, ['show', '--format=%h  %cs  %s', '--no-color', revision, '--', relative]).split('\n');
    return showPage({ lines: patch, page, title: `${relative} changes in ${revision}`, nextCommand: `hub.mjs show ${revision} ${relative} --diff` });
  }
  const readable = readableRevision(hub, revision, relative);
  const content = spawnSync('git', ['-C', hub, ...GIT_OPTIONS, 'show', `${readable.revision}:${relative}`], { maxBuffer: 256 * 1024 * 1024 }).stdout;
  if (out) {
    mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    writeFileSync(path.resolve(out), content);
    console.log(`Wrote ${content.length} bytes of ${relative} @ ${readable.revision} to ${path.resolve(out)}`);
    return;
  }
  if (content.includes(0)) {
    console.log(`${relative} @ ${readable.revision} is binary (${content.length} bytes). Export it with: hub.mjs show ${revision} ${relative} --out <file>`);
    return;
  }
  const date = gitOrThrow(hub, ['log', '-1', '--format=%cs', readable.revision]).trim();
  showPage({ lines: content.toString('utf8').split('\n'), page, title: `${relative} @ ${readable.revision} (${date})${readable.note}`, nextCommand: `hub.mjs show ${revision} ${relative}` });
}

// File times say when content was written, not when it stopped being recorded — a moved file keeps
// an old mtime — so pending changes are aged by the last commit instead.
function pendingChangesSinceLastCommit(hub) {
  const status = git(hub, ['status', '--porcelain', '--untracked-files=all']);
  const count = status.status === 0 ? status.stdout.split('\n').filter(Boolean).length : 0;
  const lastCommit = Number(git(hub, ['log', '-1', '--format=%ct']).stdout.trim() || 0);
  return { count, hours: lastCommit ? (Date.now() / 1000 - lastCommit) / 3600 : 0 };
}

// Keeping history is a per-project choice, so a hub without it is not a finding; one that keeps
// history but stops recording it is.
export function historyFindings(hub) {
  if (!hasHistory(hub)) return [];
  const findings = [];
  if (existsSync(blockedMarkerPath(hub))) {
    const { blockedAt, secrets = [], rawFiles = [], failure } = JSON.parse(readFileSync(blockedMarkerPath(hub), 'utf8'));
    if (secrets.length) {
      const sample = secrets.slice(0, 3).map((finding) => `${finding.file}:${finding.line} (${finding.kind})`).join(', ');
      findings.push({ severity: 'metadata', message: `checkpoint has been refusing since ${blockedAt} because of ${secrets.length} secret-shaped value(s): ${sample} — move them into a git-ignored *.local.* file` });
    }
    if (rawFiles.length) {
      const outcome = failure ? `could not leave out ${rawFiles.length} new raw file(s) and committed nothing (${failure})` : `left out ${rawFiles.length} new raw file(s)`;
      findings.push({ severity: 'metadata', message: `checkpoint ${outcome} since ${blockedAt}: ${rawFiles.slice(0, STRAY_RAW_LISTED).join(', ')} — move them under draft/ or evidence/, or declare rawFileExemptions` });
    }
  }
  const { count, hours } = pendingChangesSinceLastCommit(hub);
  if (count && hours > UNCOMMITTED_LIMIT_HOURS) {
    findings.push({ severity: 'maintenance', message: `${count} hub change(s) are uncommitted and the last checkpoint was ${Math.floor(hours)} hours ago — run hub.mjs checkpoint so they become recoverable` });
  }
  return findings;
}
