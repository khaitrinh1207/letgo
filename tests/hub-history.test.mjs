import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';

const cli = path.resolve(import.meta.dirname, '..', 'scripts', 'hub.mjs');
const identity = {
  GIT_AUTHOR_NAME: 'letgo-test',
  GIT_AUTHOR_EMAIL: 'letgo-test@example.invalid',
  GIT_COMMITTER_NAME: 'letgo-test',
  GIT_COMMITTER_EMAIL: 'letgo-test@example.invalid',
};

function hubFixture({ withHistory = true } = {}) {
  const hub = mkdtempSync(path.join(tmpdir(), 'letgo-history-'));
  mkdirSync(path.join(hub, 'plans', 'sample-feature'), { recursive: true });
  writeFileSync(path.join(hub, 'plans', 'sample-feature', 'current-context.md'), '# Current context\n\nFirst state.\n');
  writeFileSync(path.join(hub, 'plans', 'sample-feature', 'feature.yml'), '{}\n');
  if (withHistory) spawnSync('git', ['-C', hub, 'init', '--quiet'], { env: { ...process.env, ...identity } });
  return hub;
}

function run(hub, ...args) {
  return spawnSync(process.execPath, [cli, '--hub', hub, ...args], { encoding: 'utf8', env: { ...process.env, ...identity } });
}

const commitCount = (hub) => Number(spawnSync('git', ['-C', hub, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).stdout.trim() || 0);
const jwtExpiringAt = (epochSeconds) => ['eyJhbGciOiJIUzI1NiJ9', Buffer.from(JSON.stringify({ sub: 'fixture-user', exp: epochSeconds })).toString('base64url'), 'c2lnbmF0dXJlLXNpZ25hdHVyZQ'].join('.');

test('checkpoint commits every hub change and is a no-op when nothing changed', () => {
  const hub = hubFixture();
  const first = run(hub, 'checkpoint');
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /checkpoint: 2 file\(s\) in plans\/sample-feature/);
  assert.equal(commitCount(hub), 1);
  const second = run(hub, 'checkpoint');
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /Nothing to checkpoint/);
  assert.equal(commitCount(hub), 1);
});

test('checkpoint --auto stays silent and succeeds on a hub without history', () => {
  const hub = hubFixture({ withHistory: false });
  const result = run(hub, 'checkpoint', '--auto');
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

test('checkpoint refuses live secrets, records why, and leaves nothing staged', () => {
  const hub = hubFixture();
  const future = Math.floor(Date.now() / 1000) + 86_400;
  writeFileSync(path.join(hub, 'plans', 'sample-feature', 'notes.md'), `token ${jwtExpiringAt(future)}\nmongodb://admin:hunter2secret@10.0.0.1:27017\n`);
  const result = run(hub, 'checkpoint');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /notes\.md:1 live JWT/);
  assert.match(result.stderr, /notes\.md:2 connection string with a password/);
  assert.equal(commitCount(hub), 0);
  assert.equal(spawnSync('git', ['-C', hub, 'diff', '--cached', '--name-only'], { encoding: 'utf8' }).stdout, '');
  assert.ok(existsSync(path.join(hub, '.git', 'letgo-checkpoint-blocked.json')));
  assert.match(run(hub, 'lint').stdout, /checkpoint has been refusing since .* 2 secret-shaped value/);

  const automatic = run(hub, 'checkpoint', '--auto');
  assert.equal(automatic.status, 0);
  assert.equal(automatic.stderr, '');
});

test('checkpoint accepts expired tokens and placeholder passwords', () => {
  const hub = hubFixture();
  const past = Math.floor(Date.now() / 1000) - 86_400;
  writeFileSync(path.join(hub, 'plans', 'sample-feature', 'notes.md'), `old ${jwtExpiringAt(past)}\nmongodb://admin:<pwd>@10.0.0.1\nmongodb://admin:***@10.0.0.2\npostgres://app:\${DB_PASSWORD}@db\n`);
  const result = run(hub, 'checkpoint', '--message', 'Record the bench notes');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Record the bench notes/);
  assert.equal(commitCount(hub), 1);
});

test('history lists commits for a feature or a file, and --deleted lists removals', () => {
  const hub = hubFixture();
  run(hub, 'checkpoint', '--message', 'First state');
  writeFileSync(path.join(hub, 'plans', 'sample-feature', 'current-context.md'), '# Current context\n\nSecond state.\n');
  run(hub, 'checkpoint', '--message', 'Second state');
  rmSync(path.join(hub, 'plans', 'sample-feature', 'feature.yml'));
  run(hub, 'checkpoint', '--message', 'Drop the manifest');

  const byFile = run(hub, 'history', 'plans/sample-feature/current-context.md');
  assert.equal(byFile.status, 0, byFile.stderr);
  assert.match(byFile.stdout, /Second state[\s\S]*First state/);
  assert.doesNotMatch(byFile.stdout, /Drop the manifest/);

  const byRepositoryPath = run(hub, 'history', '.agents/plans/sample-feature/current-context.md');
  assert.match(byRepositoryPath.stdout, /Second state/);

  const deleted = run(hub, 'history', 'plans/sample-feature', '--deleted');
  assert.match(deleted.stdout, /Drop the manifest/);
  assert.match(deleted.stdout, /D\s+plans\/sample-feature\/feature\.yml/);
  assert.doesNotMatch(deleted.stdout, /Second state/);
});

test('show reads an earlier version with line numbers, resolves deleted files, pages and exports', () => {
  const hub = hubFixture();
  run(hub, 'checkpoint', '--message', 'First state');
  const firstHash = spawnSync('git', ['-C', hub, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(path.join(hub, 'plans', 'sample-feature', 'current-context.md'), `# Current context\n\n${Array.from({ length: 700 }, (_, index) => `line ${index + 1}`).join('\n')}\n`);
  run(hub, 'checkpoint', '--message', 'Long state');
  rmSync(path.join(hub, 'plans', 'sample-feature', 'current-context.md'));
  run(hub, 'checkpoint', '--message', 'Remove the context');
  const removalHash = spawnSync('git', ['-C', hub, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).stdout.trim();

  const earlier = run(hub, 'show', firstHash, 'plans/sample-feature/current-context.md');
  assert.equal(earlier.status, 0, earlier.stderr);
  assert.match(earlier.stdout, /^\s+3\tFirst state\.$/m);

  const deletedVersion = run(hub, 'show', removalHash, 'plans/sample-feature/current-context.md');
  assert.equal(deletedVersion.status, 0, deletedVersion.stderr);
  assert.match(deletedVersion.stdout, /deleted in .*showing the version just before it/);
  assert.match(deletedVersion.stdout, /page 1\/3/);
  assert.match(deletedVersion.stdout, /next page: .*--page 2/);
  const lastPage = run(hub, 'show', removalHash, 'plans/sample-feature/current-context.md', '--page', '3');
  assert.match(lastPage.stdout, /line 700$/m);

  const summary = run(hub, 'show', removalHash);
  assert.match(summary.stdout, /Remove the context/);
  assert.match(summary.stdout, /D\s+plans\/sample-feature\/current-context\.md/);

  const exported = path.join(hub, '..', `${path.basename(hub)}-export.md`);
  const out = run(hub, 'show', firstHash, 'plans/sample-feature/current-context.md', '--out', exported);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(readFileSync(exported, 'utf8'), '# Current context\n\nFirst state.\n');

  const unknown = run(hub, 'show', 'deadbeef', 'plans/sample-feature/current-context.md');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /not a commit in the hub history/);
});

test('doctor accepts the hub history entries at the top level', () => {
  const hub = hubFixture();
  writeFileSync(path.join(hub, '.gitignore'), 'plugins/\n.env.agents\ndraft/\n');
  writeFileSync(path.join(hub, '.ignore'), '**/*.jsonl\n');
  writeFileSync(path.join(hub, '.env.agents'), 'API_KEY=local-secret\n');
  rmSync(path.join(hub, 'plans', 'sample-feature'), { recursive: true });
  const result = run(hub, 'doctor');
  assert.equal(result.status, 0, result.stderr);
});

test('doctor flags an unignored .env.agents and checkpoint refuses to commit it', () => {
  const hub = hubFixture();
  rmSync(path.join(hub, 'plans', 'sample-feature'), { recursive: true });
  writeFileSync(path.join(hub, '.env.agents'), 'CF_ACCESS_CLIENT_SECRET=not-a-jwt-but-still-secret\n');

  const doctorResult = run(hub, 'doctor');
  assert.notEqual(doctorResult.status, 0, 'doctor must reject unignored .env.agents in a git-tracked hub');
  assert.match(doctorResult.stderr, /\.env\.agents/);

  const cpResult = run(hub, 'checkpoint', '--message', 'Must refuse env file');
  assert.equal(cpResult.status, 1);
  assert.match(cpResult.stderr, /\.env\.agents/);
  const staged = spawnSync('git', ['-C', hub, 'diff', '--cached', '--name-only'], { encoding: 'utf8' }).stdout.trim();
  assert.equal(staged, '', 'refused checkpoint must leave nothing staged');
});

// A2: new raw files only under draft/ or evidence/, or declared in rawFileExemptions
const stagedNames = (hub) => spawnSync('git', ['-C', hub, 'diff', '--cached', '--name-only'], { encoding: 'utf8' }).stdout.trim();
const put = (hub, relative, content) => {
  mkdirSync(path.dirname(path.join(hub, relative)), { recursive: true });
  writeFileSync(path.join(hub, relative), content);
};

test('checkpoint refuses a new raw file outside draft/ and evidence/ and says where to put it', () => {
  const hub = hubFixture();
  put(hub, 'plans/sample-feature/work/01-r/qc/shot.png', 'png');
  put(hub, 'plans/sample-feature/notes.md', '# Notes\n');
  const result = run(hub, 'checkpoint');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /qc\/shot\.png/);
  assert.match(result.stderr, /draft\/<YYYY-MM-DD>-<slug>\//);
  assert.match(result.stderr, /evidence\//);
  assert.match(result.stderr, /rawFileExemptions/);
  assert.equal(commitCount(hub), 0);
  assert.equal(stagedNames(hub), '');
  const auto = run(hub, 'checkpoint', '--auto');
  assert.equal(auto.status, 0);
  assert.equal(auto.stderr, '');
  assert.equal(commitCount(hub), 1, 'auto commits the allowed files and leaves the raw one out');
  assert.doesNotMatch(spawnSync('git', ['-C', hub, 'show', '--name-only', '--format=', 'HEAD'], { encoding: 'utf8' }).stdout, /shot\.png/);
});

test('checkpoint lists at most 10 refused raw files', () => {
  const hub = hubFixture();
  for (let index = 0; index < 12; index += 1) put(hub, `plans/sample-feature/out/r${index}.json`, '{}');
  const result = run(hub, 'checkpoint');
  assert.equal(result.status, 1);
  assert.equal(result.stderr.match(/r\d+\.json/g).length, 10);
});

test('checkpoint accepts a new raw file under evidence/, an exempt path, or outside the content scopes', () => {
  const hub = hubFixture();
  put(hub, '_config/project.json', JSON.stringify({ rawFileExemptions: [{ path: 'plans/sample-feature/ledger', reason: 'live ledger' }] }));
  put(hub, 'plans/sample-feature/evidence/shot.png', 'png');
  put(hub, 'plans/sample-feature/ledger/state.json', '{}');
  put(hub, 'package.json', '{}');
  const result = run(hub, 'checkpoint');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(commitCount(hub), 1);
});

test('checkpoint --auto commits the allowed changes, unstages only the stray raw file and records why', () => {
  const hub = hubFixture();
  put(hub, 'plans/sample-feature/out/state.json', '{"n":1}');
  spawnSync('git', ['-C', hub, 'add', '-A'], { encoding: 'utf8' });
  spawnSync('git', ['-C', hub, 'commit', '--quiet', '-m', 'seed'], { encoding: 'utf8', env: { ...process.env, ...identity } });
  put(hub, 'plans/sample-feature/out/state.json', '{"n":2}');
  put(hub, 'plans/sample-feature/out/stray.png', 'png');
  const auto = run(hub, 'checkpoint', '--auto');
  assert.equal(auto.status, 0);
  assert.equal(auto.stderr, '');
  assert.equal(commitCount(hub), 2);
  assert.equal(spawnSync('git', ['-C', hub, 'show', '--name-only', '--format=', 'HEAD'], { encoding: 'utf8' }).stdout.trim(), 'plans/sample-feature/out/state.json');
  assert.equal(stagedNames(hub), '');
  assert.ok(existsSync(path.join(hub, 'plans/sample-feature/out/stray.png')), 'the file stays on disk');
  assert.match(run(hub, 'lint').stdout, /checkpoint left out 1 new raw file\(s\).*out\/stray\.png/);
  rmSync(path.join(hub, 'plans/sample-feature/out/stray.png'));
  assert.equal(run(hub, 'checkpoint', '--auto').status, 0);
  assert.doesNotMatch(run(hub, 'lint').stdout, /checkpoint left out/);
});

test('checkpoint --auto treats file names literally: a stray [ab].json does not untrack a.json', () => {
  const hub = hubFixture();
  put(hub, 'plans/sample-feature/out/a.json', '{"n":1}');
  spawnSync('git', ['-C', hub, 'add', '-A'], { encoding: 'utf8' });
  spawnSync('git', ['-C', hub, 'commit', '--quiet', '-m', 'seed'], { encoding: 'utf8', env: { ...process.env, ...identity } });
  put(hub, 'plans/sample-feature/out/a.json', '{"n":2}');
  put(hub, 'plans/sample-feature/out/[ab].json', '{}');
  assert.equal(run(hub, 'checkpoint', '--auto').status, 0);
  const tracked = spawnSync('git', ['-C', hub, 'ls-files'], { encoding: 'utf8' }).stdout;
  assert.match(tracked, /out\/a\.json/);
  assert.doesNotMatch(tracked, /\[ab\]/);
  assert.equal(spawnSync('git', ['-C', hub, 'show', '--format=', '--name-status', 'HEAD'], { encoding: 'utf8' }).stdout.trim(), 'M\tplans/sample-feature/out/a.json');
});

test('one --auto run that hits a secret and a stray raw file keeps both in the marker', () => {
  const hub = hubFixture();
  put(hub, 'plans/sample-feature/out/stray.png', 'png');
  put(hub, 'plans/sample-feature/notes.md', `-----BEGIN ${'RSA'} PRIVATE KEY-----\n`);
  assert.equal(run(hub, 'checkpoint', '--auto').status, 0);
  const marker = JSON.parse(readFileSync(path.join(hub, '.git', 'letgo-checkpoint-blocked.json'), 'utf8'));
  assert.equal(marker.secrets.length, 1);
  assert.deepEqual(marker.rawFiles, ['plans/sample-feature/out/stray.png']);
  const lint = run(hub, 'lint').stdout;
  assert.match(lint, /secret-shaped/);
  assert.match(lint, /left out 1 new raw file/);
});

test('a nested topLevelExtensions entry puts its raw files in the checkpoint scope', () => {
  const hub = hubFixture();
  put(hub, '_config/project.json', JSON.stringify({ topLevelExtensions: ['reports/proof'] }));
  put(hub, 'reports/proof/a.json', '{}');
  put(hub, 'reports/other/b.json', '{}');
  const result = run(hub, 'checkpoint');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /reports\/proof\/a\.json/);
  assert.doesNotMatch(result.stderr, /reports\/other/);
});

test('checkpoint lets an already tracked raw file keep changing', () => {
  const hub = hubFixture();
  put(hub, 'plans/sample-feature/out/state.json', '{"n":1}');
  spawnSync('git', ['-C', hub, 'add', '-A'], { encoding: 'utf8' });
  spawnSync('git', ['-C', hub, 'commit', '--quiet', '-m', 'seed'], { encoding: 'utf8', env: { ...process.env, ...identity } });
  put(hub, 'plans/sample-feature/out/state.json', '{"n":2}');
  const result = run(hub, 'checkpoint');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(commitCount(hub), 2);
});
