'use strict';
// One layout engine for every list on the terminal (choosers, folder picker, overlays): a sliding window sized from the
// terminal height, lines cut to the width so nothing wraps, and an erase that counts exactly what was printed.
const { fit, GLYPHS } = require('./ui');

const rowsOf = (output) => (output && output.rows) || 24;
const columnsOf = (output) => (output && output.columns) || 80;

/** Keeps `cursor` inside [offset, offset + rows). Returns { cursor, offset }, cursor clamped to the list. */
function slideViewport({ cursor, offset, total, rows }) {
  const cur = Math.min(Math.max(0, cursor), Math.max(0, total - 1));
  let off = Math.max(0, offset);
  if (cur < off) off = cur;
  if (cur >= off + rows) off = cur - rows + 1;
  off = Math.min(off, Math.max(0, total - rows));
  return { cursor: cur, offset: off };
}

/** Rows available for list items when `fixed` other lines share the block. Never taller than the screen. */
function listRows(output, fixed, { min = 3, cap = Infinity } = {}) {
  return Math.max(min, Math.min(cap, rowsOf(output) - 1 - fixed));
}

/** "↑ N more" / "↓ N more" lines for a window (blank when nothing is hidden on that side). */
function moreLines({ offset, rows, total }, theme) {
  const above = offset;
  const below = Math.max(0, total - offset - rows);
  const dim = theme ? (s) => theme.dim(s) : (s) => s;
  return {
    up: above ? dim(`  ${GLYPHS.up} ${above} more`) : '',
    down: below ? dim(`  ${GLYPHS.down} ${below} more`) : '',
  };
}

/** A redrawable block at the bottom of the screen: draw() replaces the previous draw exactly. */
function createBlock(output) {
  let drawn = 0;
  const clear = () => { if (drawn) { output.write(`\x1b[${drawn}A\x1b[0J`); drawn = 0; } };
  return {
    clear,
    count: () => drawn,
    draw(lines) {
      const maxH = rowsOf(output) - 1;
      const cols = columnsOf(output);
      const fitted = lines.slice(0, Math.max(1, maxH)).map((l) => fit(l, cols));
      clear();
      output.write(`${fitted.join('\n')}\n`);
      drawn = fitted.length;
    },
  };
}

module.exports = { slideViewport, listRows, moreLines, createBlock, rowsOf, columnsOf };
