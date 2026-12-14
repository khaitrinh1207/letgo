import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';

const cli = path.resolve(import.meta.dirname, '..', 'scripts', 'sync-skill-bridges.mjs');

function workspace({ repositories = [], targets = ['claude'] } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'letgo-bridges-'));
  const hub = path.join(root, '.agents');
  mkdirSync(path.join(hub, 'skills', 'sample-skill'), { recursive: true });
  writeFileSync(path.join(hub, 'skills', 'sample-skill', 'SKILL.md'), '---\nname: sample-skill\ndescription: Example.\n---\n');
  mkdirSync(path.join(hub, '_config'), { recursive: true });
  writeFileSync(path.join(hub, '_config', 'project.json'), JSON.stringify({
    version: 1,
    repositories: repositories.map((name) => ({ id: name, path: name })),
    skillBridges: { canonical: '.agents/skills', targets },
  }));
  for (const repository of repositories) mkdirSync(path.join(root, repository), { recursive: true });
  return { root, hub };
}

const run = (hub, ...args) => spawnSync(process.execPath, [cli, '--hub', hub, ...args], { encoding: 'utf8' });

test('a dry run changes nothing and signals pending bridges through its exit code', () => {
  const { root, hub } = workspace();
  const result = run(hub);
  assert.equal(result.status, 2);
  assert.match(result.stdout, /\[plan\] workspace claude sample-skill/);
  assert.equal(lstatSync(path.join(root, '.claude', 'skills', 'sample-skill'), { throwIfNoEntry: false }), undefined);
  rmSync(root, { recursive: true, force: true });
});

test('--write links each skill into every declared runtime and repository, then reports noop', () => {
  const { root, hub } = workspace({ repositories: ['source-api'] });
  assert.equal(run(hub, '--write').status, 0);
  for (const base of [root, path.join(root, 'source-api')]) {
    const bridge = path.join(base, '.claude', 'skills', 'sample-skill');
    assert.ok(lstatSync(bridge).isSymbolicLink(), `${bridge} must be a link, never a copy`);
    assert.equal(realpathSync(bridge), realpathSync(path.join(hub, 'skills', 'sample-skill')));
  }
  const second = run(hub);
  assert.equal(second.status, 0);
  assert.match(second.stdout, /\[noop\] workspace claude sample-skill/);
  rmSync(root, { recursive: true, force: true });
});

test('a bridge left dangling by a moved hub is repaired instead of crashing', () => {
  const { root, hub } = workspace();
  const bridge = path.join(root, '.claude', 'skills', 'sample-skill');
  mkdirSync(path.dirname(bridge), { recursive: true });
  symlinkSync(path.join(root, 'gone', 'sample-skill'), bridge);

  const planned = run(hub);
  assert.match(planned.stdout, /\[repair\] workspace claude sample-skill/);
  assert.equal(run(hub, '--write').status, 0);
  assert.equal(realpathSync(bridge), realpathSync(path.join(hub, 'skills', 'sample-skill')));
  rmSync(root, { recursive: true, force: true });
});

test('a real directory where a bridge belongs is refused rather than overwritten', () => {
  const { root, hub } = workspace();
  const bridge = path.join(root, '.claude', 'skills', 'sample-skill');
  mkdirSync(bridge, { recursive: true });
  writeFileSync(path.join(bridge, 'SKILL.md'), '---\nname: sample-skill\ndescription: Hand written.\n---\n');
  const result = run(hub, '--write');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /user-owned and will not be overwritten/);
  rmSync(root, { recursive: true, force: true });
});

test('a bridge already pointing at a different source is reported, not silently repointed', () => {
  const { root, hub } = workspace();
  const rival = path.join(root, 'other-skills', 'sample-skill');
  mkdirSync(rival, { recursive: true });
  const bridge = path.join(root, '.claude', 'skills', 'sample-skill');
  mkdirSync(path.dirname(bridge), { recursive: true });
  symlinkSync(rival, bridge);
  const result = run(hub, '--write');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /points to a different source/);
  assert.equal(realpathSync(readlinkSync(bridge)), realpathSync(rival));
  rmSync(root, { recursive: true, force: true });
});

test('opencode bridges the whole skill directory rather than one link per skill', () => {
  const { root, hub } = workspace({ targets: ['opencode'] });
  assert.equal(run(hub, '--write').status, 0);
  const bridge = path.join(root, '.opencode', 'skills');
  assert.ok(lstatSync(bridge).isSymbolicLink());
  assert.equal(realpathSync(bridge), realpathSync(path.join(hub, 'skills')));
  rmSync(root, { recursive: true, force: true });
});

const hubCli = path.resolve(import.meta.dirname, '..', 'scripts', 'hub.mjs');
const doctor = (hub) => spawnSync(process.execPath, [hubCli, '--hub', hub, 'doctor'], { encoding: 'utf8' });

test('doctor fails while a hub skill has no bridge in a repository, and passes once bridges are written', () => {
  const { root, hub } = workspace({ repositories: ['source-api'] });
  const unbridged = doctor(hub);
  assert.equal(unbridged.status, 1);
  assert.match(unbridged.stderr, /source-api claude sample-skill: skill link missing/);
  assert.match(unbridged.stderr, /sync-skill-bridges\.mjs --write/);
  assert.equal(run(hub, '--write').status, 0);
  assert.equal(doctor(hub).status, 0);
  rmSync(root, { recursive: true, force: true });
});

test('doctor reports a bridge the sync tool refuses to touch', () => {
  const { root, hub } = workspace();
  mkdirSync(path.join(root, '.claude', 'skills', 'sample-skill'), { recursive: true });
  const result = doctor(hub);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /skill bridges cannot be checked: .*user-owned/);
  rmSync(root, { recursive: true, force: true });
});

test('antigravity skips the workspace root and mirrors real skill copies into repositories', () => {
  const { root, hub } = workspace({ repositories: ['source-api'], targets: ['antigravity'] });

  const planned = run(hub);
  assert.equal(planned.status, 2);
  assert.doesNotMatch(planned.stdout, /workspace antigravity/);
  assert.match(planned.stdout, /\[plan\] source-api antigravity sample-skill/);

  assert.equal(run(hub, '--write').status, 0);
  assert.equal(existsSync(path.join(root, '.agent', 'skills')), false, 'workspace root reads .agents/skills natively');

  const copied = path.join(root, 'source-api', '.agent', 'skills', 'sample-skill');
  assert.equal(lstatSync(copied).isSymbolicLink(), false, 'Antigravity rejects outside-workspace symlinks');
  assert.ok(existsSync(path.join(copied, 'SKILL.md')));
  assert.equal(run(hub).status, 0);
  assert.equal(doctor(hub).status, 0);

  // Editing canonical SKILL.md triggers update detection and doctor failure until resynced.
  writeFileSync(path.join(hub, 'skills', 'sample-skill', 'SKILL.md'), '---\nname: sample-skill\ndescription: Updated.\n---\n');
  const stale = run(hub);
  assert.equal(stale.status, 2);
  assert.match(stale.stdout, /\[update\] source-api antigravity sample-skill/);
  assert.equal(doctor(hub).status, 1);

  assert.equal(run(hub, '--write').status, 0);
  assert.match(readFileSync(path.join(copied, 'SKILL.md'), 'utf8'), /Updated\./);
  assert.equal(doctor(hub).status, 0);

  // Removing the canonical skill prunes the managed copy on --write.
  rmSync(path.join(hub, 'skills', 'sample-skill'), { recursive: true, force: true });
  const prunePlan = run(hub);
  assert.equal(prunePlan.status, 2);
  assert.match(prunePlan.stdout, /\[prune\] source-api antigravity sample-skill/);
  assert.equal(run(hub, '--write').status, 0);
  assert.equal(existsSync(copied), false);
  rmSync(root, { recursive: true, force: true });
});

// A3: team repositories keep what git tracks, and what is written there is git-excluded.
const gitIn = (dir, ...gitArgs) => spawnSync('git', ['-C', dir, ...gitArgs], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } });

function teamWorkspace({ targets = ['claude'], ownership } = {}) {
  const { root, hub } = workspace({ repositories: ['source-api'], targets });
  const config = JSON.parse(readFileSync(path.join(hub, '_config', 'project.json'), 'utf8'));
  if (ownership) config.repositories[0].ownership = ownership;
  writeFileSync(path.join(hub, '_config', 'project.json'), JSON.stringify(config));
  const repo = path.join(root, 'source-api');
  gitIn(repo, 'init', '--quiet');
  mkdirSync(path.join(repo, '.claude', 'skills', 'sample-skill'), { recursive: true });
  writeFileSync(path.join(repo, '.claude', 'skills', 'sample-skill', 'SKILL.md'), 'project skill\n');
  gitIn(repo, 'add', '.claude');
  gitIn(repo, 'commit', '--quiet', '-m', 'seed');
  return { root, hub, repo };
}

test('a team repository keeps a tracked skill path, reports it, and excludes the bridges it creates', () => {
  const { root, hub, repo } = teamWorkspace({ targets: ['claude', 'codex'] });
  const dry = run(hub);
  assert.match(dry.stdout, /source-api\/\.claude\/skills\/sample-skill is tracked by the project; skipped/);
  const result = run(hub, '--write');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(path.join(repo, '.claude', 'skills', 'sample-skill', 'SKILL.md'), 'utf8'), 'project skill\n');
  assert.ok(lstatSync(path.join(repo, '.codex', 'skills', 'sample-skill')).isSymbolicLink());
  const exclude = readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8').split('\n');
  assert.ok(exclude.includes('/.codex/skills/sample-skill'), exclude.join('|'));
  assert.ok(!exclude.some((line) => line.includes('.claude')));
  assert.equal(gitIn(repo, 'status', '--porcelain').stdout, '');
  rmSync(root, { recursive: true, force: true });
});

test('a declared team repository whose tracked files cannot be read gets no bridge', () => {
  const { root, hub, repo } = teamWorkspace({ targets: ['claude', 'codex'] });
  writeFileSync(path.join(repo, '.git', 'index'), 'not an index');
  const result = run(hub, '--write');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /could not be checked against git .*; skipped/);
  assert.equal(lstatSync(path.join(repo, '.codex'), { throwIfNoEntry: false }), undefined);
  assert.equal(readFileSync(path.join(repo, '.claude', 'skills', 'sample-skill', 'SKILL.md'), 'utf8'), 'project skill\n');
  rmSync(root, { recursive: true, force: true });
});

test('a bridge that already exists in a team repository is added to the exclude file on --write', () => {
  const { root, hub, repo } = teamWorkspace({ targets: ['codex'] });
  assert.equal(run(hub, '--write').status, 0);
  writeFileSync(path.join(repo, '.git', 'info', 'exclude'), '');
  assert.match(gitIn(repo, 'status', '--porcelain').stdout, /\?\? \.codex/);
  assert.equal(run(hub, '--write').status, 0);
  assert.equal(gitIn(repo, 'status', '--porcelain').stdout, '');
  rmSync(root, { recursive: true, force: true });
});

test('a team repository never replaces a tracked copy directory, while a personal one keeps today behaviour', () => {
  const team = teamWorkspace({ targets: ['antigravity'] });
  mkdirSync(path.join(team.repo, '.agent', 'skills', 'sample-skill'), { recursive: true });
  writeFileSync(path.join(team.repo, '.agent', 'skills', 'sample-skill', 'SKILL.md'), 'tracked copy\n');
  gitIn(team.repo, 'add', '.agent');
  gitIn(team.repo, 'commit', '--quiet', '-m', 'copy');
  const result = run(team.hub, '--write');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\.agent\/skills\/sample-skill is tracked by the project; skipped/);
  assert.equal(readFileSync(path.join(team.repo, '.agent', 'skills', 'sample-skill', 'SKILL.md'), 'utf8'), 'tracked copy\n');
  rmSync(team.root, { recursive: true, force: true });

  const personal = teamWorkspace({ ownership: 'personal' });
  assert.equal(run(personal.hub, '--write').status, 1, 'the tracked real directory is user-owned and refused as before');
  rmSync(personal.root, { recursive: true, force: true });
});

test('antigravity refuses to overwrite a user-owned skill directory without a managed marker', () => {
  const { root, hub } = workspace({ repositories: ['source-api'], targets: ['antigravity'] });
  const target = path.join(root, 'source-api', '.agent', 'skills', 'sample-skill');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'SKILL.md'), '---\nname: sample-skill\ndescription: Hand written.\n---\n');

  const result = run(hub, '--write');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /user-owned and will not be overwritten/);
  rmSync(root, { recursive: true, force: true });
});
