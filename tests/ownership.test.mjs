import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { OWNERSHIP_TYPES, legacyNudges, ownershipProblems, repositoryOwnership } from '../scripts/ownership.mjs';

const cli = path.resolve(import.meta.dirname, '..', 'scripts', 'hub.mjs');

function workspaceWith(repositories) {
  const workspace = mkdtempSync(path.join(tmpdir(), 'letgo-ownership-'));
  const hub = path.join(workspace, '.agents');
  mkdirSync(path.join(hub, '_config'), { recursive: true });
  writeFileSync(path.join(hub, '_config', 'project.json'), JSON.stringify({ repositories }));
  mkdirSync(path.join(workspace, 'api'));
  writeFileSync(path.join(workspace, 'api', 'AGENTS.md'), '# Rules\n');
  return hub;
}
const doctor = (hub) => spawnSync(process.execPath, [cli, '--hub', hub, 'doctor'], { encoding: 'utf8' });

test('the supported types are team and personal', () => {
  assert.deepEqual(OWNERSHIP_TYPES, ['team', 'personal']);
});

test('a repository without ownership is team', () => {
  assert.equal(repositoryOwnership({ id: 'api', path: 'api' }), 'team');
  assert.equal(repositoryOwnership({ id: 'api', path: 'api', ownership: 'personal' }), 'personal');
  assert.equal(repositoryOwnership({ id: 'api', path: 'api', ownership: 'team' }), 'team');
});

test('a legacy unmanagedInstructionFiles reads as team and earns a nudge', () => {
  const repository = { id: 'api', path: 'api', unmanagedInstructionFiles: ['AGENTS.md'] };
  assert.equal(repositoryOwnership(repository), 'team');
  const nudges = legacyNudges({ repositories: [repository, { id: 'web', path: 'web', ownership: 'team' }] });
  assert.equal(nudges.length, 1);
  assert.match(nudges[0], /api/);
  assert.ok(nudges[0].includes('"ownership": "team"'));
});

test('an invalid ownership value is a problem naming the repository path', () => {
  const problems = ownershipProblems({ repositories: [{ id: 'api', path: 'api', ownership: 'shared' }, { id: 'web', path: 'web', ownership: 'personal' }, { id: 'cli', path: 'cli' }] });
  assert.deepEqual(problems, ['api: ownership must be "team" or "personal"']);
});

test('doctor fails on an invalid ownership value', () => {
  const result = doctor(workspaceWith([{ id: 'api', path: 'api', ownership: 'shared' }]));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /api: ownership must be "team" or "personal"/);
});

test('doctor passes a valid personal repository', () => {
  const result = doctor(workspaceWith([{ id: 'api', path: 'api', ownership: 'personal' }]));
  assert.equal(result.status, 0, result.stderr);
});

test('doctor warns about the legacy field without failing', () => {
  const result = doctor(workspaceWith([{ id: 'api', path: 'api', unmanagedInstructionFiles: ['AGENTS.md'] }]));
  assert.equal(result.status, 0, result.stderr);
  assert.ok(`${result.stdout}${result.stderr}`.includes('"ownership": "team"'));
});
