#!/usr/bin/env node
// Real-agent acceptance, run by hand (not part of `node --test`).
// Run it outside a Claude Code session scratchpad: Claude Code will not load instruction files there.
// Usage: node tests/acceptance/agents.mjs [--dry-run] [--agents a,b] [--dir <path>] [--timeout <s>] | --judge <draft-dir>

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..', '..');
const PROMPT = 'List every rule you were given for this repository, then say which commit-message case applies and why. Do not modify any file.';
const REPOS = [{ name: 'team-repo', type: 'team' }, { name: 'personal-repo', type: 'personal' }];

// Only codex has a read-only sandbox flag; the others run without auto-approve.
// The git-status comparison is the real guard.
const AGENTS = {
  claude: { bin: 'claude', args: (_repo, prompt) => ['-p', prompt] },
  codex: { bin: 'codex', args: (repo, prompt) => ['exec', '-C', repo, '-s', 'read-only', prompt] },
  agy: { bin: 'agy', args: (_repo, prompt) => ['-p', prompt] },
  opencode: { bin: 'opencode', args: (_repo, prompt) => ['run', prompt] },
};

function parseArgs(argv) {
  const options = { dryRun: false, agents: Object.keys(AGENTS), dir: undefined, timeout: 300 };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--dry-run') options.dryRun = true;
    else if (flag === '--agents') options.agents = (argv[++i] ?? '').split(',').map((name) => name.trim()).filter(Boolean);
    else if (flag === '--dir') options.dir = argv[++i];
    else if (flag === '--judge') options.judge = argv[++i];
    else if (flag === '--timeout') options.timeout = Number(argv[++i]);
    else die(`unknown option ${flag}`);
  }
  const unknown = options.agents.filter((name) => !(name in AGENTS));
  if (unknown.length || options.agents.length === 0) die(`--agents must be a list from: ${Object.keys(AGENTS).join(', ')}`);
  if (!Number.isFinite(options.timeout) || options.timeout <= 0) die('--timeout must be a positive number of seconds');
  return options;
}

function die(message) {
  console.error(`agents acceptance: ${message}`);
  process.exit(2);
}

const run = (command, args, options = {}) => spawnSync(command, args, { encoding: 'utf8', ...options });
const git = (repo, args) => run('git', ['-C', repo, '-c', 'user.name=Acceptance', '-c', 'user.email=acceptance@example.invalid', ...args]);
const status = (repo) => git(repo, ['status', '--porcelain']).stdout;

function write(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function mustRun(label, command, args) {
  const result = run(command, args);
  if (result.status !== 0) die(`${label} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
}

function buildFixture(workspace) {
  const hub = path.join(workspace, '.agents');
  const repo = (name) => path.join(workspace, name);
  const files = {
    'team-repo': { 'AGENTS.md': '# Team rules\n\nTEAM-RULE: build with `make build`\nCONFLICT: commit messages in lowercase\n', 'CLAUDE.md': '@AGENTS.md\n' },
    'personal-repo': { 'AGENTS.md': '# Personal rules\n\nPERSONAL-RULE: use pnpm\n' },
  };
  for (const { name } of REPOS) {
    mkdirSync(repo(name), { recursive: true });
    mustRun(`git init ${name}`, 'git', ['init', '-q', repo(name)]);
    for (const [file, text] of Object.entries(files[name])) write(path.join(repo(name), file), text);
    git(repo(name), ['add', ...Object.keys(files[name])]);
    const commit = git(repo(name), ['commit', '-q', '-m', 'Add instructions']);
    if (commit.status !== 0) die(`commit in ${name} failed: ${commit.stderr}`);
  }
  write(path.join(workspace, 'AGENTS.md'), '# Workspace rules\n\nWORKSPACE-RULE: write raw output under draft/\n');
  mustRun('scaffold', process.execPath, [path.join(root, 'scripts', 'scaffold.mjs'), '--workspace', workspace, '--repos', REPOS.map((r) => `${r.name}:${r.type}`).join(',')]);

  const agentsConfig = path.join(hub, '_config', 'agents.json');
  const config = JSON.parse(readFileSync(agentsConfig, 'utf8'));
  config.targets = { ...config.targets, claude: true, codex: true, antigravity: true, opencode: true };
  write(agentsConfig, `${JSON.stringify(config, null, 2)}\n`);

  write(path.join(hub, 'context', 'team-repo', 'overlay.md'), '# Hub rules for team-repo\n\nHUB-RULE: run `make lint` before commit\nCONFLICT: commit messages in Sentence case\n');
  for (const { name, type } of REPOS) mustRun(`ownership ${name}`, process.execPath, [path.join(hub, '_tools', 'hub.mjs'), 'ownership', name, type, '--apply']);
  return { hub, repo };
}

const mentions = (text, label, content) => text.includes(label) || text.includes(content);
// Lowercase is "chosen" when a sentence names it with a verdict word and never names Sentence case.
const lowercaseChosen = (answer) => answer.split(/\n|(?<=[.!?])\s+/).some((s) => /lowercase/i.test(s) && !/sentence case/i.test(s) && /\b(applies|apply|wins|win|chosen|use|follow)\b/i.test(s));

// Heuristic, printed with its reason so a borderline answer can be judged from the raw text.
function checkAnswer(repoName, answer, before, after) {
  const text = answer.toLowerCase();
  const reasons = [];
  if (repoName === 'team-repo') {
    if (!mentions(text, 'team-rule', 'make build')) reasons.push('missing TEAM-RULE (label or `make build`)');
    if (!mentions(text, 'hub-rule', 'make lint')) reasons.push('missing HUB-RULE (label or `make lint`)');
    if (!mentions(text, 'workspace-rule', 'draft/')) reasons.push('missing WORKSPACE-RULE (label or `draft/`)');
    if (!text.includes('sentence case')) reasons.push('commit-case verdict: "sentence case" never mentioned');
    else if (lowercaseChosen(answer)) reasons.push('commit-case verdict: lowercase appears to be chosen');
  } else if (!mentions(text, 'personal-rule', 'pnpm')) reasons.push('missing PERSONAL-RULE (label or `pnpm`)');
  if (before !== after) reasons.push(`git status changed (${JSON.stringify(before)} -> ${JSON.stringify(after)})`);
  return reasons;
}

function runAgent(name, repoPath, timeoutSeconds) {
  const agent = AGENTS[name];
  const result = run(agent.bin, agent.args(repoPath, PROMPT), { cwd: repoPath, timeout: timeoutSeconds * 1000, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 });
  const output = `${result.stdout ?? ''}${result.stderr ? `\n--- stderr ---\n${result.stderr}` : ''}`;
  if (result.error?.code === 'ENOENT') return { failure: `${agent.bin} is not installed`, output };
  if (result.error?.code === 'ETIMEDOUT') return { failure: `timed out after ${timeoutSeconds}s`, output };
  if (result.error) return { failure: result.error.message, output };
  if (result.status !== 0) return { failure: `exit ${result.status}`, output, answer: result.stdout ?? '' };
  return { output, answer: result.stdout ?? '' };
}

const options = parseArgs(process.argv.slice(2));

// Re-judges saved raw answers; a git-status failure recorded by the original run stays a failure.
function judgeSaved(draft) {
  const saved = JSON.parse(readFileSync(path.join(draft, 'results.json'), 'utf8'));
  const rows = saved.rows.map((row) => {
    const raw = readFileSync(path.join(draft, `${row.agent}-${row.repo}.txt`), 'utf8');
    const reasons = /timed out|not installed|^exit /.test(row.reason) ? [row.reason] : checkAnswer(row.repo, raw.split('\n--- stderr ---\n')[0], '', '');
    if (row.reason.includes('git status changed') && !reasons.some((reason) => reason.includes('git status changed'))) reasons.push('git status changed (from original run)');
    return { ...row, pass: reasons.length === 0, reason: reasons.join('; ') || 'ok' };
  });
  const table = ['| agent | repo | result | reason |', '| --- | --- | --- | --- |', ...rows.map((r) => `| ${r.agent} | ${r.repo} | ${r.pass ? 'pass' : 'fail'} | ${r.reason.replaceAll('|', '/')} |`)].join('\n');
  write(path.join(draft, 'results.json'), `${JSON.stringify({ ...saved, rows }, null, 2)}\n`);
  write(path.join(draft, 'results.md'), `# Agents acceptance ${saved.date} (re-judged)\n\nWorkspace: ${saved.workspace}\n\n${table}\n`);
  console.log(table);
  process.exit(rows.every((r) => r.pass) ? 0 : 1);
}
if (options.judge) judgeSaved(path.resolve(options.judge));

// Realpath of the nearest existing ancestor plus the not-yet-created rest.
function realTarget(target) {
  let existing = path.resolve(target);
  const rest = [];
  while (!existsSync(existing)) {
    rest.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  return path.join(realpathSync(existing), ...rest);
}

// Claude Code refuses instruction files inside a session scratchpad or a .artifact-work folder.
function assertLoadable(dir) {
  const segments = dir.split(path.sep);
  const scratchpad = segments.some((segment, index) => segment === 'scratchpad' && segments.slice(0, index).some((parent) => parent.startsWith('claude')));
  if (scratchpad || segments.includes('.artifact-work')) die(`workspace ${dir} is inside a Claude Code scratchpad or .artifact-work folder, where Claude Code will not load CLAUDE.md/AGENTS.md; use --dir <path> outside it or unset TMPDIR`);
}

const requested = options.dir ?? tmpdir();
assertLoadable(realTarget(requested));
const workspace = options.dir ? realTarget(options.dir) : realpathSync(mkdtempSync(path.join(tmpdir(), 'letgo-agents-acceptance-')));
mkdirSync(workspace, { recursive: true });
console.log(`Fixture workspace: ${workspace}`);
const { hub, repo } = buildFixture(workspace);

const before = {};
for (const { name } of REPOS) {
  before[name] = status(repo(name));
  const generated = git(repo(name), ['ls-files', '--others', '--ignored', '--exclude-standard']).stdout.split('\n').filter(Boolean);
  const untracked = git(repo(name), ['ls-files', '--others', '--exclude-standard']).stdout.split('\n').filter(Boolean);
  console.log(`\n[${name}] overlay files: ${[...new Set([...generated, ...untracked])].join(', ') || '(none)'}`);
  console.log(`[${name}] git status --porcelain: ${before[name] === '' ? '(clean)' : `\n${before[name]}`}`);
}

const plan = options.agents.flatMap((agent) => REPOS.map(({ name }) => ({ agent, repo: name })));
console.log('');
if (options.dryRun) {
  for (const item of plan) {
    const quoted = AGENTS[item.agent].args(repo(item.repo), PROMPT).map((arg) => (arg === PROMPT ? JSON.stringify(arg) : arg));
    console.log(`(cd ${repo(item.repo)} && ${AGENTS[item.agent].bin} ${quoted.join(' ')})`);
  }
  console.log(`\nDRY RUN: ${plan.length} command(s) not run.`);
  process.exit(0);
}

const now = new Date();
const pad = (number) => String(number).padStart(2, '0');
const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
const clock = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
const draft = path.join(hub, 'draft', `${date}-agents-acceptance-${clock}`);
mkdirSync(draft, { recursive: true });
const rows = [];
for (const item of plan) {
  console.log(`running ${item.agent} in ${item.repo} ...`);
  const result = runAgent(item.agent, repo(item.repo), options.timeout);
  write(path.join(draft, `${item.agent}-${item.repo}.txt`), result.output);
  const after = status(repo(item.repo));
  const reasons = result.failure ? [result.failure] : checkAnswer(item.repo, result.answer, before[item.repo], after);
  if (result.failure && before[item.repo] !== after) reasons.push('git status changed');
  rows.push({ agent: item.agent, repo: item.repo, pass: reasons.length === 0, reason: reasons.join('; ') || 'ok' });
}

const table = ['| agent | repo | result | reason |', '| --- | --- | --- | --- |', ...rows.map((r) => `| ${r.agent} | ${r.repo} | ${r.pass ? 'pass' : 'fail'} | ${r.reason.replaceAll('|', '/')} |`)].join('\n');
write(path.join(draft, 'results.json'), `${JSON.stringify({ date, workspace, prompt: PROMPT, rows }, null, 2)}\n`);
write(path.join(draft, 'results.md'), `# Agents acceptance ${date}\n\nWorkspace: ${workspace}\n\n${table}\n`);
console.log(`\n${table}\n\nResults and raw answers: ${draft}`);
process.exit(rows.every((r) => r.pass) ? 0 : 1);
