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
