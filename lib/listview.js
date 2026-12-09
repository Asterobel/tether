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

/**
 * Hidden-item counts for a window, as one dim string for a line that is always printed (the title): "↑ 3 · ↓ 5 more".
 * Empty when nothing is hidden. No reserved blank rows, so the list never changes height while it scrolls.
 */
function windowCounts({ offset, rows, total }, theme) {
  const above = offset;
  const below = Math.max(0, total - offset - rows);
  if (!above && !below) return '';
  const parts = [];
  if (above) parts.push(`${GLYPHS.up} ${above}`);
  if (below) parts.push(`${GLYPHS.down} ${below}`);
  const text = `${parts.join(` ${GLYPHS.sep} `)} more`;
  return theme ? theme.dim(text) : text;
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

module.exports = { slideViewport, listRows, windowCounts, createBlock, rowsOf, columnsOf };
