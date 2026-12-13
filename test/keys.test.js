'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const { createKeyParser } = require('../lib/keys');

const names = (keys) => keys.map((k) => (k.ctrl ? `ctrl+${k.name}` : k.meta ? `alt+${k.name}` : k.name));

test('arrows in CSI, SS3 and modified forms are arrows, never Esc', () => {
  const p = createKeyParser();
  assert.deepStrictEqual(names(p.feed('\x1b[A\x1b[B\x1b[C\x1b[D')), ['up', 'down', 'right', 'left']);
  assert.deepStrictEqual(names(p.feed('\x1bOA\x1bOB')), ['up', 'down']);
  assert.deepStrictEqual(names(p.feed('\x1b[1;5A')), ['ctrl+up']);
  assert.deepStrictEqual(names(p.feed('\x1b[3~\x1b[5~\x1b[H\x1b[F')), ['delete', 'pageup', 'home', 'end']);
  assert.strictEqual(p.pending(), false);
});

test('a sequence split across chunks is held until complete', () => {
  const p = createKeyParser();
  assert.deepStrictEqual(p.feed('\x1b'), []);
  assert.strictEqual(p.pending(), true);
  assert.deepStrictEqual(names(p.feed('[')), []);
  assert.deepStrictEqual(names(p.feed('B')), ['down']);
  assert.deepStrictEqual(names(p.feed('\x1b[1;')), []);
  assert.deepStrictEqual(names(p.feed('5Cx')), ['ctrl+right', 'x']);
});

test('a lone ESC is Esc once flushed; ESC ESC and Esc before a letter are not arrows', () => {
  const p = createKeyParser();
  assert.deepStrictEqual(p.feed('\x1b'), []);
  assert.deepStrictEqual(names(p.flush()), ['escape']);
  assert.strictEqual(p.pending(), false);
  assert.deepStrictEqual(names(p.feed('\x1b\x1b')), ['escape']);
  assert.deepStrictEqual(names(p.flush()), ['escape']);
  assert.deepStrictEqual(names(p.feed('\x1bx')), ['alt+x']);
  p.feed('\x1b[');
  assert.deepStrictEqual(p.flush(), [], 'a half sequence is dropped, not turned into Esc');
});

test('plain keys: Enter variants, Backspace variants, Ctrl+C, letters keep case in str', () => {
  const p = createKeyParser();
  assert.deepStrictEqual(names(p.feed('\r\n\t\x7f\b ')), ['return', 'enter', 'tab', 'backspace', 'backspace', 'space']);
  assert.deepStrictEqual(names(p.feed('\x03')), ['ctrl+c']);
  const [k] = p.feed('J');
  assert.strictEqual(k.name, 'j'); assert.strictEqual(k.str, 'J');
  assert.deepStrictEqual(names(p.feed('hp')), ['h', 'p']);
  assert.deepStrictEqual(p.feed('\x1b[99~\x1b[?25h'), [], 'unknown sequences are swallowed');
});

test('bracketed paste emits one paste event, including when split across chunks', () => {
  const p = createKeyParser();
  const single = p.feed('\x1b[200~add a project\x1b[201~');
  assert.strictEqual(single.length, 1);
  assert.deepStrictEqual(single[0], { name: 'paste', str: 'add a project', pasted: true });

  assert.deepStrictEqual(p.feed('\x1b[200~hello '), []);
  assert.deepStrictEqual(p.flush(), [], 'flush does not discard an in-progress bracketed paste');
  assert.deepStrictEqual(p.feed('world\x1b[20'), []);
  const done = p.feed('1~x');
  assert.strictEqual(done.length, 2);
  assert.deepStrictEqual(done[0], { name: 'paste', str: 'hello world', pasted: true });
  assert.strictEqual(done[1].name, 'x');
});

test('SGR and X10 mouse sequences parse into mouse events (clicks, right-click, wheel) and never fire letters', () => {
  const p = createKeyParser();
  const [leftDown, leftUp, rightDown, wUp, wDown] = p.feed(
    '\x1b[<0;12;5M\x1b[<0;12;5m\x1b[<2;20;8M\x1b[<64;10;4M\x1b[<65;10;4M',
  );
  assert.deepStrictEqual({ name: leftDown.name, action: leftDown.action, button: leftDown.button, col: leftDown.col, row: leftDown.row }, { name: 'mouse', action: 'down', button: 0, col: 12, row: 5 });
  assert.deepStrictEqual({ name: leftUp.name, action: leftUp.action, button: leftUp.button }, { name: 'mouse', action: 'up', button: 0 });
  assert.deepStrictEqual({ name: rightDown.name, action: rightDown.action, button: rightDown.button, col: rightDown.col, row: rightDown.row }, { name: 'mouse', action: 'down', button: 2, col: 20, row: 8 });
  assert.strictEqual(wUp.action, 'wheelup');
  assert.strictEqual(wDown.action, 'wheeldown');

  // Legacy X10 right-click (button 2 -> 32 + 2 = 34 = '"', col 5 -> 37 = '%', row 3 -> 35 = '#')
  const [x10] = p.feed('\x1b[M"%#');
  assert.strictEqual(x10.name, 'mouse');
  assert.strictEqual(x10.action, 'down');
  assert.strictEqual(x10.button, 2);
  assert.strictEqual(x10.col, 5);
  assert.strictEqual(x10.row, 3);
});
