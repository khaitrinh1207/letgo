// What counts as raw agent output in the hub, and which paths the owner exempts from that rule
// (`_config/project.json` → `rawFileExemptions`). Shared by lint, compact and checkpoint.
// CONTRACT: installed into a hub as `_tools/rawfiles.mjs`, so it imports node builtins only.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

// The raw files a document cites as evidence: screenshots and PDFs. Data files (json, logs, csv)
// are not citations.
export const CITED_RAW_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf']);

// Captured output only. Scripts, request fixtures and QC tools stay in the tree, because they are
// how the evidence is reproduced.
export const RAW_DATA_EXTENSIONS = new Set(['.json', '.jsonl', '.ndjson', '.log', '.txt', '.csv', '.tsv', '.out', '.err', '.exit', '.har', ...CITED_RAW_EXTENSIONS, '.mp4', '.webm', '.zip']);

const readConfig = (hub) => {
  const file = path.join(hub, '_config', 'project.json');
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
};

// Where agent output can land: plans/ and the folders the hub declares in topLevelExtensions. Config,
// package manifests and docs elsewhere are source, not raw output.
export function contentScopes(hub) {
  const declared = readConfig(hub).topLevelExtensions ?? [];
  return ['plans', 'draft', ...declared.filter((name) => typeof name === 'string' && name)];
}

export const isRawOutput = ({ relative }) => RAW_DATA_EXTENSIONS.has(path.extname(relative).toLowerCase())
  && !relative.split('/').includes('evidence') && relative.split('/')[0] !== 'skills';

// A hub-relative path with `/` separators and no `./` or trailing `/`, or null when it is empty,
// absolute, or reaches outside the hub.
function normalizeExemptionPath(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const trimmed = value.trim();
  if (path.posix.isAbsolute(trimmed) || path.win32.isAbsolute(trimmed)) return null;
  const normalized = path.posix.normalize(trimmed.replaceAll('\\', '/')).replace(/\/+$/, '');
  return normalized === '' || normalized === '.' || normalized === '..' || normalized.startsWith('../') ? null : normalized;
}

// Well-formed entries plus one message per malformed one; lint and compact use the entries, doctor the problems.
export function rawFileExemptions(hub) {
  const declared = readConfig(hub).rawFileExemptions;
  if (declared === undefined) return { entries: [], problems: [] };
  if (!Array.isArray(declared)) return { entries: [], problems: ['_config/project.json: rawFileExemptions must be a list of { "path", "reason" } entries'] };
  const entries = [];
  const problems = [];
  declared.forEach((entry, index) => {
    const normalized = normalizeExemptionPath(entry?.path);
    const reasoned = typeof entry?.reason === 'string' && entry.reason.trim() !== '';
    if (normalized && reasoned) entries.push({ path: normalized, reason: entry.reason });
    else problems.push(`_config/project.json: rawFileExemptions[${index}] needs a non-empty "reason" and a "path" relative to the hub, inside it (no absolute path, no "..")`);
  });
  return { entries, problems };
}

// Prefix on path segments: `a/b` covers `a/b` and `a/b/x.json`, not `a/bc.json`.
export const isExemptPath = (relative, entries) => entries.some(({ path: exempt }) => relative === exempt || relative.startsWith(`${exempt}/`));

// Citations of raw files: deleting a file and dropping every citation of it is one change.
// Lint reports the citations left behind; `drafts prune` lists the lines citing what it deletes.

// Archived rounds, templates, scratch and drafts are history, raw-index.md records removals, and
// skill references hold example paths.
export const isCitationScanned = (relative) => relative.endsWith('.md')
  && !relative.includes('/archive/') && !relative.startsWith('plans/_') && !relative.startsWith('skills/')
  && !relative.split('/').includes('.sdd') && !relative.split('/').includes('draft')
  && !/^plans\/[^/]+\/verification\/raw-index\.md$/.test(relative);

// The last segment is `<name>.<ext>` with a non-empty name, so `.pdf/.png` is not a citation.
const CITED_FILE = new RegExp(`(?:^|/)[^/]+\\.(?:${[...CITED_RAW_EXTENSIONS].map((extension) => extension.slice(1)).join('|')})$`, 'i');
const LINK_TARGET = /\]\(\s*<?([^)\s>]+)/g;
const TOKEN_SEPARATORS = /[\s`'"()[\]|,;]+/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
// `www.example.com/a.pdf` is a URL without its scheme. KNOWN LIMIT: `v1.2/3.pdf` looks the same.
const HOST_NAME = /^[\w-]+(\.[\w-]+)+$/;

function decodeTarget(target) {
  try {
    return decodeURI(target);
  } catch {
    return target;
  }
}

// Path-shaped citations with their 1-based line: link or image targets, and slash tokens.
// Paths outside the hub are dropped later by citationCandidates, which knows the hub.
export function rawCitations(text) {
  const found = [];
  let fence = null;
  text.split('\n').forEach((line, index) => {
    const marker = line.match(FENCE)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = null;
      return;
    }
    if (marker) {
      fence = marker;
      return;
    }
    const seen = new Set();
    const add = (value) => {
      if (seen.has(value) || !CITED_FILE.test(value)) return;
      if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//') || value.startsWith('~') || /[<>{}$]/.test(value)) return;
      seen.add(value);
      found.push({ line: index + 1, path: value });
    };
    for (const [, target] of line.matchAll(LINK_TARGET)) add(decodeTarget(target.replace(/[#?].*$/, '')));
    for (const token of line.replace(LINK_TARGET, '](').split(TOKEN_SEPARATORS)) {
      const trimmed = token.replace(/^\*\*/, '').replace(/(?:\*\*|[.:!?…])+$/, '');
      if (trimmed.includes('/') && !HOST_NAME.test(trimmed.split('/')[0])) add(trimmed);
    }
  });
  return found;
}

// Places a cited path may resolve: document folder, hub, feature, run, workspace root, and the hub
// again once a leading `.agents/` is dropped, all kept inside the workspace. Null when the path is
// absolute and outside the hub: that is not a citation of hub content.
export function citationCandidates(hub, documentRelative, cited) {
  const root = path.resolve(hub);
  if (path.isAbsolute(cited)) {
    const absolute = path.normalize(cited);
    return absolute.startsWith(root + path.sep) ? [absolute] : null;
  }
  const workspace = path.dirname(root);
  const bases = [path.dirname(path.join(root, documentRelative)), root];
  const feature = documentRelative.match(/^(plans\/[^/]+)\//);
  if (feature) bases.push(path.join(root, feature[1]));
  const run = documentRelative.match(/^(plans\/[^/]+\/work\/\d+-[^/]+)\//);
  if (run) bases.push(path.join(root, run[1]));
  bases.push(workspace);
  const candidates = bases.map((base) => path.join(base, cited));
  if (cited.startsWith('.agents/')) candidates.push(path.join(root, cited.slice('.agents/'.length)));
  return [...new Set(candidates)].filter((candidate) => candidate === workspace || candidate.startsWith(workspace + path.sep));
}

// The folder itself and every folder below it.
function foldersFrom(start) {
  const found = [start];
  for (let index = 0; index < found.length; index += 1) {
    try {
      for (const entry of readdirSync(found[index], { withFileTypes: true })) if (entry.isDirectory()) found.push(path.join(found[index], entry.name));
    } catch { /* an unreadable folder holds no match */ }
  }
  return found;
}

// Existing files an absolute path with `*` in its segments matches; `**` spans zero or more folders.
export function globMatches(pattern) {
  const normalized = path.normalize(pattern);
  const { root } = path.parse(normalized);
  const segments = normalized.slice(root.length).split(path.sep);
  let level = [root];
  for (const segment of segments) {
    const next = [];
    if (segment === '**') {
      for (const parent of level) next.push(...foldersFrom(parent));
    } else if (!segment.includes('*')) {
      for (const parent of level) next.push(path.join(parent, segment));
    } else {
      const expression = new RegExp(`^${segment.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`);
      for (const parent of level) {
        try {
          for (const name of readdirSync(parent)) if (expression.test(name)) next.push(path.join(parent, name));
        } catch { /* a missing parent matches nothing */ }
      }
    }
    level = next.filter((candidate) => existsSync(candidate));
  }
  return level.filter((candidate) => statSync(candidate, { throwIfNoEntry: false })?.isFile());
}

// True when the citation points at a file that exists at one of its candidate paths.
export const citationResolves = (candidates) => candidates.some((candidate) => candidate.includes('*')
  ? globMatches(candidate).length > 0
  : existsSync(candidate));
