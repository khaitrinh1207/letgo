#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(scriptDir, '..');
const results = [];

const pass = (check, detail) => results.push({ state: 'verified', check, detail });
const failed = (check, detail) => results.push({ state: 'failed', check, detail });
const configured = (check, reason) => results.push({ state: 'configured', check, detail: reason });

function shippedFiles(root = skillRoot, acc = []) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.git')) continue;
    const full = path.join(root, entry.name);
    if (statSync(full, { throwIfNoEntry: false })?.isDirectory()) shippedFiles(full, acc);
    else acc.push(full);
  }
  return acc;
}

const files = shippedFiles();
const relative = (file) => path.relative(skillRoot, file);
const textOf = (file) => readFileSync(file, 'utf8');

function checkSkillFrontmatter() {
  const skillFile = path.join(skillRoot, 'SKILL.md');
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(textOf(skillFile));
  if (!match) return failed('skill frontmatter', 'SKILL.md has no frontmatter block');
  const keys = match[1].split('\n').map((line) => line.match(/^([A-Za-z-]+):/)?.[1]).filter(Boolean);
  const unexpected = keys.filter((key) => !['name', 'description'].includes(key));
  if (unexpected.length) return failed('skill frontmatter', `declares fields beyond the portable subset: ${unexpected.join(', ')}`);
  if (!keys.includes('name') || !keys.includes('description')) return failed('skill frontmatter', 'name and description are both required');
  return pass('skill frontmatter', 'exactly name and description');
}

// A hub the frame declares mandatory but ships no template for is a rule nobody can follow on the
// first try, and doctor cannot catch it because the manifest never names the file.
function checkRequiredDocumentTemplates() {
  const instruction = path.join(skillRoot, 'templates', 'plans', '_INSTRUCTION.md');
  if (!existsSync(instruction)) return failed('required document templates', 'templates/plans/_INSTRUCTION.md is missing');
  const declared = [...textOf(instruction).matchAll(/`([a-z][a-z0-9-]*\.(?:md|yml))`/g)]
    .map((match) => match[1])
    .filter((name) => !name.startsWith('_'));
  const mandatory = [...new Set(declared)].filter((name) => ['index.md', 'current-context.md', 'requirement.md', 'prod-checklist.md', 'feature.yml'].includes(name));
  const missing = mandatory.filter((name) => !existsSync(path.join(skillRoot, 'templates', 'plans', name)));
  if (missing.length) return failed('required document templates', `_INSTRUCTION.md requires ${missing.join(', ')} but templates/plans ships none`);
  return pass('required document templates', `${mandatory.length} mandatory document(s) have a template`);
}

function checkNoPersonalPaths() {
  const offenders = files
    .filter((file) => /\.(md|mjs|json|yml|tmpl)$/.test(file))
    .filter((file) => /(?:\/Users\/|\/home\/[a-z]|C:\\Users\\)/.test(textOf(file)))
    .map(relative);
  if (offenders.length) return failed('no personal paths', `absolute machine paths in ${offenders.join(', ')} — use the <skill> or <hub> placeholder`);
  return pass('no personal paths', 'nothing hard-codes a machine-specific location');
}

function checkConfigKeysAreRead() {
  const template = path.join(skillRoot, 'templates', '_config', 'project.json');
  if (!existsSync(template)) return failed('config keys are read', 'templates/_config/project.json is missing');
  const scripts = files.filter((file) => file.endsWith('.mjs')).map(textOf).join('\n');
  // Read as text, not JSON: the template still carries {{PLACEHOLDER}} markers and does not parse.
  const declared = [...textOf(template).matchAll(/^ {2}"([A-Za-z][\w-]*)":/gm)].map((match) => match[1]);
  const unread = declared.filter((key) => !new RegExp(`\\b${key}\\b`).test(scripts));
  if (unread.length) return failed('config keys are read', `declared but never read by any script: ${unread.join(', ')}`);
  return pass('config keys are read', `${declared.length} key(s) have a reader`);
}

function checkDocumentedToolsExist() {
  const documentation = ['SKILL.md', 'README.md', 'TESTING.md']
    .map((name) => path.join(skillRoot, name))
    .filter(existsSync)
    .map(textOf)
    .join('\n');
  // A glob such as `tests/*.test.mjs` names a pattern, not a shipped file; `tests/acceptance/` holds
  // test programs, not tools.
  const named = [...new Set([...documentation.matchAll(/(?<![\w*.]|tests\/acceptance\/)([a-z][\w-]*\.mjs)/g)].map((match) => match[1]))];
  const missing = named.filter((name) => !existsSync(path.join(scriptDir, name)));
  if (missing.length) return failed('documented tools exist', `named in documentation but not shipped: ${missing.join(', ')}`);
  return pass('documented tools exist', `${named.length} tool(s) named in prose are shipped`);
}

function checkShippedToolsAreDocumented() {
  const documentation = ['SKILL.md', 'README.md']
    .map((name) => path.join(skillRoot, name))
    .filter(existsSync)
    .map(textOf)
    .join('\n');
  const shipped = readdirSync(scriptDir).filter((name) => name.endsWith('.mjs'));
  const undocumented = shipped.filter((name) => !documentation.includes(name));
  if (undocumented.length) return failed('shipped tools are documented', `shipped but never named in SKILL.md or README.md: ${undocumented.join(', ')}`);
  return pass('shipped tools are documented', `${shipped.length} tool(s) are reachable from the prose`);
}

checkSkillFrontmatter();
checkRequiredDocumentTemplates();
checkNoPersonalPaths();
checkConfigKeysAreRead();
checkDocumentedToolsExist();
checkShippedToolsAreDocumented();
configured('hub tool drift', 'only checkable against a real hub; run hub.mjs doctor there');
configured('fresh-context skill behaviour', 'needs RED/GREEN scenarios under writing-skills; no automated verifier exists');

const width = Math.max(...results.map((result) => result.check.length));
for (const result of results) {
  console.log(`${result.state.toUpperCase().padEnd(11)} ${result.check.padEnd(width)}  ${result.detail}`);
}
const failures = results.filter((result) => result.state === 'failed').length;
console.log(`\n${results.filter((r) => r.state === 'verified').length} verified, ${failures} failed, ${results.filter((r) => r.state === 'configured').length} configured but unverified`);
if (failures) process.exitCode = 1;
