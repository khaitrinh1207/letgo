#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { teamRepositoryGuard } from './ownership.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

const usage = `Usage: sync-agents.mjs [--write] [--force] [--to a,b] [--root PATH] [--hub PATH]

Projects the MCP servers declared in <hub>/_config/agents.json into each runtime's own
configuration file, for the workspace root and every configured repository.

  (default)   Dry run: report what would change and write nothing. A managed section that
              already differs is reported as drift here too, exactly as --write would refuse it.
  --write     Apply the plan.
  --force     With --write, overwrite a managed section that has drifted.
  --to a,b    Limit to these runtimes (claude, codex, cursor, opencode, antigravity).
  --root PATH Treat PATH as the workspace root instead of discovering it.
  --hub PATH  Use this hub instead of the nearest .agents above the working directory.

agents.json \`targets\` lists the runtimes in use; an optional \`mcpTargets\` array narrows which of
them have their MCP file written by this tool. A runtime whose MCP file must carry credentials the
hub cannot hold is left out of \`mcpTargets\` and maintained by hand.

Hub secrets live in \`<hub>/.env.agents\` (git-ignored). \${VAR} placeholders resolve from
\`process.env\` first, then \`<hub>/.env.agents\`; \${HUB_ENV_FILE} resolves to the path of
\`<hub>/.env.agents\` so MCP servers with native dotenv support can load secrets at runtime.

Writing is opt-in: this tool edits files inside your repositories, so an unrecognised flag
must never be the reason one of them changed.`;

if (flag('--help') || flag('-h')) {
  console.log(usage);
  process.exit(0);
}

// Opt-in writing. A tool that edits repository files by default turns any mistyped flag — or a
// bare --help — into an unrequested change to a checkout.
const shouldWrite = flag('--write');
const dryRun = !shouldWrite;
const force = flag('--force');
const onlyTarget = option('--to');
const explicitRoot = option('--root');
const explicitHub = option('--hub');

function findConfig() {
  if (explicitHub) {
    const candidate = path.resolve(explicitHub, '_config', 'agents.json');
    if (!existsSync(candidate)) fail(`No agents.json at ${candidate}`, 1);
    return candidate;
  }
  let dir = process.cwd();
  while (true) {
    const candidate = path.join(dir, '.agents', '_config', 'agents.json');
    if (existsSync(candidate)) return realpathSync(candidate);
    const parent = path.dirname(dir);
    if (parent === dir) fail('No .agents/_config/agents.json found from cwd upward. Run inside a project with a hub, or pass --hub.', 1);
    dir = parent;
  }
}

function fail(message, code) {
  console.error(`sync-agents: ${message}`);
  process.exit(code);
}

function parseDotEnv(content) {
  const vars = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1);
    } else {
      const commentIndex = value.search(/\s+#/);
      if (commentIndex >= 0) value = value.slice(0, commentIndex).trimEnd();
    }
    vars[key] = value;
  }
  return vars;
}

function loadHubEnv(hubDir) {
  const envPath = path.join(hubDir, '.env.agents');
  const fileVars = existsSync(envPath) ? parseDotEnv(readFileSync(envPath, 'utf8')) : {};
  return { envPath, env: { ...fileVars, ...process.env, HUB_ENV_FILE: envPath } };
}

function interpolateEnv(value, envMap, envPath) {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => {
    if (!(name in envMap)) fail(`Environment variable ${name} is not set in process.env or ${envPath}; refusing to sync.`, 1);
    return envMap[name];
  });
}

function deepInterpolate(value, envMap, envPath) {
  if (typeof value === 'string') return interpolateEnv(value, envMap, envPath);
  if (Array.isArray(value)) return value.map((item) => deepInterpolate(item, envMap, envPath));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, deepInterpolate(item, envMap, envPath)]));
  }
  return value;
}

function deepOpenCodeTemplates(value, envPath) {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => (name === 'HUB_ENV_FILE' ? envPath : `{env:${name}}`));
  }
  if (Array.isArray(value)) return value.map((item) => deepOpenCodeTemplates(item, envPath));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, deepOpenCodeTemplates(item, envPath)]));
  }
  return value;
}

function loadConfig(configPath) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (error) {
    fail(`Cannot parse ${configPath}: ${error.message}`, 1);
  }
  if (parsed.version !== 1) fail(`${configPath} version must be 1`, 1);
  if (!parsed.mcpServers || typeof parsed.mcpServers !== 'object') fail(`${configPath} missing mcpServers object`, 1);
  for (const [name, server] of Object.entries(parsed.mcpServers)) {
    if (server.type === 'stdio' && !server.command) fail(`mcpServers.${name}: stdio requires command`, 1);
    if ((server.type === 'http' || server.type === 'sse') && !server.url) fail(`mcpServers.${name}: ${server.type} requires url`, 1);
  }
  return parsed;
}

function tomlString(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function tomlInlineTable(record) {
  const entries = Object.entries(record).map(([key, value]) => `${key} = ${tomlString(value)}`);
  return `{ ${entries.join(', ')} }`;
}

function codexServerBlock(name, server) {
  const lines = [`[mcp_servers.${name}]`];
  if (server.type === 'stdio') {
    lines.push(`command = ${tomlString(server.command)}`);
    if (server.args?.length) lines.push(`args = [${server.args.map(tomlString).join(', ')}]`);
    if (server.env && Object.keys(server.env).length > 0) lines.push(`env = ${tomlInlineTable(server.env)}`);
  } else {
    lines.push(`url = ${tomlString(server.url)}`);
  }
  lines.push('');
  return `${lines.join('\n')}`;
}

function replaceManagedTomlSections(content, blocks) {
  const lines = content.split(/\r?\n/);
  const kept = [];
  const removed = [];
  let inManaged = false;
  for (const line of lines) {
    if (/^\[mcp_servers\.[^\]]+\]\s*$/.test(line.trim())) {
      inManaged = true;
      removed.push(line);
      continue;
    }
    if (inManaged) {
      if (/^\[[^\]]+\]\s*$/.test(line.trim())) {
        inManaged = false;
        kept.push(line);
        continue;
      }
      removed.push(line);
      continue;
    }
    kept.push(line);
  }
  while (kept.length > 0 && kept[kept.length - 1].trim() === '') kept.pop();
  const base = kept.length > 0 ? `${kept.join('\n')}\n\n` : '';
  return {
    currentManaged: removed.join('\n').trim(),
    nextManaged: blocks.join('\n').trim(),
    nextContent: `${base}${blocks.join('\n')}`.trim(),
  };
}

function readKeyPath(object, keyPath) {
  return keyPath.reduce((value, key) => value?.[key], object);
}

function writeKeyPath(object, keyPath, value) {
  const parent = keyPath.slice(0, -1).reduce((cursor, key) => {
    cursor[key] ??= {};
    return cursor[key];
  }, object);
  parent[keyPath.at(-1)] = value;
}

function jsonManagedUpdate(filePath, keyPath, generated) {
  let current = {};
  if (existsSync(filePath)) {
    try {
      current = JSON.parse(readFileSync(filePath, 'utf8'));
    } catch (error) {
      fail(`Cannot parse existing ${filePath}: ${error.message}`, 1);
    }
  }
  const before = JSON.stringify(readKeyPath(current, keyPath) ?? null);
  const after = JSON.stringify(generated);
  return { current, before, after, equal: before === after };
}

function opencodeEntry(server) {
  if (server.type === 'stdio') {
    const entry = { type: 'local', command: [server.command, ...(server.args ?? [])] };
    if (server.env && Object.keys(server.env).length > 0) entry.environment = server.env;
    if (server.enabled !== undefined) entry.disabled = !server.enabled;
    return entry;
  }
  const entry = { type: 'remote', url: server.url };
  if (server.headers && Object.keys(server.headers).length > 0) entry.headers = server.headers;
  if (server.enabled !== undefined) entry.disabled = !server.enabled;
  return entry;
}

function claudeCursorEntry(server) {
  if (server.type === 'stdio') {
    const entry = { type: server.type, command: server.command };
    if (server.args?.length) entry.args = server.args;
    if (server.env && Object.keys(server.env).length > 0) entry.env = server.env;
    return entry;
  }
  const entry = { type: server.type, url: server.url };
  if (server.headers && Object.keys(server.headers).length > 0) entry.headers = server.headers;
  return entry;
}

function antigravityEntry(name, server) {
  if (server.type === 'stdio') {
    const entry = { command: server.command };
    if (server.args?.length) entry.args = server.args;
    if (server.env && Object.keys(server.env).length > 0) entry.env = server.env;
    return entry;
  }
  if (server.type === 'http') {
    return { url: server.url };
  }
  fail(`mcpServers.${name}: Antigravity does not support legacy ${server.type} transport; use streamable http or a stdio bridge.`, 1);
}

function slugifyPluginName(raw) {
  const slug = String(raw || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'workspace';
}

function resolveAntigravityPluginName(hubDir, rootDir) {
  const projectPath = path.join(hubDir, '_config', 'project.json');
  if (existsSync(projectPath)) {
    try {
      const project = JSON.parse(readFileSync(projectPath, 'utf8'));
      if (project.workspace) return slugifyPluginName(project.workspace);
    } catch {
      // Fall back to workspace folder name if project.json is unreadable.
    }
  }
  return slugifyPluginName(path.basename(rootDir));
}

function antigravityRoots(hubDir, rootDir, configuredRoots) {
  const resolved = [...configuredRoots];
  const seen = new Set(resolved.map((entry) => path.resolve(entry)));
  // Antigravity stops discovery at each repository's .git root and rejects symlinks resolving
  // outside a workspace root, so when the workspace root is targeted every declared repository
  // needs its own in-repo plugin projection too.
  if (seen.has(path.resolve(rootDir))) {
    const projectPath = path.join(hubDir, '_config', 'project.json');
    if (existsSync(projectPath)) {
      try {
        const project = JSON.parse(readFileSync(projectPath, 'utf8'));
        for (const repo of project.repositories ?? []) {
          const repoRoot = path.resolve(rootDir, repo.path);
          if (existsSync(repoRoot) && !seen.has(repoRoot)) {
            seen.add(repoRoot);
            resolved.push(repoRoot);
          }
        }
      } catch {
        // Ignore malformed project.json here; hub.mjs doctor owns project.json validation.
      }
    }
  }
  return resolved;
}

function planPluginManifest(label, manifestPath, pluginName) {
  if (existsSync(manifestPath)) return { label, status: 'noop', detail: manifestPath };
  const manifest = {
    name: pluginName,
    description: `Workspace MCP server bundle projected from the ${pluginName} hub.`,
  };
  return {
    label,
    status: dryRun ? 'planned' : 'written',
    detail: manifestPath,
    apply: () => {
      mkdirSync(path.dirname(manifestPath), { recursive: true });
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    },
  };
}

function planJsonTarget(label, filePath, keyPath, servers, convert) {
  const converted = Object.fromEntries(Object.entries(servers).map(([name, server]) => [name, convert(server, name)]));
  const { current, before, after, equal } = jsonManagedUpdate(filePath, keyPath, converted);
  if (equal) return { label, status: 'noop', detail: filePath };
  // Drift is judged the same way on a dry run as on --write, so the report predicts what --write
  // will refuse. A dry run that says "planned" for a file --write then rejects is a report that lies.
  if (existsSync(filePath) && before !== 'null' && !force) {
    return { label, status: 'drift', detail: `${filePath}\n    expected: ${after}\n    found:    ${before}` };
  }
  return { label, status: dryRun ? 'planned' : 'written', apply: () => {
    writeKeyPath(current, keyPath, JSON.parse(after));
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, `${JSON.stringify(current, null, 2)}\n`);
  }, detail: filePath };
}

function planCodexTarget(label, filePath, servers) {
  const blocks = Object.entries(servers).map(([name, server]) => codexServerBlock(name, server));
  let existing = '';
  if (existsSync(filePath)) existing = readFileSync(filePath, 'utf8');
  const { currentManaged, nextManaged, nextContent } = replaceManagedTomlSections(existing, blocks);
  if (currentManaged === nextManaged) return { label, status: 'noop', detail: filePath };
  if (currentManaged !== '' && !force) {
    return { label, status: 'drift', detail: `${filePath}\n    managed section differs from canonical config (use --force)` };
  }
  return { label, status: dryRun ? 'planned' : 'written', apply: () => {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, `${nextContent}\n`);
  }, detail: filePath };
}

const configPath = findConfig();
const rawConfig = loadConfig(configPath);
const hubRoot = path.dirname(path.dirname(path.dirname(configPath)));
const repoRoots = (rawConfig.repos?.length ? rawConfig.repos : ['.']).map((entry) =>
  path.resolve(explicitRoot ?? hubRoot, entry),
);

const hubDir = path.dirname(path.dirname(configPath));
const { envPath: hubEnvPath, env: resolvedEnv } = loadHubEnv(hubDir);
const interpolatedServers = deepInterpolate(rawConfig.mcpServers, resolvedEnv, hubEnvPath);
const openCodeServers = deepOpenCodeTemplates(rawConfig.mcpServers, hubEnvPath);

const targetFilters = new Set(
  (onlyTarget ? onlyTarget.split(',').map((entry) => entry.trim()) : []).filter(Boolean),
);
const enabledTargets = Object.entries(rawConfig.targets ?? {})
  .filter(([, enabled]) => Boolean(enabled))
  .map(([name]) => name)
  .filter((name) => (targetFilters.size > 0 ? targetFilters.has(name) : true));
const unknownTargets = [...targetFilters].filter((name) => !(name in (rawConfig.targets ?? {})));
if (unknownTargets.length > 0) fail(`Unknown target(s): ${unknownTargets.join(', ')}. Known: claude, cursor, codex, opencode, antigravity.`, 1);

// WHY: a runtime whose MCP file carries credentials the hub must not hold stays in `targets` (its
// entry file is still checked) but out of `mcpTargets`, so a secret-free declaration that cannot
// describe that file never rewrites it.
const unknownOwned = (rawConfig.mcpTargets ?? []).filter((name) => !(name in (rawConfig.targets ?? {})));
if (unknownOwned.length > 0) fail(`mcpTargets names unknown runtime(s): ${unknownOwned.join(', ')}. Known: claude, cursor, codex, opencode, antigravity.`, 1);
const ownedTargets = rawConfig.mcpTargets ? enabledTargets.filter((name) => rawConfig.mcpTargets.includes(name)) : enabledTargets;

const plans = [];
// INVARIANT: in a team repository a path git tracks is never written; what is written is git-excluded.
const guards = new Map();
function guardFor(root) {
  if (!guards.has(root)) guards.set(root, teamRepositoryGuard(hubDir, root));
  return guards.get(root);
}
function guarded(root, file, build) {
  const guard = guardFor(root);
  if (!guard) return build();
  const reason = guard.skipReason(file, path.relative(hubRoot, file));
  if (reason) return { status: 'skipped', detail: reason };
  const plan = build();
  if (plan.status === 'noop') return { ...plan, apply: () => guard.exclude(file) };
  if (plan.status !== 'planned' && plan.status !== 'written') return plan;
  const apply = plan.apply;
  return { ...plan, detail: `${plan.detail}\n    (also added to the repository's git exclude file)`, apply: () => { apply(); guard.exclude(file); } };
}
for (const root of repoRoots) {
  const servers = interpolatedServers;
  const where = path.relative(hubRoot, root);
  if (ownedTargets.includes('claude')) plans.push(guarded(root, path.join(root, '.mcp.json'), () => planJsonTarget(`claude ${where}`, path.join(root, '.mcp.json'), ['mcpServers'], servers, claudeCursorEntry)));
  if (ownedTargets.includes('cursor')) plans.push(guarded(root, path.join(root, '.cursor', 'mcp.json'), () => planJsonTarget(`cursor ${where}`, path.join(root, '.cursor', 'mcp.json'), ['mcpServers'], servers, claudeCursorEntry)));
  if (ownedTargets.includes('opencode')) plans.push(guarded(root, path.join(root, 'opencode.json'), () => planJsonTarget(`opencode ${where}`, path.join(root, 'opencode.json'), ['mcp', 'servers'], openCodeServers, opencodeEntry)));
  if (ownedTargets.includes('codex')) plans.push(guarded(root, path.join(root, '.codex', 'config.toml'), () => planCodexTarget(`codex ${where}`, path.join(root, '.codex', 'config.toml'), servers)));
}
if (ownedTargets.includes('antigravity')) {
  const pluginName = resolveAntigravityPluginName(hubDir, explicitRoot ?? hubRoot);
  for (const root of antigravityRoots(hubDir, explicitRoot ?? hubRoot, repoRoots)) {
    const rel = path.relative(hubRoot, root);
    const pluginDir = path.join(root, '.agent', 'plugins', pluginName);
    plans.push(guarded(root, path.join(pluginDir, 'plugin.json'), () => planPluginManifest(`antigravity-manifest ${rel}`, path.join(pluginDir, 'plugin.json'), pluginName)));
    plans.push(guarded(root, path.join(pluginDir, 'mcp_config.json'), () => planJsonTarget(`antigravity ${rel}`, path.join(pluginDir, 'mcp_config.json'), ['mcpServers'], interpolatedServers, (server, name) => antigravityEntry(name, server))));
  }
}

let driftCount = 0;
for (const plan of plans) {
  const icon = { noop: '=', written: '+', planned: '~', drift: '!', skipped: '-' }[plan.status];
  console.log(`[${icon}] ${plan.status.padEnd(7)} ${plan.label ? `${plan.label} → ` : ''}${plan.detail}`);
  if (plan.status === 'drift') driftCount += 1;
  if (!dryRun && plan.apply) plan.apply();
}

if (driftCount > 0) {
  const verdict = dryRun ? '--write will refuse them' : 'they were left untouched';
  console.error(`\nsync-agents: ${driftCount} managed section(s) differ from the canonical config; ${verdict}. Re-run with --write --force to overwrite.`);
  process.exit(2);
}
if (!dryRun) {
  console.log('\nsync-agents: sync complete.');
} else {
  const pending = plans.filter((plan) => plan.status === 'planned').length;
  console.log(`\nsync-agents: dry run, nothing written. ${pending} change(s) pending — re-run with --write to apply.`);
  if (pending > 0) process.exitCode = 2;
}
