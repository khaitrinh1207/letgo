#!/usr/bin/env node

import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compact, DRAFT_AGE_DAYS, draftIgnoreProblem, isDraftPath, pruneDrafts, storageFindings } from './compaction.mjs';
import { checkpoint, history, historyFindings, show } from './history.mjs';
import { evaluate, search } from './search.mjs';
import { citationCandidates, citationResolves, isCitationScanned, rawCitations, rawFileExemptions } from './rawfiles.mjs';
import { applyOwnership, legacyNudges, OWNERSHIP_TYPES, ownershipFindings, ownershipProblems, planOwnership, repositoryOwnership } from './ownership.mjs';

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
// Only these flags consume the next argument; a boolean flag before a query must not swallow it.
const VALUE_OPTIONS = new Set(['--hub', '--intent', '--manifest', '--cache', '--message', '--limit', '--page', '--out', '--feature', '--eval', '--overlay']);
const positional = args.filter((entry, index) => !entry.startsWith('--') && (index === 0 || !VALUE_OPTIONS.has(args[index - 1])));
const scriptDir = path.dirname(fileURLToPath(import.meta.url));

const usage = `Usage: hub.mjs [--hub PATH] <command>

  search "<terms>" [--feature SLUG] [--page N] [--limit N] [--full] [--all] [--drafts] [--json]
                          BM25 over every hub document: ranks files, prints the best sections of
                          each with line ranges, the top one in full. Query in the hub's English
                          vocabulary and identifiers. --all adds archive/ and skill references.
                          --drafts searches only Markdown in draft/ folders (skipped otherwise),
                          each hit labelled with its request folder and age in days.
  search --eval [FILE] [--raw]
                          Score search against a fixture (default _config/retrieval-eval.json):
                          recall@k, MRR, latency, output size, misses. --raw uses question text.
  route <feature> --intent <resume|business|implementation|release|operations> [--json]
                          Print the documents that answer that intent, one per line. --json adds
                          each document's estimated tokens and the feature documents outside it.
  status <feature> [--json]
                          Lifecycle and per-environment delivery state. --json adds the
                          evidence the text form omits: PR/MR ids, commits, observedAt.
  doctor [--all-documents]
                          Validate manifests, routes, checklists, runtime reachability, tool
                          checksums and the top-level layout. --all-documents widens the
                          identifier sweep.
  lint [--strict]         Report knowledge-base health: broken links, ambiguous basenames,
                          missing required documents, orphans, empty sections, stale or
                          undated evidence. Reports only — it never edits and never commits.
                          --strict exits non-zero when anything is found.
  registry <render|check> Regenerate plans/_REGISTRY.md from the manifests, or verify it.
  snapshot create [--cache PATH]
  snapshot diff --manifest PATH
                          Copy plans/ outside the hub and compare a later state against it.
  compare <feature>       Diff documentedRevision..HEAD over each repository's scopedPaths.
  checkpoint [--message TEXT] [--auto]
                          Commit every hub change to the hub's own git history. Refuses when a
                          live secret would enter history. --auto is silent and never fails, for
                          end-of-turn hooks.
  history [feature|path] [--limit N] [--deleted]
                          Commits that touched a feature, folder or file (newest first);
                          --deleted lists removals only.
  show <hash> [path] [--page N] [--diff] [--out FILE]
                          Read a file as it was at a commit, with line numbers and paging. A file
                          deleted by that commit resolves to its last version. Without a path,
                          summarise the commit; --diff prints the change; --out exports it.
  compact <feature> [--apply]
                          List raw output (logs, JSON, CSV, text, screenshots) that git tracks
                          outside draft/; --apply moves it into the nearest git-ignored draft/
                          and lists each move in verification/raw-index.md. Scripts stay.
  drafts prune [--older-than <days>] [--apply]
                          List draft requests (folders or loose files) untouched longer than
                          the limit (default budgets.draftDays, 30) with their size; --apply
                          deletes exactly those.
  ownership <repo> team|personal [--overlay PATH] [--apply]
                          List the instruction wiring a repository (id or path) needs, one
                          "<kind> <path> — <reason>" line each; --apply performs it and records
                          the type in _config/project.json. team: generated, git-excluded
                          overlays (CLAUDE.local.md, AGENTS.override.md, GEMINI.md, OpenCode
                          config) carry the hub rules from PATH (default context/<id>/overlay.md);
                          tracked files are never written. personal: AGENTS.md and CLAUDE.md
                          when missing; generated overlays are removed.

Hub selection is fail-closed: --hub, else the hub this tool was installed into, else the
nearest .agents above the working directory. It never guesses when none of those resolve.`;

if (args.includes('--help') || args.includes('-h') || positional[0] === 'help') {
  console.log(usage);
  process.exit(0);
}

// Each repository reaches the shared hub through its own `.agents` symlink, so an unresolved path
// names the repository while the hub really sits one level up. Resolving it is what stops
// `workspace` from being read as a repository root.
const canonicalDirectory = (candidate) => (existsSync(candidate) ? realpathSync(candidate) : path.resolve(candidate));

// WARNING: a directory named `.agents` is not necessarily a context hub. An agent runtime keeps its
// own `~/.agents` of skills, and a worktree living outside the workspace walks right past it —
// accepting that one reports an empty hub as healthy while the real hub holds every feature.
const looksLikeHub = (candidate) => ['_config/project.json', 'plans', '_tools/hub.mjs']
  .some((marker) => existsSync(path.join(candidate, marker)));

// WHY: selection fails closed. A guessed hub renders a registry into a directory nobody asked
// about, and nothing about that looks wrong until someone reads the wrong hub.
function resolveHub() {
  const explicit = option('--hub');
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (!existsSync(resolved)) throw new Error(`--hub points at a directory that does not exist: ${resolved}`);
    return canonicalDirectory(resolved);
  }
  const installed = path.resolve(scriptDir, '..');
  if (path.basename(installed) === '.agents') return canonicalDirectory(installed);
  let directory = process.cwd();
  for (;;) {
    const candidate = path.join(directory, '.agents');
    if (existsSync(candidate) && looksLikeHub(candidate)) return canonicalDirectory(candidate);
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  throw new Error(`No .agents context hub resolved from ${process.cwd()}. A hub declares _config/project.json, plans/ or _tools/hub.mjs; a runtime's own ~/.agents skill directory is not one. Pass --hub <path>, or link the hub into this worktree.`);
}

let hub;
try {
  hub = resolveHub();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
const plansDir = path.join(hub, 'plans');
const lintEveryDocument = args.includes('--all-documents');
const command = positional[0];

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

function readJsonYaml(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${file} must use the dependency-free JSON-compatible YAML form: ${error.message}`);
  }
}

const featurePath = (slug) => path.join(plansDir, slug, 'feature.yml');

function readFeature(slug) {
  const file = featurePath(slug);
  if (!existsSync(file)) throw new Error(`Feature manifest not found: plans/${slug}/feature.yml`);
  return readJsonYaml(file);
}

function featureSlugs() {
  if (!existsSync(plansDir)) return [];
  return readdirSync(plansDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('_') && existsSync(featurePath(entry.name)))
    .map((entry) => entry.name)
    .sort();
}

// The frame's default promotion path. A hub whose environments differ declares its own, in promotion
// order, in `_config/project.json` `environments`; an empty list keeps this default.
const DEFAULT_ENVIRONMENTS = [{ id: 'dev' }, { id: 'stg' }, { id: 'prod', production: true }];
const ENVIRONMENT_ID = /^[a-z][a-z0-9-]*$/;

function wellFormedEnvironments(environments) {
  if (!Array.isArray(environments) || environments.length === 0) return false;
  const ids = environments.map((environment) => environment?.id);
  return ids.every((id) => typeof id === 'string' && ENVIRONMENT_ID.test(id))
    && new Set(ids).size === ids.length
    && environments.filter((environment) => environment.production === true).length === 1;
}

function hubEnvironments() {
  const declared = projectConfig().environments;
  return wellFormedEnvironments(declared) ? declared : DEFAULT_ENVIRONMENTS;
}

const productionEnvironment = (environments) => environments.find((environment) => environment.production === true).id;

function malformedEnvironmentDeclaration() {
  const declared = projectConfig().environments;
  const keepsDefault = declared === undefined || (Array.isArray(declared) && declared.length === 0);
  if (keepsDefault || wellFormedEnvironments(declared)) return [];
  return ['_config/project.json: environments must list unique lowercase ids, exactly one marked production: true — or stay empty for the default dev, stg, prod'];
}

function route(slug) {
  const intent = option('--intent');
  if (!intent) throw new Error('route requires --intent <resume|business|implementation|release|operations>');
  const files = readFeature(slug).contextRoutes?.[intent];
  if (!Array.isArray(files)) throw new Error(`Unknown or undeclared context intent: ${intent}`);
  if (args.includes('--json')) console.log(JSON.stringify(routeInventory({ slug, intent, files }), null, 2));
  else for (const file of files) console.log(`plans/${slug}/${file}`);
}

// A route is deliberately partial, so a reader deciding whether it has the full picture needs to
// see what the route left out and what reading it costs.
function routeInventory({ slug, intent, files }) {
  const describe = (relative) => ({ path: relative, tokens: estimatedTokens(path.join(hub, relative)) });
  const routed = files.map((file) => `plans/${slug}/${file}`);
  const documents = routed.filter((relative) => existsSync(path.join(hub, relative))).map(describe);
  const outOfRoute = markdownFiles(path.join(plansDir, slug))
    .map(hubRelative)
    .filter((relative) => !routed.includes(relative) && !relative.includes('/archive/') && !relative.includes('/.sdd/') && !isDraftPath(relative))
    .sort()
    .map(describe);
  return { feature: slug, intent, documents, totalTokens: documents.reduce((sum, document) => sum + document.tokens, 0), outOfRoute };
}

function status(slug) {
  const feature = readFeature(slug);
  if (args.includes('--json')) {
    console.log(JSON.stringify(feature, null, 2));
    return;
  }
  console.log(`${feature.title} [${feature.lifecycle}]`);
  console.log(feature.summary);
  const environments = hubEnvironments();
  for (const deliverable of feature.deliverables ?? []) {
    console.log(`\n${deliverable.id} — ${deliverable.title}`);
    for (const { id: environment } of environments) {
      const state = deliverable.environments?.[environment] ?? {};
      console.log(`  ${environment.toUpperCase()}: merge=${state.mergeState ?? 'unknown'} deploy=${state.deploymentState ?? 'unknown'} qc=${state.qcState ?? 'unknown'}`);
    }
  }
}

const checklistSections = [
  'Delivery surfaces',
  'Access and edge configuration',
  'Data model changes',
  'Indexes',
  'Backfill and data repair',
  'Configuration and resources',
  'Deployment order and dependencies',
  'Validation and QC',
  'Rollback',
];

const provenProdDeploymentStates = ['confirmed', 'verified'];

function blankChecklistSections(content) {
  const bodies = new Map();
  let current = null;
  for (const line of content.split('\n')) {
    const heading = line.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      current = heading[1];
      bodies.set(current, []);
      continue;
    }
    if (current) bodies.get(current).push(line);
  }
  return checklistSections.filter((section) => (bodies.get(section) ?? []).every((line) => line.trim() === ''));
}

function validateFeature(slug, errors) {
  let feature;
  try {
    feature = readFeature(slug);
  } catch (error) {
    errors.push(error.message);
    return;
  }
  if (feature.schemaVersion !== 1) errors.push(`${slug}: schemaVersion must be 1`);
  if (feature.id !== slug) errors.push(`${slug}: id must match its folder name`);
  if (!['active', 'maintenance', 'superseded'].includes(feature.lifecycle)) errors.push(`${slug}: invalid lifecycle ${feature.lifecycle}`);
  if (typeof feature.summary !== 'string' || !feature.summary.trim()) errors.push(`${slug}: summary is required — the registry and every status call print it`);
  const routeSignatures = new Map();
  for (const [intent, files] of Object.entries(feature.contextRoutes ?? {})) {
    if (!Array.isArray(files)) {
      errors.push(`${slug}: context route ${intent} must be an array`);
      continue;
    }
    for (const file of files) if (!existsSync(path.join(plansDir, slug, file))) errors.push(`${slug}: route ${intent} points to missing ${file}`);
    const signature = [...files].sort().join('|');
    const twin = routeSignatures.get(signature);
    if (twin) errors.push(`${slug}: routes ${twin} and ${intent} return the same documents, so neither answers its own question`);
    else routeSignatures.set(signature, intent);
  }
  const environments = hubEnvironments();
  const production = productionEnvironment(environments);
  for (const deliverable of feature.deliverables ?? []) {
    if (!deliverable.id || !deliverable.title) errors.push(`${slug}: every deliverable needs a descriptive id and title`);
    for (const { id: environment } of environments) {
      const state = deliverable.environments?.[environment];
      if (!state) errors.push(`${slug}/${deliverable.id}: missing ${environment} environment state`);
      if (state && !state.mergeState) errors.push(`${slug}/${deliverable.id}: ${environment}.mergeState is required`);
      if (state && !state.deploymentState) errors.push(`${slug}/${deliverable.id}: ${environment}.deploymentState is required`);
      if (state && !state.qcState) errors.push(`${slug}/${deliverable.id}: ${environment}.qcState is required`);
    }
    const checklist = path.join(plansDir, slug, deliverable.prodChecklist ?? '');
    if (!existsSync(checklist)) errors.push(`${slug}/${deliverable.id}: production checklist is missing`);
    else {
      const content = readFileSync(checklist, 'utf8');
      for (const section of checklistSections) if (!content.includes(`## ${section}`)) errors.push(`${slug}: missing production checklist section: ${section}`);
      if (feature.lifecycle === 'maintenance') {
        for (const section of blankChecklistSections(content)) errors.push(`${slug}/${deliverable.id}: blank production checklist section: ${section}`);
      }
    }
    if (feature.lifecycle === 'maintenance' && !provenProdDeploymentStates.includes(deliverable.environments?.[production]?.deploymentState)) {
      errors.push(`${slug}/${deliverable.id}: maintenance requires confirmed or verified ${production.toUpperCase()} deployment`);
    }
  }
  for (const [name, file] of Object.entries(feature.artifacts ?? {})) {
    if (!existsSync(path.join(plansDir, slug, file))) errors.push(`${slug}: artifact ${name} points to missing ${file}`);
  }
  for (const file of identifierLintFiles(slug, feature)) {
    for (const identifier of unresolvableIdentifiers(readFileSync(file, 'utf8'))) {
      errors.push(`${hubRelative(file)}: ${identifier} is used in prose this document never defines; write "${identifier} — description" here or cite it parenthetically`);
    }
  }
}

const identifierInProse = /\b([ADIQ]\d+)\b(?!\s*(?:—|–|-|:))/g;
const identifierAnywhere = /[ADIQ]\d+/;

// An identifier is a trace key, not content: it is fine as a trailing citation or when the reading
// agent can resolve it inside the same document, and wrong when prose leans on it to carry meaning.
function unresolvableIdentifiers(content) {
  const defined = new Set([
    ...content.matchAll(/\b([ADIQ]\d+)\b\s*(?:—|–|-|:)/g),
    ...content.matchAll(/^[ \t]*\|[ \t]*(?:\*\*|`)?([ADIQ]\d+)(?:\*\*|`)?[ \t]*\|/gm),
  ].map((match) => match[1]));
  const prose = content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\b(?:19|20)\d{2}\s*-\s*[Qq][1-4]\b/g, ' ')
    .replace(/\b[Qq][1-4]\s*[/ ]\s*(?:19|20)\d{2}\b/g, ' ')
    .replace(/\b[ADIQ]\d+\s*[—–-]\s*[ADIQ]\d+\b/g, ' ')
    .replace(/\([^()]{0,400}\)/g, (span) => (identifierAnywhere.test(span) ? ' ' : span))
    .replace(/\[[^\][]{0,400}\]/g, (span) => (identifierAnywhere.test(span) ? ' ' : span))
    .replace(/`?\b[\w.-]+\.md\b`?[^\n]{0,16}?\b[ADIQ]\d+\b/g, ' ')
    .replace(/`[^`\n]*`/g, ' ');
  return [...new Set([...prose.matchAll(identifierInProse)].map((match) => match[1]))].filter((identifier) => !defined.has(identifier));
}

function identifierLintFiles(slug, feature) {
  const featureDir = path.join(plansDir, slug);
  if (!lintEveryDocument) {
    return [...new Set(Object.values(feature.contextRoutes ?? {}).flat())]
      .filter((file) => file.endsWith('.md'))
      .map((file) => path.join(featureDir, file))
      .filter((file) => existsSync(file));
  }
  const found = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === 'archive' || entry.name === '.sdd' || entry.name === 'draft') continue;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.md')) found.push(full);
    }
  };
  walk(featureDir);
  return found;
}

// Claude Code reads AGENTS.md natively (v2.1.277+), but only while none of these files exists in
// the working directory or above it; once one does, Claude Code reads CLAUDE.md files instead.
const CLAUDE_INSTRUCTION_FILES = ['CLAUDE.md', 'CLAUDE.local.md', '.claude/CLAUDE.md'];

// The workspace root is hub-owned, like a personal repository. A team repository's instruction
// files belong to its project, so its wiring is checked by `ownershipFindings` instead.
function instructionRoots() {
  const projectPath = path.join(hub, '_config', 'project.json');
  const workspace = path.dirname(hub);
  const roots = [{ label: 'workspace', path: workspace, ownership: undefined }];
  if (!existsSync(projectPath)) return roots;
  for (const repository of JSON.parse(readFileSync(projectPath, 'utf8')).repositories ?? []) {
    const repoRoot = path.resolve(workspace, repository.path);
    if (existsSync(repoRoot)) roots.push({ label: repository.path, path: repoRoot, ownership: repositoryOwnership(repository) });
  }
  return roots;
}

const hubOwned = (root) => root.ownership !== 'team';

const presentClaudeFiles = (root) => CLAUDE_INSTRUCTION_FILES.filter((file) => lstatSync(path.join(root.path, file), { throwIfNoEntry: false }));

// Claude Code resolves an `@path` import against the importing file's own directory and skips one
// inside a fenced code block.
function importedPaths(file) {
  const imports = [];
  let fenced = false;
  for (const line of readFileSync(file, 'utf8').split('\n').map((text) => text.trim())) {
    if (/^(```|~~~)/.test(line)) fenced = !fenced;
    const match = fenced ? null : /^@(\S+)$/.exec(line);
    if (match) imports.push(path.resolve(path.dirname(file), match[1]));
  }
  return imports;
}

// Codex reads AGENTS.override.md in place of AGENTS.md in the same directory, so once one exists it
// holds the instructions every agent there must reach.
const instructionFile = (root) => (existsSync(path.join(root.path, 'AGENTS.override.md')) ? 'AGENTS.override.md' : 'AGENTS.md');

const agentsImportLine = (root, file) => `@${path.relative(path.dirname(path.join(root.path, file)), path.join(root.path, instructionFile(root)))}`;

// A symlink to the instruction file or an import of it still delivers it exactly once.
function forwardsToInstructions(root, file) {
  const full = path.join(root.path, file);
  const instructions = path.join(root.path, instructionFile(root));
  if (lstatSync(full).isSymbolicLink()) return existsSync(full) && existsSync(instructions) && realpathSync(full) === realpathSync(instructions);
  return importedPaths(full).includes(instructions);
}

// `roots` are every instruction root; only the hub-owned ones can hold a file that hides AGENTS.md.
function claudeShadowing(roots) {
  const problems = [];
  const holders = roots.filter((root) => hubOwned(root) && presentClaudeFiles(root).length);
  for (const root of holders) {
    const instructions = instructionFile(root);
    for (const file of presentClaudeFiles(root).filter((candidate) => !forwardsToInstructions(root, candidate))) {
      problems.push(`${root.label}: ${file} makes Claude Code read it instead of ${instructions} — delete it, or make it a symlink to ${instructions} or a file whose first line is ${agentsImportLine(root, file)}`);
    }
  }
  for (const root of roots.filter((candidate) => !presentClaudeFiles(candidate).length)) {
    const ancestor = holders.find((holder) => root.path.startsWith(`${holder.path}${path.sep}`));
    if (ancestor) problems.push(`${root.label}: ${ancestor.label} holds ${presentClaudeFiles(ancestor).join(', ')}, so Claude Code reads only CLAUDE.md files here and skips this AGENTS.md — remove the ancestor file`);
  }
  return problems;
}

// Antigravity ignores AGENTS.override.md and rejects workspace symlinks whose resolved path escapes
// the repository root, so any root with AGENTS.override.md needs a matching in-repo GEMINI.md copy.
function antigravityOverrides(roots) {
  const problems = [];
  for (const root of roots.filter(hubOwned)) {
    const overridePath = path.join(root.path, 'AGENTS.override.md');
    if (!existsSync(overridePath)) continue;
    const geminiPath = path.join(root.path, 'GEMINI.md');
    const stat = lstatSync(geminiPath, { throwIfNoEntry: false });
    if (!stat) {
      problems.push(`${root.label}: AGENTS.override.md is ignored by Antigravity — copy it to GEMINI.md (a symlink outside the repository is ignored by Antigravity)`);
      continue;
    }
    if (stat.isSymbolicLink()) {
      const rootReal = realpathSync(root.path);
      const targetReal = existsSync(geminiPath) ? realpathSync(geminiPath) : '';
      if (!targetReal || (targetReal !== rootReal && !targetReal.startsWith(`${rootReal}${path.sep}`))) {
        problems.push(`${root.label}: GEMINI.md is a symlink resolving outside ${root.label}, which Antigravity ignores — replace it with a real copy of AGENTS.override.md`);
        continue;
      }
    }
    if (readFileSync(geminiPath, 'utf8') !== readFileSync(overridePath, 'utf8')) {
      problems.push(`${root.label}: GEMINI.md differs from AGENTS.override.md — update GEMINI.md so Antigravity reads the same instructions`);
    }
  }
  return problems;
}

// A hub only reaches an agent through the file that agent auto-loads.
function unreachableRuntimes() {
  const configPath = path.join(hub, '_config', 'agents.json');
  if (!existsSync(configPath)) return [];
  const targets = JSON.parse(readFileSync(configPath, 'utf8')).targets ?? {};
  const roots = instructionRoots();
  const missing = roots
    .filter((root) => !existsSync(path.join(root.path, instructionFile(root))))
    .map((root) => `${root.label}: AGENTS.md is missing, so no runtime loads this hub there`);
  if (targets.claude) missing.push(...claudeShadowing(roots));
  if (targets.antigravity) missing.push(...antigravityOverrides(roots));
  return missing;
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

// A copy drifts silently when either side is edited, so it must be hashed. A symlink cannot drift,
// so hashing it only raises a false alarm once the skill is edited; its real failure is a dangling
// target.
function driftedTools() {
  const manifestPath = path.join(hub, '_tools', '.checksums.json');
  if (!existsSync(manifestPath)) return [];
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    return [`_tools/.checksums.json is unreadable, so tool drift cannot be ruled out: ${error.message}`];
  }
  const drift = [];
  for (const [relative, expected] of Object.entries(manifest.tools ?? {})) {
    const file = path.join(hub, relative);
    const link = lstatSync(file, { throwIfNoEntry: false });
    if (!link) {
      drift.push(`${relative} is recorded in _tools/.checksums.json but missing from the hub`);
      continue;
    }
    if (link.isSymbolicLink()) {
      if (!existsSync(file)) drift.push(`${relative} is a symlink whose target no longer exists: ${readlinkSync(file)}`);
      continue;
    }
    // Compared at the recorded length, so a manifest written with full digests still verifies.
    if (sha256(file).slice(0, expected.length) !== expected) {
      drift.push(`${relative} no longer matches the letgo skill it was copied from; re-run scaffold.mjs or copy the tool back, then regenerate _tools/.checksums.json`);
    }
  }
  return drift;
}

// Everything the frame scaffolds or generates. A project declares its own additions in
// `_config/project.json` `topLevelExtensions`; anything else at the top level is a stray.
const frameTopLevel = ['README.md', 'context', 'plans', 'memories', 'docs', 'environments', 'releases', 'skills', 'scripts', '_config', '_tools', '_graph.json', '.git', '.gitignore', '.ignore', '.env.agents', 'draft'];

function unignoredHubEnv() {
  const envFile = path.join(hub, '.env.agents');
  if (!existsSync(envFile)) return [];
  const top = spawnSync('git', ['-C', hub, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (top.status !== 0) return [];
  const repoRoot = top.stdout.trim();
  const check = spawnSync('git', ['-C', repoRoot, 'check-ignore', '-q', envFile], { encoding: 'utf8' });
  if (check.status === 0) return [];
  return [`.env.agents holds hub secrets but is not git-ignored in ${repoRoot} — add .env.agents to .gitignore`];
}

function unignoredDrafts() {
  const problem = draftIgnoreProblem(hub);
  return problem ? [problem] : [];
}

function strayTopLevelEntries() {
  const allowed = new Set([...frameTopLevel, ...(projectConfig().topLevelExtensions ?? [])]);
  return readdirSync(hub)
    .filter((name) => !allowed.has(name))
    .sort()
    .map((name) => `${name} is not part of the hub frame and _config/project.json does not declare it in topLevelExtensions — move it out of the hub or declare it`);
}

// Claude Code and Codex see a hub skill only through a per-skill link in each repository, and adding
// a skill creates none. The sync tool owns the bridge rules; its dry run exits 2 while one is pending.
function unbridgedSkills() {
  const syncTool = path.join(scriptDir, 'sync-skill-bridges.mjs');
  const canonical = path.resolve(hub, projectConfig().skillBridges?.canonical?.replace(/^\.agents\//, '') ?? 'skills');
  if (!existsSync(syncTool) || !existsSync(path.join(hub, '_config', 'project.json')) || !existsSync(canonical)) return [];
  const result = spawnSync(process.execPath, [syncTool, '--hub', hub], { encoding: 'utf8' });
  if (result.status === 0) return [];
  if (result.status !== 2) return [`skill bridges cannot be checked: ${(result.stderr || result.stdout || String(result.error)).trim()}`];
  const pendingStates = { plan: 'missing', repair: 'dangling', update: 'out of date', prune: 'stale (removed from canonical skills)' };
  return result.stdout.split('\n')
    .map((line) => line.match(/^\[(plan|repair|update|prune)\] (.+)$/))
    .filter(Boolean)
    .map(([, state, bridge]) => `${bridge}: skill link ${pendingStates[state]}, so that runtime cannot see the skill — run sync-skill-bridges.mjs --write`);
}

function doctor() {
  for (const nudge of legacyNudges(projectConfig())) console.warn(`warning: ${nudge}`);
  const wiring = ownershipFindings(hub);
  for (const warning of wiring.warnings) console.warn(`warning: ${warning}`);
  const errors = [...malformedEnvironmentDeclaration(), ...ownershipProblems(projectConfig()), ...rawFileExemptions(hub).problems, ...wiring.errors, ...unreachableRuntimes(), ...driftedTools(), ...strayTopLevelEntries(), ...unignoredHubEnv(), ...unignoredDrafts(), ...unbridgedSkills()];
  const slugs = featureSlugs();
  // A freshly scaffolded hub has no features yet. That is a valid hub, not a failure — failing here
  // would make the first command the scaffold tells a new user to run look like a broken install.
  if (slugs.length === 0 && errors.length === 0) {
    console.log('Hub doctor passed: no features yet. Add one at plans/<feature>/feature.yml — see plans/_templates/.');
    return;
  }
  for (const slug of slugs) validateFeature(slug, errors);
  if (errors.length) {
    for (const error of [...new Set(errors)]) console.error(`- ${error}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Hub doctor passed: ${slugs.length} feature(s)`);
}

const requiredFeatureDocuments = ['index.md', 'current-context.md', 'requirement.md'];
// Configuration and documents spell hub-relative paths with `/` on every platform.
const hubRelative = (file) => path.relative(hub, file).split(path.sep).join('/');
// CONTRACT: `[ENV[/ENV] [date [infra|history]][, note]]`, ENV a declared environment id in upper case.
// The optional class decides how the label ages, and a trailing note is tolerated so that annotating
// a label never hides it from the check.
function environmentLabelPattern() {
  const names = hubEnvironments().map(({ id }) => id.toUpperCase()).join('|');
  return new RegExp(`\\[((?:${names})(?:\\/(?:${names}))*)(?:\\s+(\\d{4}-\\d{2}-\\d{2})(?:\\s+(infra|history))?)?(?:,[^\\]]*)?\\]`, 'g');
}
const bareRepoLabel = /\[REPO\]/g;
const daysSince = (isoDate) => Math.floor((Date.now() - Date.parse(`${isoDate}T00:00:00Z`)) / 86_400_000);

function projectConfig() {
  const configPath = path.join(hub, '_config', 'project.json');
  if (!existsSync(configPath)) return {};
  try {
    return JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    return {};
  }
}

function evidencePolicy() {
  const defaults = {
    measurementDays: 30,
    infrastructureDays: 90,
    documentDays: 180,
    infrastructureDocuments: ['environments/infrastructure.md'],
  };
  return { ...defaults, ...(projectConfig().evidenceFreshness ?? {}) };
}

// A registry entry naming an adapter nobody declared cannot be fetched, and the failure only shows
// up the day someone tries to re-read that document.
function undeclaredAdapterFindings() {
  const registry = path.join(hub, 'docs', 'registry.yml');
  if (!existsSync(registry)) return [];
  const declared = new Set((projectConfig().documentAdapters ?? []).map((adapter) => adapter.id));
  const used = new Set([...readFileSync(registry, 'utf8').matchAll(/^\s*adapter:\s*(\S+)/gm)].map((match) => match[1]));
  return [...used]
    .filter((adapter) => !declared.has(adapter))
    .map((adapter) => ({ severity: 'metadata', message: `docs/registry.yml uses adapter "${adapter}", which _config/project.json does not declare in documentAdapters` }));
}

function markdownFiles(root) {
  const found = [];
  const visited = new Set();
  const walk = (directory) => {
    const real = realpathSync(directory);
    if (visited.has(real)) return;
    visited.add(real);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      const target = statSync(full, { throwIfNoEntry: false });
      if (!target) continue;
      if (target.isDirectory()) {
        // `draft/` is raw agent output, never hub context, so no consumer of this walk sees it.
        if (entry.name !== 'draft' && !isVendoredRepository(full)) walk(full);
      } else if (entry.name.endsWith('.md')) found.push(full);
    }
  };
  if (existsSync(root)) walk(root);
  return found;
}

// A directory holding its own `.git` is a vendored repository with its own history, not hub context.
function isVendoredRepository(directory) {
  return path.basename(directory) === '.git' || existsSync(path.join(directory, '.git'));
}

// A routed document is read whole into an agent's context, so its size is a context cost rather
// than a storage cost. Tokens are estimated as bytes / 4, close enough for English Markdown.
const CONTEXT_BUDGETS = { documentTokens: 8_000, currentContextTokens: 2_500, routeTokens: 20_000, summaryCharacters: 300, instructionLines: 120 };
const estimatedTokens = (file) => Math.ceil(statSync(file).size / 4);

function featureBudgetFindings(slug) {
  const findings = [];
  const feature = readFeature(slug);
  const maintenance = (message) => findings.push({ severity: 'maintenance', message });
  if ((feature.summary ?? '').length > CONTEXT_BUDGETS.summaryCharacters) {
    maintenance(`plans/${slug}/feature.yml: summary is ${feature.summary.length} characters, over ${CONTEXT_BUDGETS.summaryCharacters} — state where the work stands; history belongs in current-context.md or archive/`);
  }
  const currentContext = path.join(plansDir, slug, 'current-context.md');
  if (existsSync(currentContext) && estimatedTokens(currentContext) > CONTEXT_BUDGETS.currentContextTokens) {
    maintenance(`plans/${slug}/current-context.md: ~${estimatedTokens(currentContext)} tokens, over ${CONTEXT_BUDGETS.currentContextTokens}; every route loads it — move history to archive/ and detail to its owning document`);
  }
  const oversized = new Set();
  for (const [intent, files] of Object.entries(feature.contextRoutes ?? {})) {
    const existing = files.map((file) => path.join(plansDir, slug, file)).filter((file) => existsSync(file));
    const total = existing.reduce((sum, file) => sum + estimatedTokens(file), 0);
    if (total > CONTEXT_BUDGETS.routeTokens) maintenance(`plans/${slug}: the ${intent} route loads ~${total} tokens, over ${CONTEXT_BUDGETS.routeTokens} — route only what answers the intent; the rest stays reachable through hub.mjs search`);
    for (const file of existing) if (file !== currentContext && estimatedTokens(file) > CONTEXT_BUDGETS.documentTokens) oversized.add(file);
  }
  // issues.md and qa.md are cited, never routed, so the route loop never sees them; they still grow unbounded.
  for (const name of ['issues.md', 'qa.md']) {
    const log = path.join(plansDir, slug, name);
    if (existsSync(log) && estimatedTokens(log) > CONTEXT_BUDGETS.documentTokens) oversized.add(log);
  }
  for (const file of oversized) maintenance(`${hubRelative(file)}: ~${estimatedTokens(file)} tokens, over the ${CONTEXT_BUDGETS.documentTokens} a routed document may cost — split it at H2 into topics/`);
  return findings;
}

// A decision is defined where its identifier opens a table row, a paragraph or a heading; anywhere
// else it is a citation. Identifiers are feature-scoped, so only the same decision log is compared.
const decisionDefinition = /^(?:\|\s*|#{2,4}\s+)?(D\d+)\b(?=\s*(?:\(|\||:|—|$))/;

function duplicateDecisionFindings(slug) {
  const log = path.join(plansDir, slug, 'qa.md');
  if (!existsSync(log)) return [];
  const counts = new Map();
  for (const line of readFileSync(log, 'utf8').split('\n')) {
    const id = line.match(decisionDefinition)?.[1];
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return [...counts]
    .filter(([, count]) => count > 1)
    .map(([id, count]) => ({ severity: 'ambiguity', message: `plans/${slug}/qa.md: ${id} is defined ${count} times, so every citation of it is ambiguous — renumber the later one and note its former identifier` }));
}

function instructionBudgetFindings() {
  return instructionRoots()
    .filter((root) => root.ownership !== 'team')
    .map((root) => ({ root, file: path.join(root.path, 'AGENTS.md') }))
    .filter(({ file }) => existsSync(file))
    .map(({ root, file }) => ({ root, lines: readFileSync(file, 'utf8').replace(/\n$/, '').split('\n').length }))
    .filter(({ lines }) => lines > CONTEXT_BUDGETS.instructionLines)
    .map(({ root, lines }) => ({ severity: 'maintenance', message: `${root.label}/AGENTS.md: ${lines} lines load into every session, over ${CONTEXT_BUDGETS.instructionLines} — keep it a map and move procedures into hub documents that routes and search reach` }));
}

// A /tmp file or an agent scratch directory is gone once its session ends, so a claim citing it
// has lost its evidence. Placeholders such as `/tmp/<file>` in instructions are not citations.
const ephemeralEvidence = /(?:\/private)?\/tmp\/[\w.-]+(?:\/[\w.-]+)*\.(?:json|jsonl|log|txt|md|csv|html|png|sql|xlsx)\b|\.superpowers\/[\w./-]+/g;
// A draft/ file is git-ignored and pruned after DRAFT_AGE_DAYS. `draft/<file>` in instructions has
// no word characters after the slash, so it is not a citation.
const draftCitation = /(?:^|[\s(`'"])[\w./-]*\/draft\/[\w./-]+/g;

function ephemeralEvidenceFindings() {
  const findings = [];
  for (const area of ['plans', 'context', 'environments', 'memories']) {
    for (const file of markdownFiles(path.join(hub, area))) {
      const relative = hubRelative(file);
      if (retiredDocument(relative) || relative.includes('/.sdd/') || isDraftPath(relative)) continue;
      const content = readFileSync(file, 'utf8');
      const count = content.match(ephemeralEvidence)?.length ?? 0;
      if (count) findings.push({ severity: 'metadata', message: `${relative}: ${count} citation(s) of /tmp or .superpowers evidence that no longer exists — copy the evidence into verification/, or cite a hub commit read back with hub.mjs show` });
      // compact's own `verification/raw-index.md` lists draft paths on purpose.
      const drafts = relative.endsWith('/verification/raw-index.md') ? 0 : content.match(draftCitation)?.length ?? 0;
      if (drafts) findings.push({ severity: 'metadata', message: `${relative}: ${drafts} citation(s); it cites draft/ evidence that expires after ${DRAFT_AGE_DAYS} days — promote it into evidence/ if it must outlive the draft; otherwise drop the citation when the draft is pruned` });
    }
  }
  return findings;
}

// A raw file deleted by a purge or `drafts prune` must take every citation of it along.
function deadRawCitationFindings() {
  const findings = [];
  for (const file of markdownFiles(hub)) {
    const relative = hubRelative(file);
    if (!isCitationScanned(relative)) continue;
    for (const { line, path: cited } of rawCitations(readFileSync(file, 'utf8'))) {
      const candidates = citationCandidates(hub, relative, cited);
      if (!candidates.length || citationResolves(candidates)) continue;
      findings.push({ severity: 'navigation', message: `${relative}:${line}: cites ${cited}, which no longer exists — the file was deleted: drop the citation (write "(image removed)" where a sentence or table cell would be empty), or restore the file` });
    }
  }
  return findings;
}

// A heading followed only by a deeper heading still carries content, so a section counts as empty
// only when nothing follows it before a heading at the same level or shallower.
function emptySections(content) {
  const empty = [];
  let current = null;
  let body = [];
  const closes = (depth) => current && depth <= current.depth && body.every((line) => line.trim() === '');
  for (const line of content.split('\n')) {
    const heading = line.match(/^(#{2,6})\s+(.+?)\s*$/);
    if (!heading) {
      if (current) body.push(line);
      continue;
    }
    if (closes(heading[1].length)) empty.push(current.title);
    current = { title: heading[2], depth: heading[1].length };
    body = [];
  }
  if (closes(2)) empty.push(current.title);
  return empty;
}

// A label's class overrides the document-level default: a topology row in a measurements document
// is still infrastructure shape, and a dated record of what was seen then is not a claim about now.
function evidenceLimit({ documentClassIsInfrastructure, labelClass, policy }) {
  if (labelClass === 'history') return Infinity;
  if (labelClass === 'infra' || documentClassIsInfrastructure) return policy.infrastructureDays;
  return policy.measurementDays;
}

function environmentDocumentFindings(file, policy) {
  const findings = [];
  const relative = hubRelative(file);
  const content = readFileSync(file, 'utf8');
  const documentClassIsInfrastructure = policy.infrastructureDocuments.includes(relative);
  const expired = new Map();
  let undated = 0;
  for (const [, , observed, labelClass] of content.matchAll(environmentLabelPattern())) {
    if (!observed) {
      undated += 1;
      continue;
    }
    const limit = evidenceLimit({ documentClassIsInfrastructure, labelClass, policy });
    const age = daysSince(observed);
    if (age > limit) expired.set(`${observed} ${limit}`, { observed, limit, age });
  }
  for (const { observed, limit, age } of [...expired.values()].sort((left, right) => right.age - left.age)) {
    findings.push({ severity: 'maintenance', message: `${relative}: evidence dated ${observed} is ${age} days old, past the ${limit}-day limit — re-observe it, lower the claim to [UNKNOWN], or mark it \`history\` if it only records what was seen then` });
  }
  if (undated > 0) {
    findings.push({ severity: 'metadata', message: `${relative}: ${undated} environment label(s) carry no date, so they can never expire — write [ENV YYYY-MM-DD]` });
  }
  const bareRepo = [...content.matchAll(bareRepoLabel)].length;
  if (bareRepo > 0) {
    findings.push({ severity: 'metadata', message: `${relative}: ${bareRepo} [REPO] label(s) cite no path:line, so the default they assert cannot be checked against source — write [REPO path:line]` });
  }
  return findings;
}

// The directory README is the legend that spells the label grammar out, so its literal `[REPO]`
// and `[PROD]` are examples rather than claims.
const isEvidenceDocument = (file) => path.basename(file) !== 'README.md';

function staleEvidenceFindings(policy) {
  const findings = [];
  for (const file of markdownFiles(path.join(hub, 'environments')).filter(isEvidenceDocument)) {
    findings.push(...environmentDocumentFindings(file, policy));
  }
  const registry = path.join(hub, 'docs', 'registry.yml');
  if (!existsSync(registry)) return findings;
  // YAML keys are order-independent, so an entry is collected whole before it is judged. Evaluating
  // `checkedAt` where it appears would miss a `refreshEvery` written below it and then report a
  // limit the entry never set.
  const entries = [];
  let current = null;
  for (const line of readFileSync(registry, 'utf8').split('\n')) {
    const id = line.match(/^\s*-\s*id:\s*(\S+)/);
    if (id) {
      current = { id: id[1], refreshEvery: policy.documentDays, checkedAt: null };
      entries.push(current);
      continue;
    }
    if (!current) continue;
    const configured = line.match(/^\s*refreshEvery:\s*(\d+)/);
    if (configured) current.refreshEvery = Number(configured[1]);
    const checked = line.match(/^\s*checkedAt:\s*['"]?(\d{4}-\d{2}-\d{2})/);
    if (checked) current.checkedAt = checked[1];
  }
  for (const entry of entries) {
    if (!entry.checkedAt) continue;
    const age = daysSince(entry.checkedAt);
    if (age > entry.refreshEvery) {
      findings.push({ severity: 'maintenance', message: `docs/registry.yml: ${entry.id} was last checked ${entry.checkedAt}, ${age} days ago, past its ${entry.refreshEvery}-day refresh — re-fetch before relying on it` });
    }
  }
  return findings;
}

// Archived rounds and blank templates are kept deliberately and are not default context, so a
// stale link or a missing backlink inside them is history rather than a defect.
const retiredDocument = (id) => id.includes('/archive/') || id.startsWith('plans/_');

function lint() {
  const findings = [];
  const graphPath = path.join(hub, '_graph.json');
  let graph = null;
  if (!existsSync(graphPath)) {
    findings.push({ severity: 'metadata', message: '_graph.json is missing, so link health is unknown; run graph.mjs build' });
  } else {
    try {
      graph = JSON.parse(readFileSync(graphPath, 'utf8'));
    } catch (error) {
      findings.push({ severity: 'metadata', message: `_graph.json is unreadable: ${error.message}` });
    }
  }

  if (graph) {
    for (const entry of graph.broken ?? []) {
      if (retiredDocument(entry.from)) continue;
      const severity = entry.kind?.includes('ambiguous') ? 'ambiguity' : 'navigation';
      findings.push({ severity, message: `${entry.from} -> ${entry.to} (${entry.kind})` });
    }
    const newest = markdownFiles(hub).reduce((latest, file) => Math.max(latest, statSync(file).mtimeMs), 0);
    if (Date.parse(graph.generatedAt ?? 0) < newest) {
      findings.push({ severity: 'metadata', message: '_graph.json is older than the newest document, so its link report is stale; run graph.mjs build' });
    }
    const routed = new Set();
    for (const slug of featureSlugs()) {
      const feature = readFeature(slug);
      for (const file of [...Object.values(feature.contextRoutes ?? {}).flat(), ...Object.values(feature.artifacts ?? {})]) {
        routed.add(`plans/${slug}/${file.replace(/\.md$/, '')}`);
      }
    }
    const degrees = new Map((graph.nodes ?? []).map((node) => [node.id, 0]));
    for (const edge of graph.edges ?? []) {
      degrees.set(edge.from, (degrees.get(edge.from) ?? 0) + 1);
      degrees.set(edge.to, (degrees.get(edge.to) ?? 0) + 1);
    }
    // A team overlay source is read through the generated overlay files, not through hub links.
    const overlaySources = new Set((projectConfig().repositories ?? [])
      .filter((repository) => repositoryOwnership(repository) === 'team')
      .map((repository) => path.posix.normalize(repository.overlay ?? `context/${repository.id}/overlay.md`).replace(/\.md$/, '')));
    // `verification/raw-index.md` is reached by its conventional path, which `compact` writes.
    for (const [id, degree] of degrees) {
      if (degree > 0 || routed.has(id) || overlaySources.has(id) || id.startsWith('skills/') || isDraftPath(id) || retiredDocument(id) || id.endsWith('/verification/raw-index')) continue;
      findings.push({ severity: 'maintenance', message: `${id}.md is an orphan: no route reaches it and no document links to it` });
    }
  }

  for (const slug of featureSlugs()) {
    for (const document of requiredFeatureDocuments) {
      if (!existsSync(path.join(plansDir, slug, document))) {
        findings.push({ severity: 'metadata', message: `plans/${slug}: ${document} is required by plans/_INSTRUCTION.md and missing` });
      }
    }
    const feature = readFeature(slug);
    for (const file of [...new Set(Object.values(feature.contextRoutes ?? {}).flat())]) {
      const full = path.join(plansDir, slug, file);
      if (!file.endsWith('.md') || !existsSync(full)) continue;
      for (const section of emptySections(readFileSync(full, 'utf8'))) {
        findings.push({ severity: 'maintenance', message: `plans/${slug}/${file}: section "${section}" is a heading with no content, but a route promises it answers something` });
      }
    }
  }

  const registryFile = path.join(plansDir, '_REGISTRY.md');
  if (existsSync(registryFile)) {
    for (const [, target] of readFileSync(registryFile, 'utf8').matchAll(/\]\(([^)\s]+\.md)\)/g)) {
      if (!existsSync(path.join(plansDir, target))) {
        findings.push({ severity: 'navigation', message: `plans/_REGISTRY.md links to plans/${target}, which does not exist; run registry render` });
      }
    }
  }

  findings.push(...undeclaredAdapterFindings());
  findings.push(...staleEvidenceFindings(evidencePolicy()));
  findings.push(...historyFindings(hub));
  for (const slug of featureSlugs()) findings.push(...featureBudgetFindings(slug), ...duplicateDecisionFindings(slug));
  findings.push(...instructionBudgetFindings());
  findings.push(...ephemeralEvidenceFindings());
  findings.push(...deadRawCitationFindings());
  findings.push(...storageFindings(hub, featureSlugs()));

  const order = ['navigation', 'ambiguity', 'metadata', 'maintenance'];
  const sorted = [...findings].sort((left, right) => order.indexOf(left.severity) - order.indexOf(right.severity));
  for (const finding of sorted) console.log(`${finding.severity.toUpperCase().padEnd(11)} ${finding.message}`);
  const counts = order.map((severity) => `${findings.filter((finding) => finding.severity === severity).length} ${severity}`);
  console.log(`\n${findings.length} finding(s): ${counts.join(', ')}`);
  console.log('lint reports only. It never edits a document and never commits; repair each finding as its own reviewed change.');
  if (findings.length && args.includes('--strict')) process.exitCode = 1;
}

// Directory entries are classified by the resolved target, not the entry itself, so a symlinked
// folder is walked rather than read as a file. The visited set is what keeps a link back up the
// tree from looping forever.
function fileInventory(root) {
  const files = [];
  const visited = new Set();
  function walk(directory) {
    const real = realpathSync(directory);
    if (visited.has(real)) return;
    visited.add(real);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      const target = statSync(full, { throwIfNoEntry: false });
      if (!target) continue;
      if (target.isDirectory()) walk(full);
      else files.push({ path: path.relative(root, full), bytes: target.size, sha256: sha256(full) });
    }
  }
  walk(root);
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

function snapshotCreate() {
  const cache = path.resolve(option('--cache') ?? path.join(homedir(), '.cache', 'letgo'));
  const projectId = path.basename(path.dirname(hub));
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const snapshotRoot = path.join(cache, projectId, 'snapshots', timestamp, 'plans');
  mkdirSync(path.dirname(snapshotRoot), { recursive: true });
  // A snapshot is evidence, so it copies content. Preserving links would leave it pointing back at
  // the hub it is supposed to outlive.
  cpSync(plansDir, snapshotRoot, { recursive: true, dereference: true });
  // Earlier manifests are copied along with plans/, so they must be excluded from the inventory the
  // same way the later diff excludes them — otherwise every snapshot reports its predecessors as
  // deleted files that nobody deleted.
  const files = fileInventory(snapshotRoot).filter((entry) => !entry.path.startsWith(`_snapshots${path.sep}`) && !entry.path.startsWith('_snapshots/'));
  const manifest = { schemaVersion: 1, projectId, createdAt: new Date().toISOString(), snapshotRoot, files };
  const manifestDir = path.join(plansDir, '_snapshots');
  mkdirSync(manifestDir, { recursive: true });
  const manifestPath = path.join(manifestDir, `${timestamp}.json`);
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(manifestPath);
}

function snapshotDiff() {
  const manifestPath = option('--manifest');
  if (!manifestPath) throw new Error('snapshot diff requires --manifest <path>');
  const manifest = JSON.parse(readFileSync(path.resolve(manifestPath), 'utf8'));
  const before = new Map(manifest.files.map((entry) => [entry.path, entry.sha256]));
  const after = new Map(fileInventory(plansDir).filter((entry) => !entry.path.startsWith('_snapshots/')).map((entry) => [entry.path, entry.sha256]));
  console.log(JSON.stringify({
    added: [...after.keys()].filter((file) => !before.has(file)),
    removed: [...before.keys()].filter((file) => !after.has(file)),
    changed: [...after.keys()].filter((file) => before.has(file) && before.get(file) !== after.get(file)),
  }, null, 2));
}

function registryContent() {
  const environments = hubEnvironments();
  const rows = featureSlugs().map((slug) => {
    const feature = readFeature(slug);
    const summary = feature.summary.replace(/\|/g, '\\|').slice(0, 180);
    const readiness = environments.map(({ id: environment }) => {
      const states = (feature.deliverables ?? []).map((item) => item.environments?.[environment]?.deploymentState ?? 'unknown');
      if (!states.length || states.includes('unknown')) return 'unknown';
      if (states.every((state) => ['verified', 'confirmed', 'not-required'].includes(state))) return 'ready';
      return 'pending';
    });
    const entry = [feature.contextRoutes?.resume?.[0], 'index.md', 'feature.yml']
      .find((candidate) => candidate && existsSync(path.join(plansDir, slug, candidate)));
    return `| [${slug}](${slug}/${entry}) | ${feature.lifecycle} | ${readiness.join(' | ')} | ${summary} |`;
  });
  const header = ['Plan', 'Lifecycle', ...environments.map(({ id }) => id.toUpperCase()), 'Summary'];
  return `# Plans registry\n\nGenerated from each feature's \`feature.yml\`. Do not maintain delivery details here.\n\n| ${header.join(' | ')} |\n|${header.map(() => '---').join('|')}|\n${rows.join('\n')}\n`;
}

function registry(action) {
  const target = path.join(plansDir, '_REGISTRY.md');
  const expected = registryContent();
  if (action === 'render') {
    writeFileSync(target, expected);
    console.log(target);
  } else if (action === 'check') {
    if (!existsSync(target) || readFileSync(target, 'utf8') !== expected) fail('plans/_REGISTRY.md is stale; run registry render');
    else console.log('Plans registry is current.');
  } else throw new Error('registry requires render or check');
}

// All worktrees of one repository share a git common directory, which is how a checkout can be
// recognised as the same repository the manifest names without matching paths.
function gitCommonDirectory(directory) {
  const git = spawnSync('git', ['-C', directory, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' });
  return git.status === 0 ? path.resolve(directory, git.stdout.trim()) : null;
}

// The answer to "do the documents still match the code" depends on which code you are looking at.
// Standing in a worktree of that repository, the branch in front of you is the honest subject.
function workingTreeFor(repoPath) {
  const configured = gitCommonDirectory(repoPath);
  const here = gitCommonDirectory(process.cwd());
  return configured && here && configured === here ? process.cwd() : repoPath;
}

function ownership(repoId, type) {
  if (!repoId || !OWNERSHIP_TYPES.includes(type)) throw new Error('Usage: hub.mjs ownership <repo> team|personal [--overlay PATH] [--apply]');
  const actions = planOwnership(hub, repoId, type, { overlay: option('--overlay') });
  for (const action of actions) console.log(`${action.kind} ${action.path} — ${action.reason}`);
  if (!args.includes('--apply')) {
    console.log(actions.some((action) => action.kind !== 'skip') ? '\nDRY RUN: nothing changed; re-run with --apply to perform these actions.' : 'Nothing to do.');
    return;
  }
  applyOwnership(hub, repoId, actions);
  console.log(`\nAPPLIED: ${actions.filter((action) => action.kind !== 'skip').length} action(s)`);
}

function compare(slug) {
  const feature = readFeature(slug);
  const configPath = path.join(hub, '_config', 'project.json');
  const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {};
  const workspace = path.resolve(hub, '..');
  const results = [];
  for (const repository of feature.repositories ?? []) {
    const configured = (config.repositories ?? []).find((entry) => entry.id === repository.id);
    const repoPath = path.resolve(workspace, configured?.path ?? repository.path ?? repository.id);
    if (!repository.documentedRevision || repository.documentedRevision === 'unknown') {
      results.push({ repository: repository.id, state: 'unknown', reason: 'documentedRevision is unknown' });
      continue;
    }
    const workingTree = workingTreeFor(repoPath);
    const branch = spawnSync('git', ['-C', workingTree, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' });
    const git = spawnSync('git', ['-C', workingTree, 'diff', '--name-only', repository.documentedRevision, 'HEAD', '--', ...(repository.scopedPaths ?? [])], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    // The subject of the comparison is reported, so a result read later cannot be mistaken for a
    // statement about a branch it never looked at.
    const inWorkspace = path.relative(workspace, workingTree);
    const subject = {
      workingTree: inWorkspace.startsWith('..') ? workingTree : inWorkspace,
      branch: branch.status === 0 ? branch.stdout.trim() : 'unknown',
    };
    if (git.status !== 0) results.push({ repository: repository.id, state: 'unknown', reason: git.stderr.trim(), ...subject });
    else {
      const changedPaths = git.stdout.trim().split('\n').filter(Boolean);
      results.push({ repository: repository.id, state: changedPaths.length ? 'review-required' : 'current', ...subject, changedPaths });
    }
  }
  console.log(JSON.stringify(results, null, 2));
}

try {
  if (command === 'route') route(positional[1]);
  else if (command === 'status') status(positional[1]);
  else if (command === 'doctor') doctor();
  else if (command === 'snapshot' && positional[1] === 'create') snapshotCreate();
  else if (command === 'snapshot' && positional[1] === 'diff') snapshotDiff();
  else if (command === 'registry') registry(positional[1]);
  else if (command === 'compare') compare(positional[1]);
  else if (command === 'lint') lint();
  else if (command === 'checkpoint') checkpoint(hub, { message: option('--message'), automatic: args.includes('--auto') });
  else if (command === 'history') history(hub, positional[1], { limit: option('--limit'), deletedOnly: args.includes('--deleted') });
  else if (command === 'show') show(hub, positional[1], positional[2], { page: Number(option('--page') ?? 1), diff: args.includes('--diff'), out: option('--out') });
  else if (command === 'compact') compact(hub, positional[1], { apply: args.includes('--apply') });
  else if (command === 'ownership') ownership(positional[1], positional[2]);
  else if (command === 'drafts' && positional[1] === 'prune') {
    const older = option('--older-than');
    if (older !== undefined && !/^[1-9]\d*$/.test(older)) throw new Error('Usage: hub.mjs drafts prune [--older-than <days>] [--apply] — <days> is a positive whole number');
    pruneDrafts(hub, { apply: args.includes('--apply'), olderThanDays: older === undefined ? undefined : Number(older) });
  }
  else if (command === 'search' && args.includes('--eval')) {
    const fixture = option('--eval');
    await evaluate(hub, fixture && !fixture.startsWith('--') ? path.resolve(fixture) : path.join(hub, '_config', 'retrieval-eval.json'), { useQuestion: args.includes('--raw'), includeAll: args.includes('--all') });
  } else if (command === 'search') {
    await search(hub, positional.slice(1).join(' '), {
      feature: option('--feature'),
      page: Number(option('--page') ?? 1),
      perPage: Number(option('--limit') ?? 8),
      full: args.includes('--full'),
      includeAll: args.includes('--all'),
      drafts: args.includes('--drafts'),
      json: args.includes('--json'),
    });
  } else throw new Error(usage);
} catch (error) {
  fail(error.message);
}
