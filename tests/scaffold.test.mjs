import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';

const skillRoot = path.resolve(import.meta.dirname, '..');
const scaffold = path.join(skillRoot, 'scripts', 'scaffold.mjs');

function runScaffold(workspace, extra = []) {
  return spawnSync(process.execPath, [
    scaffold,
    '--workspace', workspace,
    '--hub', path.join(workspace, '.agents'),
    '--project', 'ShopFlow',
    '--repos', 'api,web',
    ...extra,
  ], { encoding: 'utf8' });
}

test('scaffold separates workspace instructions from the shared agent hub', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-scaffold-'));
  const result = runScaffold(workspace);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(readFileSync(path.join(workspace, 'AGENTS.md'), 'utf8').includes('ShopFlow'), true);
  assert.equal(readFileSync(path.join(workspace, '.agents', 'README.md'), 'utf8').includes('agent-only'), true);
  assert.match(readFileSync(path.join(workspace, '.agents', '.gitignore'), 'utf8'), /^\.env\.agents$/m);
  assert.equal(readFileSync(path.join(workspace, '.agents', 'context', 'api', 'README.md'), 'utf8').includes('api'), true);
  assert.equal(readFileSync(path.join(workspace, '.agents', 'context', 'web', 'README.md'), 'utf8').includes('web'), true);
  assert.equal(readFileSync(path.join(workspace, '.agents', 'docs', 'registry.yml'), 'utf8').includes('provider'), true);
  assert.equal(readFileSync(path.join(workspace, '.agents', 'environments', 'README.md'), 'utf8').includes('DEV'), true);
  assert.match(readFileSync(path.join(workspace, '.agents', 'releases', 'README.md'), 'utf8'), /written once, executed once/);
  assert.match(readFileSync(path.join(workspace, '.agents', 'releases', '_TEMPLATE', 'checklist.md'), 'utf8'), /## Rollback/);
  assert.match(readFileSync(path.join(workspace, '.agents', 'memories', 'README.md'), 'utf8'), /confirmed system defect/);
  assert.equal(readFileSync(path.join(workspace, '.agents', 'scripts', 'README.md'), 'utf8').includes('project-specific'), true);
  assert.equal(readFileSync(path.join(workspace, '.agents', '_config', 'project.json'), 'utf8').includes('workspace'), true);
  assert.throws(() => readFileSync(path.join(workspace, '.agents', 'AGENTS.md')));
  assert.throws(() => readFileSync(path.join(workspace, '.agents', 'onboarding', 'api', 'README.md')));
});

// A hub whose own files never name `route` and `status` is a directory no agent knows how to use.
// These two files are what an agent auto-loads, so the commands must survive there, not only in SKILL.md.
test('the scaffolded instructions teach an agent to read by route and to write back', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-usable-'));
  assert.equal(runScaffold(workspace).status, 0);

  for (const file of [path.join(workspace, 'AGENTS.md'), path.join(workspace, '.agents', 'README.md')]) {
    const content = readFileSync(file, 'utf8');
    assert.match(content, /hub\.mjs route <feature> --intent/, `${file} must name the route command`);
    assert.match(content, /hub\.mjs status <feature>/, `${file} must name the status command`);
    assert.match(content, /_INSTRUCTION\.md/, `${file} must point at the where-to-write map`);
  }
});

// Search returns single sections, and lint reports budgets; the contract must say how to write for
// the first and what to do about the second, or a fresh hub gets the tools without the rules.
test('the plans contract covers retrieval-friendly writing, compaction and failed approaches', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-contract-'));
  assert.equal(runScaffold(workspace).status, 0);

  const contract = readFileSync(path.join(workspace, '.agents', 'plans', '_INSTRUCTION.md'), 'utf8');
  assert.match(contract, /^## Writing for retrieval$/m);
  assert.match(contract, /^## Compaction$/m);
  assert.match(contract, /Failed approaches/);
  assert.match(contract, /\/tmp\//, 'the contract must forbid evidence on ephemeral paths');
  assert.match(contract, /\.sdd\//, 'the contract must say where run scratch lives');
});

// Every runtime in use reads AGENTS.md, Claude Code natively since v2.1.277. A CLAUDE.md written
// beside it would make Claude Code read that file instead, so scaffold writes none.
test('AGENTS.md is the only entry file, at the root and in each repository', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-entry-'));
  mkdirSync(path.join(workspace, 'api'), { recursive: true });
  mkdirSync(path.join(workspace, 'web'), { recursive: true });

  assert.equal(runScaffold(workspace).status, 0);

  for (const root of [workspace, path.join(workspace, 'api'), path.join(workspace, 'web')]) {
    const agents = readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
    assert.match(agents, /hub\.mjs route <feature> --intent/, `${root}/AGENTS.md must name the route command`);
    assert.equal(existsSync(path.join(root, 'CLAUDE.md')), false, `${root}/CLAUDE.md would make Claude Code skip AGENTS.md`);
  }

  // The reachability check must see the repositories, which means scaffold recorded them.
  const config = JSON.parse(readFileSync(path.join(workspace, '.agents', '_config', 'project.json'), 'utf8'));
  assert.deepEqual(config.repositories.map((entry) => entry.path), ['api', 'web']);

  // The workspace file links to each repository file it claims exists.
  const root = readFileSync(path.join(workspace, 'AGENTS.md'), 'utf8');
  for (const repo of ['api', 'web']) assert.match(root, new RegExp(`${repo}/AGENTS\\.md`));
});

test('a repository .agents link left dangling is replaced rather than silently skipped', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-dangling-'));
  const repository = path.join(workspace, 'api');
  mkdirSync(repository, { recursive: true });
  symlinkSync(path.join(workspace, 'moved-away', '.agents'), path.join(repository, '.agents'));

  const result = runScaffold(workspace);

  assert.equal(result.status, 0, result.stderr);
  const link = path.join(repository, '.agents');
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.ok(existsSync(link), 'the link must resolve again, not stay dangling');
  assert.equal(realpathSync(link), realpathSync(path.join(workspace, '.agents')));
  assert.match(result.stdout, /\[relink\] api\/\.agents/);
});

test('scaffold writes tool checksums so a later edit to a copied tool is detectable', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-checksums-'));
  assert.equal(runScaffold(workspace).status, 0);

  const manifest = JSON.parse(readFileSync(path.join(workspace, '.agents', '_tools', '.checksums.json'), 'utf8'));
  assert.equal(manifest.schemaVersion, 1);
  for (const tool of ['_tools/hub.mjs', '_tools/graph.mjs', '_tools/sync-skill-bridges.mjs', 'plans/_tools/lint-plans.mjs']) {
    assert.match(manifest.tools[tool] ?? '', /^[0-9a-f]{12}$/, `${tool} needs a recorded digest`);
  }
});

test('a scaffolded hub passes doctor, so its own top-level layout is what doctor allows', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-clean-'));
  mkdirSync(path.join(workspace, 'api'), { recursive: true });
  mkdirSync(path.join(workspace, 'web'), { recursive: true });
  assert.equal(runScaffold(workspace).status, 0);
  const tools = path.join(workspace, '.agents', '_tools');
  const doctor = spawnSync(process.execPath, [path.join(tools, 'hub.mjs'), 'doctor'], { encoding: 'utf8' });
  assert.equal(doctor.status, 0, doctor.stderr);
  spawnSync(process.execPath, [path.join(tools, 'graph.mjs'), 'build'], { encoding: 'utf8' });
  const lint = spawnSync(process.execPath, [path.join(tools, 'hub.mjs'), 'lint', '--strict'], { encoding: 'utf8' });
  assert.equal(lint.status, 0, `a fresh hub must lint clean, found:\n${lint.stdout}`);
});

test('scaffold is idempotent and preserves existing workspace instructions', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-idempotent-'));
  assert.equal(runScaffold(workspace).status, 0);
  const agentsPath = path.join(workspace, 'AGENTS.md');
  writeFileSync(agentsPath, `${readFileSync(agentsPath, 'utf8')}\nHuman-owned addition.\n`);

  const rerun = runScaffold(workspace);

  assert.equal(rerun.status, 0, rerun.stderr || rerun.stdout);
  assert.match(readFileSync(agentsPath, 'utf8'), /Human-owned addition\./);
  assert.match(rerun.stdout, /\[skip \] AGENTS\.md/);
});

// The workspace defaults to the current directory, so a flag the parser ignores turns a request for
// usage into a hub written wherever the caller happened to stand — once, into the skill folder itself.
function runInEmptyDirectory(args) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'letgo-cli-'));
  const result = spawnSync(process.execPath, [scaffold, ...args], { cwd, encoding: 'utf8' });
  return { result, written: existsSync(path.join(cwd, 'AGENTS.md')) || existsSync(path.join(cwd, '.agents')) };
}

for (const flag of ['--help', '-h']) {
  test(`scaffold ${flag} prints usage and writes nothing`, () => {
    const { result, written } = runInEmptyDirectory([flag]);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage: .*scaffold\.mjs/);
    assert.match(result.stdout, /--workspace/);
    assert.equal(written, false);
  });
}

test('scaffold refuses an unknown option or a missing value instead of scaffolding into the current directory', () => {
  for (const args of [['--workspce', '/tmp/x'], ['--workspace']]) {
    const { result, written } = runInEmptyDirectory(args);

    assert.notEqual(result.status, 0, `${args.join(' ')} should fail`);
    assert.match(result.stderr, /--workspce|--workspace/);
    assert.equal(written, false, `${args.join(' ')} wrote a hub`);
  }
});


test('scaffold writes draft/ and .sdd/ into .agents/.gitignore', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-scaffold-'));
  const result = runScaffold(workspace);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const lines = readFileSync(path.join(workspace, '.agents', '.gitignore'), 'utf8').split('\n');
  assert.ok(lines.includes('draft/'));
  assert.ok(lines.includes('.sdd/'));
});

test('scaffold writes draft/ into .agents/.ignore so rg skips it without git, and keeps an existing .ignore', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-scaffold-'));
  assert.equal(runScaffold(workspace).status, 0);
  assert.ok(readFileSync(path.join(workspace, '.agents', '.ignore'), 'utf8').split('\n').includes('draft/'));
  const kept = mkdtempSync(path.join(tmpdir(), 'letgo-scaffold-'));
  mkdirSync(path.join(kept, '.agents'), { recursive: true });
  writeFileSync(path.join(kept, '.agents', '.ignore'), 'custom/\n');
  assert.equal(runScaffold(kept).status, 0);
  assert.equal(readFileSync(path.join(kept, '.agents', '.ignore'), 'utf8'), 'custom/\n');
});
