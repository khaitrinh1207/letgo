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
test('AGENTS.md is the only entry file, at the root and in each personal repository', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-entry-'));
  gitRepoIn(workspace, 'api');
  gitRepoIn(workspace, 'web');

  assert.equal(runScaffold(workspace, ['--ownership', 'personal']).status, 0);

  for (const root of [workspace, path.join(workspace, 'api'), path.join(workspace, 'web')]) {
    const agents = readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
    assert.match(agents, /hub\.mjs route <feature> --intent/, `${root}/AGENTS.md must name the route command`);
    // A personal repository gets a CLAUDE.md that only forwards to AGENTS.md, so Claude Code still reads it.
    if (root !== workspace) assert.equal(readFileSync(path.join(root, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
    else assert.equal(existsSync(path.join(root, 'CLAUDE.md')), false, `${root}/CLAUDE.md would make Claude Code skip AGENTS.md`);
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
  gitRepoIn(workspace, 'api');
  gitRepoIn(workspace, 'web');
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

// ---- repository ownership ----

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

function gitRepoIn(workspace, name) {
  const root = path.join(workspace, name);
  mkdirSync(root, { recursive: true });
  assert.equal(spawnSync('git', ['-C', root, 'init', '-q'], { encoding: 'utf8' }).status, 0);
  return root;
}

function scaffoldWith(workspace, args) {
  return spawnSync(process.execPath, [scaffold, '--workspace', workspace, '--hub', path.join(workspace, '.agents'), '--project', 'ShopFlow', ...args], { encoding: 'utf8' });
}

const projectConfig = (workspace) => JSON.parse(readFileSync(path.join(workspace, '.agents', '_config', 'project.json'), 'utf8'));
const excludeLines = (root) => {
  const file = path.join(root, '.git', 'info', 'exclude');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n') : [];
};

test('scaffold defaults every repository to team: no repo AGENTS.md, overlay files instead', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-own-default-'));
  const api = gitRepoIn(workspace, 'api');
  const result = scaffoldWith(workspace, ['--repos', 'api']);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(existsSync(path.join(api, 'AGENTS.md')), false);
  assert.ok(existsSync(path.join(api, 'CLAUDE.local.md')));
  assert.deepEqual(projectConfig(workspace).repositories.map((entry) => entry.ownership), ['team']);
  assert.match(readFileSync(path.join(workspace, '.agents', 'context', 'api', 'overlay.md'), 'utf8'), /hub rules/i);
});

test('--ownership personal makes every repository personal and creates a missing AGENTS.md only', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-own-personal-'));
  const api = gitRepoIn(workspace, 'api');
  const web = gitRepoIn(workspace, 'web');
  writeFileSync(path.join(web, 'AGENTS.md'), 'Human rules.\n');
  const result = scaffoldWith(workspace, ['--repos', 'api,web', '--ownership', 'personal']);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(readFileSync(path.join(api, 'AGENTS.md'), 'utf8'), /api/);
  assert.equal(readFileSync(path.join(web, 'AGENTS.md'), 'utf8'), 'Human rules.\n');
  assert.deepEqual(projectConfig(workspace).repositories.map((entry) => entry.ownership), ['personal', 'personal']);
  assert.equal(existsSync(path.join(workspace, '.agents', 'context', 'api', 'overlay.md')), false);
});

test('--repos entries may carry :team or :personal, and the flag only fills the gaps', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-own-mixed-'));
  const api = gitRepoIn(workspace, 'api');
  const web = gitRepoIn(workspace, 'web');
  const docs = gitRepoIn(workspace, 'docs');
  const result = scaffoldWith(workspace, ['--repos', 'api:team,web:personal,docs', '--ownership', 'personal']);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(projectConfig(workspace).repositories.map((entry) => [entry.id, entry.path, entry.ownership]), [['api', 'api', 'team'], ['web', 'web', 'personal'], ['docs', 'docs', 'personal']]);
  assert.equal(existsSync(path.join(api, 'AGENTS.md')), false);
  assert.ok(existsSync(path.join(web, 'AGENTS.md')));
  assert.ok(existsSync(path.join(docs, 'AGENTS.md')));
});

test('a freshly scaffolded mixed hub passes doctor with no errors', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-own-mixed-doctor-'));
  gitRepoIn(workspace, 'a');
  gitRepoIn(workspace, 'b');
  const result = scaffoldWith(workspace, ['--repos', 'a:team,b:personal']);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const doctor = spawnSync(process.execPath, [path.join(workspace, '.agents', '_tools', 'hub.mjs'), 'doctor'], { encoding: 'utf8' });
  assert.equal(doctor.status, 0, doctor.stderr);
  assert.doesNotMatch(doctor.stderr, /^- /m);
});

test('an unknown ownership type exits 2 with usage and writes nothing', () => {
  for (const args of [['--repos', 'api', '--ownership', 'shared'], ['--repos', 'api:shared']]) {
    const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-own-bad-'));
    gitRepoIn(workspace, 'api');
    const result = scaffoldWith(workspace, args);

    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, /Usage: .*scaffold\.mjs/);
    assert.match(result.stderr, /--ownership/);
    assert.equal(existsSync(path.join(workspace, '.agents')), false);
    assert.equal(existsSync(path.join(workspace, 'AGENTS.md')), false);
  }
});

test('the repository .agents link is excluded for both types, never when tracked, and without duplicates', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-own-exclude-'));
  const api = gitRepoIn(workspace, 'api');
  const web = gitRepoIn(workspace, 'web');
  assert.equal(scaffoldWith(workspace, ['--repos', 'api:team,web:personal']).status, 0);
  assert.equal(scaffoldWith(workspace, ['--repos', 'api:team,web:personal']).status, 0);

  for (const root of [api, web]) assert.equal(excludeLines(root).filter((line) => line === '/.agents').length, 1, root);
  const status = spawnSync('git', ['-C', api, 'status', '--porcelain'], { encoding: 'utf8' }).stdout;
  assert.doesNotMatch(status, /\.agents/);

  const tracked = mkdtempSync(path.join(tmpdir(), 'letgo-own-tracked-'));
  const root = gitRepoIn(tracked, 'api');
  mkdirSync(path.join(root, '.agents'));
  writeFileSync(path.join(root, '.agents', 'keep.md'), 'x\n');
  spawnSync('git', ['-C', root, 'add', '.agents/keep.md'], { encoding: 'utf8' });
  assert.equal(scaffoldWith(tracked, ['--repos', 'api']).status, 0);
  assert.equal(excludeLines(root).includes('/.agents'), false);
});

test('a nested repository .agents exclude is anchored at the git top level', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-own-nested-'));
  gitRepoIn(workspace, 'mono');
  mkdirSync(path.join(workspace, 'mono', 'services', 'api'), { recursive: true });
  assert.equal(scaffoldWith(workspace, ['--repos', 'mono/services/api']).status, 0);
  assert.ok(excludeLines(path.join(workspace, 'mono')).includes('/services/api/.agents'));
});

test('scaffold never overwrites an existing overlay source and a second run writes nothing new', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-own-idem-'));
  gitRepoIn(workspace, 'api');
  mkdirSync(path.join(workspace, '.agents', 'context', 'api'), { recursive: true });
  writeFileSync(path.join(workspace, '.agents', 'context', 'api', 'overlay.md'), 'My rules.\n');
  assert.equal(scaffoldWith(workspace, ['--repos', 'api']).status, 0);
  assert.equal(readFileSync(path.join(workspace, '.agents', 'context', 'api', 'overlay.md'), 'utf8'), 'My rules.\n');

  const rerun = scaffoldWith(workspace, ['--repos', 'api']);
  assert.equal(rerun.status, 0, rerun.stderr);
  const writes = rerun.stdout.split('\n').filter((line) => line.startsWith('[write]') && !line.includes('.checksums.json'));
  assert.deepEqual(writes, []);
  assert.deepEqual(rerun.stdout.split('\n').filter((line) => line.startsWith('[own  ]')), [], 'a second run must not re-apply ownership actions');
  assert.match(rerun.stdout, /0 file\(s\) created/);
});

test('the root AGENTS.md links a repository AGENTS.md only when that file exists after ownership is applied', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-own-links-'));
  gitRepoIn(workspace, 'plain');
  const owned = gitRepoIn(workspace, 'owned');
  writeFileSync(path.join(owned, 'AGENTS.md'), 'Team rules.\n');
  gitRepoIn(workspace, 'mine');
  const result = scaffoldWith(workspace, ['--repos', 'plain:team,owned:team,mine:personal']);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const root = readFileSync(path.join(workspace, 'AGENTS.md'), 'utf8');
  assert.doesNotMatch(root, /plain\/AGENTS\.md/);
  assert.match(root, /`plain`/);
  assert.match(root, /\(\.\/owned\/AGENTS\.md\)/);
  assert.match(root, /\(\.\/mine\/AGENTS\.md\)/);
});

test('the installed hub copy of ownership.mjs finds its template and creates a personal AGENTS.md', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-own-installed-'));
  const api = gitRepoIn(workspace, 'api');
  assert.equal(scaffoldWith(workspace, ['--repos', 'api']).status, 0);
  const hub = path.join(workspace, '.agents');
  assert.ok(existsSync(path.join(hub, '_tools', 'repo-AGENTS.md.tmpl')));
  const manifest = JSON.parse(readFileSync(path.join(hub, '_tools', '.checksums.json'), 'utf8'));
  assert.match(manifest.tools['_tools/repo-AGENTS.md.tmpl'] ?? '', /^[0-9a-f]{12}$/);

  assert.equal(existsSync(path.join(api, 'AGENTS.md')), false);
  const run = spawnSync(process.execPath, [path.join(hub, '_tools', 'hub.mjs'), 'ownership', 'api', 'personal', '--apply'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.match(readFileSync(path.join(api, 'AGENTS.md'), 'utf8'), /api/);
});

test('a scaffolded team repository points every agent at the workspace AGENTS.md', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-own-pointer-'));
  const api = gitRepoIn(workspace, 'api');
  assert.equal(scaffoldWith(workspace, ['--repos', 'api']).status, 0);
  const source = readFileSync(path.join(workspace, '.agents', 'context', 'api', 'overlay.md'), 'utf8');
  assert.ok(!/placeholder/i.test(source));
  for (const text of [source, readFileSync(path.join(api, 'CLAUDE.local.md'), 'utf8'), readFileSync(path.join(api, 'AGENTS.override.md'), 'utf8')]) {
    assert.ok(text.includes('`../AGENTS.md`'), text);
  }
});

// A repository whose id differs from its folder: the overlay source and the plan must agree on the id.
function divergentWorkspace() {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-own-divergent-'));
  const root = gitRepoIn(workspace, 'svc-repo');
  mkdirSync(path.join(workspace, '.agents', '_config'), { recursive: true });
  writeFileSync(path.join(workspace, '.agents', '_config', 'project.json'), `${JSON.stringify({ repositories: [{ id: 'svc', path: 'svc-repo', scopedPaths: [] }] }, null, 2)}\n`);
  return { workspace, root };
}

test('--repos resolved by folder uses the recorded id for the overlay source', () => {
  const { workspace, root } = divergentWorkspace();
  const result = scaffoldWith(workspace, ['--repos', 'svc-repo']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(existsSync(path.join(workspace, '.agents', 'context', 'svc', 'overlay.md')));
  assert.equal(existsSync(path.join(workspace, '.agents', 'context', 'svc-repo')), false);
  assert.ok(readFileSync(path.join(root, 'CLAUDE.local.md'), 'utf8').includes('context/svc/overlay.md'));
});

test('scaffold prints each team overlay line once', () => {
  const { workspace } = divergentWorkspace();
  const result = scaffoldWith(workspace, ['--repos', 'svc-repo']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const lines = result.stdout.split('\n').filter((line) => line.startsWith('[own  ] '));
  assert.ok(lines.length > 0);
  assert.equal(new Set(lines).size, lines.length, lines.join('\n'));
  assert.ok(!lines.some((line) => line.includes('refresh hub rules')), 'a fresh scaffold writes each overlay once, it does not rewrite it');
});

test('--repos id:personal resolves to the recorded folder and applies the type', () => {
  const { workspace, root } = divergentWorkspace();
  const result = scaffoldWith(workspace, ['--repos', 'svc:personal']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(existsSync(path.join(root, 'AGENTS.md')));
  assert.equal(projectConfig(workspace).repositories[0].ownership, 'personal');
});

test('a --repos entry that matches nothing, or whose folder is missing, prints a skip line naming it', () => {
  const { workspace } = divergentWorkspace();
  const json = path.join(workspace, '.agents', '_config', 'project.json');
  writeFileSync(json, `${JSON.stringify({ repositories: [{ id: 'svc', path: 'svc-repo' }, { id: 'gone', path: 'gone-dir' }] })}\n`);
  const result = scaffoldWith(workspace, ['--repos', 'ghost,gone']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /\[skip \] ghost\b/);
  assert.match(result.stdout, /add \{ "id": "ghost", "path": "<path>" \} to _config\/project\.json repositories, then re-run/);
  assert.match(result.stdout, /\[skip \] gone\b/);
});

test('scaffold never removes overlays: it applies the rest and prints the exact command for the removals', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-own-noremove-'));
  const api = gitRepoIn(workspace, 'api');
  assert.equal(scaffoldWith(workspace, ['--repos', 'api']).status, 0);
  const result = scaffoldWith(workspace, ['--repos', 'api:personal']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(existsSync(path.join(api, 'CLAUDE.local.md')), 'the overlay stays');
  assert.ok(existsSync(path.join(api, 'AGENTS.md')), 'non-removal actions still apply');
  assert.match(result.stdout, /api\/CLAUDE\.local\.md/);
  assert.ok(result.stdout.includes(`node ${path.join(workspace, '.agents')}/_tools/hub.mjs ownership api personal --apply`), result.stdout);
});

test('ownership --apply adds the .agents exclude for an untracked link', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-own-apply-'));
  const api = gitRepoIn(workspace, 'api');
  assert.equal(scaffoldWith(workspace, ['--repos', 'api']).status, 0);
  writeFileSync(path.join(api, '.git', 'info', 'exclude'), '');
  const run = spawnSync(process.execPath, [path.join(workspace, '.agents', '_tools', 'hub.mjs'), 'ownership', 'api', 'personal', '--apply'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.ok(excludeLines(api).includes('/.agents'));
});
