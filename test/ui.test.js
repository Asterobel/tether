'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const ui = require('../lib/ui');

test('kv aligns every value on one computed label column', () => {
  const t = ui.createTheme(false);
  const lines = ui.kv([['project', 'a'], ['mode', 'b'], ['supervisor', 'c'], ['x', '']], { theme: t });
  assert.deepStrictEqual(lines, ['  project     a', '  mode        b', '  supervisor  c']);
  const cols = new Set(lines.map((l) => l.search(/\S+$/)));
  assert.strictEqual(cols.size, 1, 'values start in the same column');
  assert.deepStrictEqual(ui.kv([['k', 'v']], { theme: t }), ['  k         v'], 'minimum label width');
});

test('kv stays aligned with colour on (ANSI does not count as width)', () => {
  const on = ui.createTheme(true);
  const lines = ui.kv([['project', 'a'], ['mode', 'b']], { theme: on });
  assert.ok(lines[0].includes('\x1b['));
  assert.deepStrictEqual(lines.map(ui.plain), ['  project   a', '  mode      b']);
});

test('NO_COLOR, TERM=dumb and non-TTY output are plain; a TTY gets colour', () => {
  const tty = { isTTY: true };
  assert.strictEqual(ui.supportsColor(tty, {}), true);
  assert.strictEqual(ui.supportsColor({ isTTY: false }, {}), false);
  assert.strictEqual(ui.supportsColor(tty, { NO_COLOR: '1' }), false);
  assert.strictEqual(ui.supportsColor(tty, { TERM: 'dumb' }), false);
  assert.strictEqual(ui.supportsColor(tty, { FORCE_COLOR: '0' }), false);
  assert.strictEqual(ui.supportsColor({ isTTY: false }, { FORCE_COLOR: '1' }), true);
  const off = ui.createTheme(false);
  for (const f of ['bold', 'dim', 'red', 'green', 'yellow', 'cyan', 'magenta']) assert.strictEqual(off[f]('x'), 'x');
  assert.ok(!ui.kv([['a', 'b']], { theme: off }).join('').includes('\x1b'));
});

test('glyphs are single cells; TERM=dumb falls back to ASCII', () => {
  for (const g of Object.values(ui.makeGlyphs(false)).filter((v) => v !== '\u2026')) assert.strictEqual([...g].length, 1);
  for (const g of Object.values(ui.makeGlyphs(true))) assert.match(g, /^[\x20-\x7e]+$/);
});

test('every event line uses the same gutter and HH:MM:SS clock', () => {
  const at = new Date(2026, 11, 9, 2, 18, 4).getTime();
  assert.strictEqual(ui.time24(at), '02:18:04');
  assert.strictEqual(ui.stamp(at, '\u203a', 'read_file'), '  02:18:04  \u203a  read_file');
  assert.strictEqual(ui.duration(18), '18ms');
  assert.strictEqual(ui.duration(1400), '1.4s');
});

test('stamp is plain by default and dims only the clock when given a theme', () => {
  const at = new Date(2026, 11, 9, 2, 18, 4).getTime();
  assert.strictEqual(ui.stamp(at, '\u203a', 'read_file'), '  02:18:04  \u203a  read_file');
  assert.strictEqual(ui.stamp(at, '\u203a', 'read_file', ui.createTheme(true)), '  \x1b[2m02:18:04\x1b[0m  \u203a  read_file');
  assert.strictEqual(ui.stamp(at, '\u203a', 'read_file', ui.createTheme(false)), '  02:18:04  \u203a  read_file');
});

test('keybar joins pairs with the separator', () => {
  const t = ui.createTheme(false);
  assert.strictEqual(ui.keybar([['h', 'help'], ['p', 'pause']], { theme: t }), '  h help  \u00b7  p pause');
});
