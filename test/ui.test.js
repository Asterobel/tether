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
  for (const f of ['bold', 'dim', 'red', 'green', 'yellow', 'cyan', 'inverse', 'accent', 'success', 'warning', 'error']) assert.strictEqual(off[f]('x'), 'x');
  assert.ok(!ui.kv([['a', 'b']], { theme: off }).join('').includes('\x1b'));
});

test('colour roles are 16-colour ANSI: accent cyan, success green, warning yellow, error red, dim faint', () => {
  const on = ui.createTheme(true);
  assert.strictEqual(on.accent('x'), '\x1b[36mx\x1b[0m');
  assert.strictEqual(on.success('x'), '\x1b[32mx\x1b[0m');
  assert.strictEqual(on.warning('x'), '\x1b[33mx\x1b[0m');
  assert.strictEqual(on.error('x'), '\x1b[31mx\x1b[0m');
  assert.strictEqual(on.dim('x'), '\x1b[2mx\x1b[0m');
  assert.strictEqual(on.inverse('x'), '\x1b[7mx\x1b[0m');
  assert.strictEqual(on.bold('x'), '\x1b[1mx\x1b[0m');
});

test('NO_COLOR on a terminal keeps bold and inverse but drops colour and faint; TERM=dumb is plain', () => {
  const noColor = ui.createTheme(false, { styled: true });
  assert.strictEqual(noColor.bold('x'), '\x1b[1mx\x1b[0m');
  assert.strictEqual(noColor.inverse('x'), '\x1b[7mx\x1b[0m');
  for (const f of ['dim', 'cyan', 'green', 'yellow', 'red']) assert.strictEqual(noColor[f]('x'), 'x');
  const dumb = ui.createTheme(false, { styled: false });
  for (const f of ['bold', 'inverse', 'dim']) assert.strictEqual(dumb[f]('x'), 'x');
});

test('glyph tokens: single cells and no emoji presentation; ASCII on dumb terminals, TETHER_ASCII=1 or a non-UTF-8 locale', () => {
  const fancy = ui.makeGlyphs(false);
  for (const [k, g] of Object.entries(fancy)) {
    if (k === 'ellipsis') continue;
    assert.strictEqual([...g].length, 1, k);
    assert.doesNotMatch(g, /[\u23f8\u26a0\u2705\u274c\ufe0f]|\p{Extended_Pictographic}\ufe0f?/u, `${k} must not be emoji-capable`);
  }
  assert.strictEqual(fancy.pointer, '\u276f');
  assert.strictEqual(fancy.err, '\u2717');
  for (const g of Object.values(ui.makeGlyphs(true))) assert.match(g, /^[\x20-\x7e]+$/);
  assert.strictEqual(ui.makeGlyphs(true).pointer, '>');
  assert.strictEqual(ui.useAscii({ TERM: 'dumb' }, 'linux'), true);
  assert.strictEqual(ui.useAscii({ TETHER_ASCII: '1' }, 'win32'), true);
  assert.strictEqual(ui.useAscii({ LANG: 'C' }, 'linux'), true, 'a non-UTF-8 locale');
  assert.strictEqual(ui.useAscii({ LANG: 'en_US.UTF-8' }, 'linux'), false);
  assert.strictEqual(ui.useAscii({}, 'linux'), false, 'no locale set: assume UTF-8');
  assert.strictEqual(ui.useAscii({ LANG: 'C' }, 'win32'), false);
  assert.strictEqual(ui.useAscii({ NO_COLOR: '1' }, 'linux'), false, 'NO_COLOR alone never changes glyphs');
});

test('every event line uses the same HH:MM:SS clock and grid', () => {
  const at = new Date(2026, 11, 9, 2, 18, 4).getTime();
  assert.strictEqual(ui.time24(at), '02:18:04');
  assert.strictEqual(ui.stamp(at, '\u2713', 'read_file'), '02:18:04  \u2713  read_file');
  assert.strictEqual(ui.duration(18), '18ms');
  assert.strictEqual(ui.duration(1400), '1.4s');
});

test('stamp is plain by default and dims only the clock when given a theme', () => {
  const at = new Date(2026, 11, 9, 2, 18, 4).getTime();
  assert.strictEqual(ui.stamp(at, '\u2713', 'read_file', ui.createTheme(true)), '\x1b[2m02:18:04\x1b[0m  \u2713  read_file');
  assert.strictEqual(ui.stamp(at, '\u2713', 'read_file', ui.createTheme(false)), '02:18:04  \u2713  read_file');
});

test('hint line: "key to verb" joined by a middle dot, dim; esc and ctrl+c survive a narrow width', () => {
  const t = ui.createTheme(false);
  assert.strictEqual(ui.keybar([['h', 'help', 'for'], ['p', 'pause']], { theme: t }), 'h for help \u00b7 p to pause');
  assert.strictEqual(ui.keybar([['h', 'help']], { theme: ui.createTheme(true) }), '\x1b[2mh to help\x1b[0m');
  const long = [['a', 'one thing'], ['b', 'another thing'], ['c', 'third thing'], ['esc', 'go back']];
  const narrow = ui.keybar(long, { theme: t, width: 30 });
  assert.ok(narrow.length <= 30 && narrow.endsWith('esc to go back'), narrow);
});

test('rule, gutter and list rows follow the layout grammar', () => {
  const t = ui.createTheme(false);
  assert.strictEqual(ui.rule(10, t), '\u2594'.repeat(9));
  assert.deepStrictEqual(ui.gutter(['a', '', 'b'], t), ['  \u2502 a', '  \u2502', '  \u2502 b']);
  const row = (o) => ui.listRow({ theme: t, width: 60, nameWidth: 10, ...o });
  assert.strictEqual(row({ selected: true, status: '\u2713', name: 'alpha', meta: 'D:\\a' }), '\u2713 alpha       D:\\a'.padEnd(59));
  assert.strictEqual(row({ name: 'beta', meta: '2m ago' }), 'beta        2m ago');
  assert.strictEqual(row({ name: 'x'.repeat(80), meta: 'm' }).length, 59, 'the name is cut with an ellipsis, never wrapped');
  assert.ok(row({ name: 'x'.repeat(80) }).endsWith('\u2026'));
  assert.strictEqual(ui.listRow({ theme: t, width: 24, nameWidth: 10, name: 'name', meta: 'm'.repeat(80) }), 'name        mmmmmmmmmm…', 'clip metadata before the name');
  const cut = row({ name: 'name', meta: 'm'.repeat(80) });
  assert.ok(cut.length <= 59 && cut.endsWith('…'), 'the metadata is cut with an ellipsis before anything else');
  assert.ok(ui.listRow({ theme: t, width: 40, nameWidth: 6, name: 'abc', meta: 'a long path that does not fit here' }).length <= 39);
});
