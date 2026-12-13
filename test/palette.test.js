'use strict';
require('./_env');
// Settings & Commands screen: navigation, inline settings, Commands-only `/` entry with prefilled `tether ` prefix,
// mouse wheel/click navigation (right-click ignored), Esc close-Commands-then-Settings, and paste safety.
const test = require('node:test');
const assert = require('node:assert');
const { PassThrough } = require('node:stream');
const palette = require('../lib/palette');
const { plain } = require('../lib/ui');
const { VScreen } = require('./helpers/vscreen');

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
function fake(cols = 100, rows = 24, fullscreen = true) {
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
  { id: 'add', label: 'Add Folders', category: 'Projects', shortcut: 'H > A', description: 'Browse and share a project folder' },
  { id: 'switch', label: 'Projects', category: 'Projects', shortcut: 'u', description: 'Set active writable project' },
  { id: 'connect', label: 'Connect an App', category: 'Apps', shortcut: 'H > C', description: 'Show MCP URL and code' },
  { id: 'updates', label: 'Check for Updates', category: 'Updates', shortcut: '', description: 'Check for a newer Tether release' },
  { id: 'pause', label: 'Pause Session', category: 'Supervisor', shortcut: 'p', description: 'Pause tool execution' },
  { id: 'quit', label: 'Quit', category: 'Session', shortcut: 'ctrl+c', description: 'Exit cleanly' },
];

test('normalizeCommandPaste strips control chars/newlines and avoids duplicating leading tether prefix', () => {
  assert.strictEqual(palette.normalizeCommandPaste('tether status\r\n', ''), 'status');
  assert.strictEqual(palette.normalizeCommandPaste('  TETHER   use demo', ''), 'use demo');
  assert.strictEqual(palette.normalizeCommandPaste('commands allow "npm test"', ''), 'commands allow "npm test"');
  assert.strictEqual(palette.normalizeCommandPaste('"D:\\my app"', 'add '), '"D:\\my app"');
  assert.strictEqual(palette.normalizeCommandPaste('tether', ''), '');
});

test('Settings treats an explicit tether command as data until Enter requests review', async () => {
  const t = fake(100);
  const p = palette.openPalette({ commands: SAMPLE, input: t.input, output: t.output, color: false, allowCli: true });
  const line = 'tether commands allow "npm test" --project demo';
  t.input.write('\x1b[200~' + line + '\x1b[201~');
  await tick();
  assert.match(t.text(), /╭─ Commands/);
  assert.match(t.text(), /tether commands allow "npm test" --project demo_/);
  assert.match(t.text(), /Review Command/);
  t.input.write('\r');
  assert.equal((await p).commandLine, line);
});

test('openPalette: / immediately opens Commands with prefilled tether prefix, never filters Settings, and Esc returns to Settings before closing', async () => {
  const t = fake(100);
  const p = palette.openPalette({ commands: SAMPLE, input: t.input, output: t.output, color: false });
  await tick();
  assert.match(t.text(), /Settings/);
  assert.match(t.text(), /\/ Commands/);
  assert.doesNotMatch(t.text(), /\/ Search/);

  // Pressing / opens Commands with `tether ` prefilled and keeps all Settings entries intact
  t.input.write('/');
  await tick();
  assert.match(t.text(), /╭─ Commands/);
  assert.match(t.text(), /tether _/);
  assert.match(t.text(), /Add Folders/);
  assert.match(t.text(), /Check for Updates/);

  // Typing arguments keeps Settings unfiltered; Backspace & Ctrl+U cannot remove `tether ` or switch to Search
  t.input.write('status');
  await tick();
  assert.match(t.text(), /tether status_/);
  assert.match(t.text(), /Add Folders/);
  t.input.write('\x15'); // Ctrl+U
  await tick();
  assert.match(t.text(), /╭─ Commands/);
  assert.match(t.text(), /tether _/);
  t.input.write('\x7f'); // Backspace on empty args stays in Commands with `tether `
  await tick();
  assert.match(t.text(), /╭─ Commands/);
  assert.match(t.text(), /tether _/);

  // First Esc closes Commands and restores Settings; second Esc closes Settings
  t.input.write('\x1b');
  await tick(70);
  assert.doesNotMatch(t.text(), /╭─ Commands/);
  assert.match(t.text(), /Add Folders/);
  t.input.write('\x1b');
  await tick(70);
  assert.strictEqual(await p, null);
});

test('openPalette: arrow navigation + Enter selects the highlighted item; disabled items are hidden; stray letters do not filter', async () => {
  const t = fake();
  const cmds = [...SAMPLE, { id: 'hidden', label: 'Hidden cmd', disabled: true }];
  const p = palette.openPalette({ commands: cmds, input: t.input, output: t.output, color: false });
  await tick();
  assert.doesNotMatch(t.text(), /Hidden cmd/);
  t.input.write('x'); // stray printable key does not filter or open Search
  await tick();
  assert.doesNotMatch(t.text(), /╭─ Search/);
  t.input.write('\x1b[B'); // Down to Projects
  await tick();
  t.input.write('\r');
  const chosen = await p;
  assert.strictEqual(chosen && chosen.id, 'switch');
});

test('openPalette: SGR mouse wheel navigates, right-click does nothing, Enter runs highlighted item', async () => {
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

test('openPalette: inside Commands, full-command paste does not duplicate prefix and argument-only paste appends cleanly', async () => {
  const t = fake(100);
  const p = palette.openPalette({ commands: SAMPLE, input: t.input, output: t.output, color: false });
  await tick();
  t.input.write('/'); await tick();
  // Full command paste
  t.input.write('\x1b[200~tether use demo\x1b[201~'); await tick();
  assert.match(t.text(), /tether use demo_/);
  assert.doesNotMatch(t.text(), /tether tether/);
  // Clear and paste argument-only input
  t.input.write('\x15'); await tick();
  t.input.write('\x1b[200~add "D:\\my folder" --read-only\x1b[201~'); await tick();
  assert.match(t.text(), /tether add "D:\\my folder" --read-only_/);
  t.input.write('\r');
  const res = await p;
  assert.strictEqual(res && res.commandLine, 'tether add "D:\\my folder" --read-only');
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
      { id: 'quit', kind: 'action', label: 'Quit', category: 'Session', shortcut: 'ctrl+c' },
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
  t.input.write('\x1b'); await tick(70);
  assert.strictEqual(await p, null);
});
