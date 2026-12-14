// BM25 search over the hub's Markdown, rebuilt in memory on every call so it can never be stale:
// rank whole documents first, then show the best sections of each.

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

const MINIMUM_NODE = [22, 13];
// Harnesses replace long shell output with a truncated preview, so a response stays under this.
const OUTPUT_BUDGET_BYTES = 20_000;
const DEFAULT_FILES_PER_PAGE = 8;
const TOP_SECTION_CHARS = 2_400;
const FULL_SECTION_CHARS = 8_000;
const SNIPPET_TOKENS = 24;
const SECTIONS_PER_FILE = 2;
// Measured on the hub's own benchmark: path words help a little, body carries the ranking.
const DOCUMENT_WEIGHTS = { pathwords: 0.5, title: 2, body: 1, aliases: 0.5 };
const SECTION_WEIGHTS = { headings: 3, body: 1, aliases: 0.5 };

const SKIPPED_DIRECTORIES = new Set(['.git', 'node_modules', '_tools', '.sdd', 'draft', '__pycache__', '_snapshots', '_templates']);
const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'did', 'do', 'does', 'for', 'from', 'how', 'in', 'is', 'it', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'was', 'what', 'when', 'which', 'why', 'with',
  // Vietnamese function words, folded: rare in an English hub, so BM25 would weigh them heavily.
  'bi', 'cac', 'cho', 'co', 'cua', 'da', 'dang', 'de', 'duoc', 'gi', 'hay', 'hoac', 'khi', 'khong', 'la', 'lam', 'ma', 'mot', 'nao', 'nay', 'neu', 'nhu', 'nhung', 'o', 'se', 'sao', 'thi', 'va', 'van', 'voi',
]);

const DOCUMENT_TYPES = [
  [/\/archive\//, 'archive'],
  [/\/verification\//, 'verification'],
  [/\/work\//, 'work log'],
  [/\/topics\//, 'topic'],
  [/\/requirement\.md$/, 'requirement'],
  [/\/flow\.md$/, 'business flow'],
  [/\/qa\.md$/, 'decisions'],
  [/\/issues\.md$/, 'issues'],
  [/\/current-context\.md$/, 'current context'],
  [/\/implementation-map\.md$/, 'implementation map'],
  [/\/db-mapping\.md$/, 'db mapping'],
  [/\/prod-checklist\.md$/, 'prod checklist'],
  [/\/runtime-flow\.md$/, 'runtime flow'],
  [/^memories\//, 'memory'],
  [/^environments\//, 'environment'],
  [/^releases\//, 'release'],
  [/^skills\//, 'skill'],
  [/^context\//, 'context'],
  [/^docs\/registry\.yml/, 'BA document registry'],
];

const DAY_MS = 86_400_000;
const draftSegments = (relative) => relative.split('/');
// Only `search --drafts` indexes a draft/ folder, so any path with a `draft` segment is one.
const isDraft = (relative) => draftSegments(relative).includes('draft');
// The folder right under draft/ is the request; a file directly under draft/ has none.
const draftRequest = (relative) => {
  const segments = draftSegments(relative);
  const at = segments.indexOf('draft');
  return at + 2 < segments.length ? segments[at + 1] : null;
};
function newestModified(directory) {
  let newest = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestModified(full));
    else if (entry.isFile()) newest = Math.max(newest, statSync(full).mtimeMs);
  }
  return newest;
}

// Same rule as `drafts prune`: a request is as old as its newest file.
function draftAgeDays(hub, entry) {
  const request = draftRequest(entry.relative);
  const segments = draftSegments(entry.relative);
  const newest = request ? newestModified(path.join(hub, ...segments.slice(0, segments.indexOf('draft') + 2))) : entry.modified.getTime();
  return Math.floor((Date.now() - (newest || entry.modified.getTime())) / DAY_MS);
}

const documentType = (relative) => (isDraft(relative) ? 'draft' : DOCUMENT_TYPES.find(([pattern]) => pattern.test(relative))?.[1] ?? 'document');

// U+0111 (d with stroke) has no Unicode decomposition, so NFD diacritic removal never folds it to d.
export const normalizeText = (text) => text.normalize('NFC').replace(/đ/g, 'd').replace(/Đ/g, 'D');
const fold = (text) => normalizeText(text).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// unicode61 keeps `getDossierDetail` as one token, so its words are indexed again in an alias
// column; snake_case and kebab-case are already split by the tokenizer.
export function camelCaseAliases(text) {
  const aliases = [];
  for (const [identifier] of text.matchAll(/\b[a-z]+(?:[A-Z][a-z0-9]*)+\b|\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+\b/g)) {
    aliases.push(identifier.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase());
  }
  return aliases.join(' ');
}

function nodeSupportsSqlite() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  return major > MINIMUM_NODE[0] || (major === MINIMUM_NODE[0] && minor >= MINIMUM_NODE[1]);
}

async function loadDatabase() {
  const emitWarning = process.emitWarning;
  // node:sqlite announces itself as experimental on Node 22; that line would reach the agent's context.
  process.emitWarning = (warning, ...rest) => (String(warning).includes('SQLite') ? undefined : emitWarning.call(process, warning, ...rest));
  try {
    return (await import('node:sqlite')).DatabaseSync;
  } finally {
    process.emitWarning = emitWarning;
  }
}

// `drafts` flips the walk: only Markdown inside a draft/ folder is returned, and nothing else is.
function markdownDocuments(hub, { includeAll, feature, drafts = false }) {
  const root = feature ? path.join(hub, 'plans', feature) : hub;
  if (!existsSync(root)) throw new Error(`No such feature: plans/${feature}`);
  const found = [];
  const visited = new Set();
  const walk = (directory, inDraft) => {
    const real = realpathSync(directory);
    if (visited.has(real)) return;
    visited.add(real);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (SKIPPED_DIRECTORIES.has(entry.name) && !(drafts && entry.name === 'draft')) continue;
      if (!includeAll && entry.name === 'archive' && !inDraft) continue;
      const full = path.join(directory, entry.name);
      const stat = statSync(full, { throwIfNoEntry: false });
      if (!stat) continue;
      const relative = path.relative(hub, full).split(path.sep).join('/');
      // A directory holding its own `.git` is a vendored repository, not hub context.
      if (stat.isDirectory()) {
        if (!existsSync(path.join(full, '.git'))) walk(full, inDraft || entry.name === 'draft');
      }
      // Reference material bundled with a skill would outrank project documents on generic terms.
      else if (entry.name.endsWith('.md') && (drafts ? inDraft : includeAll || !relative.startsWith('skills/') || entry.name === 'SKILL.md')) {
        found.push({ relative, full, modified: stat.mtime });
      }
    }
  };
  walk(root, false);
  return found;
}

function splitSections(content) {
  const lines = content.split('\n');
  let start = 0;
  if (lines[0] === '---') {
    const close = lines.indexOf('---', 1);
    if (close > 0) start = close + 1;
  }
  const sections = [];
  const trail = [];
  let current = { headings: '', startLine: start + 1, body: [] };
  let fenced = false;
  let title = '';
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const heading = !fenced && line.match(/^(#{1,3})\s+(.+?)\s*#*\s*$/);
    if (!heading) {
      current.body.push(line);
      continue;
    }
    if (current.body.join('').trim() || current.headings) sections.push({ ...current, endLine: index });
    const depth = heading[1].length;
    if (depth === 1 && !title) title = heading[2];
    trail.length = depth - 1;
    trail[depth - 1] = heading[2];
    current = { headings: trail.filter(Boolean).join(' › '), startLine: index + 1, body: [line] };
  }
  if (current.body.join('').trim() || current.headings) sections.push({ ...current, endLine: lines.length });
  return { title, sections: sections.map((section) => ({ ...section, body: section.body.join('\n') })) };
}

function registryDocuments(hub) {
  const registry = path.join(hub, 'docs', 'registry.yml');
  if (!existsSync(registry)) return [];
  const entries = [];
  let current = null;
  readFileSync(registry, 'utf8').split('\n').forEach((line, index) => {
    const id = line.match(/^\s*-\s*id:\s*(\S+)/);
    if (id) {
      current = { id: id[1], startLine: index + 1, text: [] };
      entries.push(current);
    } else if (current && line.trim()) current.text.push(line.trim());
    if (current) current.endLine = index + 1;
  });
  const modified = statSync(registry).mtime;
  return entries.map((entry) => ({
    relative: 'docs/registry.yml',
    modified,
    title: `BA document ${entry.id}`,
    sections: [{ headings: `BA document ${entry.id}`, startLine: entry.startLine, endLine: entry.endLine, body: entry.text.join('\n') }],
  }));
}

function featureLifecycles(hub) {
  const lifecycles = new Map();
  const plans = path.join(hub, 'plans');
  if (!existsSync(plans)) return lifecycles;
  for (const entry of readdirSync(plans, { withFileTypes: true })) {
    const manifest = path.join(plans, entry.name, 'feature.yml');
    if (!entry.isDirectory() || !existsSync(manifest)) continue;
    try {
      lifecycles.set(entry.name, JSON.parse(readFileSync(manifest, 'utf8')).lifecycle ?? 'unknown');
    } catch {
      lifecycles.set(entry.name, 'unreadable manifest');
    }
  }
  return lifecycles;
}

export async function buildIndex(hub, { includeAll = false, feature, drafts = false } = {}) {
  const DatabaseSync = await loadDatabase();
  const database = new DatabaseSync(':memory:');
  database.exec("CREATE VIRTUAL TABLE documents USING fts5(pathwords, title, body, aliases, relative UNINDEXED, tokenize = 'porter unicode61 remove_diacritics 2')");
  database.exec("CREATE VIRTUAL TABLE sections USING fts5(headings, body, aliases, relative UNINDEXED, start_line UNINDEXED, end_line UNINDEXED, tokenize = 'porter unicode61 remove_diacritics 2')");
  const insertDocument = database.prepare('INSERT INTO documents VALUES (?, ?, ?, ?, ?)');
  const insertSection = database.prepare('INSERT INTO sections VALUES (?, ?, ?, ?, ?, ?)');
  const catalog = new Map();
  const store = (document) => {
    const key = document.sections.length === 1 && document.relative === 'docs/registry.yml' ? `${document.relative}#${document.title}` : document.relative;
    catalog.set(key, { relative: document.relative, modified: document.modified, sections: document.sections });
    const body = document.sections.map((section) => section.body).join('\n');
    insertDocument.run(normalizeText(document.relative.replace(/[/._-]+/g, ' ')), normalizeText(document.title), normalizeText(body), camelCaseAliases(body), key);
    for (const section of document.sections) {
      insertSection.run(normalizeText(section.headings), normalizeText(section.body), camelCaseAliases(section.body), key, section.startLine, section.endLine);
    }
  };
  database.exec('BEGIN');
  for (const file of markdownDocuments(hub, { includeAll, feature, drafts })) {
    const { title, sections } = splitSections(readFileSync(file.full, 'utf8'));
    store({ relative: file.relative, modified: file.modified, title, sections });
  }
  if (!feature && !drafts) for (const entry of registryDocuments(hub)) store(entry);
  database.exec('COMMIT');
  return { database, catalog, hub, lifecycles: featureLifecycles(hub) };
}

// Every term is quoted: FTS5 reads `etl-worker` as a column filter, `D44:` as a column name and a
// bare NOT as an operator. Terms are OR-ed because FTS5 joins bare words with AND.
export function buildMatchQuery(query) {
  const terms = new Set();
  for (const raw of normalizeText(query).split(/\s+/)) {
    const identifier = raw.replace(/^[^\p{L}\p{N}_]+|[^\p{L}\p{N}_]+$/gu, '');
    if (!identifier) continue;
    const words = fold(identifier).split(/[^a-z0-9]+/).filter(Boolean);
    if (/[a-z][A-Z]/.test(identifier)) terms.add(`"${camelCaseAliases(identifier)}"`);
    if (words.length > 1) terms.add(`"${words.join(' ')}"`);
    for (const word of words) if (!STOPWORDS.has(word) && (word.length > 1 || /\d/.test(word))) terms.add(`"${word}"`);
  }
  return [...terms].join(' OR ');
}

function weights(table) {
  const values = table === 'documents' ? DOCUMENT_WEIGHTS : SECTION_WEIGHTS;
  return Object.values(values).join(', ');
}

function rankDocuments(index, match, limit) {
  return index.database
    .prepare(`SELECT relative, bm25(documents, ${weights('documents')}) AS score FROM documents WHERE documents MATCH ? ORDER BY score LIMIT ?`)
    .all(match, limit);
}

function bestSections(index, match, key) {
  const rows = index.database
    .prepare(`SELECT start_line, end_line, headings, snippet(sections, 1, '**', '**', '…', ${SNIPPET_TOKENS}) AS snippet FROM sections WHERE sections MATCH ? AND relative = ? ORDER BY bm25(sections, ${weights('sections')}) LIMIT ?`)
    .all(match, key, SECTIONS_PER_FILE);
  if (rows.length) return rows;
  const first = index.catalog.get(key).sections[0];
  return first ? [{ start_line: first.startLine, end_line: first.endLine, headings: first.headings, snippet: first.body.slice(0, 200) }] : [];
}

function sectionText(index, key, startLine, maxChars) {
  const section = index.catalog.get(key).sections.find((candidate) => candidate.startLine === Number(startLine));
  if (!section) return '';
  return section.body.length > maxChars ? `${section.body.slice(0, maxChars)}\n… (section continues to line ${section.endLine}; open it with Read)` : section.body;
}

function featureTag(index, relative) {
  const feature = relative.match(/^plans\/([^/]+)\//)?.[1];
  if (!feature || !index.lifecycles.has(feature)) return '';
  return ` [${feature} · ${index.lifecycles.get(feature)}]`;
}

// Ranked results as data, so the printed view and the evaluation measure exactly the same thing.
export function searchIndex(index, query, { page = 1, perPage = DEFAULT_FILES_PER_PAGE } = {}) {
  const match = buildMatchQuery(query);
  if (!match) return { match, total: 0, hits: [] };
  const ranked = rankDocuments(index, match, 500);
  const pageHits = ranked.slice((page - 1) * perPage, page * perPage);
  const hits = pageHits.map((row, offset) => {
    const entry = index.catalog.get(row.relative);
    const draft = isDraft(entry.relative) ? { request: draftRequest(entry.relative), ageDays: draftAgeDays(index.hub, entry) } : {};
    return {
      rank: (page - 1) * perPage + offset + 1,
      key: row.relative,
      relative: entry.relative,
      type: documentType(entry.relative),
      modified: entry.modified.toISOString().slice(0, 10),
      ...draft,
      sections: bestSections(index, match, row.relative),
    };
  });
  return { match, total: ranked.length, hits };
}

export function renderResults(index, result, { query, page, full = false }) {
  if (!result.total) {
    return `No match for "${query}". The hub is written in English: retry with the words a design document would use (for example "reception" for "tiếp nhận"), an identifier, or fewer terms. For an exact literal: rg -n "<text>" .agents/`;
  }
  const lines = [`search "${query}" — files ${result.hits[0]?.rank ?? 0}–${result.hits.at(-1)?.rank ?? 0} of ${result.total} (BM25, best sections per file)`];
  for (const hit of result.hits) {
    const [best, ...others] = hit.sections;
    lines.push('', `${hit.rank}. .agents/${hit.relative}:${best.start_line}-${best.end_line}  (${hit.type === 'draft' ? `draft; ${hit.request ? `request ${hit.request}` : 'loose file'}; ${hit.ageDays} days old` : `${hit.type}; modified ${hit.modified}`})${featureTag(index, hit.relative)}`);
    lines.push(`   ${best.headings || '(top of document)'}`);
    const expanded = full || hit.rank === 1 ? sectionText(index, hit.key, best.start_line, full ? FULL_SECTION_CHARS : TOP_SECTION_CHARS) : '';
    if (expanded) lines.push(expanded.split('\n').map((line) => `   | ${line}`).join('\n'));
    else lines.push(`   ${best.snippet.replace(/\s+/g, ' ').trim()}`);
    for (const other of others) lines.push(`   also :${other.start_line}-${other.end_line} ${other.headings}`);
  }
  const shown = result.hits.at(-1)?.rank ?? 0;
  if (shown < result.total) lines.push('', `… ${result.total - shown} more file(s): add --page ${page + 1}, narrow with --feature <slug>, or add a distinctive term. --full prints whole sections.`);
  let output = '';
  for (const line of lines) {
    if (Buffer.byteLength(output) + Buffer.byteLength(line) + 1 > OUTPUT_BUDGET_BYTES) {
      output += `\n… output stopped at ${OUTPUT_BUDGET_BYTES} bytes; use --page or a narrower query.`;
      break;
    }
    output += `${output ? '\n' : ''}${line}`;
  }
  return output;
}

function requireModernNode() {
  if (nodeSupportsSqlite()) return;
  throw new Error(`hub.mjs search needs Node ${MINIMUM_NODE.join('.')} or newer (node:sqlite); this is ${process.versions.node}. Meanwhile: rg -n -i "<terms>" .agents/`);
}

export async function search(hub, query, options) {
  requireModernNode();
  if (!query) throw new Error('search requires a query: hub.mjs search "<English terms or identifiers>"');
  const index = await buildIndex(hub, options);
  const result = searchIndex(index, query, options);
  if (options.json) console.log(JSON.stringify({ query, match: result.match, total: result.total, hits: result.hits }, null, 2));
  else console.log(renderResults(index, result, { ...options, query }));
}

const percentile = (values, fraction) => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? 0;
};

// A hit is judged by content, not by file name: moving or splitting a document must not turn a
// correct answer into a miss, and every copy of a duplicated fact still answers the question.
function answersQuestion(hub, relative, expectation) {
  if (expectation.files?.some((file) => file.replace(/^\.agents\//, '') === relative)) return true;
  if (!expectation.tokens?.length || relative.startsWith('docs/registry.yml')) return false;
  const content = fold(readFileSync(path.join(hub, relative), 'utf8'));
  const found = expectation.tokens.filter((token) => content.includes(fold(token))).length;
  return found >= (expectation.minTokens ?? expectation.tokens.length);
}

export async function evaluate(hub, fixturePath, { useQuestion = false, includeAll = false } = {}) {
  requireModernNode();
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
  const cases = (Array.isArray(fixture) ? fixture : fixture.cases).filter((entry) => (entry.kind ?? 'hub') === 'hub');
  const index = await buildIndex(hub, { includeAll });
  const ranks = [];
  const latencies = [];
  const outputBytes = [];
  const misses = [];
  for (const entry of cases) {
    const query = useQuestion ? entry.question : entry.query;
    const started = performance.now();
    const result = searchIndex(index, query, { perPage: 10 });
    const rendered = renderResults(index, result, { query, page: 1 });
    latencies.push(performance.now() - started);
    outputBytes.push(Buffer.byteLength(rendered));
    const rank = result.hits.findIndex((hit) => answersQuestion(hub, hit.relative, entry.expect ?? {})) + 1;
    ranks.push(rank);
    if (!rank || rank > 5) misses.push(`${entry.id} rank ${rank || '>10'} — "${query}" → ${result.hits.slice(0, 3).map((hit) => hit.relative).join(', ') || 'no results'}`);
  }
  const within = (limit) => ranks.filter((rank) => rank && rank <= limit).length;
  const reciprocal = ranks.reduce((sum, rank) => sum + (rank ? 1 / rank : 0), 0) / (ranks.length || 1);
  console.log(`eval ${path.basename(fixturePath)} — ${cases.length} hub case(s), ${useQuestion ? 'raw question text' : 'agent-written queries'}`);
  console.log(`recall@1 ${within(1)}/${cases.length}  recall@3 ${within(3)}/${cases.length}  recall@5 ${within(5)}/${cases.length}  recall@10 ${within(10)}/${cases.length}  MRR ${reciprocal.toFixed(2)}`);
  console.log(`latency p50 ${percentile(latencies, 0.5).toFixed(1)} ms  p95 ${percentile(latencies, 0.95).toFixed(1)} ms (index built once)  default output mean ${Math.round(outputBytes.reduce((sum, value) => sum + value, 0) / (outputBytes.length || 1))} B, max ${Math.max(0, ...outputBytes)} B`);
  if (misses.length) console.log(`\nOutside the top 5:\n${misses.map((miss) => `  ${miss}`).join('\n')}`);
}
