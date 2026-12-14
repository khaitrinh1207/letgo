#!/usr/bin/env node

import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { teamRepositoryGuard } from './ownership.mjs';

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const options = (name) => args.flatMap((entry, index) => (entry === name ? [args[index + 1]] : []));
const shouldWrite = args.includes('--write');

function stop(message) {
  console.error(message);
  process.exit(1);
}

// A `skills` directory alone does not identify a hub — a runtime's own ~/.agents has one too, and a
// worktree outside the workspace walks past it. Same markers hub.mjs uses, so both tools agree on
// what a hub is.
const looksLikeHub = (candidate) => ['_config/project.json', 'plans', '_tools/hub.mjs']
  .some((marker) => existsSync(path.join(candidate, marker)));

function locateHub(start) {
  let directory = path.resolve(start);
  for (;;) {
    const candidate = path.join(directory, '.agents');
    if (existsSync(candidate) && looksLikeHub(candidate)) return realpathSync(candidate);
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

const hubOption = option('--hub');
const hub = hubOption ? realpathSync(path.resolve(hubOption)) : locateHub(process.cwd());
if (!hub) stop(`No .agents hub found at or above ${process.cwd()}`);
const workspace = path.resolve(option('--workspace') ?? path.dirname(hub));
const configPath = path.resolve(option('--config') ?? path.join(hub, '_config', 'project.json'));

if (!existsSync(configPath)) stop(`Project config not found: ${configPath}`);
const config = JSON.parse(readFileSync(configPath, 'utf8'));
const canonical = path.resolve(hub, config.skillBridges?.canonical?.replace(/^\.agents\//, '') ?? 'skills');
if (!existsSync(canonical)) stop(`Canonical skill directory not found: ${canonical}`);

const skills = readdirSync(canonical, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(path.join(canonical, entry.name, 'SKILL.md')))
  .map((entry) => entry.name)
  .sort();

for (const globalRootValue of options('--global-skill-root')) {
  const globalRoot = path.resolve(globalRootValue);
  for (const skill of skills) {
    if (existsSync(path.join(globalRoot, skill))) stop(`skill id collision: ${skill} exists in project and ${globalRoot}`);
  }
}

const roots = [
  { label: 'workspace', path: workspace, isWorkspaceRoot: true },
  ...(config.repositories ?? []).map((repository) => ({ label: repository.path, path: path.resolve(workspace, repository.path), isWorkspaceRoot: false })),
];
const MANAGED_MARKER = '.letgo-managed';
const IGNORED_COPY_NAMES = new Set(['.DS_Store', '__pycache__', MANAGED_MARKER]);

// Antigravity reads `.agents/skills/` natively at the workspace root, so no bridge is needed there.
// Inside sub-repositories it rejects workspace symlinks whose resolved path escapes the repository
// root, so it uses managed real copies under `.agent/skills/` guarded by `.letgo-managed` so doctor
// catches drift and user-owned directories are never overwritten.
const knownRuntimes = {
  claude: { directory: '.claude', bridgesWholeDirectory: false, mode: 'symlink' },
  codex: { directory: '.codex', bridgesWholeDirectory: false, mode: 'symlink' },
  cursor: { directory: '.cursor', bridgesWholeDirectory: false, mode: 'symlink' },
  opencode: { directory: '.opencode', bridgesWholeDirectory: true, mode: 'symlink' },
  antigravity: { directory: '.agent', bridgesWholeDirectory: false, mode: 'copy', skipWorkspaceRoot: true },
};
const runtimeTargets = (config.skillBridges?.targets ?? ['claude', 'codex']).map((label) => {
  const runtime = knownRuntimes[label];
  if (!runtime) stop(`unknown skill bridge target: ${label}`);
  return { label, ...runtime };
});
const operations = [];

// existsSync resolves the link, so a bridge whose target was moved away reads as absent and the
// create then fails with EEXIST. lstat distinguishes absent, dangling, and correctly linked.
function inspectSymlink({ root, runtime, skill, target, source }) {
  const entry = lstatSync(target, { throwIfNoEntry: false });
  if (!entry) return { state: 'create', mode: 'symlink', root, runtime, skill, target, source };
  if (!entry.isSymbolicLink()) stop(`bridge target is user-owned and will not be overwritten: ${target}`);
  const resolved = path.resolve(path.dirname(target), readlinkSync(target));
  if (!existsSync(resolved)) return { state: 'repair', mode: 'symlink', root, runtime, skill, target, source };
  if (realpathSync(resolved) !== realpathSync(source)) stop(`bridge points to a different source: ${target} -> ${resolved}`);
  return { state: 'noop', mode: 'symlink', root, runtime, skill, target, source };
}

function collectFiles(directory, base = directory, acc = new Map()) {
  if (!existsSync(directory)) return acc;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (IGNORED_COPY_NAMES.has(entry.name)) continue;
    const full = path.join(directory, entry.name);
    const rel = path.relative(base, full).split(path.sep).join('/');
    if (entry.isDirectory()) collectFiles(full, base, acc);
    else if (entry.isFile()) acc.set(rel, readFileSync(full));
  }
  return acc;
}

function directoriesEqual(source, target) {
  const srcFiles = collectFiles(source);
  const dstFiles = collectFiles(target);
  if (srcFiles.size !== dstFiles.size) return false;
  for (const [rel, buf] of srcFiles.entries()) {
    const other = dstFiles.get(rel);
    if (!other || !buf.equals(other)) return false;
  }
  return true;
}

function inspectCopy({ root, runtime, skill, target, source }) {
  const entry = lstatSync(target, { throwIfNoEntry: false });
  if (!entry) return { state: 'create', mode: 'copy', root, runtime, skill, target, source };
  if (entry.isSymbolicLink()) return { state: 'repair', mode: 'copy', root, runtime, skill, target, source };
  if (!entry.isDirectory() || !existsSync(path.join(target, MANAGED_MARKER))) {
    stop(`bridge target is user-owned and will not be overwritten: ${target}`);
  }
  if (directoriesEqual(source, target)) return { state: 'noop', mode: 'copy', root, runtime, skill, target, source };
  return { state: 'update', mode: 'copy', root, runtime, skill, target, source };
}

function inspectStaleCopies({ root, runtime, skillsDirectory, activeSkills }) {
  if (!existsSync(skillsDirectory)) return [];
  const active = new Set(activeSkills);
  const stale = [];
  for (const entry of readdirSync(skillsDirectory, { withFileTypes: true })) {
    if (active.has(entry.name) || !entry.isDirectory()) continue;
    const target = path.join(skillsDirectory, entry.name);
    if (existsSync(path.join(target, MANAGED_MARKER))) {
      stale.push({ state: 'prune', mode: 'copy', root, runtime, skill: entry.name, target, source: null });
    }
  }
  return stale;
}

for (const root of roots) {
  const guard = teamRepositoryGuard(hub, root.path);
  // INVARIANT: in a team repository a path git tracks is never written or removed; what is written is git-excluded.
  const inspecting = (inspect) => (entry) => {
    const reason = guard?.skipReason(entry.target, path.relative(workspace, entry.target));
    if (reason) return { state: 'skip', reason, ...entry };
    return { ...inspect(entry), guard };
  };
  const inspectLink = inspecting(inspectSymlink);
  const inspectCopyTarget = inspecting(inspectCopy);
  for (const runtime of runtimeTargets) {
    if (runtime.skipWorkspaceRoot && root.isWorkspaceRoot) continue;
    const skillsDirectory = path.join(root.path, runtime.directory, 'skills');
    if (runtime.mode === 'copy') {
      for (const skill of skills) {
        operations.push(inspectCopyTarget({ root: root.label, runtime: runtime.label, skill, target: path.join(skillsDirectory, skill), source: path.join(canonical, skill) }));
      }
      operations.push(...inspectStaleCopies({ root: root.label, runtime: runtime.label, skillsDirectory, activeSkills: skills })
        .map((operation) => {
          const reason = guard?.skipReason(operation.target, path.relative(workspace, operation.target));
          return reason ? { ...operation, state: 'skip', reason } : { ...operation, guard };
        }));
      continue;
    }
    if (runtime.bridgesWholeDirectory) {
      operations.push(inspectLink({ root: root.label, runtime: runtime.label, skill: '(all skills)', target: skillsDirectory, source: canonical }));
      continue;
    }
    for (const skill of skills) {
      operations.push(inspectLink({ root: root.label, runtime: runtime.label, skill, target: path.join(skillsDirectory, skill), source: path.join(canonical, skill) }));
    }
  }
}

const labels = { create: 'plan', repair: 'repair', update: 'update', prune: 'prune', noop: 'noop' };
for (const operation of operations) {
  if (operation.state === 'skip') {
    console.log(`[skip] ${operation.reason}`);
    continue;
  }
  console.log(`[${labels[operation.state]}] ${operation.root} ${operation.runtime} ${operation.skill}`);
  if (shouldWrite && operation.guard && operation.state !== 'prune') operation.guard.exclude(operation.target);
  if (!shouldWrite || operation.state === 'noop') continue;
  if (operation.mode === 'copy') {
    if (operation.state === 'prune') {
      rmSync(operation.target, { recursive: true, force: true });
      continue;
    }
    if (operation.state === 'repair') unlinkSync(operation.target);
    else rmSync(operation.target, { recursive: true, force: true });
    mkdirSync(operation.target, { recursive: true });
    cpSync(operation.source, operation.target, {
      recursive: true,
      filter: (src) => !IGNORED_COPY_NAMES.has(path.basename(src)),
    });
    writeFileSync(path.join(operation.target, MANAGED_MARKER), `managed by letgo sync-skill-bridges\n`);
    continue;
  }
  // unlink, not rm: rmSync resolves the link first, so a dangling one looks absent and is skipped
  // without error, leaving the path occupied and the symlink that follows failing with EEXIST.
  if (operation.state === 'repair') unlinkSync(operation.target);
  mkdirSync(path.dirname(operation.target), { recursive: true });
  // The relative target must be computed between two paths in the same frame of reference: the hub
  // is already resolved, so resolving the link's directory too keeps /tmp -> /private/tmp from
  // producing a link that climbs out of the filesystem.
  const linkDirectory = realpathSync(path.dirname(operation.target));
  try {
    symlinkSync(path.relative(linkDirectory, operation.source), operation.target, 'junction');
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
    stop(`Cannot create ${operation.target}: this platform refuses symlinks to unprivileged processes. On Windows, enable Developer Mode or run as administrator. Bridges are never replaced by copies — a copied skill drifts from its source silently.`);
  }
}

const pending = operations.filter((entry) => entry.state !== 'noop' && entry.state !== 'skip').length;
console.log(`${shouldWrite ? 'Applied' : 'Dry run'}: ${pending} bridge(s)`);
if (!shouldWrite && pending > 0) process.exitCode = 2;
