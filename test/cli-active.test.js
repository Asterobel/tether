'use strict';
require('./_env');
// `tether use`, `tether skills`, and the wizard's active-project and skills steps.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { chooseActive, chooseSkills } = require('../lib/setup');

const BRIDGE = path.join(__dirname, '..', 'tether.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tether-cli2-'));
function cli(home, ...args) {
  const opts = typeof args[args.length - 1] === 'object' && args[args.length - 1] !== null ? args.pop() : {};
  try { return { code: 0, out: execFileSync(process.execPath, [BRIDGE, ...args], { env: { ...process.env, TETHER_HOME: home }, encoding: 'utf8', ...opts }) }; }
  catch (e) { return { code: e.status, out: `${e.stdout}${e.stderr}` }; }
}
const read = (home) => JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

test('tether use sets the active project and list marks it with its source', () => {
  const home = tmp();
  const one = tmp();
  const two = tmp();
  const outside = tmp();
  cli(home, 'add', one, '--name', 'one');
  cli(home, 'add', two, '--name', 'two');
  assert.match(plain(cli(home, 'list', { cwd: outside }).out), /No active project/);
  assert.match(cli(home, 'use', 'TWO').out, /Active project: two/);
  assert.strictEqual(read(home).active, 'two');
  const listRemembered = plain(cli(home, 'list', { cwd: outside }).out);
  assert.match(listRemembered, /two .*active \(remembered\)/);
  assert.doesNotMatch(listRemembered, /one .*active/);
  assert.match(listRemembered, /one .*read-only/);
  const listCwd = plain(cli(home, 'list', { cwd: one }).out);
  assert.match(listCwd, /one .*active \(this folder\)/);
  assert.match(listCwd, /two .*read-only/);
  const bad = cli(home, 'use', 'ghost');
  assert.notStrictEqual(bad.code, 0);
  assert.match(bad.out, /No shared project named "ghost"/);
  assert.strictEqual(read(home).active, 'two', 'a failed use changes nothing');
});

test('tether skills: list, enable, disable, and an unknown name is refused', () => {
  const home = tmp();
  const src = tmp();
  fs.mkdirSync(path.join(src, 'demo'));
  fs.writeFileSync(path.join(src, 'demo', 'SKILL.md'), '---\nname: demo\ndescription: A demo skill\n---\nbody\n');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ skillSources: [src] }));
  assert.match(plain(cli(home, 'skills', 'list').out), /demo\s+A demo skill/);
  assert.doesNotMatch(plain(cli(home, 'skills').out), /enabled\s+demo/);
  assert.match(cli(home, 'skills', 'enable', 'demo').out, /enabled/);
  assert.deepStrictEqual(read(home).skills, ['demo']);
  assert.match(plain(cli(home, 'skills', 'list').out), /enabled\s+demo/);
  const bad = cli(home, 'skills', 'enable', 'ghost');
  assert.notStrictEqual(bad.code, 0);
  assert.match(bad.out, /No skill named "ghost"/);
  assert.match(cli(home, 'skills', 'disable', 'demo').out, /disabled/);
  assert.deepStrictEqual(read(home).skills, []);
});

test('wizard: the active-project question defaults to the project holding the current folder', async () => {
  const a = tmp(); const b = tmp();
  const file = path.join(tmp(), 'config.json');
  fs.writeFileSync(file, JSON.stringify({ projects: { a, b } }));
  let seen;
  const io = { say: () => {}, choose: async (title, items, { initial }) => { seen = { items: items.map((i) => i.label), initial }; return initial; } };
  assert.strictEqual(await chooseActive({ configFile: file, io, cwd: path.join(b, 'src') }), 'b');
  assert.deepStrictEqual(seen.items, ['a', 'b']);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).active, 'b');
  // a single project is simply made active, without a question
  const solo = path.join(tmp(), 'config.json');
  fs.writeFileSync(solo, JSON.stringify({ projects: { only: a } }));
  assert.strictEqual(await chooseActive({ configFile: solo, io: { say: () => {} }, cwd: '' }), 'only');
});

test('wizard: skills are a multi-select that starts empty and stores only the picks; nothing found means no question', async () => {
  const src = tmp();
  for (const n of ['one', 'two']) { fs.mkdirSync(path.join(src, n)); fs.writeFileSync(path.join(src, n, 'SKILL.md'), `---\nname: ${n}\ndescription: d ${n}\n---\nx\n`); }
  const file = path.join(tmp(), 'config.json');
  fs.writeFileSync(file, JSON.stringify({ skillSources: [src] }));
  const picks = [2, 0]; // toggle "two" on, then Done
  const labels = [];
  const io = { say: () => {}, choose: async (t, items) => { labels.push(items.map((i) => i.label)); return picks.shift(); } };
  await chooseSkills({ configFile: file, io });
  assert.deepStrictEqual(labels[0], ['Done', '[ ] one', '[ ] two']);
  assert.deepStrictEqual(labels[1], ['Done', '[ ] one', '[x] two']);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).skills, ['two']);
  const none = path.join(tmp(), 'config.json');
  fs.writeFileSync(none, JSON.stringify({ skillSources: [tmp()] }));
  await chooseSkills({ configFile: none, io: { say: () => {}, choose: async () => { throw new Error('asked'); } } });
  assert.strictEqual(JSON.parse(fs.readFileSync(none, 'utf8')).skills, undefined);
});
