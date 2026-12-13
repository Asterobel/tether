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
const { VScreen } = require('./helpers/vscreen');

const tick = () => new Promise((r) => setTimeout(r, 20));
function fake(cols = 60, rows = 30, fullscreen = false) {
  const input = new PassThrough();
  const output = new PassThrough();
  const vs = new VScreen({ rows, columns: cols });
  let text = '';
  output.on('data', (d) => {
    const s = d.toString();
    text += s;
    vs.write(s);
  });
  output.columns = cols; output.rows = rows;
  output.tetherFullscreen = fullscreen;
  return { input, output, vs, text: () => (fullscreen ? vs.visible().join('\n') : plain(text)) };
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

test('browser: provisional selection survives Back, search paste cannot submit, Continue takes two Tabs', async () => {
  const root = tree(), draft = {};
  const t = fake(90, 18, true);
  const open = () => picker.chooseFolders({ ...t, draft, startDir: root, setup: true, color: false });
  const press = async (s) => { t.input.write(s); await tick(); };
  let p = open();
  await press('j'); await press('\r'); await press('j'); await press(' ');
  const chosen = ['alpha', 'beta'].map(n => path.join(root, n));
  assert.deepStrictEqual(draft.selected, chosen);
  await press('\x1b[200~q\t\t\r\x1b[201~');
  await press('/'); await press('\x1b[200~q\r\x1b[201~');
  assert.match(t.text(), /Search[\s\S]*q/);
  await press('\x1b'); await new Promise(r => setTimeout(r, 80));
  await press('\t'); assert.match(t.text(), /Enter Remove/);
  await press('\t'); assert.match(t.text(), /Enter Continue/);
  await press('\r'); assert.deepStrictEqual(await p, chosen);
  p = open();
  assert.match(t.text(), /Selection \(2\)/);
  await press('\t'); await press('\r');
  assert.deepStrictEqual(draft.selected, chosen.slice(1));
  assert.ok(fs.existsSync(chosen[0]));
  await press('q'); assert.strictEqual(await p, null);
});

test('browser: remembers locations across drives, blocks whole mounts and rechecks Continue', async () => {
  const a = tree(), b = tree(), draft = {};
  const t = fake(100, 18, true);
  const press = async (...keys) => { for (const s of keys) { t.input.write(s); await tick(); } };
  const p = picker.chooseFolders({ ...t, draft, startDir: a, listDrives: () => [a, b], color: false });
  await press('\r');
  assert.deepStrictEqual(draft.selected, []);
  await press('j', '\x1b[C', '\r', '\t', '\t', '\t');
  assert.match(t.text(), /Tab Browser/);
  await press('\x1b[C', '\r', 'j', '\r');
  assert.deepStrictEqual(draft.selected, [path.join(a, 'alpha'), path.join(b, 'alpha')]);
  await press('\t', '\t', '\t', '\x1b[D', '\r');
  assert.match(t.text(), /alpha \(0\)/);
  fs.rmdirSync(path.join(b, 'alpha'));
  await press('\t', '\t', '\r');
  assert.match(t.text(), /not found/);
  await press('q');
  assert.strictEqual(await p, null);
});

test('browser: mouse clicks only toggle the indicator, double-click opens, right-click cannot continue', async () => {
  const root = tree(), draft = {};
  const t = fake(100, 18, true);
  const click = async (col, row, button = 0) => {
    t.input.write('\x1b[<' + button + ';' + col + ';' + row + 'M');
    await tick();
  };
  const p = picker.chooseFolders({ ...t, draft, startDir: root, color: false });
  await click(3, 7);
  assert.deepStrictEqual(draft.selected, [path.join(root, 'alpha')]);
  await click(12, 8); await click(12, 8);
  assert.match(t.text(), /beta \(0\)/);
  await click(96, 14, 2); await click(3, 6);
  assert.strictEqual(draft.selected.length, 2);
  await click(96, 14);
  assert.deepStrictEqual(await p, draft.selected);
});

test('browser: responsive setup keeps cancellation visible in every focus region', async () => {
  const root = tree();
  for (const [cols, rows] of [[30, 7], [40, 10], [60, 24], [90, 8], [120, 18], [160, 40]]) {
    const t = fake(cols, rows, true);
    const draft = { selected: [path.join(root, 'alpha')] };
    const p = picker.chooseFolders({ ...t, draft, startDir: root, color: false, setup: true, canBack: true });
    for (let i = 0; i < 4; i++) {
      assert.match(t.text(), /Esc Back\s+Q Cancel Setup/);
      assert.deepStrictEqual(t.vs.tooWide, []);
      t.input.write('\t'); await tick();
    }
    t.input.write('\x1b');
    assert.strictEqual(await p, 'back');
  }
});

test('picker: j/k move, filter narrows, s selects the highlighted folder, shared badge shows', async () => {
  const root = tree();
  const t = fake();
  const p = picker.chooseFolder({ startDir: root, input: t.input, output: t.output, color: false, sharedPaths: [path.join(root, 'beta')] });
  await tick();
  assert.match(t.text(), /alpha/);
  assert.match(t.text(), /\u2713 \u251c\u2500 \u25b8 beta\/\s+Shared/);
  t.input.write('/'); t.input.write('g'); t.input.write('a'); t.input.write('m'); await tick();
  t.input.write('\r'); await tick(); // Enter locks the filter
  assert.match(t.text(), /Search[\s\S]*gam/);
  t.input.write('j'); await tick();
  t.input.write('s');
  assert.strictEqual(await p, path.join(root, 'gamma'));
});

test('picker: shows files with metadata, hidden toggle (.), sort cycle (o/O), drive shortcut (d), and mouse wheel/click (right-click ignored)', async () => {
  const root = tree();
  fs.writeFileSync(path.join(root, 'README.md'), '# hello world\n');
  fs.writeFileSync(path.join(root, 'Cargo.toml'), '[package]\nname = "demo"\n');
  const t = fake(120, 24, true);
  const p = picker.chooseFolders({ startDir: root, input: t.input, output: t.output, color: false, listDrives: () => ['C:\\', 'D:\\'] });
  await tick();
  const initial = t.text();
  assert.match(initial, /README\.md/);
  assert.match(initial, /README\.md\s+14 B/);
  assert.match(initial, /Cargo\.toml/);
  assert.match(initial, /Cargo\.toml\s+24 B/);
  assert.doesNotMatch(initial, /Perms|Attr|text\/|Type/);
  assert.match(initial, /Selection/);
  assert.match(initial, /Name \u2191/);
  assert.doesNotMatch(initial, /\.hidden/);

  // Toggle hidden files on with `.`
  t.input.write('.'); await tick();
  assert.match(t.text(), /\.hidden\//);
  assert.match(t.text(), /hidden/);

  // Cycle sort (`o`) and reverse (`O`)
  t.input.write('o'); await tick();
  assert.match(t.text(), /Size \u2191/);
  t.input.write('O'); await tick();
  assert.match(t.text(), /Size \u2193/);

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

test('picker helpers: formatSize, icon registry, sortEntries', () => {
  assert.strictEqual(picker.formatSize(0), '0 B');
  assert.strictEqual(picker.formatSize(127), '127 B');
  assert.strictEqual(picker.formatSize(1618), '1.58 KB');
  const { iconFor } = require('../lib/file-icons');
  const names = ['src.js', 'index.ts', 'main.py', 'main.rs', 'notes.md', 'README.md', 'config.toml', 'LICENSE', 'data.zip', 'index.json', 'package-lock.json'];
  assert.strictEqual(new Set(names.map(name => iconFor({ name }, 'nerd'))).size, names.length);
  for (const name of names) {
    assert.match(iconFor({ name }, 'ascii'), /^[\x20-\x7e]$/);
    assert.doesNotMatch(iconFor({ name }), /[\ue000-\uf8ff]/);
  }
  const entries = [{ name: 'abc', size: 5 }, { name: 'xyz', size: 1 }, { name: 'dir', isDir: true }];
  assert.deepStrictEqual(picker.sortEntries(entries, { by: 'size' }).map(e => e.name), ['dir', 'xyz', 'abc']);
  assert.deepStrictEqual(picker.sortEntries(entries, { by: 'size', desc: true }).map(e => e.name), ['dir', 'abc', 'xyz']);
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
