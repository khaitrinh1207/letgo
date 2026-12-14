import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';

const scripts = path.resolve(import.meta.dirname, '..', 'scripts');
const run = (hub, ...args) => spawnSync(process.execPath, [path.join(scripts, 'hub.mjs'), '--hub', hub, ...args], { encoding: 'utf8' });
const buildGraph = (hub) => spawnSync(process.execPath, [path.join(scripts, 'graph.mjs'), 'build', '--hub', hub], { encoding: 'utf8' });

function write(root, relative, content) {
  mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
  writeFileSync(path.join(root, relative), content);
}

const checklist = ['Delivery surfaces', 'Access and edge configuration', 'Data model changes', 'Indexes', 'Backfill and data repair', 'Configuration and resources', 'Deployment order and dependencies', 'Validation and QC', 'Rollback']
  .map((section) => `## ${section}\n\nN/A — nothing to do.\n`).join('\n');

function workspaceFixture({ summary = 'Example state.', files = {}, routes = { resume: ['current-context.md'], implementation: ['current-context.md', 'implementation-map.md'] } } = {}) {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-budget-'));
  const hub = path.join(workspace, '.agents');
  const plan = 'plans/sample-feature';
  write(hub, `${plan}/current-context.md`, '# Current context\n\nWork continues.\n');
  write(hub, `${plan}/implementation-map.md`, '# Implementation map\n\nCode lives in api/.\n');
  write(hub, `${plan}/index.md`, '# Sample\n');
  write(hub, `${plan}/requirement.md`, '# Requirement\n');
  write(hub, `${plan}/prod-checklist.md`, `# Production checklist\n\n${checklist}`);
  for (const [relative, content] of Object.entries(files)) write(hub, relative, content);
  const feature = { schemaVersion: 1, id: 'sample-feature', title: 'Sample', lifecycle: 'active', summary, contextRoutes: routes, repositories: [], deliverables: [], artifacts: {} };
  if (summary === null) delete feature.summary;
  write(hub, `${plan}/feature.yml`, JSON.stringify(feature, null, 2));
  return { workspace, hub };
}

function lint(hub) {
  buildGraph(hub);
  return run(hub, 'lint').stdout;
}

test('lint reports routes, routed documents, current-context and summaries past their context budget', () => {
  const { hub } = workspaceFixture({
    summary: 'x'.repeat(400),
    files: {
      'plans/sample-feature/current-context.md': `# Current context\n\n${'history line. '.repeat(900)}\n`,
      'plans/sample-feature/implementation-map.md': `# Implementation map\n\n${'detail line. '.repeat(7_500)}\n`,
    },
  });
  const output = lint(hub);
  assert.match(output, /feature\.yml: summary is 400 characters, over 300/);
  assert.match(output, /current-context\.md: ~\d+ tokens, over 2500; every route loads it/);
  assert.match(output, /the implementation route loads ~\d+ tokens, over 20000/);
  assert.match(output, /implementation-map\.md: ~\d+ tokens, over the 8000 a routed document may cost/);
  assert.doesNotMatch(output, /resume route loads/);
});

test('lint reports an always-loaded AGENTS.md longer than a map', () => {
  const { workspace, hub } = workspaceFixture();
  writeFileSync(path.join(workspace, 'AGENTS.md'), `# Workspace\n${'- rule\n'.repeat(130)}`);
  assert.match(lint(hub), /workspace\/AGENTS\.md: 13\d lines load into every session, over 120/);
});

// A repository's team may own its AGENTS.md; the hub cannot shorten it, so lint stays quiet once declared.
test('lint skips the AGENTS.md budget of a team-owned repository and keeps it for a personal one', () => {
  const { workspace, hub } = workspaceFixture();
  write(workspace, 'api/AGENTS.md', `# Team rules\n${'- rule\n'.repeat(130)}`);
  write(hub, '_config/project.json', JSON.stringify({ repositories: [{ id: 'api', path: 'api', ownership: 'personal' }] }));
  assert.match(lint(hub), /api\/AGENTS\.md: 13\d lines load into every session, over 120/);
  for (const repository of [{ ownership: 'team' }, {}, { unmanagedInstructionFiles: ['AGENTS.md'] }]) {
    write(hub, '_config/project.json', JSON.stringify({ repositories: [{ id: 'api', path: 'api', ...repository }] }));
    assert.doesNotMatch(lint(hub), /api\/AGENTS\.md: \d+ lines load/);
  }
});

// An identifier is a trace key: one defined twice in the same decision log makes every citation of it
// ambiguous, while the same identifier in another feature is a different, legitimate key.
test('lint reports a decision identifier defined twice in one feature, not across features', () => {
  const { hub } = workspaceFixture({
    files: {
      'plans/sample-feature/qa.md': '# Decisions\n\n| ID | Decision |\n|---|---|\n| D7 (2026-08-05) | Unknown channels count nowhere. |\n\nD7 (2026-08-04, user): a free range and a named period differ.\n\n| D8 | Later rule. |\n',
      'plans/other-feature/qa.md': '# Decisions\n\n| D8 | Another feature keeps its own D8. |\n',
      'plans/other-feature/feature.yml': JSON.stringify({ schemaVersion: 1, id: 'other-feature', title: 'Other', lifecycle: 'active', summary: 'Other state.', contextRoutes: { resume: ['qa.md'] }, repositories: [], deliverables: [], artifacts: {} }),
    },
  });
  const output = lint(hub);
  assert.match(output, /plans\/sample-feature\/qa\.md: D7 is defined 2 times/);
  assert.doesNotMatch(output, /D8 is defined/);
});

test('lint reports evidence cited under /tmp or .superpowers, but not placeholders or archived history', () => {
  const { hub } = workspaceFixture({
    files: {
      'plans/sample-feature/verification/report.md': '# Report\n\nRaw output: /tmp/bench120/run-3.json and .superpowers/sdd/plan/e2e.md\n',
      'plans/sample-feature/verification/raw-index.md': '# Raw\n\nExport with --out /tmp/<file>\n',
      'plans/sample-feature/archive/old.md': '# Old\n\nSee /tmp/gone/result.log\n',
    },
  });
  const output = lint(hub);
  assert.match(output, /verification\/report\.md: 2 citation\(s\) of \/tmp or \.superpowers evidence/);
  assert.doesNotMatch(output, /raw-index\.md: \d+ citation/);
  assert.doesNotMatch(output, /archive\/old\.md: \d+ citation/);
});

test('a vendored repository inside the hub is not hub context for the graph or lint', () => {
  const { hub } = workspaceFixture({ files: { 'plugins/vendor/README.md': '# Vendor\n\nThird-party notes.\n', 'plugins/vendor/.git/HEAD': 'ref: refs/heads/main\n' } });
  const output = lint(hub);
  assert.doesNotMatch(output, /plugins\/vendor\/README\.md is an orphan/);
});

test('a team overlay source declared as ./path is not reported as an orphan', () => {
  const { hub } = workspaceFixture({ files: {
    '_config/project.json': JSON.stringify({ repositories: [{ id: 'api', path: 'api', ownership: 'team', overlay: './context/api/overlay.md' }, { id: 'web', path: 'web', ownership: 'team', overlay: 'context/web/overlay.md' }] }),
    'context/api/overlay.md': '# Overlay\n\nHub rules.\n',
    'context/web/overlay.md': '# Overlay\n\nHub rules.\n',
    'context/stray.md': '# Stray\n\nNothing links here.\n',
  } });
  const output = lint(hub);
  assert.match(output, /context\/stray\.md is an orphan/, 'control: the orphan scan ran');
  assert.doesNotMatch(output, /context\/api\/overlay\.md is an orphan/);
  assert.doesNotMatch(output, /context\/web\/overlay\.md is an orphan/);
});

test('doctor requires a summary on every feature', () => {
  const { hub } = workspaceFixture({ summary: null });
  const result = run(hub, 'doctor');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /sample-feature: summary is required/);
});

function claudeWorkspace() {
  const { workspace, hub } = workspaceFixture();
  write(hub, '_config/agents.json', JSON.stringify({ targets: { claude: true, codex: true } }));
  write(hub, '_config/project.json', JSON.stringify({ repositories: [{ id: 'api', path: 'api', ownership: 'personal' }] }));
  write(workspace, 'AGENTS.md', '# Workspace instructions\n');
  write(workspace, 'api/AGENTS.md', '# API instructions\n');
  return { workspace, hub };
}

test('AGENTS.md alone reaches Claude Code, so no CLAUDE.md is required', () => {
  const { hub } = claudeWorkspace();
  const result = run(hub, 'doctor');
  assert.equal(result.status, 0, result.stderr);
});

test('a CLAUDE.md that does not forward to AGENTS.md is reported, a symlink or @AGENTS.md import is not', () => {
  const { workspace, hub } = claudeWorkspace();
  write(workspace, 'api/CLAUDE.md', '# Instructions\n\nFollow AGENTS.md in this directory.\n');
  const shadowed = run(hub, 'doctor');
  assert.equal(shadowed.status, 1);
  assert.match(shadowed.stderr, /api: CLAUDE\.md makes Claude Code read it instead of AGENTS\.md/);

  const forwarded = claudeWorkspace();
  symlinkSync('AGENTS.md', path.join(forwarded.workspace, 'api', 'CLAUDE.md'));
  write(forwarded.workspace, 'CLAUDE.md', '@AGENTS.md\n\n## Claude Code only\n');
  assert.equal(run(forwarded.hub, 'doctor').status, 0);
});

// A team-owned repository is never checked for forwarding: its wiring is the generated overlays,
// which doctor verifies against the ownership plan (tests/ownership.test.mjs).
test('a team repository is not held to the forwarding rules, whatever its CLAUDE.md says', () => {
  const { workspace, hub } = claudeWorkspace();
  for (const repository of [{ ownership: 'team' }, { unmanagedInstructionFiles: ['CLAUDE.md'] }, {}]) {
    write(hub, '_config/project.json', JSON.stringify({ repositories: [{ id: 'api', path: 'api', ...repository }] }));
    write(workspace, 'api/CLAUDE.md', '# Team rules\n');
    const result = run(hub, 'doctor');
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /makes Claude Code read it/);
  }
});

test('an import resolves from the importing file and is ignored inside a code fence', () => {
  const nested = claudeWorkspace();
  write(nested.workspace, 'api/.claude/CLAUDE.md', '@AGENTS.md\n');
  assert.match(run(nested.hub, 'doctor').stderr, /api: \.claude\/CLAUDE\.md makes Claude Code read it instead of AGENTS\.md — delete it, or make it a symlink to AGENTS\.md or a file whose first line is @\.\.\/AGENTS\.md/);
  write(nested.workspace, 'api/.claude/CLAUDE.md', '@../AGENTS.md\n');
  assert.equal(run(nested.hub, 'doctor').status, 0);

  const fenced = claudeWorkspace();
  write(fenced.workspace, 'api/CLAUDE.md', '# Example\n\n```\n@AGENTS.md\n```\n');
  assert.match(run(fenced.hub, 'doctor').stderr, /api: CLAUDE\.md makes Claude Code read it instead of AGENTS\.md/);
});

// Codex reads AGENTS.override.md in place of AGENTS.md beside it, so Claude Code must reach that file too.
test('once AGENTS.override.md exists, a Claude file must forward to it instead of AGENTS.md', () => {
  const { workspace, hub } = claudeWorkspace();
  write(workspace, 'api/AGENTS.override.md', '# Filtered API instructions\n');
  write(workspace, 'api/CLAUDE.local.md', '@AGENTS.md\n');
  const stale = run(hub, 'doctor');
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /api: CLAUDE\.local\.md makes Claude Code read it instead of AGENTS\.override\.md — delete it, or make it a symlink to AGENTS\.override\.md or a file whose first line is @AGENTS\.override\.md/);

  write(workspace, 'api/CLAUDE.local.md', '@AGENTS.override.md\n');
  const forwarded = run(hub, 'doctor');
  assert.equal(forwarded.status, 0, forwarded.stderr);
});

test('a personal repository holding a Claude file still shadows the AGENTS.md of a repository below it', () => {
  const { workspace, hub } = claudeWorkspace();
  write(hub, '_config/project.json', JSON.stringify({ repositories: [
    { id: 'api', path: 'api', ownership: 'personal' },
    { id: 'api-sub', path: 'api/sub', ownership: 'personal' },
  ] }));
  write(workspace, 'api/CLAUDE.md', '@AGENTS.md\n');
  write(workspace, 'api/CLAUDE.local.md', '@AGENTS.md\n');
  write(workspace, 'api/sub/AGENTS.md', '# Sub instructions\n');
  assert.match(run(hub, 'doctor').stderr, /api\/sub: api holds CLAUDE\.md, CLAUDE\.local\.md, so Claude Code reads only CLAUDE\.md files here and skips this AGENTS\.md/);
});

test('a CLAUDE.md in the workspace root is reported when a repository below it relies on AGENTS.md', () => {
  const { workspace, hub } = claudeWorkspace();
  write(workspace, 'CLAUDE.md', '@AGENTS.md\n');
  const result = run(hub, 'doctor');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /api: workspace holds CLAUDE\.md, so Claude Code reads only CLAUDE\.md files here and skips this AGENTS\.md/);
});

test('the workspace root is hub-owned: its CLAUDE.md must forward and AGENTS.override.md needs a GEMINI.md copy', () => {
  const { workspace, hub } = claudeWorkspace();
  write(workspace, 'CLAUDE.md', '# Not forwarding\n');
  assert.match(run(hub, 'doctor').stderr, /workspace: CLAUDE\.md makes Claude Code read it instead of AGENTS\.md/);

  const rooted = claudeWorkspace();
  write(rooted.hub, '_config/agents.json', JSON.stringify({ targets: { antigravity: true } }));
  write(rooted.workspace, 'AGENTS.override.md', '# Root override\n');
  assert.match(run(rooted.hub, 'doctor').stderr, /workspace: AGENTS\.override\.md is ignored by Antigravity/);
});

test('when antigravity is enabled and AGENTS.override.md exists, GEMINI.md must be a matching in-repo copy', () => {
  const { workspace, hub } = claudeWorkspace();
  write(hub, '_config/agents.json', JSON.stringify({ targets: { antigravity: true } }));
  write(hub, 'context/override.md', '# Filtered API instructions\n');
  symlinkSync('../.agents/context/override.md', path.join(workspace, 'api', 'AGENTS.override.md'));

  // Missing GEMINI.md
  const missing = run(hub, 'doctor');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /api: AGENTS\.override\.md is ignored by Antigravity/);

  // Symlink resolving outside the repository is also rejected
  symlinkSync('../.agents/context/override.md', path.join(workspace, 'api', 'GEMINI.md'));
  const escaped = run(hub, 'doctor');
  assert.equal(escaped.status, 1);
  assert.match(escaped.stderr, /api: GEMINI\.md is a symlink resolving outside api/);

  // Drifted real copy is reported
  rmSync(path.join(workspace, 'api', 'GEMINI.md'));
  write(workspace, 'api/GEMINI.md', '# Outdated copy\n');
  const drifted = run(hub, 'doctor');
  assert.equal(drifted.status, 1);
  assert.match(drifted.stderr, /api: GEMINI\.md differs from AGENTS\.override\.md/);

  // Matching real copy passes
  write(workspace, 'api/GEMINI.md', '# Filtered API instructions\n');
  const ok = run(hub, 'doctor');
  assert.equal(ok.status, 0, ok.stderr);
});

test('lint does not flag a small issues.md or qa.md', () => {
  const { hub } = workspaceFixture({
    files: {
      'plans/sample-feature/issues.md': '# Issues\n\nOne open item.\n',
      'plans/sample-feature/qa.md': '# Decisions\n\n| D1 | Keep it. |\n',
    },
  });
  assert.doesNotMatch(lint(hub), /(issues|qa)\.md: ~\d+ tokens/);
});

test('lint reports issues.md and qa.md over the document budget', () => {
  const { hub } = workspaceFixture({
    files: {
      'plans/sample-feature/issues.md': `# Issues\n\n${'x'.repeat(40_000)}\n`,
      'plans/sample-feature/qa.md': `# Decisions\n\n${'y'.repeat(40_000)}\n`,
    },
  });
  const output = lint(hub);
  assert.match(output, /issues\.md: ~10\d{3} tokens, over the 8000 a routed document may cost — split it at H2 into topics\//);
  assert.match(output, /qa\.md: ~10\d{3} tokens, over the 8000/);
});
