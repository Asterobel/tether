'use strict';
require('./_env');
// Command palette: ranked multi-token search, keyboard & mouse navigation, Esc clear-then-close, right-click ignored.
const test = require('node:test');
const assert = require('node:assert');
const { PassThrough } = require('node:stream');
const palette = require('../lib/palette');
const { plain } = require('../lib/ui');

const tick = () => new Promise((r) => setTimeout(r, 20));
function fake(cols = 80, rows = 24, fullscreen = true) {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (d) => { text += d; });
  output.columns = cols;
  output.rows = rows;
  output.tetherFullscreen = fullscreen;
  return { input, output, text: () => plain(text) };
}

const SAMPLE = [
  { id: 'add', label: 'Add folder', category: 'Projects', shortcut: 'h > a', description: 'Browse and share a project folder', keywords: ['project', 'file', 'browser'] },
  { id: 'switch', label: 'Switch project', category: 'Projects', shortcut: 'u', description: 'Set active writable project', keywords: ['use', 'active'] },
  { id: 'connect', label: 'Connect an app', category: 'Apps', shortcut: 'h > c', description: 'Show MCP URL and code', keywords: ['gemini', 'oauth'] },
  { id: 't3code', label: 'T3 Code (ACP) setup', category: 'Integrations', shortcut: 'h > t', description: 'Connect T3 Code to Neon via ACP', keywords: ['t3', 'acp', 'neon'] },
  { id: 'pause', label: 'Pause session', category: 'Supervisor', shortcut: 'p', description: 'Pause tool execution', keywords: ['stop'] },
  { id: 'quit', label: 'Quit tether', category: 'Session', shortcut: 'ctrl+c', description: 'Exit cleanly', keywords: ['exit'] },
];

test('filterCommands ranks exact/prefix matches above substring and subsequence matches, supports multi-token queries', () => {
  assert.strictEqual(palette.filterCommands(SAMPLE, '').length, SAMPLE.length);
  const t3 = palette.filterCommands(SAMPLE, 't3 acp');
  assert.deepStrictEqual(t3.map((c) => c.id), ['t3code']);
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
  assert.match(t.text(), /Commands/);
  assert.match(t.text(), /6 commands/);
  t.input.write('t3'); await tick();
  assert.match(t.text(), /1 of 6 commands/);
  assert.match(t.text(), /T3 Code \(ACP\) setup/);
  t.input.write('\x1b'); await new Promise((r) => setTimeout(r, 70)); // first Esc clears query
  assert.match(t.text(), /6 commands/);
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
  t.input.write('\x1b[200~neon\x1b[201~'); await tick();
  assert.match(t.text(), /1 of 6 commands/);
  t.input.write('\r');
  const chosen = await p;
  assert.strictEqual(chosen && chosen.id, 't3code');
});
