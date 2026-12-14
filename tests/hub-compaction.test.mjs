import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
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

const commitAll = (hub, message = 'seed') => {
  spawnSync('git', ['-C', hub, 'add', '-A', '-f'], { encoding: 'utf8' });
  const result = spawnSync('git', ['-C', hub, 'commit', '--quiet', '-m', message], { encoding: 'utf8', env: { ...process.env, ...identity } });
  assert.equal(result.status, 0, result.stderr);
};
const gitOut = (hub, ...gitArgs) => spawnSync('git', ['-C', hub, ...gitArgs], { encoding: 'utf8' }).stdout;

test('compact dry run lists moves and changes nothing', () => {
  const hub = hubFixture();
  write(hub, '.gitignore', 'draft/\n');
  write(hub, 'plans/sample-feature/work/01-r/qc/shot.png', 'png');
  write(hub, 'plans/sample-feature/verification/report.md', '# Report\n');
  write(hub, 'plans/sample-feature/work/01-r/draft/old.png', 'png');
  commitAll(hub);
  const result = run(hub, 'compact', 'sample-feature');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /qc\/shot\.png → work\/01-r\/draft\/qc\/shot\.png/);
  assert.match(result.stdout, /work\/01-r\/draft\/old\.png \(untrack, stays in draft\/\)/);
  assert.doesNotMatch(result.stdout, /report\.md/);
  assert.match(result.stdout, /--apply/);
  assert.ok(existsSync(path.join(hub, 'plans/sample-feature/work/01-r/qc/shot.png')));
});

test('compact --apply moves raw into draft/ and the commit holds no new blob', () => {
  const hub = hubFixture();
  write(hub, '.gitignore', 'draft/\n');
  write(hub, 'plans/sample-feature/work/01-r/qc/shot.png', 'png');
  write(hub, 'plans/sample-feature/verification/runs/run-1.json', '{"rows":1}\n');
  write(hub, 'plans/sample-feature/verification/rerun-bench.mjs', 'console.log(1);\n');
  write(hub, 'plans/sample-feature/verification/seeder/body.xml', '<a/>\n');
  write(hub, 'plans/sample-feature/evidence/x.png', 'png');
  commitAll(hub);
  const result = run(hub, 'compact', 'sample-feature', '--apply');
  assert.equal(result.status, 0, result.stderr);
  for (const kept of ['verification/rerun-bench.mjs', 'verification/seeder/body.xml', 'evidence/x.png']) {
    assert.ok(existsSync(path.join(hub, 'plans/sample-feature', kept)), `${kept} stays in place`);
  }
  const moved = 'plans/sample-feature/work/01-r/draft/qc/shot.png';
  assert.equal(readFileSync(path.join(hub, moved), 'utf8'), 'png');
  assert.ok(existsSync(path.join(hub, 'plans/sample-feature/draft/verification/runs/run-1.json')));
  assert.equal(existsSync(path.join(hub, 'plans/sample-feature/work/01-r/qc/shot.png')), false);
  assert.doesNotMatch(gitOut(hub, 'ls-files'), /shot\.png|run-1\.json/);
  const stat = gitOut(hub, 'log', '-1', '--name-status', '--format=%s');
  assert.match(stat, /moved to draft\//);
  assert.doesNotMatch(stat, /into history/);
  assert.equal(stat.split('\n').filter((line) => /^A\t/.test(line)).map((line) => line.split('\t')[1]).join(), 'plans/sample-feature/verification/raw-index.md');
  assert.equal(gitOut(hub, 'status', '--porcelain'), '');
  const index = readFileSync(path.join(hub, 'plans/sample-feature/verification/raw-index.md'), 'utf8');
  assert.match(index, /\| `plans\/sample-feature\/work\/01-r\/qc\/shot\.png` \| `plans\/sample-feature\/work\/01-r\/draft\/qc\/shot\.png` \| [0-9a-f]{7,} \|/);
  assert.doesNotMatch(index, /kept in hub history/);
  const commit = index.match(/shot\.png` \| ([0-9a-f]{7,}) \|/)[1];
  assert.equal(spawnSync('git', ['-C', hub, 'cat-file', '-e', `${commit}:plans/sample-feature/work/01-r/qc/shot.png`]).status, 0, 'the listed commit still holds the old path');
  buildGraph(hub);
  assert.doesNotMatch(run(hub, 'lint').stdout, /raw-index\.md is an orphan/, 'the index is found by its conventional path');
});

test('compact --apply works without git', () => {
  const hub = hubFixture({ withHistory: false });
  write(hub, 'plans/sample-feature/work/01-r/qc/shot.png', 'png');
  const result = run(hub, 'compact', 'sample-feature', '--apply');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(path.join(hub, 'plans/sample-feature/work/01-r/draft/qc/shot.png')));
  assert.equal(existsSync(path.join(hub, 'plans/sample-feature/work/01-r/qc/shot.png')), false);
  assert.equal(existsSync(path.join(hub, '.git')), false);
});

test('compact --apply skips .sdd scratch and files already in draft/ without git', () => {
  const hub = hubFixture({ withHistory: false });
  write(hub, 'plans/sample-feature/work/01-r/.sdd/ledger.json', '{}');
  write(hub, 'plans/sample-feature/work/01-r/draft/kept.png', 'png');
  write(hub, 'plans/sample-feature/work/01-r/qc/shot.png', 'png');
  const result = run(hub, 'compact', 'sample-feature', '--apply');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(path.join(hub, 'plans/sample-feature/work/01-r/.sdd/ledger.json')));
  assert.ok(existsSync(path.join(hub, 'plans/sample-feature/work/01-r/draft/kept.png')));
  assert.equal(existsSync(path.join(hub, 'plans/sample-feature/work/01-r/draft/.sdd')), false);
  assert.ok(existsSync(path.join(hub, 'plans/sample-feature/work/01-r/draft/qc/shot.png')));
});

test('a file moved into draft/ is aged from the move, not from its old mtime', () => {
  const hub = hubFixture({ withHistory: false });
  write(hub, 'plans/sample-feature/work/01-r/qc/shot.png', 'png', { ageDays: 90 });
  assert.equal(run(hub, 'compact', 'sample-feature', '--apply').status, 0);
  const dry = run(hub, 'drafts', 'prune');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^No draft request is older than 30 days\./);
  assert.ok(existsSync(path.join(hub, 'plans/sample-feature/work/01-r/draft/qc/shot.png')));
});

test('compact --apply untracks a tracked file already in draft/ and keeps it on disk', () => {
  const hub = hubFixture();
  write(hub, 'plans/sample-feature/work/01-r/draft/a.json', '{}');
  commitAll(hub);
  write(hub, '.gitignore', 'draft/\n');
  const result = run(hub, 'compact', 'sample-feature', '--apply');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(path.join(hub, 'plans/sample-feature/work/01-r/draft/a.json')));
  assert.doesNotMatch(gitOut(hub, 'ls-files'), /a\.json/);
  assert.match(gitOut(hub, 'log', '-1', '--name-status', '--format=%s'), /D\tplans\/sample-feature\/work\/01-r\/draft\/a\.json/);
  const index = readFileSync(path.join(hub, 'plans/sample-feature/verification/raw-index.md'), 'utf8');
  assert.match(index, /work\/01-r\/draft\/a\.json/);
  assert.doesNotMatch(lintOutput(hub), /tracked by git/);
});

test('compact --apply refuses while draft/ is not git-ignored', () => {
  const hub = hubFixture();
  write(hub, 'plans/sample-feature/work/01-r/qc/shot.png', 'png');
  commitAll(hub);
  const result = run(hub, 'compact', 'sample-feature', '--apply');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /add draft\/ to \.gitignore first/);
  assert.ok(existsSync(path.join(hub, 'plans/sample-feature/work/01-r/qc/shot.png')));
  assert.equal(existsSync(path.join(hub, 'plans/sample-feature/work/01-r/draft')), false);
});

test('compact --apply refuses when only run-level draft/ folders are ignored', () => {
  const hub = hubFixture();
  write(hub, '.gitignore', 'plans/*/work/*/draft/\n');
  write(hub, 'plans/sample-feature/work/01-r/qc/shot.png', 'png');
  commitAll(hub);
  const result = run(hub, 'compact', 'sample-feature', '--apply');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /add draft\/ to \.gitignore first/);
  assert.ok(existsSync(path.join(hub, 'plans/sample-feature/work/01-r/qc/shot.png')));
});

test('drafts prune dry run deletes nothing; --apply deletes only drafts older than the limit', () => {
  const hub = hubFixture();
  write(hub, 'plans/sample-feature/work/01-old/draft/a.png', 'png', { ageDays: 31 });
  write(hub, 'plans/sample-feature/work/02-new/draft/b.png', 'png', { ageDays: 2 });
  const dry = run(hub, 'drafts', 'prune');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /work\/01-old\/draft/);
  assert.doesNotMatch(dry.stdout, /02-new/);
  assert.ok(existsSync(path.join(hub, 'plans/sample-feature/work/01-old/draft/a.png')));
  const applied = run(hub, 'drafts', 'prune', '--apply');
  assert.equal(applied.status, 0, applied.stderr);
  assert.equal(existsSync(path.join(hub, 'plans/sample-feature/work/01-old/draft/a.png')), false);
  assert.ok(existsSync(path.join(hub, 'plans/sample-feature/work/02-new/draft/b.png')));
});

test('drafts prune lists each tracked document line citing a stale entry, in the dry run and with --apply', () => {
  const build = () => {
    const hub = hubFixture();
    write(hub, '.gitignore', 'draft/\n');
    write(hub, 'plans/sample-feature/work/01-old/report.md', '# Report\n\n![shot](draft/2026-10-01-q/a.png)\n');
    write(hub, 'plans/sample-feature/topics/sizing.md', '# Sizing\n\nLine two\nSee `work/01-old/draft/2026-10-01-q/a.png` and work/01-old/draft/loose.jpg\nFresh: work/02-new/draft/b.png\n');
    write(hub, 'plans/sample-feature/archive/old-round.md', '# Old round\n\nwork/01-old/draft/loose.jpg\n');
    write(hub, 'plans/sample-feature/verification/raw-index.md', '# Raw index\n\n| `qc/a.png` | `work/01-old/draft/2026-10-01-q/a.png` | abc |\n');
    commitAll(hub);
    write(hub, 'plans/sample-feature/work/01-old/draft/2026-10-01-q/a.png', 'png', { ageDays: 40 });
    write(hub, 'plans/sample-feature/work/01-old/draft/loose.jpg', 'jpg', { ageDays: 40 });
    write(hub, 'plans/sample-feature/work/02-new/draft/b.png', 'png', { ageDays: 2 });
    return hub;
  };
  // The citing lines follow the entry they cite, sorted by document.
  const citationsAfter = (lines, entry) => {
    const at = lines.findIndex((line) => line.startsWith(`${entry}  `));
    assert.ok(at >= 0, `${entry} is listed`);
    const following = [];
    for (let index = at + 1; lines[index]?.startsWith('  cited by '); index += 1) following.push(lines[index]);
    return following;
  };
  const dropLine = 'Drop these citations in the same change (hub.mjs lint reports the ones left).';
  for (const apply of [false, true]) {
    const hub = build();
    const result = run(hub, 'drafts', 'prune', ...(apply ? ['--apply'] : []));
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.split('\n');
    assert.deepEqual(citationsAfter(lines, 'plans/sample-feature/work/01-old/draft/2026-10-01-q'), [
      '  cited by plans/sample-feature/topics/sizing.md:4',
      '  cited by plans/sample-feature/work/01-old/report.md:3',
    ]);
    assert.deepEqual(citationsAfter(lines, 'plans/sample-feature/work/01-old/draft/loose.jpg'), ['  cited by plans/sample-feature/topics/sizing.md:4']);
    assert.doesNotMatch(result.stdout, /archive|raw-index|02-new/);
    assert.equal(lines.filter((line) => line === dropLine).length, 1);
    assert.equal(lines.filter(Boolean).at(-1), dropLine);
    assert.equal(existsSync(path.join(hub, 'plans/sample-feature/work/01-old/draft/loose.jpg')), !apply);
  }
});

test('drafts prune lists a glob citation that matches a file in a stale entry, and skips fenced code', () => {
  const hub = hubFixture();
  write(hub, '.gitignore', 'draft/\n');
  write(hub, 'plans/sample-feature/work/01-old/report.md', '# Report\n\nAll shots: draft/2026-10-01-q/shot-*.png\nNone: draft/2026-10-01-q/other-*.png\n\n```sh\ncp draft/2026-10-01-q/shot-1.png out.png\n```\n');
  commitAll(hub);
  write(hub, 'plans/sample-feature/work/01-old/draft/2026-10-01-q/shot-1.png', 'png', { ageDays: 40 });
  const result = run(hub, 'drafts', 'prune');
  assert.equal(result.status, 0, result.stderr);
  const cited = result.stdout.split('\n').filter((line) => line.startsWith('  cited by '));
  assert.deepEqual(cited, ['  cited by plans/sample-feature/work/01-old/report.md:3']);
});

test('drafts prune prints no citation lines and no reminder when nothing cites a stale entry', () => {
  const hub = hubFixture();
  write(hub, 'plans/sample-feature/work/01-old/draft/a.png', 'png', { ageDays: 31 });
  write(hub, 'plans/sample-feature/topics/sizing.md', '# Sizing\n\nSee work/01-old/draft/other.png\n');
  for (const args of [[], ['--apply']]) {
    const result = run(hub, 'drafts', 'prune', ...args);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /work\/01-old\/draft/);
    assert.doesNotMatch(result.stdout, /cited by|Drop these citations/);
  }
});

test('staleDrafts ages each request folder separately and prune deletes only the old one', () => {
  const hub = hubFixture();
  const draft = 'plans/sample-feature/work/01-r/draft';
  write(hub, `${draft}/2026-10-01-old-request/a.png`, 'png', { ageDays: 40 });
  write(hub, `${draft}/2026-10-01-old-request/deep/b.log`, 'log', { ageDays: 41 });
  write(hub, `${draft}/2026-12-13-new-request/c.png`, 'png', { ageDays: 1 });
  write(hub, 'draft/2026-10-02-hub-request/d.md', 'note', { ageDays: 45 });
  write(hub, 'draft/loose-old.txt', 'x', { ageDays: 50 });
  const dry = run(hub, 'drafts', 'prune');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /work\/01-r\/draft\/2026-10-01-old-request\b/);
  assert.match(dry.stdout, /^draft\/2026-10-02-hub-request /m);
  assert.match(dry.stdout, /^draft\/loose-old\.txt /m);
  assert.doesNotMatch(dry.stdout, /new-request/);
  assert.equal(run(hub, 'drafts', 'prune', '--apply').status, 0);
  assert.equal(existsSync(path.join(hub, draft, '2026-10-01-old-request')), false);
  assert.equal(existsSync(path.join(hub, 'draft/2026-10-02-hub-request')), false);
  assert.equal(existsSync(path.join(hub, 'draft/loose-old.txt')), false);
  assert.ok(existsSync(path.join(hub, draft, '2026-12-13-new-request/c.png')));
});

test('a symlinked hub-level draft/ is not listed and its target survives --apply', () => {
  const hub = hubFixture();
  const outside = mkdtempSync(path.join(tmpdir(), 'letgo-outside-'));
  write(outside, 'old-request/keep.txt', 'keep', { ageDays: 90 });
  symlinkSync(outside, path.join(hub, 'draft'));
  const dry = run(hub, 'drafts', 'prune');
  assert.doesNotMatch(dry.stdout, /old-request/);
  assert.equal(run(hub, 'drafts', 'prune', '--apply').status, 0);
  assert.ok(existsSync(path.join(outside, 'old-request/keep.txt')));
});

test('a request holding a nested repository is reported, never deleted', () => {
  const hub = hubFixture();
  const request = 'plans/sample-feature/draft/2026-09-01-clone';
  write(hub, `${request}/old.png`, 'png', { ageDays: 104 });
  write(hub, `${request}/clone/.git/HEAD`, 'ref', { ageDays: 104 });
  write(hub, `${request}/clone/fresh-work.md`, 'new');
  write(hub, 'plans/sample-feature/draft/2026-09-02-stale/a.png', 'png', { ageDays: 60 });
  write(hub, `${request}-old/clone/.git/HEAD`, 'ref', { ageDays: 104 });
  const dry = run(hub, 'drafts', 'prune');
  assert.doesNotMatch(dry.stdout, /2026-09-01-clone .*untouched/);
  assert.match(dry.stdout, /2026-09-01-clone-old {2}holds a nested repository, not pruned/);
  assert.doesNotMatch(dry.stdout, /2026-09-01-clone {2}holds/, 'a request with a fresh file is not old');
  assert.equal(run(hub, 'drafts', 'prune', '--apply').status, 0);
  assert.ok(existsSync(path.join(hub, request, 'clone/fresh-work.md')));
  assert.ok(existsSync(path.join(hub, `${request}-old/clone/.git/HEAD`)));
  assert.equal(existsSync(path.join(hub, 'plans/sample-feature/draft/2026-09-02-stale')), false);
  assert.match(lintOutput(hub), /2026-09-01-clone-old: draft request holds a nested repository, not pruned/);
});

test('lint reports a raw file tracked in the hub-level draft/ with a git rm --cached hint', () => {
  const hub = hubFixture();
  write(hub, 'draft/2026-12-01-q/shot.png', 'png');
  commitAll(hub);
  write(hub, '.gitignore', 'draft/\n');
  const output = lintOutput(hub);
  assert.match(output, /draft\/2026-12-01-q\/shot\.png/);
  assert.match(output, /git rm --cached <path>/);
});

test('drafts prune --older-than overrides the default limit', () => {
  const hub = hubFixture();
  write(hub, 'plans/sample-feature/draft/a.png', 'png', { ageDays: 5 });
  assert.doesNotMatch(run(hub, 'drafts', 'prune').stdout, /sample-feature\/draft/);
  assert.match(run(hub, 'drafts', 'prune', '--older-than', '3').stdout, /sample-feature\/draft/);
  for (const bad of ['x', '0', '-2', '1.5']) {
    const result = run(hub, 'drafts', 'prune', '--older-than', bad);
    assert.equal(result.status, 1, bad);
    assert.match(result.stderr, /Usage: hub\.mjs drafts prune/);
  }
});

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
  write(hub, 'plans/sample-feature/work/01-r/draft/2026-11-01-old-request/a.png', 'png', { ageDays: 31 });
  const output = lintOutput(hub);
  assert.match(output, /work\/01-r\/draft\/2026-11-01-old-request: draft request untouched for 31 days/);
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

// Final-review regressions.

function dirtyHubFixture() {
  const hub = hubFixture();
  write(hub, '.gitignore', 'draft/\n');
  write(hub, 'plans/sample-feature/work/01-r/qc/tracked.png', 'old');
  write(hub, 'plans/_topic/notes.md', '# Notes\n');
  commitAll(hub);
  write(hub, 'plans/sample-feature/work/01-r/qc/fresh.png', 'new');
  write(hub, 'plans/_topic/notes.md', '# Notes\n\nEdited by another agent.\n');
  write(hub, 'plans/_topic/other-agent-notes.md', '# Other agent\n');
  return hub;
}

test('compact moves an untracked raw file into draft/ and commits only the compaction', () => {
  const hub = dirtyHubFixture();
  const dry = run(hub, 'compact', 'sample-feature');
  assert.match(dry.stdout, /qc\/fresh\.png → work\/01-r\/draft\/qc\/fresh\.png/);
  const result = run(hub, 'compact', 'sample-feature', '--apply');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(path.join(hub, 'plans/sample-feature/work/01-r/draft/qc/fresh.png')));
  assert.ok(existsSync(path.join(hub, 'plans/sample-feature/work/01-r/draft/qc/tracked.png')));
  assert.equal(existsSync(path.join(hub, 'plans/sample-feature/work/01-r/qc/fresh.png')), false);
  assert.doesNotMatch(gitOut(hub, 'log', '--all', '--name-only', '--format='), /fresh\.png|other-agent-notes/);
  const names = gitOut(hub, 'log', '-1', '--name-status', '--format=').split('\n').filter(Boolean).sort();
  assert.deepEqual(names, ['A\tplans/sample-feature/verification/raw-index.md', 'D\tplans/sample-feature/work/01-r/qc/tracked.png']);
  const status = gitOut(hub, 'status', '--porcelain');
  assert.match(status, /^ M plans\/_topic\/notes\.md$/m);
  assert.match(status, /^\?\? plans\/_topic\/other-agent-notes\.md$/m);
  assert.match(readFileSync(path.join(hub, 'plans/sample-feature/verification/raw-index.md'), 'utf8'), /qc\/fresh\.png` \| `plans\/sample-feature\/work\/01-r\/draft\/qc\/fresh\.png` \| -/);
});

test('checkpoint with paths commits only those paths and still scans them for secrets', async () => {
  const { checkpoint } = await import('../scripts/history.mjs');
  const hub = hubFixture();
  write(hub, 'a.txt', 'one\n');
  write(hub, 'b.txt', 'two\n');
  commitAll(hub);
  write(hub, 'a.txt', 'one edited\n');
  write(hub, 'b.txt', 'two edited\n');
  write(hub, 'c.txt', 'fresh\n');
  Object.assign(process.env, identity);
  checkpoint(hub, { message: 'only a', paths: ['a.txt'] });
  assert.equal(gitOut(hub, 'log', '-1', '--name-only', '--format=').trim(), 'a.txt');
  assert.match(gitOut(hub, 'status', '--porcelain'), /^ M b\.txt$/m);
  assert.match(gitOut(hub, 'status', '--porcelain'), /^\?\? c\.txt$/m);
  write(hub, 'a.txt', `-----BEGIN ${'RSA'} PRIVATE KEY-----\n`);
  assert.throws(() => checkpoint(hub, { message: 'secret', paths: ['a.txt'] }), /secret-shaped/);
  assert.equal(gitOut(hub, 'log', '-1', '--format=%s').trim(), 'only a');
  gitOut(hub, 'checkout', '--', 'a.txt');
  spawnSync('git', ['-C', hub, 'add', 'b.txt']);
  assert.throws(() => checkpoint(hub, { message: 'mixed', paths: ['c.txt'] }), /staged/);
  assert.equal(gitOut(hub, 'log', '-1', '--format=%s').trim(), 'only a');
});

test('a failed git rm --cached reports which files already moved', () => {
  const hub = hubFixture();
  write(hub, '.gitignore', 'draft/\n');
  write(hub, 'plans/sample-feature/work/01-r/qc/shot.png', 'png');
  write(hub, 'plans/sample-feature/work/01-r/draft/a.json', '{}');
  commitAll(hub);
  writeFileSync(path.join(hub, '.git', 'index.lock'), '');
  const result = run(hub, 'compact', 'sample-feature', '--apply');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /already moved/);
  assert.match(result.stderr, /work\/01-r\/draft\/qc\/shot\.png/);
});

test('compact --apply moves nothing while the index holds unrelated staged changes', () => {
  const hub = hubFixture();
  write(hub, '.gitignore', 'draft/\n');
  write(hub, 'plans/sample-feature/work/01-r/qc/shot.png', 'png');
  write(hub, 'plans/_topic/notes.md', '# Notes\n');
  commitAll(hub);
  write(hub, 'plans/_topic/notes.md', '# Notes\n\nStaged by another agent.\n');
  spawnSync('git', ['-C', hub, 'add', 'plans/_topic/notes.md']);
  const result = run(hub, 'compact', 'sample-feature', '--apply');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /staged/);
  assert.ok(existsSync(path.join(hub, 'plans/sample-feature/work/01-r/qc/shot.png')), 'nothing moved');
  assert.equal(existsSync(path.join(hub, 'plans/sample-feature/verification/raw-index.md')), false);
});

test('a failed git rm --cached tells the owner how to finish by hand, not with a bare checkpoint', () => {
  const hub = hubFixture();
  write(hub, '.gitignore', 'draft/\n');
  write(hub, 'plans/sample-feature/work/01-r/draft/a.json', '{}');
  commitAll(hub);
  writeFileSync(path.join(hub, '.git', 'index.lock'), '');
  const result = run(hub, 'compact', 'sample-feature', '--apply');
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stderr, /hub\.mjs checkpoint/);
  assert.match(result.stderr, /git rm --cached/);
});

test('lint does not flag the draft paths that raw-index.md itself lists', () => {
  const hub = hubFixture();
  write(hub, '.gitignore', 'draft/\n');
  write(hub, 'plans/sample-feature/work/01-r/qc/shot.png', 'png');
  commitAll(hub);
  assert.equal(run(hub, 'compact', 'sample-feature', '--apply').status, 0);
  const output = lintOutput(hub);
  assert.doesNotMatch(output, /raw-index\.md.*citation/);
  assert.doesNotMatch(output, /expires after/);
  write(hub, 'plans/sample-feature/topics/sizing.md', '# Sizing\n\nSee plans/sample-feature/work/01-r/draft/qc/shot.png\n');
  assert.match(lintOutput(hub), /topics\/sizing\.md: 1 citation/);
});

test('lint tells a raw file outside any feature to move into draft/ before it is untracked', () => {
  const hub = hubFixture();
  write(hub, 'plans/_topic/backup/b.json', '{}');
  write(hub, 'draft/2026-12-01-q/shot.png', 'png');
  commitAll(hub);
  write(hub, '.gitignore', 'draft/\n');
  const lines = lintOutput(hub).split('\n').filter((line) => line.includes('tracked by git'));
  const outside = lines.find((line) => line.includes('plans/_topic/backup/b.json'));
  assert.match(outside, /move (?:it|each) into a draft\//);
  assert.match(outside, /<YYYY-MM-DD>-<slug>/);
  assert.match(outside, /then untrack it with git rm --cached <path>/);
  assert.doesNotMatch(outside, /shot\.png/);
  const inside = lines.find((line) => line.includes('draft/2026-12-01-q/shot.png'));
  assert.match(inside, /inside draft\/.*git rm --cached <path>/);
  assert.doesNotMatch(inside, /move (?:it|each) into/);
});

test('drafts prune never deletes a request that holds a tracked file', () => {
  const hub = hubFixture();
  write(hub, 'plans/sample-feature/topics/draft/spec.md', '# Authored spec\n', { ageDays: 40 });
  commitAll(hub);
  write(hub, '.gitignore', 'draft/\n');
  write(hub, 'plans/sample-feature/draft/2026-09-01-old/a.png', 'png', { ageDays: 40 });
  const dry = run(hub, 'drafts', 'prune');
  assert.match(dry.stdout, /topics\/draft\/spec\.md.*holds tracked files, not pruned — move them out of draft\/ or untrack them/);
  const applied = run(hub, 'drafts', 'prune', '--apply');
  assert.equal(applied.status, 0, applied.stderr);
  assert.ok(existsSync(path.join(hub, 'plans/sample-feature/topics/draft/spec.md')));
  assert.equal(existsSync(path.join(hub, 'plans/sample-feature/draft/2026-09-01-old')), false);
  const output = lintOutput(hub);
  assert.match(output, /topics\/draft\/spec\.md: .*holds tracked files, not pruned/);
  assert.doesNotMatch(output, /topics\/draft\/spec\.md: draft file untouched/);
});

test('compact replaces a spec-5 raw-index.md header when it appends draft rows', () => {
  const hub = hubFixture({ withHistory: false });
  write(hub, 'plans/sample-feature/verification/raw-index.md', '# Raw verification data kept in hub history\n\nRaw files older than 14 days leave the working tree so the hub stays small; git history keeps\nthem byte for byte. Each section names the commit to read them from.\n\n## 1 raw file(s) moved into history on 2026-06-01\n\n| Old path | Last commit holding it |\n|---|---|\n| `plans/sample-feature/old.json` | abc1234 |\n');
  write(hub, 'plans/sample-feature/work/01-r/qc/shot.png', 'png');
  assert.equal(run(hub, 'compact', 'sample-feature', '--apply').status, 0);
  const index = readFileSync(path.join(hub, 'plans/sample-feature/verification/raw-index.md'), 'utf8');
  assert.match(index, /^# Raw verification data moved to draft\/\n/);
  assert.doesNotMatch(index, /kept in hub history|older than 14 days leave/);
  assert.match(index, /moved into history on 2026-06-01/, 'earlier sections stay');
  assert.match(index, /work\/01-r\/draft\/qc\/shot\.png/);
});

// A1: per-path raw-file exemptions
const exempt = (hub, entries, extra = {}) => write(hub, '_config/project.json', JSON.stringify({ workspace: 'sample', topLevelExtensions: ['reports'], rawFileExemptions: entries, ...extra }));

test('lint skips raw files under an exempt path, matching whole path segments', () => {
  const hub = hubFixture();
  write(hub, 'plans/sample-feature/ledger/state.json', '{}');
  write(hub, 'plans/sample-feature/ledgers.json', '{}');
  write(hub, 'reports/live/a.json', '{}');
  write(hub, 'reports/other/b.json', '{}');
  exempt(hub, [{ path: 'plans/sample-feature/ledger', reason: 'live ledger' }, { path: 'reports/live/', reason: 'live report' }]);
  commitAll(hub);
  const output = lintOutput(hub);
  assert.doesNotMatch(output, /ledger\/state\.json|live\/a\.json/);
  assert.match(output, /ledgers\.json/);
  assert.match(output, /reports\/other\/b\.json/);
  assert.doesNotMatch(output, /stale exemption/);
});

test('lint prints one stale exemption line per exemption matching no tracked file', () => {
  const hub = hubFixture();
  exempt(hub, [{ path: 'plans/sample-feature/gone', reason: 'was live' }]);
  commitAll(hub);
  const lines = lintOutput(hub).split('\n').filter((line) => line.includes('stale exemption'));
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], /plans\/sample-feature\/gone/);
});

test('an exemption matching a tracked file outside the content scopes is not stale', () => {
  const hub = hubFixture();
  write(hub, 'tools/fixtures/live.json', '{}');
  exempt(hub, [{ path: 'tools/fixtures', reason: 'tool fixtures' }]);
  commitAll(hub);
  assert.doesNotMatch(lintOutput(hub), /stale exemption/);
});

test('compact never moves an exempt file', () => {
  const hub = hubFixture();
  write(hub, '.gitignore', 'draft/\n');
  write(hub, 'plans/sample-feature/ledger/state.json', '{}');
  write(hub, 'plans/sample-feature/work/01-r/qc/shot.png', 'png');
  exempt(hub, [{ path: 'plans/sample-feature/ledger', reason: 'live ledger' }]);
  commitAll(hub);
  const dry = run(hub, 'compact', 'sample-feature');
  assert.doesNotMatch(dry.stdout, /state\.json/);
  assert.match(dry.stdout, /shot\.png/);
  assert.equal(run(hub, 'compact', 'sample-feature', '--apply').status, 0);
  assert.ok(existsSync(path.join(hub, 'plans/sample-feature/ledger/state.json')));
  assert.match(gitOut(hub, 'ls-files'), /ledger\/state\.json/);
});

test('doctor rejects a malformed rawFileExemptions declaration', () => {
  for (const bad of ['x', [{ reason: 'r' }], [{ path: 'a', reason: '' }], [{ path: '/abs/a', reason: 'r' }], [{ path: '../out', reason: 'r' }], [{ path: 'a/../../b', reason: 'r' }], [{ path: ' /abs/a', reason: 'r' }]]) {
    const hub = hubFixture();
    write(hub, '.gitignore', 'draft/\n');
    exempt(hub, bad);
    const result = run(hub, 'doctor');
    assert.equal(result.status, 1, JSON.stringify(bad));
    assert.match(result.stderr, /rawFileExemptions/);
  }
  const hub = hubFixture();
  write(hub, '.gitignore', 'draft/\n');
  exempt(hub, [{ path: 'plans/sample-feature/ledger', reason: 'live ledger' }]);
  assert.doesNotMatch(run(hub, 'doctor').stderr, /rawFileExemptions/);
});
