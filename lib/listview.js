'use strict';
// One layout engine for every list on the terminal (choosers, folder picker, overlays): a sliding window sized from the
// terminal height, lines cut to the width so nothing wraps, and an erase that counts exactly what was printed.
const { fit, plain } = require('./ui');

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

/**
 * A window onto a long list inside a FIXED number of lines (`height`): "↑ N more" takes a line above while scrolled and
 * "↓ N more" a line below while more follow; the items take the rest. So the block is the same height at the top, in
 * the middle and at the bottom, and no blank row is ever reserved. Keeps `cursor` visible.
 * Returns { cursor, offset, items, up, down } (items = how many list rows are shown, up/down = indicator lines used).
 */
function windowList({ cursor, offset, total, height }) {
  const cur = Math.min(Math.max(0, cursor), Math.max(0, total - 1));
  if (total <= height) return { cursor: cur, offset: 0, items: total, up: 0, down: 0 };
  let off = Math.max(0, offset);
  let shape = { items: height, up: 0, down: 0 };
  for (let pass = 0; pass < 6; pass++) {
    const up = off > 0 ? 1 : 0;
    const down = off + (height - up) < total ? 1 : 0;
    const items = Math.max(1, height - up - down);
    shape = { items, up, down };
    if (cur < off) off = cur;
    else if (cur >= off + items) off = cur - items + 1;
    else break;
  }
  const up = off > 0 ? 1 : 0;
  const down = off + (height - up) < total ? 1 : 0;
  const items = Math.max(1, height - up - down);
  off = Math.max(0, Math.min(off, total - items));
  shape = { items, up: off > 0 ? 1 : 0, down: off + items < total ? 1 : 0 };
  return { cursor: cur, offset: off, ...shape };
}

const MIN_COLS = 30;
const MIN_ROWS = 7;
/** Full screen only: a window this small cannot hold a layout, so a screen shows one centred line instead. */
const tooSmall = (output) => !!(output && output.tetherFullscreen) && (columnsOf(output) < MIN_COLS || rowsOf(output) < MIN_ROWS);
/** The "make the window larger" frame: `rows` lines, the message centred (cut to fit). */
function tooSmallFrame(rows, cols) {
  const msg = fit('make the window larger', Math.max(9, cols));
  const mid = Math.max(0, Math.floor((rows - 1) / 2));
  const lines = Array.from({ length: rows }, () => '');
  lines[mid] = ' '.repeat(Math.max(0, Math.floor((cols - plain(msg).length) / 2))) + msg;
  return lines;
}

/**
 * Calls fn when the terminal size has settled. Full screen: after the owner's debounce and full clear ('tether-resize');
 * inline: on every 'resize'. Returns the function that stops listening.
 */
function watchResize(output, fn) {
  if (!output || !output.on) return () => {};
  const ev = output.tetherFullscreen ? 'tether-resize' : 'resize';
  output.on(ev, fn);
  return () => { if (output.off) output.off(ev, fn); };
}

/** A redrawable block: absolute diffed rows in fullscreen mode, or cursor-up erase in inline mode. */
function createBlock(output) {
  let drawn = 0;
  let prev = [];
  let epoch = output.tetherScreenEpoch;
  let msg = false;
  const clear = () => {
    if (output && output.tetherFullscreen) {
      prev = [];
      drawn = 0;
      msg = false;
      output.write('\x1b[2J\x1b[H');
      return;
    }
    if (drawn) { output.write(`\x1b[${drawn}A\x1b[0J`); drawn = 0; }
  };
  return {
    clear,
    count: () => drawn,
    draw(lines) {
      if (tooSmall(output)) {
        const frame = tooSmallFrame(rowsOf(output), columnsOf(output));
        output.write(`\x1b[2J\x1b[H${frame.map((l, i) => (l ? `\x1b[${i + 1};1H${l}` : '')).join('')}\x1b[H`);
        drawn = 0; prev = []; msg = true;
        return;
      }
      if (output && output.tetherFullscreen) {
        if (epoch !== output.tetherScreenEpoch) {
          epoch = output.tetherScreenEpoch;
          prev = [];
        }
        if (msg) { output.write('\x1b[2J\x1b[H'); prev = []; msg = false; }
        const n = rowsOf(output);
        const cols = columnsOf(output);
        const fitted = lines.slice(0, n).map((l, i, all) => fit(l, i === all.length - 1 ? cols + 1 : cols));
        let frame = '';
        for (let i = 0; i < n; i++) {
          const l = fitted[i] || '';
          if (prev[i] === l) continue;
          frame += `\x1b[${i + 1};1H${l}\x1b[K`;
          prev[i] = l;
        }
        if (frame) output.write(frame);
        drawn = fitted.length;
        return;
      }
      if (msg) { output.write('\x1b[2J\x1b[H'); drawn = 0; msg = false; }
      const maxH = rowsOf(output) - 1;
      const cols = columnsOf(output);
      // The last line is the hint line: it may use the full width.
      const fitted = lines.slice(0, Math.max(1, maxH)).map((l, i, all) => fit(l, i === all.length - 1 ? cols + 1 : cols));
      clear();
      output.write(`${fitted.join('\n')}\n`);
      drawn = fitted.length;
    },
  };
}

module.exports = { slideViewport, windowList, createBlock, rowsOf, columnsOf, tooSmall, tooSmallFrame, watchResize, MIN_COLS, MIN_ROWS };
