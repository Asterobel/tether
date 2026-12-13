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
  assert.match(t.text(), /\u2713 \u25b8 beta\/\s+shared/);
  t.input.write('/'); t.input.write('g'); t.input.write('a'); t.input.write('m'); await tick();
  t.input.write('\r'); await tick(); // Enter locks the filter
  assert.match(t.text(), /⌕ gam/);
  t.input.write('j'); await tick();
  t.input.write('s');
  assert.strictEqual(await p, path.join(root, 'gamma'));
});

test('picker: shows files with metadata, hidden toggle (.), sort cycle (o/O), drive shortcut (d), and mouse wheel/click (right-click ignored)', async () => {
  const root = tree();
  fs.writeFileSync(path.join(root, 'README.md'), '# hello world\n');
  fs.writeFileSync(path.join(root, 'Cargo.toml'), '[package]\nname = "demo"\n');
  const t = fake();
  t.output.columns = 120;
  t.output.rows = 24;
  t.output.tetherFullscreen = true;
  const p = picker.chooseFolder({ startDir: root, input: t.input, output: t.output, color: false, listDrives: () => ['C:\\', 'D:\\'] });
  await tick();
  const initial = t.text();
  assert.match(initial, /README\.md/);
  assert.match(initial, /text\/markdown/);
  assert.match(initial, /Cargo\.toml/);
  assert.match(initial, /text\/x-toml/);
  assert.match(initial, /Selection/);
  assert.match(initial, /sort: dirs\u2191 \u00b7 name\u2191/);
  assert.doesNotMatch(initial, /\.hidden/);

  // Toggle hidden files on with `.`
  t.input.write('.'); await tick();
  assert.match(t.text(), /\.hidden\//);
  assert.match(t.text(), /hidden/);

  // Cycle sort (`o`) and reverse (`O`)
  t.input.write('o'); await tick();
  assert.match(t.text(), /sort: dirs\u2191 \u00b7 size\u2191/);
  t.input.write('O'); await tick();
  assert.match(t.text(), /sort: dirs\u2191 \u00b7 size\u2193/);

  // Right-click must NEVER select or close the picker
  t.input.write('\x1b[<2;10;8M'); await tick();
  let settled = false;
  p.then(() => { settled = true; });
  await tick();
  assert.strictEqual(settled, false, 'right-click never selects a folder');

  // Switch to drives view with `d`, then back with `d`
  t.input.write('d'); await tick();
  assert.match(t.text(), /Drives \(2\)/);
  assert.match(t.text(), /C:\\/);
  assert.match(t.text(), /D:\\/);
  t.input.write('d'); await tick();
  assert.match(t.text(), /README\.md/);

  // Wheel down moves cursor; `G` jumps to bottom; `g` jumps to top
  t.input.write('\x1b[<65;10;8M'); await tick();
  t.input.write('G'); await tick();
  t.input.write('g'); await tick();
  t.input.write('q');
  assert.strictEqual(await p, null);
});

test('picker helpers: formatSize, platform-accurate formatAccess, classifyEntry, sortEntries', () => {
  assert.strictEqual(picker.formatSize(0), '0 B');
  assert.strictEqual(picker.formatSize(127), '127 B');
  assert.strictEqual(picker.formatSize(1618), '1.58 KB');
  // POSIX shows real 9-char permission bits; Windows shows DOS writable/read-only (never synthetic POSIX triads)
  assert.strictEqual(picker.formatAccess(0o755, 'linux'), 'rwxr-xr-x');
  assert.strictEqual(picker.formatAccess(0o644, 'linux'), 'rw-r--r--');
  assert.strictEqual(picker.accessColumnLabel('linux'), 'perms');
  assert.strictEqual(picker.formatAccess(0o666, 'win32'), 'writable');
  assert.strictEqual(picker.formatAccess(0o444, 'win32'), 'read-only');
  assert.strictEqual(picker.accessColumnLabel('win32'), 'attr');
  assert.strictEqual(picker.classifyEntry({ name: 'src', isDir: true }).mime, 'inode/directory');
  assert.strictEqual(picker.classifyEntry({ name: 'README.md', isDir: false }).mime, 'text/markdown');
  assert.strictEqual(picker.classifyEntry({ name: 'Cargo.toml', isDir: false }).mime, 'text/x-toml');
  assert.strictEqual(picker.classifyEntry({ name: 'index.js', isDir: false }).mime, 'text/javascript');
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
