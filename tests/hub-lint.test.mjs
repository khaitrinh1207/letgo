import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';

const scripts = path.resolve(import.meta.dirname, '..', 'scripts');
const cli = path.join(scripts, 'hub.mjs');
const graphCli = path.join(scripts, 'graph.mjs');

const checklistSections = [
  'Delivery surfaces',
  'Access and edge configuration',
  'Data model changes',
  'Indexes',
  'Backfill and data repair',
  'Configuration and resources',
  'Deployment order and dependencies',
  'Validation and QC',
  'Rollback',
];

function fixture({ documents = {}, routes = { resume: ['index.md'] }, workspace = tmpdir() } = {}) {
  const hub = mkdtempSync(path.join(workspace, 'letgo-lint-'));
  const plan = path.join(hub, 'plans', 'sample-feature');
  mkdirSync(plan, { recursive: true });
  const baseline = {
    'index.md': '# Sample feature\n',
    'current-context.md': '# Current context\n\nWork continues.\n',
    'requirement.md': '# Requirement\n\nOne rule.\n',
    'prod-checklist.md': `# Production checklist\n\n${checklistSections.map((section) => `## ${section}\n\nDone.\n`).join('\n')}`,
    ...documents,
  };
  for (const [file, content] of Object.entries(baseline)) {
    if (content === null) continue;
    mkdirSync(path.dirname(path.join(plan, file)), { recursive: true });
    writeFileSync(path.join(plan, file), content);
  }
  writeFileSync(path.join(plan, 'feature.yml'), JSON.stringify({
    schemaVersion: 1,
    id: 'sample-feature',
    title: 'Sample feature',
    lifecycle: 'active',
    summary: 'Example state.',
    contextRoutes: routes,
    repositories: [],
    deliverables: [{
      id: 'api-change',
      title: 'Expose the sample endpoint',
      changeType: 'feature',
      environments: {
        dev: { mergeState: 'merged', deploymentState: 'verified', qcState: 'passed' },
        stg: { mergeState: 'opened', deploymentState: 'pending', qcState: 'pending' },
        prod: { mergeState: 'not-required', deploymentState: 'unknown', qcState: 'unknown' },
      },
      prodChecklist: 'prod-checklist.md',
    }],
    artifacts: {},
  }, null, 2));
  return hub;
}

const run = (hub, ...args) => spawnSync(process.execPath, [cli, '--hub', hub, ...args], { encoding: 'utf8' });
const buildGraph = (hub) => spawnSync(process.execPath, [graphCli, 'build', '--hub', hub], { encoding: 'utf8' });
const daysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

test('lint reports an inline link that resolves nowhere, which graph broken alone never covered', () => {
  const hub = fixture({ documents: { 'index.md': '# Sample\n\nSee [[nowhere-at-all]] for detail.\n' } });
  buildGraph(hub);
  const result = run(hub, 'lint');
  assert.match(result.stdout, /NAVIGATION.*nowhere-at-all/);
  rmSync(hub, { recursive: true, force: true });
});

test('lint separates an ambiguous bare name from a target that does not exist', () => {
  const hub = fixture({ documents: { 'index.md': '# Sample\n\nSee [[flow]].\n' } });
  const plan = path.join(hub, 'plans', 'sample-feature');
  mkdirSync(path.join(plan, 'topics'), { recursive: true });
  writeFileSync(path.join(plan, 'topics', 'flow.md'), '# Flow one\n');
  mkdirSync(path.join(plan, 'work'), { recursive: true });
  writeFileSync(path.join(plan, 'work', 'flow.md'), '# Flow two\n');
  buildGraph(hub);
  const result = run(hub, 'lint');
  assert.match(result.stdout, /AMBIGUITY.*flow.*ambiguous: 2 candidates/);
  rmSync(hub, { recursive: true, force: true });
});

test('lint ignores link syntax that appears inside code', () => {
  const hub = fixture({ documents: { 'index.md': '# Sample\n\nLink related notes with `[[slug]]`.\n\n```js\nconst rows = [["a", "b"]];\n```\n' } });
  buildGraph(hub);
  const result = run(hub, 'lint');
  assert.doesNotMatch(result.stdout, /NAVIGATION/);
  rmSync(hub, { recursive: true, force: true });
});

test('lint names a required document the feature never wrote, which doctor cannot see', () => {
  const hub = fixture({ documents: { 'requirement.md': null } });
  buildGraph(hub);
  assert.equal(run(hub, 'doctor').status, 0, 'doctor only validates declared files, so it passes here');
  assert.match(run(hub, 'lint').stdout, /METADATA.*requirement\.md is required/);
  rmSync(hub, { recursive: true, force: true });
});

test('lint reports a routed heading with nothing under it, but not one holding a subsection', () => {
  const hub = fixture({
    documents: { 'index.md': '# Sample\n\n## Outcome\n\n## Detail\n\n### Nested\n\nReal content.\n' },
    routes: { resume: ['index.md'] },
  });
  buildGraph(hub);
  const output = run(hub, 'lint').stdout;
  assert.match(output, /MAINTENANCE.*section "Outcome" is a heading with no content/);
  assert.doesNotMatch(output, /section "Detail"/);
  rmSync(hub, { recursive: true, force: true });
});

test('lint ages evidence by category and leaves a repository citation alone', () => {
  const hub = fixture();
  mkdirSync(path.join(hub, 'environments'), { recursive: true });
  writeFileSync(path.join(hub, 'environments', 'application.md'), `# Application\n\nTwo replicas [STG ${daysAgo(45)}].\nTimeout default [REPO src/config.ts:12].\n`);
  writeFileSync(path.join(hub, 'environments', 'infrastructure.md'), `# Infrastructure\n\nOne ingress [PROD ${daysAgo(45)}].\n`);
  buildGraph(hub);
  const output = run(hub, 'lint').stdout;
  assert.match(output, /application\.md: evidence dated .* past the 30-day limit/);
  assert.doesNotMatch(output, /infrastructure\.md: evidence dated/, '45 days is still inside the 90-day infrastructure limit');
  assert.doesNotMatch(output, /REPO/, 'a source citation asserts a default, not a running value, so it never expires');
  rmSync(hub, { recursive: true, force: true });
});

test('lint reads evidence labels for the environments the hub declares', () => {
  const hub = fixture();
  mkdirSync(path.join(hub, '_config'), { recursive: true });
  writeFileSync(path.join(hub, '_config', 'project.json'), JSON.stringify({ version: 1, environments: [{ id: 'dev' }, { id: 'test' }, { id: 'prod', production: true }] }));
  mkdirSync(path.join(hub, 'environments'), { recursive: true });
  writeFileSync(path.join(hub, 'environments', 'application.md'), `# Application\n\nTwo replicas [TEST ${daysAgo(45)}].\nOne worker [DEV/TEST].\n`);
  buildGraph(hub);
  const output = run(hub, 'lint').stdout;
  assert.match(output, /application\.md: evidence dated .* past the 30-day limit/);
  assert.match(output, /application\.md: 1 environment label\(s\) carry no date/);
  rmSync(hub, { recursive: true, force: true });
});

test('lint ages a label by its own class, and an annotated label is still checked', () => {
  const hub = fixture();
  mkdirSync(path.join(hub, 'environments'), { recursive: true });
  writeFileSync(path.join(hub, 'environments', 'datastores.md'), [
    '# Datastores',
    '',
    `Topology: one shard [PROD ${daysAgo(45)} infra].`,
    `Measured once at launch [PROD ${daysAgo(400)} history].`,
    `Cache in use 81% [PROD ${daysAgo(45)}, secondary of the set].`,
    `Index builder runs at boot [DEV/STG ${daysAgo(45)}].`,
    '',
  ].join('\n'));
  buildGraph(hub);
  const output = run(hub, 'lint').stdout;
  assert.doesNotMatch(output, new RegExp(`evidence dated ${daysAgo(400)}`), 'a history label records what was seen then and never expires');
  assert.match(output, new RegExp(`evidence dated ${daysAgo(45)} is 45 days old, past the 30-day limit`), 'the annotated measurement and the multi-environment label both age as measurements');
  assert.doesNotMatch(output, /past the 90-day limit/, 'an infra label is inside its 90-day limit at 45 days');
  rmSync(hub, { recursive: true, force: true });
});

test('lint reports undated environment labels and bare repository citations once per document', () => {
  const hub = fixture();
  mkdirSync(path.join(hub, 'environments'), { recursive: true });
  writeFileSync(path.join(hub, 'environments', 'application.md'), '# Application\n\nReplicas: one [REPO]. Node 22 [REPO]. Deploys out of band [PROD]. Timeout 45 s [REPO]. Ingress [STG].\n');
  writeFileSync(path.join(hub, 'environments', 'README.md'), '# Legend\n\nWrite `[PROD 2026-01-01]`, never a bare `[PROD]` or `[REPO]`.\n');
  buildGraph(hub);
  const output = run(hub, 'lint').stdout;
  assert.match(output, /METADATA.*application\.md: 2 environment label\(s\) carry no date/);
  assert.match(output, /METADATA.*application\.md: 3 \[REPO\] label\(s\) cite no path:line/);
  assert.doesNotMatch(output, /README\.md: \d+ /, 'the legend spells the labels out and is not evidence');
  rmSync(hub, { recursive: true, force: true });
});

test('doctor rejects a stray top-level entry unless project.json declares it as an extension', () => {
  const hub = fixture();
  writeFileSync(path.join(hub, '.DS_Store'), '');
  mkdirSync(path.join(hub, 'postman'), { recursive: true });
  const stray = run(hub, 'doctor');
  assert.equal(stray.status, 1);
  assert.match(stray.stderr, /\.DS_Store is not part of the hub frame/);
  assert.match(stray.stderr, /postman is not part of the hub frame/);

  mkdirSync(path.join(hub, '_config'), { recursive: true });
  writeFileSync(path.join(hub, '_config', 'project.json'), JSON.stringify({ topLevelExtensions: ['postman'] }));
  const declared = run(hub, 'doctor');
  assert.equal(declared.status, 1);
  assert.doesNotMatch(declared.stderr, /postman/);
  assert.match(declared.stderr, /\.DS_Store/);

  rmSync(path.join(hub, '.DS_Store'));
  assert.equal(run(hub, 'doctor').status, 0);
  rmSync(hub, { recursive: true, force: true });
});

test('graph build counts a broken link inside archive/ apart from a live one, matching what lint reports', () => {
  const hub = fixture({ documents: { 'index.md': '# Sample\n\nSee [[nowhere-live]].\n' } });
  const archive = path.join(hub, 'plans', 'sample-feature', 'archive');
  mkdirSync(archive, { recursive: true });
  writeFileSync(path.join(archive, 'old-round.md'), '# Old round\n\nSee [[nowhere-archived]].\n');
  const output = buildGraph(hub).stdout;
  assert.match(output, /broken=1 \(\+1 from archive\/ or plans\/_\*, ignored by lint\)/);
  const lintOutput = run(hub, 'lint').stdout;
  assert.match(lintOutput, /1 navigation/);
  rmSync(hub, { recursive: true, force: true });
});

test('--strict turns findings into a non-zero exit for use in a hook', () => {
  const hub = fixture({ documents: { 'index.md': '# Sample\n\nSee [[nowhere-at-all]].\n' } });
  buildGraph(hub);
  assert.equal(run(hub, 'lint').status, 0);
  assert.equal(run(hub, 'lint', '--strict').status, 1);
  rmSync(hub, { recursive: true, force: true });
});

test('doctor reports a copied tool that no longer matches the skill, and ignores a symlinked one', () => {
  const hub = fixture();
  const tools = path.join(hub, '_tools');
  mkdirSync(tools, { recursive: true });
  const copied = path.join(tools, 'graph.mjs');
  writeFileSync(copied, readFileSync(graphCli));
  symlinkSync(cli, path.join(tools, 'hub.mjs'));
  spawnSync(process.execPath, ['-e', `
    const { createHash } = require('node:crypto');
    const { readFileSync, writeFileSync } = require('node:fs');
    const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
    writeFileSync(${JSON.stringify(path.join(tools, '.checksums.json'))}, JSON.stringify({
      schemaVersion: 1,
      tools: { '_tools/graph.mjs': hash(${JSON.stringify(copied)}), '_tools/hub.mjs': 'stale-hash-that-never-matches' },
    }));
  `]);
  assert.equal(run(hub, 'doctor').status, 0, 'a symlinked tool cannot drift, so its recorded hash is irrelevant');

  writeFileSync(copied, `${readFileSync(copied, 'utf8')}\n// edited in place\n`);
  const drifted = run(hub, 'doctor');
  assert.equal(drifted.status, 1);
  assert.match(drifted.stderr, /_tools\/graph\.mjs no longer matches the letgo skill/);
  rmSync(hub, { recursive: true, force: true });
});

test('a dangling tool symlink is reported even though it cannot drift', () => {
  const hub = fixture();
  const tools = path.join(hub, '_tools');
  mkdirSync(tools, { recursive: true });
  symlinkSync(path.join(hub, 'never-existed.mjs'), path.join(tools, 'hub.mjs'));
  writeFileSync(path.join(tools, '.checksums.json'), JSON.stringify({ schemaVersion: 1, tools: { '_tools/hub.mjs': 'unused' } }));
  const result = run(hub, 'doctor');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /symlink whose target no longer exists/);
  rmSync(hub, { recursive: true, force: true });
});

test('a runtime skill directory named .agents is refused, so an unlinked worktree fails loudly', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'letgo-home-'));
  mkdirSync(path.join(home, '.agents', 'skills', 'some-skill'), { recursive: true });
  const worktree = path.join(home, 'worktrees', 'feature-branch', 'src');
  mkdirSync(worktree, { recursive: true });

  const result = spawnSync(process.execPath, [cli, 'doctor'], { cwd: worktree, encoding: 'utf8' });

  assert.equal(result.status, 1, 'reporting an empty hub as healthy is worse than refusing to guess');
  assert.match(result.stderr, /No \.agents context hub resolved/);
  rmSync(home, { recursive: true, force: true });
});

function repositoryFixture() {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-repo-'));
  const hub = path.join(workspace, '.agents');
  mkdirSync(path.join(hub, '_config'), { recursive: true });
  writeFileSync(path.join(hub, '_config', 'project.json'), JSON.stringify({ repositories: [{ id: 'api', path: 'api' }] }));
  const repository = path.join(workspace, 'api');
  mkdirSync(path.join(repository, 'src'), { recursive: true });
  const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  git(repository, 'init', '-q', '-b', 'main');
  git(repository, 'config', 'user.email', 'test@example.com');
  git(repository, 'config', 'user.name', 'Test');
  writeFileSync(path.join(repository, 'src', 'app.ts'), 'export const start = () => 1;\n');
  git(repository, 'add', '-A');
  git(repository, 'commit', '-qm', 'documented state');
  const documentedRevision = git(repository, 'rev-parse', 'HEAD').stdout.trim();

  const plan = path.join(hub, 'plans', 'sample-feature');
  mkdirSync(plan, { recursive: true });
  writeFileSync(path.join(plan, 'feature.yml'), JSON.stringify({
    schemaVersion: 1,
    id: 'sample-feature',
    title: 'Sample feature',
    lifecycle: 'active',
    summary: 'Example state.',
    contextRoutes: {},
    repositories: [{ id: 'api', path: 'api', documentedRevision, scopedPaths: ['src'] }],
    deliverables: [],
    artifacts: {},
  }));
  return { workspace, hub, repository, git };
}

test('compare diffs the worktree it is run from, and says which branch it read', () => {
  const { workspace, hub, repository, git } = repositoryFixture();
  const worktree = path.join(workspace, 'elsewhere', 'feature-work');
  mkdirSync(path.dirname(worktree), { recursive: true });
  git(repository, 'worktree', 'add', '-q', '-b', 'feature-branch', worktree);
  writeFileSync(path.join(worktree, 'src', 'app.ts'), 'export const start = () => 2;\n');
  git(worktree, 'commit', '-qam', 'work in progress');

  const fromRepository = JSON.parse(spawnSync(process.execPath, [cli, '--hub', hub, 'compare', 'sample-feature'], { cwd: repository, encoding: 'utf8' }).stdout);
  assert.equal(fromRepository[0].branch, 'main');
  assert.equal(fromRepository[0].state, 'current', 'the documented revision is still the tip of main');

  const fromWorktree = JSON.parse(spawnSync(process.execPath, [cli, '--hub', hub, 'compare', 'sample-feature'], { cwd: worktree, encoding: 'utf8' }).stdout);
  assert.equal(fromWorktree[0].branch, 'feature-branch');
  assert.equal(fromWorktree[0].state, 'review-required');
  assert.deepEqual(fromWorktree[0].changedPaths, ['src/app.ts']);

  rmSync(workspace, { recursive: true, force: true });
});

test('compare falls back to the declared repository when run outside any checkout of it', () => {
  const { workspace, hub } = repositoryFixture();
  const outside = mkdtempSync(path.join(tmpdir(), 'letgo-outside-'));
  const result = JSON.parse(spawnSync(process.execPath, [cli, '--hub', hub, 'compare', 'sample-feature'], { cwd: outside, encoding: 'utf8' }).stdout);
  assert.equal(result[0].workingTree, 'api');
  assert.equal(result[0].branch, 'main');
  rmSync(workspace, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

test('the hub is resolved through a repository symlink to its real location', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-workspace-'));
  const hub = path.join(workspace, '.agents');
  mkdirSync(path.join(hub, 'plans'), { recursive: true });
  const repository = path.join(workspace, 'source-api');
  mkdirSync(repository, { recursive: true });
  symlinkSync('../.agents', path.join(repository, '.agents'));
  const viaRepository = run(path.join(repository, '.agents'), 'lint');
  assert.equal(viaRepository.status, 0);
  assert.doesNotMatch(viaRepository.stdout, /source-api/, 'the repository symlink must not be mistaken for the hub root');
  rmSync(workspace, { recursive: true, force: true });
});

test('lint does not report a markdown file under draft/ as an orphan', () => {
  const hub = fixture({ documents: { 'work/01-r/draft/HANDOFF.md': '# Handoff\n\nRaw agent notes.\n' } });
  buildGraph(hub);
  // A _graph.json built before this change can still carry the draft node; lint must not report it.
  const graphPath = path.join(hub, '_graph.json');
  const graph = JSON.parse(readFileSync(graphPath, 'utf8'));
  graph.nodes.push({ id: 'plans/sample-feature/work/01-r/draft/HANDOFF', type: 'plan-doc' });
  writeFileSync(graphPath, JSON.stringify(graph));
  const result = run(hub, 'lint');
  assert.match(result.stdout, /current-context\.md is an orphan/, 'control: the orphan scan ran');
  assert.doesNotMatch(result.stdout, /draft\/HANDOFF/);
  rmSync(hub, { recursive: true, force: true });
});

test('a draft markdown file newer than _graph.json does not make the graph look stale', () => {
  const hub = fixture();
  buildGraph(hub);
  writeFileSync(path.join(hub, 'plans', 'sample-feature', 'index.md'), '# Sample feature\n\nEdited.\n');
  assert.match(run(hub, 'lint').stdout, /_graph\.json is older than the newest document/, 'control: a tracked edit is stale');
  buildGraph(hub);
  const draft = path.join(hub, 'plans', 'sample-feature', 'work', '01-r', 'draft', 'notes.md');
  mkdirSync(path.dirname(draft), { recursive: true });
  const later = new Date(Date.now() + 60_000);
  writeFileSync(draft, '# Notes\n');
  utimesSync(draft, later, later);
  assert.doesNotMatch(run(hub, 'lint').stdout, /_graph\.json is older/);
  rmSync(hub, { recursive: true, force: true });
});

test('lint flags tracked markdown citing a draft/ path, but not a placeholder or a draft file itself', () => {
  const hub = fixture({
    documents: {
      'current-context.md': '# Current context\n\nScreenshot: work/01-r/draft/shot.png\n',
      'requirement.md': '# Requirement\n\nWrite scratch output to draft/<file> first.\n',
      'work/01-r/draft/notes.md': '# Notes\n\nSee work/01-r/draft/other.png\n',
    },
  });
  buildGraph(hub);
  const output = run(hub, 'lint').stdout;
  assert.match(output, /METADATA.*current-context\.md: 1 citation\(s\); it cites draft\/ evidence that expires after 30 days — promote it into evidence\/ if it must outlive the draft; otherwise drop the citation when the draft is pruned/);
  assert.doesNotMatch(output, /requirement\.md.*cites draft/);
  assert.doesNotMatch(output, /notes\.md.*cites draft/);
  rmSync(hub, { recursive: true, force: true });
});

// A raw file that was deleted while documents still cite it. Each helper call lints a fresh hub.
const gone = /which no longer exists/;
const put = (hub, relative, content = 'x') => {
  mkdirSync(path.dirname(path.join(hub, relative)), { recursive: true });
  writeFileSync(path.join(hub, relative), content);
};
const lintDocuments = (documents, prepare = () => {}, workspace) => {
  const hub = fixture({ documents, workspace });
  prepare(hub);
  buildGraph(hub);
  const output = run(hub, 'lint').stdout;
  rmSync(hub, { recursive: true, force: true });
  return output;
};
// A scratch folder with a `workspace` folder inside, so a test may place files beside and above the hub's parent.
const withWorkspace = (body) => {
  const outer = mkdtempSync(path.join(tmpdir(), 'letgo-lint-ws-'));
  const workspace = path.join(outer, 'workspace');
  mkdirSync(workspace);
  try {
    return body({ outer, workspace });
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
};

test('lint reports a cited raw file that no longer exists, once per citation, with its line', () => {
  const output = lintDocuments({
    'current-context.md': '# Current context\n\nScreenshot: ![shot](evidence/missing.png)\nSee also `work/15/qc/rerun/r32/x.jpeg` and work/15/report.pdf.\n',
  });
  const lines = output.split('\n').filter((line) => gone.test(line));
  assert.equal(lines.length, 3, output);
  assert.ok(lines.every((line) => line.startsWith('NAVIGATION ')));
  assert.ok(lines.includes('NAVIGATION  plans/sample-feature/current-context.md:3: cites evidence/missing.png, which no longer exists — the file was deleted: drop the citation (write "(image removed)" where a sentence or table cell would be empty), or restore the file'));
  assert.ok(lines.some((line) => line.includes('current-context.md:4: cites work/15/qc/rerun/r32/x.jpeg,')));
  assert.ok(lines.some((line) => line.includes('current-context.md:4: cites work/15/report.pdf,')));
  assert.match(output, /3 navigation/);
});

test('lint counts a link target without a slash and drops its anchor and query', () => {
  const output = lintDocuments({ 'current-context.md': '# Current context\n\n![a](shot.png) [b](report.pdf#page=2) [c](plain.png?raw=1)\n' });
  assert.equal(output.split('\n').filter((line) => gone.test(line)).length, 3, output);
  assert.match(output, /cites shot\.png,/);
  assert.match(output, /cites report\.pdf,/);
  assert.match(output, /cites plain\.png,/);
});

test('lint stays quiet about a cited raw file that exists, wherever the repository resolves it', () => withWorkspace(({ workspace }) => {
  const output = lintDocuments({
    'current-context.md': [
      '# Current context',
      '',
      '![own folder](evidence/a.png)',
      'Hub root: `plans/sample-feature/evidence/b.png`',
      'Hub-relative with prefix: .agents/plans/sample-feature/evidence/b.png',
      'Workspace root: workspace-shots/c.png',
      'Feature dir: work/01-r/qc/d.jpg',
      'Absolute inside the hub: HUB/plans/sample-feature/evidence/a.png',
      '',
    ].join('\n'),
    'evidence/a.png': 'png',
    'evidence/b.png': 'png',
    'work/01-r/qc/d.jpg': 'jpg',
  }, (hub) => {
    put(workspace, 'workspace-shots/c.png');
    const file = path.join(hub, 'plans/sample-feature/current-context.md');
    writeFileSync(file, readFileSync(file, 'utf8').replace('HUB', hub));
  }, workspace);
  assert.doesNotMatch(output, gone);
}));

test('lint decodes a percent-encoded link target before resolving it', () => {
  const output = lintDocuments({
    'current-context.md': '# Current context\n\n[z](dir/a%20b.png) and [bad](dir/100%.png) and [t](dir/c%20d.png)\n',
    'dir/a b.png': 'png',
  });
  const lines = output.split('\n').filter((line) => gone.test(line));
  assert.equal(lines.length, 2, output);
  assert.ok(lines.some((line) => line.includes('cites dir/100%.png,')));
  assert.ok(lines.some((line) => line.includes('cites dir/c d.png,')));
});

test('lint reads a link title and an image without a slash', () => {
  const lines = lintDocuments({ 'current-context.md': '# Current context\n\n[a](x/y.png "the title") ![](missing.png)\n' })
    .split('\n').filter((line) => gone.test(line));
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.ok(lines.some((line) => line.includes(':3: cites x/y.png,')));
  assert.ok(lines.some((line) => line.includes(':3: cites missing.png,')));
});

test('lint ignores a fenced code block, backtick or tilde, and reads the text after it', () => {
  const output = lintDocuments({
    'current-context.md': '# Current context\n\n```sh\ncp in/a.png out/b.png\n```\n\n~~~\nsee in/c.png\n~~~\n\n````\n```\nin/d.png\n```\n````\n\nAfter: in/e.png\n',
  });
  const lines = output.split('\n').filter((line) => gone.test(line));
  assert.equal(lines.length, 1, output);
  assert.match(lines[0], /:17: cites in\/e\.png,/);
});

test('lint takes a token that starts with a host name for a URL, not a citation', () => {
  const output = lintDocuments({ 'current-context.md': '# Current context\n\nSee www.example.com/files/a.pdf and example.com/a/b.png\n' });
  assert.doesNotMatch(output, /cites (?:www\.example\.com|example\.com)\//);
});

test('lint matches ** against zero or more folders', () => {
  const output = lintDocuments({
    'current-context.md': '# Current context\n\nA: evidence/**/x.png\nB: evidence/**/y.png\nC: nowhere/**/z.png\n',
    'evidence/x.png': 'png',
    'evidence/a/b/y.png': 'png',
  });
  const lines = output.split('\n').filter((line) => gone.test(line));
  assert.equal(lines.length, 1, output);
  assert.match(lines[0], /:5: cites nowhere\/\*\*\/z\.png,/);
});

test('lint counts a path that climbs out of the workspace as not resolved, even when a file sits there', () => withWorkspace(({ outer, workspace }) => {
  put(outer, 'outside.png');
  const output = lintDocuments({ 'current-context.md': '# Current context\n\nOutside: ../../../../outside.png\n' }, () => {}, workspace);
  assert.match(output, /:3: cites \.\.\/\.\.\/\.\.\/\.\.\/outside\.png,/);
}));

test('lint drops a trailing ellipsis from a citation', () => {
  const lines = lintDocuments({ 'current-context.md': '# Current context\n\nSee evidence/gone.png… and evidence/lost.png...\n' })
    .split('\n').filter((line) => gone.test(line));
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.ok(lines.some((line) => line.includes('cites evidence/gone.png,')));
  assert.ok(lines.some((line) => line.includes('cites evidence/lost.png,')));
});

test('lint resolves a path against the run folder, so draft/x.png from a run document is found', () => {
  const lines = lintDocuments({
    'work/01-r/qc.md': '# QC\n\nSee draft/x.png and draft/missing.png\n',
    'work/01-r/draft/x.png': 'png',
  }).split('\n').filter((line) => gone.test(line));
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], /work\/01-r\/qc\.md:3: cites draft\/missing\.png,/);
  const hubRoot = lintDocuments({ 'current-context.md': '# Current context\n\nSee draft/hub.png\n' }, (hub) => put(hub, 'draft/hub.png'));
  assert.doesNotMatch(hubRoot, gone);
});

test('lint treats a glob as cited when nothing matches and as fine when a file matches', () => {
  const output = lintDocuments({
    'current-context.md': '# Current context\n\nMatching: evidence/shot-*.png\nNothing: evidence/none-*.jpg\n',
    'evidence/shot-1.png': 'png',
  });
  const lines = output.split('\n').filter((line) => gone.test(line));
  assert.equal(lines.length, 1, output);
  assert.match(lines[0], /current-context\.md:4: cites evidence\/none-\*\.jpg,/);
});

test('lint does not take a URL, a placeholder, a bare extension pair or an outside path for a citation', () => {
  const output = lintDocuments({
    'current-context.md': [
      '# Current context',
      '',
      'URL: https://example.com/shots/a.png and [b](http://example.com/b.pdf) and //cdn.example.com/c.png',
      'Placeholder: evidence/<name>.png, work/{id}/x.jpg, $DIR/shot.png, `evidence/${run}/y.png`',
      'Pair: files are .pdf/.png or .jpg/.png here',
      'Outside: /tmp/session/shot.png, ~/Downloads/x.png, /srv/other/y.png, /var/folders/z/w.pdf',
      'Data file: evidence/result.json',
      '',
    ].join('\n'),
  });
  assert.doesNotMatch(output, gone);
});

test('lint does not scan skill references, whose example paths are not hub citations', () => {
  const output = lintDocuments({}, (hub) => put(hub, 'skills/x/SKILL.md', '# Skill\n\nExample: fixtures/invoice.pdf and ![a](shots/gone.png)\n'));
  assert.doesNotMatch(output, gone);
});

test('lint skips archived rounds, retired plan folders, scratch folders, drafts and raw-index.md', () => {
  const output = lintDocuments({
    'archive/old.md': '# Old\n\nevidence/gone-a.png\n',
    'work/01-r/.sdd/notes.md': '# Scratch\n\nevidence/gone-b.png\n',
    'verification/raw-index.md': '# Raw index\n\n| `work/01-r/qc/gone-c.png` | `work/01-r/draft/qc/gone-c.png` | abc1234 |\n',
    'work/01-r/draft/notes.md': '# Draft notes\n\nevidence/gone-d.png\n',
  }, (hub) => put(hub, 'plans/_topic/note.md', '# Topic\n\nevidence/gone-e.png\n'));
  assert.doesNotMatch(output, gone);
});
