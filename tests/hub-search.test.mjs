import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';

const cli = path.resolve(import.meta.dirname, '..', 'scripts', 'hub.mjs');

function write(hub, relative, content) {
  mkdirSync(path.dirname(path.join(hub, relative)), { recursive: true });
  writeFileSync(path.join(hub, relative), content);
}

function hubFixture() {
  const hub = mkdtempSync(path.join(tmpdir(), 'letgo-search-'));
  write(hub, 'plans/report-by-category/feature.yml', JSON.stringify({ lifecycle: 'active' }));
  write(hub, 'plans/report-by-category/requirement.md', [
    '# Requirement — report by category',
    '',
    '## Date range',
    '',
    'The grid accepts one calendar year at most; a leap-day start clamps to the last day of February.',
    '',
    '## Export',
    '',
    'Exports stream every row as xlsx.',
  ].join('\n'));
  write(hub, 'plans/report-by-category/archive/old-plan.md', '# Old plan\n\nThe retired quasar threshold lived here.\n');
  write(hub, 'plans/report-by-unit/feature.yml', JSON.stringify({ lifecycle: 'maintenance' }));
  write(hub, 'plans/report-by-unit/db-mapping.md', '# DB mapping\n\n## Indexes\n\nThe etl-worker builds ix_r3_carryover before the sweep; decision D44: keep it partial.\n');
  write(hub, 'context/be/api.md', '# API\n\n## Detail\n\nThe handler getDossierDetail answers the popup for each đơn vị (unit).\n');
  write(hub, 'skills/tracing/SKILL.md', '# Tracing skill\n\nUse when tracing a dossier quasar on PROD.\n');
  write(hub, 'skills/tracing/references/reference.md', '# Reference\n\nquasar quasar quasar quasar reference material.\n');
  return hub;
}

function run(hub, ...args) {
  return spawnSync(process.execPath, [cli, '--hub', hub, ...args], { encoding: 'utf8' });
}

test('search ranks documents and prints the best section with its line range, the top hit in full', () => {
  const hub = hubFixture();
  const result = run(hub, 'search', 'leap day calendar year range');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^1\. \.agents\/plans\/report-by-category\/requirement\.md:3-6 {2}\(requirement; modified \d{4}-\d{2}-\d{2}\) \[report-by-category · active\]$/m);
  assert.match(result.stdout, /Requirement — report by category › Date range/);
  assert.match(result.stdout, /\| The grid accepts one calendar year at most/);
});

test('terms FTS5 would parse as syntax are searched literally', () => {
  const hub = hubFixture();
  const result = run(hub, 'search', 'etl-worker D44: NOT (ix_r3_carryover)');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /plans\/report-by-unit\/db-mapping\.md/);
});

test('diacritics, the Vietnamese d with stroke, and camelCase identifiers all match', () => {
  const hub = hubFixture();
  assert.match(run(hub, 'search', 'don vi').stdout, /context\/be\/api\.md/);
  assert.match(run(hub, 'search', 'get dossier detail').stdout, /context\/be\/api\.md/);
  assert.match(run(hub, 'search', 'getDossierDetail').stdout, /context\/be\/api\.md/);
});

test('archive and skill references stay out unless --all, skill entry points stay in', () => {
  const hub = hubFixture();
  const scoped = run(hub, 'search', 'quasar').stdout;
  assert.match(scoped, /skills\/tracing\/SKILL\.md/);
  assert.doesNotMatch(scoped, /archive\/old-plan\.md/);
  assert.doesNotMatch(scoped, /references\/reference\.md/);
  const everything = run(hub, 'search', 'quasar', '--all').stdout;
  assert.match(everything, /archive\/old-plan\.md/);
  assert.match(everything, /references\/reference\.md/);
});

test('--feature restricts the search and --json exposes the ranked sections', () => {
  const hub = hubFixture();
  const scoped = run(hub, 'search', 'ix_r3_carryover export', '--feature', 'report-by-category');
  assert.doesNotMatch(scoped.stdout, /report-by-unit/);
  const json = JSON.parse(run(hub, 'search', 'ix_r3_carryover', '--json').stdout);
  assert.equal(json.hits[0].relative, 'plans/report-by-unit/db-mapping.md');
  assert.equal(json.hits[0].sections[0].start_line, 3);
});

test('a query with no match says how to retry', () => {
  const hub = hubFixture();
  const result = run(hub, 'search', 'zzqqxx');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /No match for "zzqqxx"\. The hub is written in English/);
});

test('output stays within the budget and pages', () => {
  const hub = hubFixture();
  for (let index = 0; index < 30; index += 1) {
    write(hub, `plans/report-by-category/topics/note-${index}.md`, `# Note ${index}\n\n## Budget\n\n${'budget overflow sentence. '.repeat(400)}\n`);
  }
  const result = run(hub, 'search', 'budget overflow', '--full');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(Buffer.byteLength(result.stdout) <= 20_500, `output was ${Buffer.byteLength(result.stdout)} bytes`);
  const paged = run(hub, 'search', 'budget overflow');
  assert.match(paged.stdout, /more file\(s\): add --page 2/);
  assert.match(run(hub, 'search', 'budget overflow', '--page', '2').stdout, /^9\. /m);
});

test('--eval scores a fixture by answer content, not by file name', () => {
  const hub = hubFixture();
  write(hub, '_config/retrieval-eval.json', JSON.stringify([
    { id: 'H1', kind: 'hub', question: 'năm nhuận thì sao?', query: 'leap day year range', expect: { tokens: ['leap-day start clamps'] } },
    { id: 'H2', kind: 'hub', question: 'index nào?', query: 'carryover index sweep', expect: { files: ['.agents/plans/report-by-unit/db-mapping.md'] } },
    { id: 'H3', kind: 'hub', question: 'không có', query: 'zzqqxx', expect: { tokens: ['never written anywhere'] } },
    { id: 'C1', kind: 'code', question: 'code question', query: 'ignored', expect: { tokens: ['x'] } },
  ]));
  const result = run(hub, 'search', '--eval');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /3 hub case\(s\), agent-written queries/);
  assert.match(result.stdout, /recall@1 2\/3 {2}recall@3 2\/3 {2}recall@5 2\/3/);
  assert.match(result.stdout, /H3 rank >10 — "zzqqxx"/);
  assert.match(run(hub, 'search', '--eval', '--raw').stdout, /raw question text/);
});

test('search never returns draft/ content', () => {
  const hub = hubFixture();
  write(hub, 'plans/report-by-category/work/01-r/draft/notes.md', '# Notes\n\nzzdrafttoken appears only here.\n');
  write(hub, 'plans/report-by-category/work/01-r/notes.md', '# Notes\n\nzzdrafttoken appears here too.\n');
  const result = run(hub, 'search', 'zzdrafttoken', '--all', '--json');
  assert.equal(result.status, 0, result.stderr);
  const hits = JSON.parse(result.stdout).hits;
  assert.deepEqual(hits.map((hit) => hit.relative), ['plans/report-by-category/work/01-r/notes.md']);
});

test('search excludes draft/ by default and --drafts finds it with request and age', () => {
  const hub = hubFixture();
  const notes = 'plans/report-by-category/work/01-r/draft/2026-12-01-explain-x/notes.md';
  write(hub, notes, '# Scratch\n\nThe zeppelin ratio was measured twice.\n');
  const old = new Date(Date.now() - 3 * 86_400_000);
  utimesSync(path.join(hub, notes), old, old);
  assert.match(run(hub, 'search', 'zeppelin').stdout, /No match/);
  const result = run(hub, 'search', 'zeppelin', '--drafts', '--json');
  assert.equal(result.status, 0, result.stderr);
  const json = JSON.parse(result.stdout);
  assert.equal(json.hits.length, 1);
  assert.equal(json.hits[0].type, 'draft');
  assert.match(json.hits[0].relative, /2026-12-01-explain-x/);
  assert.equal(json.hits[0].request, '2026-12-01-explain-x');
  assert.equal(json.hits[0].ageDays, 3);
  assert.match(run(hub, 'search', 'zeppelin', '--drafts').stdout, /\(draft; request 2026-12-01-explain-x; 3 days old\)/);
});

test('a draft hit is aged by its request newest file, the same rule as prune', () => {
  const hub = hubFixture();
  const request = 'draft/2026-11-01-q';
  write(hub, `${request}/notes.md`, '# Scratch\n\nThe gyroscope drift.\n');
  write(hub, `${request}/run.log`, 'fresh\n');
  const old = new Date(Date.now() - 30 * 86_400_000);
  utimesSync(path.join(hub, request, 'notes.md'), old, old);
  const hit = JSON.parse(run(hub, 'search', 'gyroscope', '--drafts', '--json').stdout).hits[0];
  assert.equal(hit.ageDays, 0);
});

test('--drafts searches only drafts, including the hub-level draft/', () => {
  const hub = hubFixture();
  write(hub, 'draft/2026-12-02-q/a.md', '# Scratch\n\nThe quasar probe notes.\n');
  const result = JSON.parse(run(hub, 'search', 'quasar', '--drafts', '--json').stdout);
  assert.deepEqual(result.hits.map((hit) => hit.relative), ['draft/2026-12-02-q/a.md']);
});
