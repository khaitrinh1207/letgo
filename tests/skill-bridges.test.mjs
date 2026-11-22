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
