import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';

const cli = path.resolve(import.meta.dirname, '..', 'scripts', 'sync-agents.mjs');

function workspace() {
  const root = mkdtempSync(path.join(tmpdir(), 'letgo-agents-'));
  const hub = path.join(root, '.agents');
  mkdirSync(path.join(hub, '_config'), { recursive: true });
  writeFileSync(path.join(hub, '_config', 'project.json'), JSON.stringify({ repositories: [{ id: 'api', path: 'api' }] }));
  writeFileSync(path.join(hub, '_config', 'agents.json'), JSON.stringify({
    version: 1,
    repos: ['api'],
    targets: { claude: true, codex: false, cursor: false, opencode: false },
    mcpServers: { probe: { type: 'stdio', command: '/bin/echo', args: ['hi'] } },
  }));
  mkdirSync(path.join(root, 'api'), { recursive: true });
  return { root, hub };
}

const run = (root, hub, ...args) => spawnSync(process.execPath, [cli, '--root', root, '--hub', hub, ...args], { encoding: 'utf8', cwd: root });
// sync-agents writes into the repositories declared in agents.json `repos`, not the workspace root.
const configFiles = (root) => [path.join(root, 'api', '.mcp.json')];

test('a bare run reports and writes nothing', () => {
  const { root, hub } = workspace();
  const result = run(root, hub);
  assert.match(result.stdout, /dry run, nothing written/, `stderr was: ${result.stderr}`);
  for (const file of configFiles(root)) assert.equal(existsSync(file), false, `${file} must not exist after a dry run`);
  rmSync(root, { recursive: true, force: true });
});

test('--help writes nothing, which is how the default got dangerous before', () => {
  const { root, hub } = workspace();
  const result = run(root, hub, '--help');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Writing is opt-in/);
  for (const file of configFiles(root)) assert.equal(existsSync(file), false);
  rmSync(root, { recursive: true, force: true });
});

test('an unrecognised flag still writes nothing', () => {
  const { root, hub } = workspace();
  run(root, hub, '--aply');
  for (const file of configFiles(root)) assert.equal(existsSync(file), false);
  rmSync(root, { recursive: true, force: true });
});

test('a dry run reports drift for exactly the file that --write would refuse', () => {
  const { root, hub } = workspace();
  const handWritten = { mcpServers: { secret: { type: 'stdio', command: '/bin/true', env: { TOKEN: 'local-only' } } } };
  const file = path.join(root, 'api', '.mcp.json');
  writeFileSync(file, JSON.stringify(handWritten));

  const dry = run(root, hub);
  assert.equal(dry.status, 2);
  assert.match(dry.stdout, /\[!\] drift\s+claude api/, 'the dry run must not call this "planned"');
  assert.match(dry.stderr, /--write will refuse them/);

  const refused = run(root, hub, '--write');
  assert.equal(refused.status, 2);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), handWritten, 'a drifted file is never overwritten without --force');

  assert.equal(run(root, hub, '--write', '--force').status, 0);
  assert.ok('probe' in JSON.parse(readFileSync(file, 'utf8')).mcpServers);
  rmSync(root, { recursive: true, force: true });
});

test('mcpTargets keeps a runtime in use without letting this tool write its MCP file', () => {
  const { root, hub } = workspace();
  const config = JSON.parse(readFileSync(path.join(hub, '_config', 'agents.json'), 'utf8'));
  config.targets = { claude: true, codex: false, cursor: false, opencode: true };
  config.mcpTargets = ['opencode'];
  writeFileSync(path.join(hub, '_config', 'agents.json'), JSON.stringify(config));

  const dry = run(root, hub);
  assert.doesNotMatch(dry.stdout, /claude api/, 'claude stays hand-managed');
  assert.match(dry.stdout, /planned\s+opencode api/);

  config.mcpTargets = ['cursor-typo'];
  writeFileSync(path.join(hub, '_config', 'agents.json'), JSON.stringify(config));
  assert.match(run(root, hub).stderr, /mcpTargets names unknown runtime/);
  rmSync(root, { recursive: true, force: true });
});

test('opencode writes the native V2 mcp.servers shape', () => {
  const { root, hub } = workspace();
  const config = JSON.parse(readFileSync(path.join(hub, '_config', 'agents.json'), 'utf8'));
  config.targets = { claude: false, codex: false, cursor: false, opencode: true };
  config.mcpTargets = ['opencode'];
  config.mcpServers.figma = { type: 'http', url: 'https://mcp.example.test/mcp', enabled: false };
  writeFileSync(path.join(hub, '_config', 'agents.json'), JSON.stringify(config));

  assert.equal(run(root, hub, '--write').status, 0);
  const written = JSON.parse(readFileSync(path.join(root, 'api', 'opencode.json'), 'utf8'));
  assert.deepEqual(Object.keys(written), ['mcp'], 'V2 nests servers; a top-level server map is the V1 shape');
  assert.ok(written.mcp.servers.probe, 'the enabled stdio server is written under mcp.servers');
  assert.equal(written.mcp.servers.figma.disabled, true, 'enabled:false becomes disabled:true');
  assert.equal(written.mcp.servers.probe.disabled, undefined, 'an enabled server carries no disabled flag');
  assert.equal(written.mcp.servers.probe.enabled, undefined, 'the V1 enabled flag never survives');
  rmSync(root, { recursive: true, force: true });
});

function codexWorkspace(existingToml) {
  const { root, hub } = workspace();
  const config = JSON.parse(readFileSync(path.join(hub, '_config', 'agents.json'), 'utf8'));
  config.targets = { claude: false, codex: true, cursor: false, opencode: false };
  config.mcpServers = { remote: { type: 'http', url: 'https://mcp.example.test/mcp' } };
  writeFileSync(path.join(hub, '_config', 'agents.json'), JSON.stringify(config));
  const file = path.join(root, 'api', '.codex', 'config.toml');
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, existingToml);
  return { root, hub, file };
}

test('a codex config with its own sections is a no-op after --write', () => {
  const { root, hub, file } = codexWorkspace('[plugins."design@local"]\nenabled = true\n');
  assert.equal(run(root, hub, '--write').status, 0);
  const second = run(root, hub);
  assert.equal(second.status, 0, `stdout was: ${second.stdout}\nstderr was: ${second.stderr}`);
  assert.match(second.stdout, /\[=\] noop\s+codex api/);
  assert.match(readFileSync(file, 'utf8'), /\[plugins\."design@local"\]\nenabled = true/, 'unmanaged sections survive');
  rmSync(root, { recursive: true, force: true });
});

test('a hand-edited codex mcp_servers section is still reported as drift', () => {
  const handEdited = '[plugins."design@local"]\nenabled = true\n\n[mcp_servers.remote]\nurl = "https://elsewhere.test/mcp"\n';
  const { root, hub, file } = codexWorkspace(handEdited);
  const dry = run(root, hub);
  assert.equal(dry.status, 2);
  assert.match(dry.stdout, /\[!\] drift\s+codex api/);
  assert.equal(run(root, hub, '--write').status, 2);
  assert.equal(readFileSync(file, 'utf8'), handEdited, 'a drifted file is never overwritten without --force');
  rmSync(root, { recursive: true, force: true });
});

test('--write applies the configuration and a second run is a no-op', () => {
  const { root, hub } = workspace();
  assert.equal(run(root, hub, '--write').status, 0);
  for (const file of configFiles(root)) assert.ok(existsSync(file), `${file} must exist after --write`);
  const second = run(root, hub);
  assert.doesNotMatch(second.stdout, /planned/);
  assert.match(second.stdout, /0 change\(s\) pending/);
  rmSync(root, { recursive: true, force: true });
});

test('antigravity writes plugin.json and mcp_config.json in workspace and declared repositories', () => {
  const { root, hub } = workspace();
  writeFileSync(path.join(hub, '_config', 'project.json'), JSON.stringify({
    version: 1,
    workspace: 'Demo Hub',
    repositories: [{ id: 'api', path: 'api' }],
  }));
  writeFileSync(path.join(hub, '_config', 'agents.json'), JSON.stringify({
    version: 1,
    repos: ['.'],
    targets: { claude: false, codex: false, cursor: false, opencode: false, antigravity: true },
    mcpTargets: ['antigravity'],
    mcpServers: {
      probe: { type: 'stdio', command: '/bin/echo', args: ['hi'], env: { FOO: 'bar' } },
      remote: { type: 'http', url: 'https://mcp.example.test/mcp' },
    },
  }));

  const dry = run(root, hub);
  assert.equal(dry.status, 2);
  assert.match(dry.stdout, /planned\s+antigravity/);
  assert.equal(existsSync(path.join(root, '.agent', 'plugins', 'demo-hub', 'mcp_config.json')), false);

  const applied = run(root, hub, '--write');
  assert.equal(applied.status, 0, applied.stderr || applied.stdout);

  for (const base of [root, path.join(root, 'api')]) {
    const pluginDir = path.join(base, '.agent', 'plugins', 'demo-hub');
    const manifest = JSON.parse(readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
    assert.equal(manifest.name, 'demo-hub');
    const mcp = JSON.parse(readFileSync(path.join(pluginDir, 'mcp_config.json'), 'utf8'));
    assert.deepEqual(mcp.mcpServers.probe, { command: '/bin/echo', args: ['hi'], env: { FOO: 'bar' } });
    assert.deepEqual(mcp.mcpServers.remote, { url: 'https://mcp.example.test/mcp' });
  }

  // Hand-editing plugin.json stays preserved while re-running sync stays noop.
  const rootManifestPath = path.join(root, '.agent', 'plugins', 'demo-hub', 'plugin.json');
  writeFileSync(rootManifestPath, JSON.stringify({ name: 'demo-hub', displayName: 'Custom Title' }, null, 2));
  const second = run(root, hub);
  assert.equal(second.status, 0, second.stderr || second.stdout);
  assert.equal(JSON.parse(readFileSync(rootManifestPath, 'utf8')).displayName, 'Custom Title');

  // Hand-editing mcp_config.json is reported as drift and refused without --force.
  const apiMcpPath = path.join(root, 'api', '.agent', 'plugins', 'demo-hub', 'mcp_config.json');
  writeFileSync(apiMcpPath, JSON.stringify({ mcpServers: { other: { command: '/bin/true' } } }));
  assert.equal(run(root, hub).status, 2);
  assert.equal(run(root, hub, '--write').status, 2);
  assert.equal(run(root, hub, '--write', '--force').status, 0);
  rmSync(root, { recursive: true, force: true });
});

test('antigravity rejects legacy sse transport loudly', () => {
  const { root, hub } = workspace();
  writeFileSync(path.join(hub, '_config', 'agents.json'), JSON.stringify({
    version: 1,
    repos: ['api'],
    targets: { antigravity: true },
    mcpServers: { legacy: { type: 'sse', url: 'https://mcp.example.test/sse' } },
  }));
  const result = run(root, hub);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /sse/i);
  rmSync(root, { recursive: true, force: true });
});

test('sync-agents loads variables from <hub>/.env.agents with process.env winning and resolves HUB_ENV_FILE', () => {
  const { root, hub } = workspace();
  writeFileSync(path.join(hub, '.env.agents'), [
    '# Hub secrets',
    'export HUB_API_TOKEN="from-hub-env"',
    "SINGLE_QUOTED='value with spaces'",
    'OVERRIDDEN_VAR=from-file',
  ].join('\n') + '\n');
  writeFileSync(path.join(hub, '_config', 'agents.json'), JSON.stringify({
    version: 1,
    repos: ['api'],
    targets: { claude: true, codex: false, cursor: false, opencode: true, antigravity: true },
    mcpServers: {
      probe: {
        type: 'stdio',
        command: '/bin/echo',
        args: ['hi'],
        env: {
          API_TOKEN: '${HUB_API_TOKEN}',
          NOTE: '${SINGLE_QUOTED}',
          WINNER: '${OVERRIDDEN_VAR}',
          ENV_FILE: '${HUB_ENV_FILE}',
        },
      },
    },
  }));

  const result = spawnSync(process.execPath, [cli, '--root', root, '--hub', hub, '--write'], {
    encoding: 'utf8',
    cwd: root,
    env: { ...process.env, OVERRIDDEN_VAR: 'from-shell' },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const expectedEnvPath = path.join(hub, '.env.agents');
  const claudeMcp = JSON.parse(readFileSync(path.join(root, 'api', '.mcp.json'), 'utf8'));
  assert.deepEqual(claudeMcp.mcpServers.probe.env, {
    API_TOKEN: 'from-hub-env',
    NOTE: 'value with spaces',
    WINNER: 'from-shell',
    ENV_FILE: expectedEnvPath,
  });

  const antigravityMcp = JSON.parse(readFileSync(path.join(root, 'api', '.agent', 'plugins', path.basename(root).toLowerCase(), 'mcp_config.json'), 'utf8'));
  assert.equal(antigravityMcp.mcpServers.probe.env.ENV_FILE, expectedEnvPath);

  const opencode = JSON.parse(readFileSync(path.join(root, 'api', 'opencode.json'), 'utf8'));
  assert.equal(opencode.mcp.servers.probe.environment.API_TOKEN, '{env:HUB_API_TOKEN}');
  assert.equal(opencode.mcp.servers.probe.environment.ENV_FILE, expectedEnvPath);

  rmSync(root, { recursive: true, force: true });
});
