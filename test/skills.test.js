'use strict';
require('./_env');
// Skills for Gemini: discovery, enabling, delivery and the path jail. Sources always point at a temp folder.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const skillsLib = require('../lib/skills');
const { createWorkspace, createRegistry } = require('../lib/workspace');
const { loadSettings } = require('../lib/config');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tether-skills-'));
function skill(root, dir, front, body = 'Do the thing.\n', files = {}) {
  const d = path.join(root, dir);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'SKILL.md'), `---\n${front}\n---\n${body}`);
  for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), t); }
  return d;
}
function setup(enabled = [], extra = {}) {
  const src = tmp();
  const proj = tmp();
  skill(src, 'alpha', 'name: alpha\ndescription: Alpha helps with a. ', 'ALPHA BODY\nsee ref/notes.md\n', { 'ref/notes.md': 'NOTES', '.env': 'SECRET=1' });
  skill(src, 'beta', 'name: "beta"\ndescription: >\n  Beta is a folded\n  description.', 'BETA BODY\n');
  skill(src, 'folder-name-only', 'description: no name field', 'X\n');
  const file = path.join(tmp(), 'config.json');
  fs.writeFileSync(file, JSON.stringify({ projects: { p: proj }, skills: enabled, skillSources: [src], ...extra }));
  const settings = loadSettings(['--config', file, '--tunnel', 'none']);
  const registry = createRegistry(settings);
  const ws = createWorkspace({ settings, approve: async () => true, log: () => {}, registry });
  return { src, proj, file, registry, ws };
}

test('frontmatter: quotes, folded descriptions, missing name falls back to the folder name', () => {
  const { src } = setup();
  const found = Object.fromEntries(skillsLib.discover([src]).map((s) => [s.name, s]));
  assert.deepStrictEqual(Object.keys(found).sort(), ['alpha', 'beta', 'folder-name-only']);
  assert.strictEqual(found.alpha.description, 'Alpha helps with a.');
  assert.strictEqual(found.beta.description, 'Beta is a folded description.');
});

test('discovery: ** sources find nested skills folders; the first source wins a repeated name; bad names are skipped', () => {
  const root = tmp();
  skill(path.join(root, 'plugins', 'one', 'v1', 'skills'), 'deep', 'name: deep\ndescription: d');
  skill(path.join(root, 'first'), 'dup', 'name: dup\ndescription: from first');
  skill(path.join(root, 'second'), 'dup', 'name: dup\ndescription: from second');
  skill(path.join(root, 'first'), 'evil', 'name: ../evil\ndescription: x');
  const found = skillsLib.discover([path.join(root, 'plugins', '**', 'skills'), path.join(root, 'first'), path.join(root, 'second')]);
  assert.deepStrictEqual(found.map((s) => s.name).sort(), ['deep', 'dup']);
  assert.strictEqual(found.find((s) => s.name === 'dup').description, 'from first');
});

test('tests never see the real skill folders (default sources are overridden)', () => {
  assert.ok(skillsLib.defaultSources().every((d) => d.startsWith(process.env.TETHER_HOME)));
  assert.deepStrictEqual(skillsLib.discover(), []);
});

test('default: nothing is enabled, so the instructions have no skills and load_skill refuses', async () => {
  const { ws } = setup([]);
  assert.doesNotMatch(ws.extraInstructions(), /skills/);
  const r = await ws.call('load_skill', { name: 'alpha' });
  assert.ok(r.isError);
  assert.match(r.text, /not enabled/);
  assert.doesNotMatch(r.text, /ALPHA BODY/);
});

// Gemini web does not deliver the initialize instructions (measured, docs/HANDOFF.md E0), so the list must be reachable through the tool.
test('load_skill with no name lists only the enabled skills, or says none are enabled', async () => {
  const on = await setup(['alpha']).ws.call('load_skill', {});
  assert.ok(!on.isError, on.text);
  assert.match(on.text, /- alpha: Alpha helps with a\./);
  assert.doesNotMatch(on.text, /beta/);
  const off = await setup([]).ws.call('load_skill', {});
  assert.ok(!off.isError, off.text);
  assert.match(off.text, /No skills are enabled/);
  const t = setup([]).ws.list().find((x) => x.name === 'load_skill');
  assert.ok(!(t.inputSchema.required || []).includes('name'), 'name must be optional so the list call validates');
  assert.match(t.description, /without "name"/i, 'the description must tell Gemini how to list skills');
});

test('only enabled skills are listed and loadable; the text is labelled', async () => {
  const { ws } = setup(['alpha']);
  const extra = ws.extraInstructions();
  assert.match(extra, /- alpha: Alpha helps with a\./);
  assert.doesNotMatch(extra, /beta/);
  const ok = await ws.call('load_skill', { name: 'alpha' });
  assert.ok(!ok.isError, ok.text);
  assert.match(ok.text, /^Skill text the owner enabled: "alpha"/);
  assert.match(ok.text, /ALPHA BODY/);
  assert.doesNotMatch(ok.text, /description: Alpha/, 'frontmatter is not repeated');
  assert.match(ok.text, /ref\/notes\.md/);
  assert.doesNotMatch(ok.text, /\.env/, 'denied files are not even listed');
  const no = await ws.call('load_skill', { name: 'beta' });
  assert.ok(no.isError);
  assert.match(no.text, /not enabled/);
  assert.doesNotMatch(no.text, /BETA BODY/);
  assert.ok((await ws.call('load_skill', { name: 'ALPHA' })).text.includes('ALPHA BODY'), 'names match case-insensitively');
});

test('load_skill needs no project and is listed without a project argument', () => {
  const { ws } = setup(['alpha']);
  const t = ws.list().find((x) => x.name === 'load_skill');
  assert.ok(t);
  assert.ok(!('project' in t.inputSchema.properties));
  assert.ok(!(t.inputSchema.required || []).includes('project'));
});

test('a skill file inside the folder loads', async () => {
  const { ws } = setup(['alpha']);
  const r = await ws.call('load_skill', { name: 'alpha', file: 'ref/notes.md' });
  assert.ok(!r.isError, r.text);
  assert.match(r.text, /NOTES/);
  assert.match(r.text, /Skill text the owner enabled: "alpha", file ref\/notes\.md/);
});

test('jail: .., absolute paths, denied files and a name used as a path are all refused', async () => {
  const { ws, src } = setup(['alpha']);
  fs.writeFileSync(path.join(src, 'outside.txt'), 'OUTSIDE');
  const outsideAbs = path.join(src, 'outside.txt');
  for (const file of ['../outside.txt', '../beta/SKILL.md', 'ref/../../outside.txt', outsideAbs, path.resolve('/'), '.env']) {
    const r = await ws.call('load_skill', { name: 'alpha', file });
    assert.ok(r.isError, `${file} must be refused`);
    assert.doesNotMatch(r.text, /OUTSIDE|BETA BODY|SECRET/);
  }
  const bad = await ws.call('load_skill', { name: '../beta' });
  assert.ok(bad.isError);
  assert.doesNotMatch(bad.text, /BETA BODY/);
});

test('jail: a link inside the skill folder that leads out is refused (directory link)', async (t) => {
  const { ws, src } = setup(['alpha']);
  const secret = tmp();
  fs.writeFileSync(path.join(secret, 'key.txt'), 'LINKED SECRET');
  try { fs.symlinkSync(secret, path.join(src, 'alpha', 'out'), 'junction'); } catch { t.skip('cannot create links here'); return; }
  const r = await ws.call('load_skill', { name: 'alpha', file: 'out/key.txt' });
  assert.ok(r.isError);
  assert.doesNotMatch(r.text, /LINKED SECRET/);
});

test('jail: a file symlink leading out is refused', async (t) => {
  const { ws, src } = setup(['alpha']);
  const secret = path.join(tmp(), 'key.txt');
  fs.writeFileSync(secret, 'LINKED SECRET');
  try { fs.symlinkSync(secret, path.join(src, 'alpha', 'link.txt'), 'file'); } catch { t.skip('file symlinks need Developer Mode on Windows'); return; }
  const r = await ws.call('load_skill', { name: 'alpha', file: 'link.txt' });
  assert.ok(r.isError);
  assert.doesNotMatch(r.text, /LINKED SECRET/);
  // and the SKILL.md itself may not be a link out of the folder
  fs.rmSync(path.join(src, 'alpha', 'SKILL.md'));
  fs.symlinkSync(secret, path.join(src, 'alpha', 'SKILL.md'), 'file');
  assert.doesNotMatch((await ws.call('load_skill', { name: 'alpha' })).text, /LINKED SECRET/);
});

test('enabling takes effect without a restart, and disabling removes access', async () => {
  const { ws, file, registry } = setup([]);
  assert.ok((await ws.call('load_skill', { name: 'beta' })).isError);
  skillsLib.setEnabled(file, 'BETA', true, [path.dirname(path.dirname(file)) && JSON.parse(fs.readFileSync(file, 'utf8')).skillSources[0]]);
  registry.refresh();
  assert.match((await ws.call('load_skill', { name: 'beta' })).text, /BETA BODY/);
  assert.match(ws.extraInstructions(), /- beta: Beta is a folded description\./);
  skillsLib.setEnabled(file, 'beta', false, []);
  registry.refresh();
  assert.ok((await ws.call('load_skill', { name: 'beta' })).isError);
});

test('setEnabled refuses a skill that does not exist and keeps the list unique', () => {
  const { file, src } = setup([]);
  assert.throws(() => skillsLib.setEnabled(file, 'ghost', true, [src]), /No skill named "ghost"/);
  skillsLib.setEnabled(file, 'alpha', true, [src]);
  const again = skillsLib.setEnabled(file, 'alpha', true, [src]);
  assert.strictEqual(again.changed, false);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).skills, ['alpha']);
});

test('setAllEnabled enables and disables every discovered skill in one call', () => {
  const { file, src } = setup([]);
  const on = skillsLib.setAllEnabled(file, true, [src]);
  assert.strictEqual(on.changed, true);
  assert.strictEqual(on.count, 3);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).skills.sort(), ['alpha', 'beta', 'folder-name-only']);
  const again = skillsLib.setAllEnabled(file, true, [src]);
  assert.strictEqual(again.changed, false);
  const off = skillsLib.setAllEnabled(file, false, [src]);
  assert.strictEqual(off.changed, true);
  assert.strictEqual(off.count, 0);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).skills, []);
});

test('the instructions block is capped even with many long skills', () => {
  const src = tmp();
  for (let i = 0; i < 300; i++) skill(src, `skill-number-${i}`, `name: skill-number-${i}\ndescription: ${'long description '.repeat(20)}`);
  const names = Array.from({ length: 300 }, (_, i) => `skill-number-${i}`);
  const sk = skillsLib.createSkills(() => ({ skills: names, skillSources: [src] }));
  const block = sk.instructionsBlock();
  assert.ok(block.length <= 3200, `block is ${block.length} chars`);
  assert.match(block, /more enabled/);
});

test('a skill over the size limit is not loaded', async () => {
  const src = tmp();
  skill(src, 'big', 'name: big\ndescription: d', 'x'.repeat(300 * 1024));
  const sk = skillsLib.createSkills(() => ({ skills: ['big'], skillSources: [src] }));
  assert.deepStrictEqual(skillsLib.discover([src]), [], 'oversized SKILL.md is not even discovered');
  assert.throws(() => sk.load({ name: 'big' }), /not found|not enabled/);
});

test('master switch off: no instructions, no load_skill in the tool list, a call is refused, the selection is kept; on restores', async () => {
  const { ws, file, registry } = setup(['alpha']);
  assert.ok(ws.skills.isOn());
  assert.match(ws.extraInstructions(), /alpha/);
  assert.ok(ws.list().some((t) => t.name === 'load_skill'), 'listed while on');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  const write = (c) => { fs.writeFileSync(file, JSON.stringify(c)); registry.refresh(); }; // the file watcher does this in a running tether
  write({ ...cfg, skillsOn: false });
  assert.ok(!ws.skills.isOn());
  assert.strictEqual(ws.extraInstructions().includes('skill'), false, 'nothing about skills is sent');
  assert.ok(!ws.list().some((t) => t.name === 'load_skill'), 'schema is not paid for while off');
  for (const args of [{}, { name: 'alpha' }, { name: 'alpha', file: 'ref/notes.md' }]) {
    const r = await ws.call('load_skill', args);
    assert.ok(r.isError, 'refused, not unknown');
    assert.notStrictEqual(r.unknown, true);
    assert.strictEqual(r.text, 'Skills are switched off by the owner right now. Continue without them.');
  }
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).skills, ['alpha'], 'selection untouched');
  write({ ...cfg, skillsOn: true });
  assert.match(ws.extraInstructions(), /alpha/);
  assert.ok(ws.list().some((t) => t.name === 'load_skill'));
  assert.match((await ws.call('load_skill', { name: 'alpha' })).text, /ALPHA BODY/);
});
