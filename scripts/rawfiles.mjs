// What counts as raw agent output in the hub, and which paths the owner exempts from that rule
// (`_config/project.json` → `rawFileExemptions`). Shared by lint, compact and checkpoint.
// CONTRACT: installed into a hub as `_tools/rawfiles.mjs`, so it imports node builtins only.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

// Captured output only. Scripts, request fixtures and QC tools stay in the tree, because they are
// how the evidence is reproduced.
export const RAW_DATA_EXTENSIONS = new Set(['.json', '.jsonl', '.ndjson', '.log', '.txt', '.csv', '.tsv', '.out', '.err', '.exit', '.har', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf', '.mp4', '.webm', '.zip']);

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
