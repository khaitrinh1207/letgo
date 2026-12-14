import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';

const scripts = path.resolve(import.meta.dirname, '..', 'scripts');
const identity = {
  GIT_AUTHOR_NAME: 'letgo-test',
  GIT_AUTHOR_EMAIL: 'letgo-test@example.invalid',
  GIT_COMMITTER_NAME: 'letgo-test',
  GIT_COMMITTER_EMAIL: 'letgo-test@example.invalid',
};
const run = (hub, ...args) => spawnSync(process.execPath, [path.join(scripts, 'hub.mjs'), '--hub', hub, ...args], { encoding: 'utf8', env: { ...process.env, ...identity } });
const buildGraph = (hub) => spawnSync(process.execPath, [path.join(scripts, 'graph.mjs'), 'build', '--hub', hub], { encoding: 'utf8' });
const DAY_MS = 86_400_000;

function write(hub, relative, content, { ageDays = 0 } = {}) {
  const file = path.join(hub, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (ageDays) {
    const when = new Date(Date.now() - ageDays * DAY_MS);
    utimesSync(file, when, when);
  }
}

function hubFixture({ withHistory = true } = {}) {
  const hub = path.join(mkdtempSync(path.join(tmpdir(), 'letgo-compaction-')), '.agents');
  const plan = 'plans/sample-feature';
  write(hub, `${plan}/current-context.md`, '# Current context\n\nWork continues.\n');
  write(hub, `${plan}/implementation-map.md`, '# Implementation map\n\nCode lives in api/.\n');
  write(hub, `${plan}/topics/sizing.md`, '# Sizing\n\nNotes.\n');
  write(hub, `${plan}/archive/old-round.md`, '# Old round\n');
  const feature = { schemaVersion: 1, id: 'sample-feature', title: 'Sample', lifecycle: 'active', summary: 'Example state.', contextRoutes: { resume: ['current-context.md'], implementation: ['current-context.md', 'implementation-map.md'] }, repositories: [], deliverables: [], artifacts: {} };
  write(hub, `${plan}/feature.yml`, JSON.stringify(feature, null, 2));
  if (withHistory) spawnSync('git', ['-C', hub, 'init', '--quiet']);
  return hub;
}

test('route --json gives each routed document its size and lists the feature documents outside the route', () => {
  const hub = hubFixture();
  const result = run(hub, 'route', 'sample-feature', '--intent', 'implementation', '--json');
  assert.equal(result.status, 0, result.stderr);
  const routed = JSON.parse(result.stdout);
  assert.deepEqual(routed.documents.map((document) => document.path), ['plans/sample-feature/current-context.md', 'plans/sample-feature/implementation-map.md']);
  assert.ok(routed.documents.every((document) => document.tokens > 0));
  assert.equal(routed.totalTokens, routed.documents.reduce((sum, document) => sum + document.tokens, 0));
  assert.deepEqual(routed.outOfRoute.map((document) => document.path), ['plans/sample-feature/topics/sizing.md']);
  assert.equal(run(hub, 'route', 'sample-feature', '--intent', 'implementation').stdout, 'plans/sample-feature/current-context.md\nplans/sample-feature/implementation-map.md\n');
});

test('compact without --apply lists only raw verification data past 14 days and changes nothing', () => {
  const hub = hubFixture();
  write(hub, 'plans/sample-feature/verification/run-1.json', '{"rows":1}\n', { ageDays: 20 });
  write(hub, 'plans/sample-feature/verification/fresh.json', '{"rows":2}\n', { ageDays: 3 });
  write(hub, 'plans/sample-feature/verification/report.md', '# Report\n', { ageDays: 40 });
  write(hub, 'plans/sample-feature/verification/rerun-bench.mjs', 'console.log(1);\n', { ageDays: 40 });
  write(hub, 'plans/sample-feature/verification/seeder/body.xml', '<a/>\n', { ageDays: 40 });
  const result = run(hub, 'compact', 'sample-feature');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /verification\/run-1\.json/);
  assert.doesNotMatch(result.stdout, /fresh\.json|report\.md/);
  assert.doesNotMatch(result.stdout, /rerun-bench\.mjs|body\.xml/, 'scripts and fixtures reproduce the evidence, so they stay');
  assert.match(result.stdout, /--apply/);
  assert.ok(existsSync(path.join(hub, 'plans/sample-feature/verification/run-1.json')));
});

test('compact --apply commits the raw files, removes them, and indexes the commit that still holds them', () => {
  const hub = hubFixture();
  const raw = '{"rows":[1,2,3]}\n';
  write(hub, 'plans/sample-feature/verification/runs/run-1.json', raw, { ageDays: 30 });
  const result = run(hub, 'compact', 'sample-feature', '--apply');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(path.join(hub, 'plans/sample-feature/verification/runs/run-1.json')), false);
  const index = readFileSync(path.join(hub, 'plans/sample-feature/verification/raw-index.md'), 'utf8');
  const commit = index.match(/hub\.mjs show ([0-9a-f]{7,}) /)?.[1];
  assert.ok(commit, index);
  assert.match(index, /runs\/run-1\.json/);
  const exported = path.join(path.dirname(hub), 'restored.json');
  assert.equal(run(hub, 'show', commit, 'plans/sample-feature/verification/runs/run-1.json', '--out', exported).status, 0);
  assert.equal(readFileSync(exported, 'utf8'), raw);
  assert.equal(spawnSync('git', ['-C', hub, 'status', '--porcelain'], { encoding: 'utf8' }).stdout, '');
  buildGraph(hub);
  assert.doesNotMatch(run(hub, 'lint').stdout, /raw-index\.md is an orphan/, 'the index is found by its conventional path');
});

test('compact --apply refuses on a hub without history and deletes nothing', () => {
  const hub = hubFixture({ withHistory: false });
  write(hub, 'plans/sample-feature/verification/run-1.json', '{}\n', { ageDays: 30 });
  const result = run(hub, 'compact', 'sample-feature', '--apply');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no history/);
  assert.ok(existsSync(path.join(hub, 'plans/sample-feature/verification/run-1.json')));
});

const commitAll = (hub, message = 'seed') => {
  spawnSync('git', ['-C', hub, 'add', '-A', '-f'], { encoding: 'utf8' });
  const result = spawnSync('git', ['-C', hub, 'commit', '--quiet', '-m', message], { encoding: 'utf8', env: { ...process.env, ...identity } });
  assert.equal(result.status, 0, result.stderr);
};
const lintOutput = (hub) => {
  buildGraph(hub);
  return run(hub, 'lint').stdout;
};

test('lint reports run scratch left behind', () => {
  const hub = hubFixture();
  write(hub, 'plans/sample-feature/work/01-demo/.sdd/progress.md', '# Ledger\n', { ageDays: 20 });
  write(hub, 'plans/sample-feature/work/02-live/.sdd/progress.md', '# Ledger\n', { ageDays: 1 });
  const output = lintOutput(hub);
  assert.match(output, /plans\/sample-feature\/work\/01-demo\/\.sdd: run scratch untouched for 20 days/);
  assert.doesNotMatch(output, /02-live\/\.sdd/, 'live run scratch is neither stale nor hub context');
});

test('lint reports raw files tracked outside draft/', () => {
  const hub = hubFixture();
  write(hub, 'plans/sample-feature/work/01-r/qc/shot.png', 'png');
  commitAll(hub);
  const output = lintOutput(hub);
  assert.match(output, /1 raw file\(s\) tracked by git/);
  assert.match(output, /hub\.mjs compact sample-feature --apply/);
});

test('lint reports a tracked file even when draft/ now ignores it', () => {
  const hub = hubFixture();
  write(hub, 'plans/sample-feature/work/01-r/draft/a.json', '{}');
  commitAll(hub);
  write(hub, '.gitignore', 'draft/\n');
  assert.match(lintOutput(hub), /work\/01-r\/draft\/a\.json/);
});

test('lint does not count tooling fixtures under skills/ as raw output', () => {
  const hub = hubFixture();
  write(hub, 'skills/sample-skill/fixtures/a.json', '{}');
  commitAll(hub);
  assert.doesNotMatch(lintOutput(hub), /tracked by git/);
});

test('lint reports a draft untouched for 31 days', () => {
  const hub = hubFixture();
  write(hub, 'plans/sample-feature/work/01-r/draft/a.png', 'png', { ageDays: 31 });
  const output = lintOutput(hub);
  assert.match(output, /untouched for 31 days/);
  assert.match(output, /hub\.mjs drafts prune/);
});

test('lint reports evidence over its caps and ignores Markdown there', () => {
  const hub = hubFixture();
  write(hub, 'plans/sample-feature/work/01-r/evidence/big.png', Buffer.alloc(600 * 1024));
  write(hub, 'plans/sample-feature/work/01-r/evidence/notes.md', Buffer.alloc(600 * 1024, 'a'));
  const output = lintOutput(hub);
  assert.match(output, /big\.png.*over 512 KB/);
  assert.doesNotMatch(output, /notes\.md.*over 512 KB/);
});

test('hub budget ignores draft/', () => {
  const hub = hubFixture();
  write(hub, 'plans/sample-feature/work/01-r/draft/big.bin', Buffer.alloc(25 * 1024 * 1024));
  write(hub, 'plans/sample-feature/topics/one.bin', Buffer.alloc(1024 * 1024));
  assert.doesNotMatch(lintOutput(hub), /MB of files outside \.git/);
});

test('lint reports tracked raw files outside any feature', () => {
  const hub = hubFixture();
  write(hub, '_config/project.json', JSON.stringify({ workspace: 'sample', topLevelExtensions: ['reports'] }));
  write(hub, 'reports/proof/a.png', 'png');
  write(hub, 'plans/_topic/backup/b.json', '{}');
  write(hub, 'package.json', '{}');
  commitAll(hub);
  const lines = lintOutput(hub).split('\n').filter((line) => line.includes('tracked by git'));
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], /reports\/proof\/a\.png/);
  assert.match(lines[0], /plans\/_topic\/backup\/b\.json/);
  assert.doesNotMatch(lines[0], /project\.json|package\.json/, 'config and manifests are source, not raw output');
});

test('lint reports a work run over its size', () => {
  const hub = hubFixture();
  write(hub, 'plans/sample-feature/work/01-r/data/big.dat', Buffer.alloc(60 * 1024 * 1024));
  commitAll(hub);
  assert.match(lintOutput(hub), /work\/01-r: 60 MB tracked, over 50 MB/);
});

test('lint reports a hub larger than its storage budget', () => {
  const hub = hubFixture();
  write(hub, 'plans/sample-feature/verification/big.bin', Buffer.alloc(21 * 1024 * 1024));
  buildGraph(hub);
  assert.match(run(hub, 'lint').stdout, /hub holds \d+ MB .*over 20 MB/);
});

test('a hub sets its own storage budget in _config/project.json', () => {
  const hub = hubFixture();
  write(hub, '_config/project.json', JSON.stringify({ workspace: 'sample', budgets: { hubMegabytes: 50 } }));
  write(hub, 'plans/sample-feature/verification/big.bin', Buffer.alloc(21 * 1024 * 1024));
  buildGraph(hub);
  assert.doesNotMatch(run(hub, 'lint').stdout, /hub holds \d+ MB/);
});

test('lint reports an evidence folder over 5 MB although each file is under its cap', () => {
  const hub = hubFixture();
  for (let index = 0; index < 11; index += 1) write(hub, `plans/sample-feature/work/01-r/evidence/shot-${index}.png`, Buffer.alloc(500 * 1024));
  const output = lintOutput(hub);
  assert.match(output, /work\/01-r\/evidence: \d+ MB of evidence, over 5 MB/);
  assert.doesNotMatch(output, /over 512 KB/);
});

test('budgets.draftDays and budgets.workRunMegabytes override their defaults', () => {
  const hub = hubFixture();
  write(hub, '_config/project.json', JSON.stringify({ workspace: 'sample', budgets: { draftDays: 5, workRunMegabytes: 2 } }));
  write(hub, 'plans/sample-feature/work/01-r/draft/a.png', 'png', { ageDays: 6 });
  write(hub, 'plans/sample-feature/work/01-r/data/big.dat', Buffer.alloc(3 * 1024 * 1024));
  commitAll(hub);
  const output = lintOutput(hub);
  assert.match(output, /untouched for 6 days/);
  assert.match(output, /work\/01-r: 3 MB tracked, over 2 MB/);
});

test('a draft is aged by its newest file', () => {
  const hub = hubFixture();
  write(hub, 'plans/sample-feature/work/01-r/draft/old.png', 'png', { ageDays: 40 });
  write(hub, 'plans/sample-feature/work/01-r/draft/new.png', 'png');
  assert.doesNotMatch(lintOutput(hub), /draft untouched/);
});
