'use strict';
require('./_env');
// Lists must never outgrow the terminal: one live block, a sliding window, no wrapped lines, exact erase.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { createTerminalIO } = require('../lib/prompt');
const picker = require('../lib/picker');
const { VScreen } = require('./helpers/vscreen');

const tick = () => new Promise((r) => setImmediate(r));
function term(rows, columns) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.rows = rows; output.columns = columns;
  const vs = new VScreen({ rows, columns });
  output.on('data', d => {
    const text = d.toString();
    const selected = /\x1b\[48;5;23m\x1b\[97m([^\x1b]+)/.exec(text);
    if (selected) vs.focused = selected[1];
    vs.write(text);
  });
  return { input, output, vs };
}
const names = Array.from({ length: 30 }, (_, i) => `project-${String(i).padStart(2, '0')}`);
const count = (vs, text) => vs.all().filter((l) => l.includes(text)).length;
const cursorRow = vs => vs.focused;

async function press(t, seq, n = 1) { for (let i = 0; i < n; i++) { t.input.write(seq); await tick(); } }

test('chooser taller than the terminal: one live block, window follows the cursor both ways, nothing wraps', async () => {
  const t = term(10, 40);
  const io = createTerminalIO({ input: t.input, output: t.output, color: true });
  io.say('home line');
  const p = io.choose('Switch project', names.map((label) => ({ label })), { cancellable: true });
  await tick();
  const seen = new Set();
  const note = () => { const l = cursorRow(t.vs); if (l) seen.add(l.trim()); };
  note();
  for (let i = 0; i < 29; i++) { await press(t, '\x1b[B'); note(); }
  assert.strictEqual(seen.size, 30, 'every item was reachable going down');
  assert.strictEqual(count(t.vs, 'Switch project'), 1, 'exactly one chooser block on screen and in scrollback');
  assert.match(t.vs.visible().join('\n'), /↑ \d+ more/);
  const up = new Set();
  for (let i = 0; i < 29; i++) { await press(t, '\x1b[A'); const l = cursorRow(t.vs); if (l) up.add(l.trim()); }
  assert.ok(up.size >= 29, 'every item reachable going up');
  assert.match(t.vs.visible().join('\n'), /↓ \d+ more/);
  assert.strictEqual(count(t.vs, 'Switch project'), 1);
  assert.deepStrictEqual(t.vs.tooWide, [], 'no line wrapped');
  assert.ok(t.vs.visible().every((l) => l.length <= 39));
  await press(t, '\x1b'); await new Promise((r) => setTimeout(r, 80));
  assert.strictEqual(await p, -1);
  assert.deepStrictEqual(t.vs.all().filter(Boolean), ['home line'], 'Esc erased the chooser and left the home screen');
  io.close();
});

test('chooser window: wraps from the first item to the last and shows it', async () => {
  const t = term(10, 40);
  const io = createTerminalIO({ input: t.input, output: t.output, color: true });
  const p = io.choose('Pick', names.map((label) => ({ label })), { cancellable: true });
  await tick();
  await press(t, '\x1b[A');
  assert.match(cursorRow(t.vs), /project-29/);
  await press(t, '\r');
  assert.strictEqual(await p, 29);
  io.close();
});

test('folder picker with many folders: one live block, bounded height, no wrapped lines', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-lay-'));
  for (const n of names) fs.mkdirSync(path.join(root, n));
  const t = term(10, 40);
  const p = picker.chooseFolder({ startDir: root, input: t.input, output: t.output, color: true });
  await tick();
  await press(t, 'j', 20);
  assert.strictEqual(count(t.vs, 'File Browser'), 1);
  assert.ok(t.vs.visible().length <= 9, `block fits above the cursor row: ${t.vs.visible().length}`);
  assert.deepStrictEqual(t.vs.tooWide, []);
  assert.ok(t.vs.visible().every((l) => l.length <= 39));
  await press(t, 'q');
  assert.strictEqual(await p, null);
  assert.deepStrictEqual(t.vs.all().filter(Boolean), []);
});
