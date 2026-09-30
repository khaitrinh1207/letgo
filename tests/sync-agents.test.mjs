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

test('--write applies the configuration and a second run is a no-op', () => {
  const { root, hub } = workspace();
  assert.equal(run(root, hub, '--write').status, 0);
  for (const file of configFiles(root)) assert.ok(existsSync(file), `${file} must exist after --write`);
  const second = run(root, hub);
  assert.doesNotMatch(second.stdout, /planned/);
  assert.match(second.stdout, /0 change\(s\) pending/);
  rmSync(root, { recursive: true, force: true });
});
