'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const picker = require('../lib/picker');
const { plain } = require('../lib/ui');

const tick = () => new Promise((r) => setTimeout(r, 20));
function fake() {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (d) => { text += d; });
  output.columns = 60; output.rows = 30;
  return { input, output, text: () => plain(text) };
}

test('filterEntries: case-insensitive substring, the current-folder row always stays', () => {
  const e = [{ current: true, name: '.' }, { name: 'Alpha' }, { name: 'beta' }, { name: 'alphabet' }];
  assert.deepStrictEqual(picker.filterEntries(e, 'ALP').map((x) => x.name), ['.', 'Alpha', 'alphabet']);
  assert.strictEqual(picker.filterEntries(e, ''), e);
  assert.deepStrictEqual(picker.filterEntries(e, 'zzz').map((x) => x.name), ['.']);
});

test('slideViewport keeps the cursor inside a sliding window and clamps to the list', () => {
  assert.deepStrictEqual(picker.slideViewport({ cursor: 0, offset: 0, total: 30, rows: 10 }), { cursor: 0, offset: 0 });
  assert.deepStrictEqual(picker.slideViewport({ cursor: 10, offset: 0, total: 30, rows: 10 }), { cursor: 10, offset: 1 });
  assert.deepStrictEqual(picker.slideViewport({ cursor: 29, offset: 1, total: 30, rows: 10 }), { cursor: 29, offset: 20 });
  assert.deepStrictEqual(picker.slideViewport({ cursor: 3, offset: 20, total: 30, rows: 10 }), { cursor: 3, offset: 3 });
  assert.deepStrictEqual(picker.slideViewport({ cursor: 99, offset: 0, total: 5, rows: 10 }), { cursor: 4, offset: 0 });
  assert.deepStrictEqual(picker.slideViewport({ cursor: 0, offset: 0, total: 0, rows: 10 }), { cursor: 0, offset: 0 });
});

test('driveEntries lists the drives given by the injectable lister', () => {
  assert.deepStrictEqual(picker.driveEntries(() => ['A:\\', 'C:\\']).map((d) => d.fullPath), ['A:\\', 'C:\\']);
  assert.ok(picker.driveEntries(() => []).length === 0);
});

test('checkChoice uses the shared validator: home, drive root, tether settings and missing folders are refused', () => {
  assert.match(picker.checkChoice(os.homedir()), /home folder/);
  assert.match(picker.checkChoice(path.parse(os.homedir()).root), /whole drive/);
  assert.match(picker.checkChoice(process.env.TETHER_HOME), /own settings/);
  assert.match(picker.checkChoice(path.join(os.tmpdir(), 'tether-no-such-folder-xyz')), /not found/);
  const ok = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-pick-'));
  assert.strictEqual(picker.checkChoice(ok), '');
  assert.match(picker.checkChoice(ok, () => 'custom refusal'), /custom refusal/);
  assert.match(picker.checkChoice(ok, () => { throw new Error('boom'); }), /boom/, 'a throwing validator refuses');
});

function tree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-pick-'));
  for (const n of ['alpha', 'beta', 'gamma', '.hidden', 'node_modules']) fs.mkdirSync(path.join(root, n));
  fs.writeFileSync(path.join(root, 'file.txt'), 'x');
  return root;
}

test('listSubdirs hides dotfolders, node_modules and files, sorted', () => {
  assert.deepStrictEqual(picker.listSubdirs(tree()).dirs.map((d) => d.name), ['alpha', 'beta', 'gamma']);
});

test('picker: j/k move, filter narrows, s selects the highlighted folder, shared badge shows', async () => {
  const root = tree();
  const t = fake();
  const p = picker.chooseFolder({ startDir: root, input: t.input, output: t.output, color: false, sharedPaths: [path.join(root, 'beta')] });
  await tick();
  assert.match(t.text(), /alpha/);
  assert.match(t.text(), /\u2713 beta\s+shared/);
  t.input.write('/'); t.input.write('g'); t.input.write('a'); t.input.write('m'); await tick();
  t.input.write('\r'); await tick(); // Enter locks the filter
  assert.match(t.text(), /⌕ gam/);
  t.input.write('j'); await tick();
  t.input.write('s');
  assert.strictEqual(await p, path.join(root, 'gamma'));
});

test('picker: the right arrow opens, left goes to the parent and re-highlights it', async () => {
  const root = tree();
  fs.mkdirSync(path.join(root, 'alpha', 'inner'));
  const t = fake();
  const p = picker.chooseFolder({ startDir: root, input: t.input, output: t.output, color: false });
  await tick();
  t.input.write('j'); t.input.write('\x1b[C'); await tick(); // alpha, then open
  assert.match(t.text(), /inner/);
  t.input.write('\x1b[D'); await tick();
  t.input.write('s'); // current row is highlighted... go down to alpha again, which was re-highlighted
  assert.strictEqual(await p, path.join(root, 'alpha'));
});

test('picker: a denied folder shows a one-line error, stays open, and nothing is returned', async () => {
  const t = fake();
  const p = picker.chooseFolder({ startDir: os.homedir(), input: t.input, output: t.output, color: false });
  await tick();
  t.input.write('s'); await tick(); // the highlighted row is the current folder = home
  assert.match(t.text(), /refusing to share your whole home folder/);
  let settled = false;
  p.then(() => { settled = true; });
  await tick();
  assert.strictEqual(settled, false, 'still open after a refusal');
  t.input.write('q');
  assert.strictEqual(await p, null);
});

test('picker: left at a drive root lists the drives; Esc/q cancels with null', async () => {
  const root = path.parse(os.tmpdir()).root;
  const t = fake();
  const p = picker.chooseFolder({ startDir: root, input: t.input, output: t.output, color: false, listDrives: () => ['A:\\', 'Z:\\'] });
  await tick();
  t.input.write('\x1b[D'); await tick();
  assert.match(t.text(), /Drives/);
  assert.match(t.text(), /A:\\/);
  assert.match(t.text(), /Z:\\/);
  t.input.write('q');
  assert.strictEqual(await p, null);
});

test('picker: a long list scrolls inside a fixed window', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-pick-'));
  for (let i = 0; i < 40; i++) fs.mkdirSync(path.join(root, `dir${String(i).padStart(2, '0')}`));
  const t = fake();
  const p = picker.chooseFolder({ startDir: root, input: t.input, output: t.output, color: false, pageSize: 10 });
  await tick();
  assert.match(t.text(), /\u2193 32 more/, 'nine rows and the more-line fill the ten-line window');
  assert.doesNotMatch(t.text(), /\u2191 \d+ more/);
  for (let i = 0; i < 15; i++) t.input.write('j');
  await tick();
  assert.match(t.text(), /\u2191 \d+ more[\s\S]*\u2193 \d+ more/);
  t.input.write('q');
  await p;
});
