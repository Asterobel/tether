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

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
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

test('filterEntries: case-insensitive substring, selectable root directory row always stays', () => {
  const e = [{ current: true, name: '/tmp/root' }, { name: 'Alpha' }, { name: 'beta' }, { name: 'alphabet' }];
  assert.deepStrictEqual(picker.filterEntries(e, 'ALP').map((x) => x.name), ['/tmp/root', 'Alpha', 'alphabet']);
  assert.strictEqual(picker.filterEntries(e, ''), e);
  assert.deepStrictEqual(picker.filterEntries(e, 'zzz').map((x) => x.name), ['/tmp/root']);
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

test('universal browser: File Browser (n), Path/Size headings, actual selectable root, rounded tree branches, Apply vs Continue, and prioritized Tab->Enter focus', async () => {
  const root = tree();
  const tSettings = fake(100, 20, true);
  const draftSettings = {};
  const press = async (t, ...keys) => { for (const s of keys) { t.input.write(s); await tick(); } };

  // 1. Settings context: Apply action, File Browser (4) excludes selectable root, Path/Size headings, no ./ or Current Folder
  const pSettings = picker.chooseFolders({ ...tSettings, draft: draftSettings, startDir: root, setup: false, color: false, iconStyle: 'standard' });
  await tick();
  const sText = tSettings.text();
  assert.match(sText, /File Browser \(4\)/);
  assert.match(sText, /Path\s+Size/);
  assert.doesNotMatch(sText, /Current Folder|^\s*\.\/\s*$/m);
  assert.ok(sText.includes(path.basename(root)), 'Displays actual browsed directory as selectable root');
  assert.match(sText, /\u251c\u2500/); // ├─
  assert.match(sText, /\u2570\u2500/); // ╰─
  assert.match(sText, /Apply/);
  assert.doesNotMatch(sText, /Continue \u2192/);

  // With 0 selections, Tab skips disabled Apply and goes straight to toolbar
  await press(tSettings, '\t');
  assert.match(tSettings.text(), /Tab Browser/);
  await press(tSettings, '\t');

  // Selecting root (row 0) selects actual browsed dir, never navigates into it on Right arrow
  await press(tSettings, '\x1b[C');
  assert.match(tSettings.text(), /File Browser \(4\)/, 'Right arrow on selectable root stays in same dir');
  await press(tSettings, '\r'); // select root
  assert.deepStrictEqual(draftSettings.selected, [root]);

  // Also select alpha and beta -> Tab immediately focuses Apply (NOT Selection), Enter confirms immediately!
  await press(tSettings, 'j', '\r', 'j', '\r');
  assert.strictEqual(draftSettings.selected.length, 3);
  await press(tSettings, '\t');
  assert.match(tSettings.text(), /Enter Apply/);
  // Next Tab moves to Selection, next to Toolbar, next back to Browser
  await press(tSettings, '\t');
  assert.match(tSettings.text(), /Enter Remove/);
  await press(tSettings, '\t');
  assert.match(tSettings.text(), /Tab Browser/);
  await press(tSettings, '\t'); // back to browser
  // Prioritized Tab -> Enter confirms immediately regardless of selection size
  await press(tSettings, '\t', '\r');
  assert.deepStrictEqual(await pSettings, [root, path.join(root, 'alpha'), path.join(root, 'beta')]);

  // 2. Setup context: identical browser hierarchy with Continue -> label and prioritized Tab -> Enter
  const tSetup = fake(100, 20, true);
  const draftSetup = {};
  const pSetup = picker.chooseFolders({ ...tSetup, draft: draftSetup, startDir: root, setup: true, color: false, iconStyle: 'standard' });
  await tick();
  assert.match(tSetup.text(), /File Browser \(4\)/);
  assert.match(tSetup.text(), /Path\s+Size/);
  assert.match(tSetup.text(), /Continue \u2192/);
  // Select many folders (overflowing selection) -> single Tab -> Enter still immediately confirms
  await press(tSetup, 'j', '\r', 'j', '\r', 'j', '\r', '\t');
  assert.match(tSetup.text(), /Enter Continue/);
  await press(tSetup, '\r');
  assert.deepStrictEqual(await pSetup, ['alpha', 'beta', 'gamma'].map((n) => path.join(root, n)));
});

test('universal browser: Unsaved Selection confirmation on Esc preserves provisional state on Keep Editing and abandons only provisional changes on Discard', async () => {
  const root = tree();
  const initial = [path.join(root, 'alpha')];
  const draft = { selected: initial.slice() };
  const t = fake(100, 20, true);
  const press = async (...keys) => { for (const s of keys) { t.input.write(s); await tick(); } };

  // Case 1: Esc with NO provisional changes exits immediately without prompting
  const p0 = picker.chooseFolders({ ...t, draft, startDir: root, color: false, iconStyle: 'standard' });
  await tick();
  t.input.write('\x1b');
  await tick(70);
  assert.strictEqual(await p0, null);
  assert.deepStrictEqual(draft.selected, initial);

  // Case 2: Make provisional change -> Esc opens Unsaved Selection (Keep Editing default)
  const t2 = fake(100, 20, true);
  const draft2 = { selected: initial.slice() };
  const p1 = picker.chooseFolders({ ...t2, draft: draft2, startDir: root, color: false, iconStyle: 'standard' });
  await tick();
  t2.input.write('j'); await tick();
  t2.input.write('j'); await tick(); // beta
  t2.input.write('\r'); await tick(); // provisionally add beta
  assert.strictEqual(draft2.selected.length, 2);

  t2.input.write('\x1b');
  await tick(70);
  assert.match(t2.text(), /Unsaved Selection/);
  assert.match(t2.text(), /Keep Editing/);
  assert.match(t2.text(), /Discard Changes/);

  // Enter selects Keep Editing (safe default) -> restores browser with exact selection
  t2.input.write('\r');
  await tick(50);
  assert.match(t2.text(), /Selection \(2\)/);
  assert.strictEqual(draft2.selected.length, 2);

  // Esc again -> Down to Discard Changes -> Enter abandons ONLY provisional changes (restores initial)
  t2.input.write('\x1b');
  await tick(70);
  t2.input.write('\x1b[B'); await tick();
  t2.input.write('\r');
  await tick(50);
  assert.strictEqual(await p1, null);
  assert.deepStrictEqual(draft2.selected, initial, 'Discard restores prior authorized/initial selection');
});

test('browser: remembers locations across drives, blocks whole mounts and rechecks confirmation', async () => {
  const a = tree(), b = tree(), draft = {};
  const t = fake(100, 18, true);
  const press = async (...keys) => { for (const s of keys) { t.input.write(s); await tick(); } };
  const p = picker.chooseFolders({ ...t, draft, startDir: a, listDrives: () => [a, b], color: false, iconStyle: 'standard' });
  await tick();
  await press('\r'); // whole mount blocked
  assert.deepStrictEqual(draft.selected, []);
  await press('j', '\x1b[C', '\r', '\t', '\t', '\t'); // select alpha, then Tab -> Continue -> Selection -> Toolbar
  assert.match(t.text(), /Tab Browser/);
  await press('\x1b[C', '\r', 'j', '\r'); // switch to drive b, select b/alpha
  assert.deepStrictEqual(draft.selected, [path.join(a, 'alpha'), path.join(b, 'alpha')]);
  await press('\t', '\t', '\t', '\x1b[D', '\r'); // back to drive a (remembers alpha)
  assert.match(t.text(), /File Browser \(0\)/);
  fs.rmdirSync(path.join(b, 'alpha'));
  await press('\t', '\r'); // Tab focuses Apply/Continue directly -> recheck catches removed folder
  assert.match(t.text(), /not found/);
  await press('q');
  assert.strictEqual(await p, null);
});

test('browser: geometry-aware mouse clicks toggle selection, double-click opens, empty selection space ignored, right-click never confirms', async () => {
  const root = tree(), draft = {};
  const t = fake(100, 18, true);
  const click = async (col, row, button = 0) => {
    t.input.write('\x1b[<' + button + ';' + col + ';' + row + 'M');
    await tick();
  };
  const p = picker.chooseFolders({ ...t, draft, startDir: root, color: false, iconStyle: 'standard' });
  await tick();
  // Click leading icon/tree region of alpha (row 7) -> toggles selection
  await click(5, 7);
  assert.deepStrictEqual(draft.selected, [path.join(root, 'alpha')]);
  // Double-click beta text (row 8) -> navigates into beta
  await click(15, 8); await click(15, 8);
  assert.match(t.text(), /File Browser \(0\)/);
  assert.ok(t.text().includes('beta'));
  // Right-click on Apply (bottom-right of Selection) must NEVER confirm
  await click(95, 14, 2);
  // Click root row (row 6) leading icon to select beta
  await click(3, 6);
  assert.strictEqual(draft.selected.length, 2);
  // Click empty space inside Selection below items (row 12) -> no crash, does not confirm
  await click(75, 12);
  // Left-click enabled Apply (bottom-right of Selection, row 14) -> confirms
  await click(95, 14);
  assert.deepStrictEqual(await p, draft.selected);
});

test('browser: responsive setup keeps cancellation visible in every focus region', async () => {
  const root = tree();
  for (const [cols, rows] of [[30, 7], [40, 10], [60, 24], [90, 8], [120, 18], [160, 40]]) {
    const t = fake(cols, rows, true);
    const draft = { selected: [path.join(root, 'alpha')] };
    const p = picker.chooseFolders({ ...t, draft, startDir: root, color: false, setup: true, canBack: true, iconStyle: 'standard' });
    await tick();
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
  const t = fake(80, 24, true);
  const p = picker.chooseFolder({ startDir: root, input: t.input, output: t.output, color: false, iconStyle: 'standard', sharedPaths: [path.join(root, 'beta')] });
  await tick();
  assert.match(t.text(), /alpha\//);
  assert.match(t.text(), /beta\/\s+\u2713 Shared/);
  t.input.write('/'); t.input.write('g'); t.input.write('a'); t.input.write('m'); await tick();
  t.input.write('\r'); await tick();
  assert.match(t.text(), /File Browser \(1\)/, 'Filtered count reflects visible entries excluding selectable root');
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
  const p = picker.chooseFolders({ startDir: root, input: t.input, output: t.output, color: false, iconStyle: 'standard', listDrives: () => ['C:\\', 'D:\\'] });
  await tick();
  const initial = t.text();
  assert.match(initial, /File Browser \(6\)/);
  assert.match(initial, /README\.md\s+14 B/);
  assert.match(initial, /Cargo\.toml\s+24 B/);
  assert.doesNotMatch(initial, /Perms|Attr|text\/|Type/);
  assert.match(initial, /Selection \(0\)/);
  assert.match(initial, /Name \u2191/);
  assert.doesNotMatch(initial, /\.hidden/);

  // Toggle hidden files on with `.`
  t.input.write('.'); await tick();
  assert.match(t.text(), /\.hidden\//);
  assert.match(t.text(), /Hidden On/);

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
  t.input.write('d'); await tick();
  assert.match(t.text(), /README\.md/);

  t.input.write('q');
  assert.strictEqual(await p, null);
});

test('picker helpers: formatSize, icon registry, sortEntries', () => {
  assert.strictEqual(picker.formatSize(0), '0 B');
  assert.strictEqual(picker.formatSize(127), '127 B');
  assert.strictEqual(picker.formatSize(1618), '1.58 KB');
  const { iconFor } = require('../lib/file-icons');
  const names = ['src.js', 'index.ts', 'main.py', 'main.rs', 'notes.md', 'README.md', 'config.toml', 'LICENSE', 'data.zip', 'index.json', 'package-lock.json'];
  assert.strictEqual(new Set(names.map((name) => iconFor({ name }, 'nerd'))).size, names.length);
  for (const name of names) {
    assert.match(iconFor({ name }, 'ascii'), /^[\x20-\x7e]$/);
    assert.doesNotMatch(iconFor({ name }, 'standard'), /[\ue000-\uf8ff]/);
  }
  const entries = [{ name: 'abc', size: 5 }, { name: 'xyz', size: 1 }, { name: 'dir', isDir: true }];
  assert.deepStrictEqual(picker.sortEntries(entries, { by: 'size' }).map((e) => e.name), ['dir', 'xyz', 'abc']);
  assert.deepStrictEqual(picker.sortEntries(entries, { by: 'size', desc: true }).map((e) => e.name), ['dir', 'abc', 'xyz']);
});

test('picker: the right arrow opens, left goes to the parent and re-highlights it', async () => {
  const root = tree();
  fs.mkdirSync(path.join(root, 'alpha', 'inner'));
  const t = fake(80, 24, true);
  const p = picker.chooseFolder({ startDir: root, input: t.input, output: t.output, color: false, iconStyle: 'standard' });
  await tick();
  t.input.write('j'); t.input.write('\x1b[C'); await tick();
  assert.match(t.text(), /inner\//);
  t.input.write('\x1b[D'); await tick();
  t.input.write('s');
  assert.strictEqual(await p, path.join(root, 'alpha'));
});

test('picker: a denied folder shows a one-line error, stays open, and nothing is returned', async () => {
  const t = fake(80, 24, true);
  const p = picker.chooseFolder({ startDir: os.homedir(), input: t.input, output: t.output, color: false, iconStyle: 'standard' });
  await tick();
  t.input.write('s'); await tick();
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
  const t = fake(80, 24, true);
  const p = picker.chooseFolder({ startDir: root, input: t.input, output: t.output, color: false, iconStyle: 'standard', listDrives: () => ['A:\\', 'Z:\\'] });
  await tick();
  t.input.write('\x1b[D'); await tick();
  assert.match(t.text(), /Drives \(2\)/);
  assert.match(t.text(), /A:\\/);
  assert.match(t.text(), /Z:\\/);
  t.input.write('q');
  assert.strictEqual(await p, null);
});

test('picker: a long list scrolls inside a fixed window', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-pick-'));
  for (let i = 0; i < 40; i++) fs.mkdirSync(path.join(root, `dir${String(i).padStart(2, '0')}`));
  const t = fake(80, 24, true);
  const p = picker.chooseFolder({ startDir: root, input: t.input, output: t.output, color: false, iconStyle: 'standard', pageSize: 10 });
  await tick();
  assert.match(t.text(), /\u2193 32 more/, 'nine rows and the more-line fill the ten-line window');
  assert.doesNotMatch(t.text(), /\u2191 \d+ more/);
  for (let i = 0; i < 15; i++) t.input.write('j');
  await tick();
  assert.match(t.text(), /\u2191 \d+ more[\s\S]*\u2193 \d+ more/);
  t.input.write('q');
  await p;
});
