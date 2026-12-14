#!/usr/bin/env node

import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OWNERSHIP_TYPES, applyOwnership, defaultOverlay, planOwnership } from './ownership.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const templatesDir = path.resolve(scriptDir, '..', 'templates');
const VALUE_OPTIONS = ['--workspace', '--hub', '--project', '--repos', '--ownership'];
const USAGE = `Usage: node scaffold.mjs --workspace <root> [--hub <root>/.agents] [--project <name>] [--repos a,b[:team|:personal]] [--ownership team|personal]

Writes AGENTS.md at the workspace root and the .agents hub; refreshes only files it generated
(repository overlays, ownership in _config/project.json) and never overwrites any other file.
  --workspace  workspace root (default: current directory)
  --hub        hub directory (default: <workspace>/.agents)
  --project    project name (default: workspace folder name)
  --repos      comma-separated repository folders under the workspace; an entry may end in
               :team or :personal to set that repository's ownership
  --ownership  ownership for entries without a suffix (default: team). team: the project owns its
               instruction files and the hub reaches agents through overlays; personal: the hub
               creates a missing AGENTS.md in the repository`;

// The workspace defaults to the current directory, so an option this parser silently ignored would
// write a hub wherever the caller stood. Anything unrecognised stops the run before a file is touched.
function parseArgs(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    process.exit(0);
  }
  const options = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (!VALUE_OPTIONS.includes(name)) fail(`unknown option ${name}`);
    if (value === undefined || value.startsWith('--')) fail(`${name} needs a value`);
    options[name] = value;
  }
  return options;
}

function fail(message) {
  console.error(`scaffold: ${message}\n\n${USAGE}`);
  process.exit(2);
}

const parsed = parseArgs(process.argv.slice(2));
const option = (name) => parsed[name];

const workspace = path.resolve(option('--workspace') ?? process.cwd());
const hub = path.resolve(option('--hub') ?? path.join(workspace, '.agents'));
const project = option('--project') ?? path.basename(workspace);
const today = new Date().toISOString().slice(0, 10);

// An explicit type (suffix or --ownership) wins; otherwise a type already recorded in an existing
// project.json stands, so a re-run without flags never flips a repository the operator set.
const explicitDefault = option('--ownership');
if (explicitDefault !== undefined && !OWNERSHIP_TYPES.includes(explicitDefault)) fail(`--ownership must be team or personal, not "${explicitDefault}"`);
const recordedConfigFile = path.join(hub, '_config', 'project.json');
const hubConfigExists = existsSync(recordedConfigFile);
const recordedRepositories = hubConfigExists ? JSON.parse(readFileSync(recordedConfigFile, 'utf8')).repositories ?? [] : [];
// Each --repos entry is resolved once, by id or path, against the recorded repositories: `id` names
// the hub context and overlay source, `path` the folder. A new hub records the entry as id = path;
// against an existing project.json an entry that matches nothing is reported and left out.
const unmatched = [];
const repositories = [];
for (const entry of (option('--repos') ?? '').split(',').map((text) => text.trim()).filter(Boolean)) {
  const split = entry.lastIndexOf(':');
  const name = split === -1 ? entry : entry.slice(0, split);
  const suffix = split === -1 ? undefined : entry.slice(split + 1);
  if (suffix !== undefined && !OWNERSHIP_TYPES.includes(suffix)) fail(`unknown ownership "${suffix}" in --repos entry "${entry}"`);
  const recorded = hubConfigExists
    ? recordedRepositories.find((repository) => repository.id === name) ?? recordedRepositories.find((repository) => repository.path === name)
    : { id: name, path: name };
  if (!recorded || typeof recorded.id !== 'string' || typeof recorded.path !== 'string') {
    unmatched.push(entry);
    continue;
  }
  const recordedType = OWNERSHIP_TYPES.includes(recorded.ownership) ? recorded.ownership : undefined;
  repositories.push({ id: recorded.id, path: recorded.path, ownership: suffix ?? explicitDefault ?? recordedType ?? 'team', overlay: recorded.overlay });
}
const repos = repositories.map((repository) => repository.id);
const ownershipOf = new Map(repositories.map((repository) => [repository.id, repository.ownership]));
const pathOf = new Map(repositories.map((repository) => [repository.id, repository.path]));

if (hub === workspace) {
  console.error('--hub must identify the .agents data hub, not the workspace root');
  process.exit(1);
}

// Rendered after ownership is applied: a link is only written to a file that exists, so a team
// repository without its own AGENTS.md is listed by name and its hub overlay source instead.
function childInstruction(repo) {
  const folder = pathOf.get(repo);
  if (existsSync(path.join(workspace, folder, 'AGENTS.md'))) return `- [\`${folder}/AGENTS.md\`](./${folder}/AGENTS.md) — ${repo} instructions.`;
  return `- \`${repo}\` — no AGENTS.md of its own; hub rules for it live in \`.agents/context/${repo}/\`.`;
}

function render(relativePath, replacements = {}) {
  let content = readFileSync(path.join(templatesDir, relativePath), 'utf8');
  const values = {
    PROJECT_NAME: project,
    DATE: today,
    REPOS_LIST: repos.length ? repos.map((repo) => `- \`${repo}\``).join('\n') : '- (register repository roots here)',
    CHILD_INSTRUCTIONS: repos.length ? repos.map(childInstruction).join('\n') : '- (register repository instruction files here)',
    CONTEXT_LINKS: repos.length ? repos.map((repo) => `- [\`context/${repo}/README.md\`](context/${repo}/README.md)`).join('\n') : '- (register repository context here)',
    REPOS_JSON: repos.map((repo) => `\n    {"id": "${repo}", "path": "${pathOf.get(repo)}", "ownership": "${ownershipOf.get(repo)}", "scopedPaths": []}`).join(',') + (repos.length ? '\n  ' : ''),
    ...replacements,
  };
  for (const [key, value] of Object.entries(values)) content = content.replaceAll(`{{${key}}}`, value);
  return content;
}

// lstat, not exists: a dangling link reads as absent, and writing "the missing file" then follows
// the link and lands wherever it pointed — outside the hub, with the hub still empty.
function writeIfMissing(root, relativePath, content) {
  const target = path.join(root, relativePath);
  const display = path.relative(workspace, target) || relativePath;
  const entry = lstatSync(target, { throwIfNoEntry: false });
  if (entry) {
    console.log(`[skip ] ${display} (${entry.isSymbolicLink() && !existsSync(target) ? 'dangling link — resolve it by hand' : 'exists'})`);
    return 0;
  }
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
  console.log(`[write] ${display}`);
  return 1;
}

// Tools are derived copies, not authored content, so an existing one is replaced when it differs.
// Skipping it instead would let the next checksum write bless the drift it was meant to expose.
function installTool(sourcePath, targetPath) {
  const source = readFileSync(sourcePath, 'utf8');
  const target = path.join(hub, targetPath);
  const display = path.relative(workspace, target) || targetPath;
  const entry = lstatSync(target, { throwIfNoEntry: false });
  if (entry?.isSymbolicLink()) {
    console.log(`[link ] ${display} (symlinked to its source; left alone)`);
    return 0;
  }
  if (entry && readFileSync(target, 'utf8') === source) {
    console.log(`[skip ] ${display} (current)`);
    return 0;
  }
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, source);
  console.log(`${entry ? '[update]' : '[write]'} ${display}`);
  return entry ? 0 : 1;
}

// existsSync follows the link, so a dangling `.agents` reads as absent and then fails to be
// created. lstat sees the link itself, which is the only way to tell "no link" from "broken link".
function ensureRepoHubLink(repo) {
  const repoRoot = path.join(workspace, repo);
  if (!existsSync(repoRoot)) return;
  const link = path.join(repoRoot, '.agents');
  const entry = lstatSync(link, { throwIfNoEntry: false });
  if (entry && !entry.isSymbolicLink()) return;
  const relativeTarget = path.relative(repoRoot, hub);
  if (entry) {
    if (readlinkSync(link) === relativeTarget && existsSync(link)) return;
    // unlink, not rm: rmSync follows the link, so a dangling one is skipped silently and the path
    // stays occupied.
    unlinkSync(link);
    console.log(`[relink] ${repo}/.agents pointed somewhere else or nowhere`);
  }
  try {
    symlinkSync(relativeTarget, link, 'junction');
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
    console.log(`[skip ] ${repo}/.agents — this platform refuses symlinks to unprivileged processes; on Windows enable Developer Mode, then re-run`);
    return;
  }
  console.log(`[link ] ${repo}/.agents -> ${relativeTarget}`);
}

// Regenerated on every run, never skipped: a stale checksum file reports drift that was already
// repaired, and doctor would then fail on a hub that is correct.
function writeToolChecksums(tools) {
  const target = path.join(hub, '_tools', '.checksums.json');
  const manifest = { schemaVersion: 1, generatedAt: new Date().toISOString(), tools: {} };
  for (const relative of tools) {
    const file = path.join(hub, relative);
    // A 12-hex prefix of the SHA-256. This catches an accidental edit, which is the whole threat:
    // anyone able to rewrite a tool can rewrite this file too, so more digits buy nothing.
    if (existsSync(file)) manifest.tools[relative] = createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 12);
  }
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`[write] ${path.relative(workspace, target)}`);
}

mkdirSync(hub, { recursive: true });
let created = 0;
created += writeIfMissing(hub, 'README.md', render('hub-README.md.tmpl'));
created += writeIfMissing(hub, '.gitignore', '.env.agents\n*.local.*\n.sdd/\ndraft/\n');
created += writeIfMissing(hub, '.ignore', 'draft/\n');
created += writeIfMissing(hub, 'plans/_INSTRUCTION.md', render('plans/_INSTRUCTION.md'));
created += writeIfMissing(hub, 'plans/_SCHEMA.md', render('plans/_SCHEMA.md'));
created += writeIfMissing(hub, 'plans/_REGISTRY.md', render('plans/_REGISTRY.md'));
created += writeIfMissing(hub, 'plans/_templates/feature.yml', render('plans/feature.yml'));
created += writeIfMissing(hub, 'plans/_templates/prod-checklist.md', render('plans/prod-checklist.md'));
created += writeIfMissing(hub, 'plans/_templates/current-context.md', render('plans/current-context.md'));
created += writeIfMissing(hub, 'plans/_templates/index.md', render('plans/index.md'));
created += writeIfMissing(hub, 'plans/_templates/requirement.md', render('plans/requirement.md'));
const installedTools = [
  ['lint-plans.mjs', 'plans/_tools/lint-plans.mjs'],
  ['graph.mjs', '_tools/graph.mjs'],
  ['hub.mjs', '_tools/hub.mjs'],
  ['compaction.mjs', '_tools/compaction.mjs'],
  ['history.mjs', '_tools/history.mjs'],
  ['rawfiles.mjs', '_tools/rawfiles.mjs'],
  ['search.mjs', '_tools/search.mjs'],
  ['ownership.mjs', '_tools/ownership.mjs'],
  ['scaffold.mjs', '_tools/scaffold.mjs'],
  ['sync-agents.mjs', '_tools/sync-agents.mjs'],
  ['sync-skill-bridges.mjs', '_tools/sync-skill-bridges.mjs'],
].map(([scriptName, targetPath]) => [path.join(scriptDir, scriptName), targetPath]);
// The installed ownership.mjs reads this beside itself when it creates a personal repository's AGENTS.md.
installedTools.push([path.join(templatesDir, 'repo-AGENTS.md.tmpl'), '_tools/repo-AGENTS.md.tmpl']);
for (const [sourcePath, targetPath] of installedTools) created += installTool(sourcePath, targetPath);
created += writeIfMissing(hub, 'memories/README.md', render('memories/README.md'));
created += writeIfMissing(hub, 'docs/registry.yml', render('docs/registry.yml'));
created += writeIfMissing(hub, 'docs/adapters/README.md', render('docs/adapters/README.md'));
created += writeIfMissing(hub, 'environments/README.md', render('environments/README.md'));
created += writeIfMissing(hub, 'releases/README.md', render('releases/README.md'));
created += writeIfMissing(hub, 'releases/_TEMPLATE/checklist.md', render('releases/_TEMPLATE/checklist.md'));
created += writeIfMissing(hub, 'scripts/README.md', render('scripts/README.md'));
created += writeIfMissing(hub, '_config/project.json', render('_config/project.json'));
created += writeIfMissing(hub, '_config/agents.json', render('_config/agents.json'));

// The overlay source is hub content, so an existing one is never touched. Its stub is the same
// default text planOwnership would write: it points at the workspace AGENTS.md, which a team
// repository's agents otherwise never see. A path outside the hub is left for planOwnership to reject.
function ensureOverlaySource(repository) {
  const source = repository.overlay ?? `context/${repository.id}/overlay.md`;
  const normalized = path.normalize(source).split(path.sep).join('/');
  if (path.isAbsolute(source) || normalized === '..' || normalized.startsWith('../')) return 0;
  const context = { hub, workspace, root: path.join(workspace, repository.path), repository };
  return writeIfMissing(hub, source, defaultOverlay(context));
}

// Scaffold is the explicit setup command, so the ownership plan is applied without a separate flag,
// except removals: those only ever run through `hub.mjs ownership <id> <type> --apply`.
// A repository that is not a git repository, or is not in an older project.json, cannot be planned.
function applyRepositoryOwnership(repository) {
  try {
    const actions = planOwnership(hub, repository.id, repository.ownership);
    applyOwnership(hub, repository.id, actions.filter((action) => action.kind !== 'remove'));
    for (const action of actions) {
      if (action.kind === 'remove') console.log(`[skip ] ${action.path} — ${action.reason}; scaffold never removes files`);
      else console.log(`[${action.kind === 'skip' ? 'skip ' : 'own  '}] ${action.path} — ${action.reason}`);
    }
    if (actions.some((action) => action.kind === 'remove')) {
      console.log(`[skip ] ${repository.id} removals not performed; to perform them run: node ${path.join(hub, '_tools', 'hub.mjs')} ownership ${repository.id} ${repository.ownership} --apply`);
    }
    return true;
  } catch (error) {
    console.log(`[skip ] ${repository.id} ownership (${repository.ownership}) not applied: ${error.message.split('\n')[0]}`);
    return false;
  }
}

// A team repository keeps its own instruction files; a personal one gets a missing AGENTS.md and a
// CLAUDE.md holding `@AGENTS.md` from planOwnership, so AGENTS.md stays the only file with rules.
const wiredTeam = [];
for (const repository of repositories) {
  const repo = repository.id;
  created += writeIfMissing(hub, `context/${repo}/README.md`, render('context-repo.md.tmpl', { REPO_NAME: repo }));
  ensureRepoHubLink(repository.path);
  if (!existsSync(path.join(workspace, repository.path))) {
    console.log(`[skip ] ${repository.path} (repository folder not found under the workspace; nothing wired)`);
    continue;
  }
  if (repository.ownership === 'team') created += ensureOverlaySource(repository);
  if (repository.ownership === 'team') wiredTeam.push(repository);
  else applyRepositoryOwnership(repository);
}
for (const entry of unmatched) console.log(`[skip ] ${entry} (matches no repository id or path in ${path.relative(workspace, recordedConfigFile)}); add { "id": "${entry}", "path": "<path>" } to ${path.relative(hub, recordedConfigFile)} repositories, then re-run`);
// After the repositories, so the links in it match the files ownership left behind.
created += writeIfMissing(workspace, 'AGENTS.md', render('AGENTS.md.tmpl'));
// Team overlays embed the workspace AGENTS.md, so they are applied once it exists.
for (const repository of wiredTeam) applyRepositoryOwnership(repository);
for (const directory of ['skills', 'plans', 'context']) mkdirSync(path.join(hub, directory), { recursive: true });

writeToolChecksums(installedTools.map(([, targetPath]) => targetPath));

console.log(`\nScaffold complete: ${created} file(s) created`);
console.log(`Workspace: ${workspace}`);
console.log(`Hub: ${hub}`);
console.log(`Verify: node ${path.join(hub, '_tools', 'hub.mjs')} doctor`);

