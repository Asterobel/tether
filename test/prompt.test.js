'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const { PassThrough } = require('stream');
const { createTerminalIO, plain } = require('../lib/prompt');

function fakeTerminal() {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (d) => { text += d; });
  output.columns = 80;
  return { input, output, text: () => plain(text) };
}
const tick = () => new Promise((r) => setImmediate(r));

test('font choices keep Controls at the bottom when resized', async () => {
  const t = fakeTerminal();
  t.output.tetherFullscreen = true;
  t.output.rows = 30;
  const io = createTerminalIO({ ...t, fullscreen: () => true });
  try {
    const choice = io.choose('Terminal Icons', [{ label: 'Install Nerd Font' }, { label: 'Use Standard Icons' }],
      { confirmation: true, expand: true, cancellable: true, collapse: false });
    for (const [rows, cols] of [[30, 80], [16, 160], [18, 50]]) {
      Object.assign(t.output, { rows, columns: cols });
      t.output.emit('tether-resize');
      assert.match(plain(t.output.tetherFrame[rows - 3]), /Controls/);
    }
    t.input.write('\r');
    assert.equal(await choice, 0);
  } finally { io.close(); }
});

test('menu: arrows move, Enter chooses, numbers pick, details follow the highlight', async () => {
  const t = fakeTerminal();
  const io = createTerminalIO(t);
  const items = [{ label: 'One', detail: ['about one'] }, { label: 'Two', detail: ['about two'] }, { label: 'Three' }];
  const p = io.choose('Pick', items);
  await tick();
  assert.match(t.text(), /about one/);
  t.input.write('\x1b[B'); await tick();
  assert.match(t.text(), /about two/);
  t.input.write('\r');
  assert.strictEqual(await p, 1);
  assert.match(t.text(), /Pick  ✓ Two/);
  const q = io.choose('Again', items, { initial: 0 });
  await tick();
  t.input.write('3');
  assert.strictEqual(await q, 2);
  io.close();
});

test('ask: typing, backspace and Enter; waitWithKeys runs key handlers while waiting', async () => {
  const t = fakeTerminal();
  const io = createTerminalIO(t);
  const a = io.ask('Name: ');
  await tick();
  t.input.write('abx'); t.input.write('\x7f'); t.input.write('c\r');
  assert.strictEqual(await a, 'abc');
  let pressed = 0;
  let finish;
  const w = io.waitWithKeys(new Promise((r) => { finish = r; }), { r: () => { pressed++; } });
  await tick();
  t.input.write('r'); t.input.write('x'); await tick();
  finish('done');
  assert.strictEqual(await w, 'done');
  assert.strictEqual(pressed, 1);
  io.close();
});
