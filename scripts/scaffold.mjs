#!/usr/bin/env node

import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const templatesDir = path.resolve(scriptDir, '..', 'templates');
const VALUE_OPTIONS = ['--workspace', '--hub', '--project', '--repos'];
const USAGE = `Usage: node scaffold.mjs --workspace <root> [--hub <root>/.agents] [--project <name>] [--repos a,b]

Writes AGENTS.md at the workspace root and the .agents hub; never overwrites an existing file.
  --workspace  workspace root (default: current directory)
  --hub        hub directory (default: <workspace>/.agents)
  --project    project name (default: workspace folder name)
  --repos      comma-separated repository folders under the workspace`;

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
const repos = (option('--repos') ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
const today = new Date().toISOString().slice(0, 10);

if (hub === workspace) {
  console.error('--hub must identify the .agents data hub, not the workspace root');
  process.exit(1);
}

function render(relativePath, replacements = {}) {
  let content = readFileSync(path.join(templatesDir, relativePath), 'utf8');
  const values = {
    PROJECT_NAME: project,
    DATE: today,
    REPOS_LIST: repos.length ? repos.map((repo) => `- \`${repo}\``).join('\n') : '- (register repository roots here)',
    CHILD_INSTRUCTIONS: repos.length ? repos.map((repo) => `- [\`${repo}/AGENTS.md\`](./${repo}/AGENTS.md) — ${repo} instructions.`).join('\n') : '- (register repository instruction files here)',
    CONTEXT_LINKS: repos.length ? repos.map((repo) => `- [\`context/${repo}/README.md\`](context/${repo}/README.md)`).join('\n') : '- (register repository context here)',
    REPOS_JSON: repos.map((repo) => `\n    {"id": "${repo}", "path": "${repo}", "scopedPaths": []}`).join(',') + (repos.length ? '\n  ' : ''),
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
function installTool(scriptName, targetPath) {
  const source = readFileSync(path.join(scriptDir, scriptName), 'utf8');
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
created += writeIfMissing(workspace, 'AGENTS.md', render('AGENTS.md.tmpl'));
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
  ['search.mjs', '_tools/search.mjs'],
  ['ownership.mjs', '_tools/ownership.mjs'],
  ['scaffold.mjs', '_tools/scaffold.mjs'],
  ['sync-agents.mjs', '_tools/sync-agents.mjs'],
  ['sync-skill-bridges.mjs', '_tools/sync-skill-bridges.mjs'],
];
for (const [scriptName, targetPath] of installedTools) created += installTool(scriptName, targetPath);
created += writeIfMissing(hub, 'memories/README.md', render('memories/README.md'));
created += writeIfMissing(hub, 'docs/registry.yml', render('docs/registry.yml'));
created += writeIfMissing(hub, 'docs/adapters/README.md', render('docs/adapters/README.md'));
created += writeIfMissing(hub, 'environments/README.md', render('environments/README.md'));
created += writeIfMissing(hub, 'releases/README.md', render('releases/README.md'));
created += writeIfMissing(hub, 'releases/_TEMPLATE/checklist.md', render('releases/_TEMPLATE/checklist.md'));
created += writeIfMissing(hub, 'scripts/README.md', render('scripts/README.md'));
created += writeIfMissing(hub, '_config/project.json', render('_config/project.json'));
created += writeIfMissing(hub, '_config/agents.json', render('_config/agents.json'));

// AGENTS.md is the only entry file: every runtime in use reads it, Claude Code natively since
// v2.1.277, and a CLAUDE.md written beside it would make Claude Code skip AGENTS.md altogether.
for (const repo of repos) {
  created += writeIfMissing(hub, `context/${repo}/README.md`, render('context-repo.md.tmpl', { REPO_NAME: repo }));
  ensureRepoHubLink(repo);
  const repoRoot = path.join(workspace, repo);
  if (!existsSync(repoRoot)) continue;
  created += writeIfMissing(repoRoot, 'AGENTS.md', render('repo-AGENTS.md.tmpl', { REPO_NAME: repo }));
}
for (const directory of ['skills', 'plans', 'context']) mkdirSync(path.join(hub, directory), { recursive: true });

writeToolChecksums(installedTools.map(([, targetPath]) => targetPath));

console.log(`\nScaffold complete: ${created} file(s) created`);
console.log(`Workspace: ${workspace}`);
console.log(`Hub: ${hub}`);
console.log(`Verify: node ${path.join(hub, '_tools', 'hub.mjs')} doctor`);

