#!/usr/bin/env node

import { readdirSync, readFileSync, writeFileSync, existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const hubOverride = argv.indexOf('--hub') >= 0 ? argv[argv.indexOf('--hub') + 1] : undefined;

// Same markers hub.mjs uses. Without them this tool happily indexes whatever directory it was
// copied next to — including the skill's own source tree — and writes a _graph.json there.
const declaresHub = (candidate) => ['_config/project.json', 'plans', '_tools/hub.mjs']
  .some((marker) => existsSync(path.join(candidate, marker)));

function locateHubRoot() {
  if (hubOverride) return path.resolve(hubOverride);
  const installed = path.resolve(scriptDir, '..');
  if (declaresHub(installed)) return installed;
  let directory = process.cwd();
  for (;;) {
    const candidate = path.join(directory, '.agents');
    if (existsSync(candidate) && declaresHub(candidate)) return candidate;
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  console.error(`No .agents context hub resolved from ${process.cwd()}. Pass --hub <path>.`);
  process.exit(1);
}

const hubDirectory = locateHubRoot();
const HUB_ROOT = existsSync(hubDirectory) ? realpathSync(hubDirectory) : hubDirectory;
const GRAPH_FILE = path.join(HUB_ROOT, '_graph.json');

// Skills mirror sources of truth outside this repo; index them but never mutate.
const READ_ONLY_PREFIXES = ['skills/'];
const MUTABLE_EXTENSIONS = ['.md'];

// A symlinked document is indexed in place but written through to its target, which may be a file
// this hub does not own. Editing only what really lives inside the hub keeps a bridge one-way.
function leavesHub(id) {
  const file = path.join(HUB_ROOT, fromNodeId(id));
  if (!existsSync(file)) return true;
  const real = realpathSync(file);
  return real !== HUB_ROOT && !real.startsWith(HUB_ROOT + path.sep);
}

const args = argv;
const command = args.filter((entry, index) => !entry.startsWith('--') && (index === 0 || args[index - 1] !== '--hub'))[0];
const flag = (name) => args.includes(name);
const optionValue = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

// Entries are classified by their resolved target so a symlinked folder is walked and a dangling
// link is skipped instead of crashing the build; `seen` stops a link pointing back up the tree
// from recursing forever.
function walkMarkdownFiles(dir, base = dir, acc = [], seen = new Set()) {
  const real = realpathSync(dir);
  if (seen.has(real)) return acc;
  seen.add(real);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const target = statSync(full, { throwIfNoEntry: false });
    if (!target) continue;
    if (target.isDirectory()) {
      // A vendored repository (its own `.git`), run scratch (`.sdd/`) and raw agent output
      // (`draft/`) are not hub context.
      if (!['.git', '.sdd', 'draft'].includes(entry.name) && !existsSync(path.join(full, '.git'))) walkMarkdownFiles(full, base, acc, seen);
    } else if (MUTABLE_EXTENSIONS.includes(path.extname(entry.name))) {
      // Node ids are POSIX throughout, because every link in a document is written with `/`.
      // Keeping the platform separator here would make no link resolve on Windows.
      acc.push(path.relative(base, full).split(path.sep).join('/'));
    }
  }
  return acc;
}

const toNodeId = (relativePath) => relativePath.replace(/\.md$/, '');
const fromNodeId = (id) => `${id}.md`;

function normalizeNodeId(candidate, fromDirId) {
  let cleaned = candidate.trim().replace(/^\.?\//, '');
  if (!cleaned) return null;
  cleaned = cleaned.replace(/\.md$/, '');

  const attempts = [];
  if (/^(\.\.\/|\.\/)/.test(candidate) || cleaned.includes('/')) {
    attempts.push(path.posix.normalize(path.posix.join(fromDirId, cleaned)));
    attempts.push(cleaned);
  } else {
    // Bare filename or slug resolution order: same directory first, then memories, then a feature
    // slug naming that feature's index, then a unique basename anywhere.
    attempts.push(path.posix.join(fromDirId, cleaned));
    attempts.push(`memories/${cleaned}`);
    attempts.push(`plans/${cleaned}/index`);
    attempts.push(`skills/${cleaned}/SKILL`);
  }

  for (const attempt of attempts) {
    if (!attempt.startsWith('..') && existsSync(path.join(HUB_ROOT, fromNodeId(attempt)))) return attempt;
  }

  // Folder-style reference (`../other-feature/`) points at that feature's index.
  const folderCandidate = String(attempts[0] ?? cleaned).replace(/\/+$/, '');
  if (folderCandidate.startsWith('..')) return null;
  if (existsSync(path.join(HUB_ROOT, folderCandidate)) && existsSync(path.join(HUB_ROOT, fromNodeId(`${folderCandidate}/index`)))) {
    return `${folderCandidate}/index`;
  }

  if (!cleaned.includes('/')) {
    const matches = allNodeIds().filter((id) => id.endsWith(`/${cleaned}`));
    if (matches.length === 1) return matches[0];
  }
  return null;
}

let nodeIdCache = null;
function allNodeIds() {
  if (!nodeIdCache) {
    nodeIdCache = walkMarkdownFiles(HUB_ROOT).map(toNodeId);
  }
  return nodeIdCache;
}

function splitFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return { frontmatter: null, body: text };
  return { frontmatter: match[1], body: text.slice(match[0].length) };
}

function parseRelatesTo(frontmatter) {
  if (!frontmatter) return [];
  const inline = /^\s*relates-to:\s*\[([^\]]*)\]/m.exec(frontmatter);
  if (inline) {
    return inline[1].split(',').map((item) => item.trim()).filter(Boolean);
  }
  const block = /^\s*relates-to:\s*$\n((?:[ \t]+-[ \t]*[^\n]+\n?)+)/m.exec(frontmatter);
  if (block) {
    return block[1]
      .split('\n')
      .map((line) => line.replace(/^\s*-\s*/, '').trim())
      .filter(Boolean);
  }
  return [];
}

// `navigational` separates a link the reader is meant to follow from a bare mention of a filename.
// Only the former is worth reporting as broken: a prose sentence naming `report.md` as a concept is
// not a promise that the file exists, while `[[report]]` is.
function extractLinkCandidates(text) {
  // Code shows link syntax rather than using it: `[[slug]]` in a convention document and a JS
  // array literal both parse as wikilinks, and neither promises a document exists.
  const prose = text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
  const candidates = [];
  for (const match of prose.matchAll(/\[\[([^\]\n]+?)\]\]/g)) {
    candidates.push({ raw: match[1].split(/[|#]/)[0], kind: 'wikilink', navigational: true });
  }
  for (const match of prose.matchAll(/\]\(([^)\s]+?\.md)(?:#[^)]*)?\)/g)) {
    candidates.push({ raw: match[1], kind: 'path', navigational: true });
  }
  for (const match of text.matchAll(/`([^`\n]+?\.md)`/g)) {
    candidates.push({ raw: match[1], kind: 'path', navigational: false });
  }
  for (const match of text.matchAll(/`((?:\.\.?\/)?[A-Za-z0-9][\w.-]*\/)`/g)) {
    candidates.push({ raw: match[1], kind: 'path', navigational: false });
  }
  return candidates;
}

// A document may legitimately point at a file the hub does not contain, such as the workspace
// AGENTS.md. That link is outside the graph, not broken.
function resolvesOutsideHub(nodeId, raw) {
  if (!raw.includes('/')) return false;
  const target = path.resolve(HUB_ROOT, path.posix.dirname(nodeId), raw);
  return !target.startsWith(HUB_ROOT + path.sep) && existsSync(target);
}

// Matching several documents is a different defect from matching none: the link is written
// correctly and the hub is ambiguous, so the repair is a longer path, not a corrected target.
function unresolvedKind(raw, base) {
  const cleaned = raw.trim().replace(/^\.?\//, '').replace(/\.md$/, '').replace(/\/+$/, '');
  if (!cleaned || cleaned.includes('/')) return base;
  const matches = allNodeIds().filter((id) => id === cleaned || id.endsWith(`/${cleaned}`));
  return matches.length > 1 ? `${base} (ambiguous: ${matches.length} candidates)` : base;
}

function resolveLinks(nodeId, body) {
  const edges = new Map();
  const broken = [];
  for (const candidate of extractLinkCandidates(body)) {
    const target = normalizeNodeId(candidate.raw, path.posix.dirname(nodeId));
    if (!target) {
      if (candidate.navigational && !resolvesOutsideHub(nodeId, candidate.raw)) {
        broken.push({ from: nodeId, to: candidate.raw, kind: unresolvedKind(candidate.raw, `inline ${candidate.kind}`) });
      }
      continue;
    }
    if (target === nodeId) continue;
    edges.set(target, { to: target, kind: candidate.kind });
  }
  return { edges: [...edges.values()], broken };
}

const extractEdges = (nodeId, body) => resolveLinks(nodeId, body).edges;

// A project names its own feature documents. Hard-coding one project's vocabulary here would push
// that vocabulary into every hub the frame builds, so the list is configuration with an empty
// default: an unlisted feature document is simply a `plan-doc`.
let featureDocumentTypesCache = null;
function featureDocumentTypes() {
  if (featureDocumentTypesCache) return featureDocumentTypesCache;
  const configPath = path.join(HUB_ROOT, '_config', 'project.json');
  let configured = [];
  if (existsSync(configPath)) {
    try {
      configured = JSON.parse(readFileSync(configPath, 'utf8')).documentTypes?.featureDocuments ?? [];
    } catch {
      configured = [];
    }
  }
  featureDocumentTypesCache = configured.filter((name) => /^[a-z0-9-]+$/.test(name));
  return featureDocumentTypesCache;
}

function nodeType(id) {
  if (id.startsWith('memories/')) return 'memory';
  if (id === 'plans/_INSTRUCTION') return 'meta';
  if (id === 'memories/README') return 'memory-index';
  if (/^plans\/[^/]+\/index$/.test(id)) return 'feature-index';
  const featureDocument = id.match(/^plans\/[^/]+\/([a-z0-9-]+)$/);
  if (featureDocument && featureDocumentTypes().includes(featureDocument[1])) return featureDocument[1];
  if (/^plans\/[^/]+\/topics\//.test(id)) return 'topic';
  if (/^plans\/[^/]+\/work\/[^/]+\/plan$/.test(id)) return 'plan';
  if (/^plans\/[^/]+\/work\/[^/]+\/index$/.test(id)) return 'work-index';
  if (/^plans\/.+\/verification\//.test(id)) return 'verification';
  if (id.startsWith('plans/')) return 'plan-doc';
  if (id.startsWith('docs/')) return 'doc';
  if (id.startsWith('environments/')) return 'ops';
  if (id.startsWith('context/')) return 'context';
  if (id.startsWith('skills/')) return 'skill';
  return 'doc';
}

function buildGraph() {
  const nodes = [];
  const edges = [];
  const broken = [];

  for (const id of allNodeIds()) {
    nodes.push({ id, type: nodeType(id) });

    const { frontmatter, body } = splitFrontmatter(readFileSync(path.join(HUB_ROOT, fromNodeId(id)), 'utf8'));
    for (const declared of parseRelatesTo(frontmatter)) {
      const target = normalizeNodeId(declared, path.posix.dirname(id));
      if (!target) {
        broken.push({ from: id, to: declared, kind: unresolvedKind(declared, 'declared') });
        continue;
      }
      if (target !== id) edges.push({ from: id, to: target, kind: 'declared' });
    }
    const inline = resolveLinks(id, body);
    for (const edge of inline.edges) edges.push({ from: id, to: edge.to, kind: edge.kind });
    broken.push(...inline.broken);
  }

  const deduped = dedupeEdges(edges);
  return { generatedAt: new Date().toISOString(), nodes, edges: deduped, broken };
}

function dedupeEdges(edges) {
  const byPair = new Map();
  for (const edge of edges) {
    const key = `${edge.from}->${edge.to}`;
    const existing = byPair.get(key);
    if (!existing || (existing.kind !== 'declared' && edge.kind === 'declared')) {
      byPair.set(key, edge);
    }
  }
  return [...byPair.values()];
}

// Retired documents may point at things that are gone; lint skips them, so the count printed here
// separates them too, or build would report a broken hub that lint then calls clean.
const retiredSource = (entry) => entry.from.includes('/archive/') || entry.from.startsWith('plans/_');

function cmdBuild() {
  const graph = buildGraph();
  writeFileSync(GRAPH_FILE, JSON.stringify(graph, null, 2) + '\n');
  const retired = graph.broken.filter(retiredSource).length;
  const live = graph.broken.length - retired;
  const retiredNote = retired > 0 ? ` (+${retired} from archive/ or plans/_*, ignored by lint)` : '';
  console.log(`nodes=${graph.nodes.length} edges=${graph.edges.length} broken=${live}${retiredNote}`);
  console.log(`written: ${path.relative(process.cwd(), GRAPH_FILE)}`);
}

function loadGraph() {
  if (!existsSync(GRAPH_FILE)) {
    console.error('No _graph.json yet. Run: node graph.mjs build');
    process.exit(1);
  }
  return JSON.parse(readFileSync(GRAPH_FILE, 'utf8'));
}

function cmdNeighbors(rootId, depth = 1) {
  const graph = loadGraph();
  const ids = new Set(graph.nodes.map((node) => node.id));

  const adjacency = new Map();
  const addLink = (from, link) => {
    if (!adjacency.has(from)) adjacency.set(from, []);
    adjacency.get(from).push(link);
  };
  for (const edge of graph.edges) {
    // Traversal is undirected like an Obsidian graph; the kind label keeps provenance.
    addLink(edge.from, { to: edge.to, kind: edge.kind });
    addLink(edge.to, { to: edge.from, kind: `${edge.kind} (backlink)` });
  }

  const descriptions = new Map(
    graph.nodes.map((node) => [
      node.id,
      { type: node.type, description: nodeDescription(node.id) },
    ]),
  );

  if (!ids.has(rootId)) {
    console.error(`Unknown node: ${rootId}`);
    process.exit(1);
  }

  const visited = new Map([[rootId, 0]]);
  let frontier = [rootId];
  for (let level = 1; level <= depth; level += 1) {
    const next = [];
    for (const current of frontier) {
      for (const link of adjacency.get(current) ?? []) {
        if (visited.has(link.to)) continue;
        visited.set(link.to, level);
        next.push(link.to);
        console.log(`${'  '.repeat(level)}[${level}] ${link.kind}: ${link.to} (${descriptions.get(link.to).type})`);
        if (descriptions.get(link.to).description) {
          console.log(`${'  '.repeat(level)}    ${descriptions.get(link.to).description}`);
        }
      }
    }
    frontier = next;
  }
  console.log(`reachable within depth ${depth}: ${visited.size - 1}`);
}

function nodeDescription(id) {
  const filePath = path.join(HUB_ROOT, fromNodeId(id));
  const { frontmatter } = splitFrontmatter(readFileSync(filePath, 'utf8'));
  if (!frontmatter) return '';
  const description = /^description:\s*(.+)$/m.exec(frontmatter);
  return description ? description[1].slice(0, 140) : '';
}

function degreeMap(graph) {
  const degrees = new Map(graph.nodes.map((node) => [node.id, 0]));
  for (const edge of graph.edges) {
    degrees.set(edge.from, degrees.get(edge.from) + 1);
    degrees.set(edge.to, degrees.get(edge.to) + 1);
  }
  return degrees;
}

function cmdOrphans() {
  const graph = loadGraph();
  const degrees = degreeMap(graph);
  const routed = routedDocumentIds();
  for (const [id, degree] of degrees) {
    if (degree > 0) continue;
    const type = nodeType(id);
    if (type === 'skill' || routed.has(id)) continue;
    console.log(`${id} (${type})`);
  }
}

function routedDocumentIds() {
  const plansDir = path.join(HUB_ROOT, 'plans');
  const ids = new Set();
  if (!existsSync(plansDir)) return ids;
  for (const entry of readdirSync(plansDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifest = path.join(plansDir, entry.name, 'feature.yml');
    if (!existsSync(manifest)) continue;
    const feature = JSON.parse(readFileSync(manifest, 'utf8'));
    const declared = [...Object.values(feature.contextRoutes ?? {}).flat(), ...Object.values(feature.artifacts ?? {})];
    for (const file of declared) ids.add(`plans/${entry.name}/${file.replace(/\.md$/, '')}`);
  }
  return ids;
}

function cmdBroken() {
  const graph = loadGraph();
  for (const entry of graph.broken) {
    console.log(`${entry.from} -> ${entry.to} (${entry.kind})`);
  }
}

function cmdMermaid(prefix) {
  const graph = loadGraph();
  const selected = graph.nodes.filter((node) => !prefix || node.id.startsWith(prefix)).map((node) => node.id);
  const allowed = new Set(selected);
  console.log('graph TD');
  for (const id of selected) console.log(`  ${mermaidId(id)}["${id}"]`);
  for (const edge of graph.edges) {
    if (allowed.has(edge.from) && allowed.has(edge.to)) {
      console.log(`  ${mermaidId(edge.from)} --> ${mermaidId(edge.to)}`);
    }
  }
}

const mermaidId = (id) => `n${id.replace(/[^A-Za-z0-9]/g, '_')}`;

function cmdSeed(mode) {
  const dryRun = mode !== '--apply';
  let changedFiles = 0;
  let addedTargets = 0;

  for (const id of allNodeIds()) {
    if (READ_ONLY_PREFIXES.some((prefix) => id.startsWith(prefix)) || leavesHub(id)) continue;

    const filePath = path.join(HUB_ROOT, fromNodeId(id));
    const original = readFileSync(filePath, 'utf8');
    const { frontmatter, body } = splitFrontmatter(original);

    const existing = parseRelatesTo(frontmatter);
    const discovered = extractEdges(id, body).map((edge) => edge.to);
    const additions = [...new Set(discovered)].filter((target) => !existing.includes(target));
    if (additions.length === 0) continue;

    const merged = [...existing, ...additions].sort();
    changedFiles += 1;
    addedTargets += additions.length;

    if (dryRun) {
      console.log(`${id}\n  + ${additions.sort().join(', ')}`);
      continue;
    }

    writeFileSync(filePath, renderWithRelatesTo(original, frontmatter, body, merged));
  }

  console.log(`\n${dryRun ? 'DRY RUN' : 'APPLIED'}: ${changedFiles} files, ${addedTargets} edge targets`);
}

function cmdNormalize() {
  let fixedFiles = 0;
  const dropped = [];

  for (const id of allNodeIds()) {
    if (READ_ONLY_PREFIXES.some((prefix) => id.startsWith(prefix)) || leavesHub(id)) continue;

    const filePath = path.join(HUB_ROOT, fromNodeId(id));
    const current = readFileSync(filePath, 'utf8');
    const parts = splitFrontmatter(current);
    const entries = parseRelatesTo(parts.frontmatter);
    if (entries.length === 0) continue;

    const canonical = [];
    for (const entry of entries) {
      const collapsed = entry.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
      let target = existsSync(path.join(HUB_ROOT, fromNodeId(collapsed)))
        ? collapsed
        : null;
      if (!target && existsSync(path.join(HUB_ROOT, fromNodeId(`${collapsed}/index`)))) {
        target = `${collapsed}/index`;
      }
      if (target && !canonical.includes(target)) canonical.push(target);
      if (!target) dropped.push({ from: id, to: entry });
    }

    canonical.sort();
    if (canonical.join('|') === entries.sort().join('|')) continue;
    writeFileSync(filePath, renderWithRelatesTo(current, parts.frontmatter, parts.body, canonical));
    fixedFiles += 1;
  }

  for (const { from, to } of dropped) console.log(`dropped unresolvable: ${from} -> ${to}`);
  console.log(`normalized: ${fixedFiles} files`);
}

function renderWithRelatesTo(original, frontmatter, body, merged) {
  const line = `relates-to: [${merged.join(', ')}]`;
  if (frontmatter === null) {
    return `---\n${line}\n---\n\n${original}`;
  }

  const lines = frontmatter.replace(/\n$/, '').split('\n');
  const kept = [];
  let skippingList = false;
  for (const current of lines) {
    if (/^\s*relates-to:\s*\[[^\]]*\]\s*$/.test(current)) {
      skippingList = false;
      continue;
    }
    if (/^\s*relates-to:\s*$/.test(current)) {
      skippingList = true;
      continue;
    }
    if (skippingList && /^\s+-\s+/.test(current)) continue;
    skippingList = false;
    kept.push(current);
  }
  while (kept[0] === '') kept.shift();
  while (kept.length > 0 && kept[kept.length - 1] === '') kept.pop();
  const updated = kept.length > 0 ? `${kept.join('\n')}\n${line}` : line;
  return `---\n${updated}\n---\n${body}`;
}

// `import.meta.url` is already the resolved path, so the invoked path must be resolved too.
// Comparing them unresolved makes every symlinked invocation — a repository's `.agents`, a
// symlinked tool, any /tmp path on macOS — fall through and exit 0 having done nothing.
const invokedPath = process.argv[1] ? realpathSync(path.resolve(process.argv[1])) : null;
const invokedDirectly = invokedPath === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  switch (command) {
    case 'build':
      cmdBuild();
      break;
    case 'neighbors':
      cmdNeighbors(args[1], Number(optionValue('--depth') ?? 1));
      break;
    case 'orphans':
      cmdOrphans();
      break;
    case 'broken':
      cmdBroken();
      break;
    case 'mermaid':
      cmdMermaid(optionValue('--feature') ?? args[1]);
      break;
    case 'seed':
      cmdSeed(flag('--apply') ? '--apply' : '--dry');
      break;
    case 'normalize':
      cmdNormalize();
      break;
    default:
      console.log('usage: graph.mjs <build|seed [--apply]|normalize|neighbors <id> [--depth N]|orphans|broken|mermaid [prefix]>');
  }
}

export { dedupeEdges, extractEdges, renderWithRelatesTo, resolveLinks, splitFrontmatter };
