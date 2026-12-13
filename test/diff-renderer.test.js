'use strict';
require('./_env');
// Differential terminal renderer unit & regression tests:
// SGR transitions, zero redundant resets, combining marks, wide characters, Nerd Font glyphs,
// style-leak prevention, and split-row column-span isolation (Activity vs. Status).
const test = require('node:test');
const assert = require('node:assert');
const { PassThrough } = require('node:stream');
const { diffRow, styledCells, paintFrame, createFullscreen } = require('../lib/fullscreen');
const { VScreen } = require('./helpers/vscreen');

test('diffRow: unstyled slice emits zero redundant ANSI resets and exact column position', () => {
  const out = diffRow(1, 'ab', 'ac');
  assert.strictEqual(out, '\x1b[2;2Hc');
  assert.doesNotMatch(out, /\x1b\[0m/, 'unstyled diff must not emit redundant reset');
});

test('default emoji, keycaps and explicit text presentation use the right cursor column', () => {
  for (const [glyph, width] of [['✅', 2], ['⌚', 2], ['1️⃣', 2], ['☀️', 2], ['☀︎', 1], ['✓', 1]]) {
    assert.equal(styledCells(glyph).length, width, glyph);
    assert.equal(diffRow(0, glyph + 'a', glyph + 'b'), '\x1b[1;' + (width + 1) + 'Hb');
  }
});

test('layout and differential rendering agree on graphemes, clipping and failed writes', () => {
  const { cellWidth, clipCell } = require('../lib/frame');
  for (const glyph of ['界', 'e\u0301', '👩‍💻', '', '🇺🇸']) {
    const width = styledCells(glyph).length;
    assert.strictEqual(cellWidth(glyph), width);
    assert.strictEqual(clipCell(glyph + '123', width + 1), glyph + '…');
  }
  const out = { isTTY: true, write() { throw new Error('disconnected'); } };
  assert.throws(() => paintFrame(out, ['text']), /disconnected/);
  out.write = () => {};
  assert.ok(paintFrame(out, ['text']) > 0);
});

test('diffRow: styled transitions emit clean SGR without leaking style into adjacent cells', () => {
  const prev = '│ \x1b[32mok\x1b[0m   │ Last Active  Now │';
  const next = '│ \x1b[31merr\x1b[0m  │ Last Active  Now │';
  const out = diffRow(4, prev, next);
  assert.ok(out.startsWith('\x1b[5;3H'), `expected column 3 cursor move, got ${JSON.stringify(out)}`);
  assert.ok(out.includes('\x1b[31merr\x1b[0m'), 'changed styled span uses new SGR and resets cleanly');
  assert.ok(!out.includes('Last Active'), 'unchanged right-hand Status column must not be rewritten');
  assert.ok(!out.includes('\x1b[K'), 'column-span update must not emit clear-to-EOL');
  // Styled -> different style -> unstyled transition
  const prev2 = '\x1b[36mAB\x1b[0mCD';
  const next2 = '\x1b[33mAX\x1b[0mCD';
  const out2 = diffRow(0, prev2, next2);
  assert.ok(out2.endsWith('\x1b[0m'), 'styled slice must end with reset so no style leaks into C');
  assert.ok(!out2.includes('CD'), 'trailing unchanged cells stay untouched');
});

test('styledCells and diffRow: combining characters keep base grapheme in 1 cell with exact column alignment', () => {
  const prev = 'caf\u0065\u0301  OK';
  const next = 'caf\u0065\u0301  NO';
  const cells = styledCells(prev);
  assert.strictEqual(cells.length, 8, 'cafe + combining acute is 4 cells + 2 spaces + 2 letters = 8 cells');
  assert.strictEqual(cells[3].ch, 'e\u0301');
  const out = diffRow(0, prev, next);
  assert.strictEqual(out, '\x1b[1;7HNO', 'combining mark must not shift subsequent column index');
});

test('styledCells and diffRow: wide characters occupy 2 cells and partial updates never split a wide glyph', () => {
  const prev = 'A中B  Status';
  const next = 'A文B  Status';
  const cells = styledCells(prev);
  assert.strictEqual(cells.length, 12, 'A(1)+中(2)+B(1)+2spaces+Status(6) = 12 cells');
  assert.strictEqual(cells[1].ch, '中');
  assert.strictEqual(cells[1].width, 2);
  assert.strictEqual(cells[2].cont, true);
  assert.strictEqual(cells[3].ch, 'B');

  const out = diffRow(2, prev, next);
  assert.strictEqual(out, '\x1b[3;2H文', 'wide char updates cleanly at column 2 without touching Status');
  assert.ok(!out.includes('Status'));

  // Replacing a 2-cell wide char with two 1-cell ASCII chars must overwrite both cells
  const out2 = diffRow(2, 'A中B  Status', 'AxyB  Status');
  assert.strictEqual(out2, '\x1b[3;2Hxy');

  // Replacing two 1-cell ASCII chars where only the 2nd cell changed to a wide char boundary expands to start of wide char
  const out3 = diffRow(2, 'AxyB  Status', 'Ax中  Status');
  assert.strictEqual(out3, '\x1b[3;3H中');

  // Changing cell adjacent to wide char where old wide char's 2nd half would be orphaned expands left to cover full old wide char
  const out4 = diffRow(2, '中x  Status', 'abx  Status');
  assert.strictEqual(out4, '\x1b[3;1Hab');
});

test('styledCells and diffRow: Nerd Font PUA glyphs position accurately as 1-cell symbols', () => {
  const nf = '\ue612'; // Nerd Font file icon (PUA)
  const prev = `${nf} app.js   Now`;
  const next = `${nf} app.ts   Now`;
  const cells = styledCells(prev);
  assert.strictEqual(cells[0].ch, nf);
  assert.strictEqual(cells[0].width, 1);
  const out = diffRow(0, prev, next);
  assert.strictEqual(out, '\x1b[1;7Ht', 'Nerd Font icon does not shift column coordinates');
});

test('diffRow: unsupported control characters fall back safely to full-row repaint', () => {
  const out = diffRow(0, 'a\tb', 'a\tc');
  assert.ok(out.startsWith('\x1b[1;1H') && out.endsWith('\x1b[K'), 'tab triggers safe full-row fallback');
});

test('paintFrame: split-row Activity update does not rewrite unchanged Last Active cells and produces exact VScreen state', () => {
  const output = new PassThrough();
  output.columns = 60;
  output.rows = 6;
  output.isTTY = true;
  const vs = new VScreen({ rows: 6, columns: 60 });
  const writes = [];
  output.on('data', (d) => {
    const s = d.toString();
    writes.push(s);
    vs.write(s);
  });

  const frame1 = [
    '╭─ Activity ───────────────────╮ ╭─ Status ────────────────╮',
    '│ 12:00:01  ✓ read_file        │ │ Last Active  Now        │',
    '╰──────────────────────────────╯ ╰─────────────────────────╯',
  ];
  const frame2 = [
    '╭─ Activity ───────────────────╮ ╭─ Status ────────────────╮',
    '│ 12:00:02  ✓ edit_file        │ │ Last Active  Now        │',
    '╰──────────────────────────────╯ ╰─────────────────────────╯',
  ];

  paintFrame(output, frame1, { rows: 6, sync: false });
  const bytes2 = paintFrame(output, frame2, { rows: 6, sync: false });
  assert.ok(bytes2 > 0);
  const secondWrite = writes[1];
  assert.ok(!secondWrite.includes('Last Active'), 'Status label must not be rewritten on Activity update');
  assert.ok(!secondWrite.includes('Now'), 'Last Active value must not be rewritten on Activity update');
  assert.strictEqual(vs.visible()[1], frame2[1], 'VScreen row matches target frame exactly');

  // Identical frame emits zero bytes
  const bytes3 = paintFrame(output, frame2, { rows: 6, sync: false });
  assert.strictEqual(bytes3, 0);
});
