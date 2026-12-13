'use strict';
require('./_env');
// Command palette: ranked multi-token search, keyboard & mouse navigation, Esc clear-then-close, right-click ignored.
const test = require('node:test');
const assert = require('node:assert');
const { PassThrough } = require('node:stream');
const palette = require('../lib/palette');
const { plain } = require('../lib/ui');
const { VScreen } = require('./helpers/vscreen');

const tick = () => new Promise((r) => setTimeout(r, 20));
function fake(cols = 80, rows = 24, fullscreen = true) {
  const input = new PassThrough();
  const output = new PassThrough();
  const vs = new VScreen({ rows, columns: cols });
  let raw = '';
  output.on('data', (d) => {
    const s = d.toString();
    raw += s;
    vs.write(s);
  });
  output.columns = cols;
  output.rows = rows;
  output.tetherFullscreen = fullscreen;
  return { input, output, vs, text: () => vs.visible().join('\n'), rawText: () => plain(raw) };
}

const SAMPLE = [
  { id: 'add', label: 'Add folder', category: 'Projects', shortcut: 'h > a', description: 'Browse and share a project folder', keywords: ['project', 'file', 'browser'] },
  { id: 'switch', label: 'Switch project', category: 'Projects', shortcut: 'u', description: 'Set active writable project', keywords: ['use', 'active'] },
  { id: 'connect', label: 'Connect an app', category: 'Apps', shortcut: 'h > c', description: 'Show MCP URL and code', keywords: ['gemini', 'oauth'] },
  { id: 'updates', label: 'Check for updates', category: 'Updates', shortcut: '', description: 'Check for a newer Tether release', keywords: ['upgrade', 'release', 'version'] },
  { id: 'pause', label: 'Pause session', category: 'Supervisor', shortcut: 'p', description: 'Pause tool execution', keywords: ['stop'] },
  { id: 'quit', label: 'Quit tether', category: 'Session', shortcut: 'ctrl+c', description: 'Exit cleanly', keywords: ['exit'] },
];

test('filterCommands ranks exact/prefix matches above substring and subsequence matches, supports multi-token queries', () => {
  assert.strictEqual(palette.filterCommands(SAMPLE, '').length, SAMPLE.length);
  const upd = palette.filterCommands(SAMPLE, 'check release');
  assert.deepStrictEqual(upd.map((c) => c.id), ['updates']);
  const proj = palette.filterCommands(SAMPLE, 'folder');
  assert.deepStrictEqual(proj.map((c) => c.id), ['add']);
  // Subsequence match ("swp" -> "Switch project")
  const sub = palette.filterCommands(SAMPLE, 'swp');
  assert.ok(sub.some((c) => c.id === 'switch'));
  // Non-matching query returns empty
  assert.deepStrictEqual(palette.filterCommands(SAMPLE, 'zzzzzz'), []);
});

test('openPalette: live search narrows results, Esc clears query first and closes on second Esc', async () => {
  const t = fake();
  const p = palette.openPalette({ commands: SAMPLE, input: t.input, output: t.output, color: false });
  await tick();
  assert.match(t.text(), /Settings/);
  t.input.write('upd'); await tick();
  assert.match(t.text(), /\(1\/6\)/);
  assert.match(t.text(), /Check for updates/);
  t.input.write('\x1b'); await new Promise((r) => setTimeout(r, 70)); // first Esc clears query
  assert.match(t.text(), /Add folder/);
  t.input.write('\x1b'); await new Promise((r) => setTimeout(r, 70)); // second Esc closes
  assert.strictEqual(await p, null);
});

test('openPalette: typing + Enter runs the matched command; disabled commands are hidden', async () => {
  const t = fake();
  const cmds = [...SAMPLE, { id: 'hidden', label: 'Hidden cmd', disabled: true }];
  const p = palette.openPalette({ commands: cmds, input: t.input, output: t.output, color: false });
  await tick();
  assert.doesNotMatch(t.text(), /Hidden cmd/);
  t.input.write('add'); await tick();
  t.input.write('\r');
  const chosen = await p;
  assert.strictEqual(chosen && chosen.id, 'add');
});

test('openPalette: SGR mouse wheel navigates, right-click does nothing, double left-click runs', async () => {
  const t = fake(80, 24, true);
  const p = palette.openPalette({ commands: SAMPLE, input: t.input, output: t.output, color: false });
  await tick();
  // Wheel down moves from index 0 (add) to index 1 (switch)
  t.input.write('\x1b[<65;10;6M'); await tick();
  // Right-click on row 6 (index 0) must NOT run or close
  t.input.write('\x1b[<2;10;6M'); await tick();
  let settled = false;
  p.then(() => { settled = true; });
  await tick();
  assert.strictEqual(settled, false, 'right-click never triggers a command');
  // Enter runs currently selected item (switch)
  t.input.write('\r');
  const chosen = await p;
  assert.strictEqual(chosen && chosen.id, 'switch');
});

test('openPalette: bracketed paste populates the search box instead of firing stray actions', async () => {
  const t = fake();
  const p = palette.openPalette({ commands: SAMPLE, input: t.input, output: t.output, color: false });
  await tick();
  t.input.write('\x1b[200~upgrade\x1b[201~'); await tick();
  assert.match(t.text(), /\(1\/6\)/);
  t.input.write('\r');
  const chosen = await p;
  assert.strictEqual(chosen && chosen.id, 'updates');
});

test('openPalette: inline settings show live values, toggle in place with Enter/Right without closing, and update Details pane', async () => {
  let mode = 'ask';
  const t = fake(120, 20, true);
  const p = palette.openPalette({
    getCommands: () => [
      {
        id: 'setting-mode',
        kind: 'setting',
        label: 'Approval mode',
        category: 'Settings',
        value: mode,
        defaultValue: 'ask',
        scope: 'global',
        description: 'Switch between ask and auto.',
        onToggle: () => { mode = mode === 'ask' ? 'auto' : 'ask'; return `Approval mode set to ${mode}`; },
      },
      { id: 'quit', kind: 'action', label: 'Quit tether', category: 'Session', shortcut: 'ctrl+c' },
    ],
    input: t.input,
    output: t.output,
    color: false,
  });
  await tick();
  assert.match(t.text(), /Current\s+Ask/);
  assert.match(t.text(), /Details/);
  assert.match(t.text(), /Approval mode\s+│/);
  assert.match(t.text(), /Default\s+Ask/);
  assert.match(t.text(), /Scope\s+Global/);

  // Enter toggles in place without closing palette
  t.input.write('\r'); await tick();
  assert.strictEqual(mode, 'auto');
  assert.match(t.text(), /Current\s+Auto/);
  assert.match(t.text(), /Approval mode set to auto/);

  // Right arrow toggles again in place
  t.input.write('\x1b[C'); await tick();
  assert.strictEqual(mode, 'ask');

  // Esc closes cleanly
  t.input.write('\x1b'); await new Promise((r) => setTimeout(r, 70));
  assert.strictEqual(await p, null);
});
