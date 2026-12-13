'use strict';
// The one owner of the terminal's alternate screen and shared differential frame buffer.
// Enter once on an interactive terminal, leave exactly once on every exit path (normal quit, signals, thrown errors,
// process.exit). Never active when stdout or stdin is not a TTY, or when colour is off (NO_COLOR, TERM=dumb): those
// terminals keep the plain inline output.
//
// Anti-flash architecture:
// - Both Home (`fsx.paint`) and fullscreen overlays (`createBlock.draw`) share `output.tetherFrame` so switching
//   screens diffs directly into the new view without ever emitting an intermediate blank `\x1b[2J` frame.
// - Row updates perform column-span diffing so an Activity event on the left half of a split row never erases or
//   rewrites unchanged Status columns (such as `Last Active  Now`) on the right half of that same row.
// - Multi-cell updates are wrapped in Synchronized Output (`\x1b[?2026h`...`\x1b[?2026l`) on capable TTYs.
const { supportsColor, SINGLE_CELL } = require('./ui');

const ENTER = '\x1b[?1049h\x1b[2J\x1b[H\x1b[?25l'; // alternate screen, clear, home, hide the cursor
const LEAVE = '\x1b[?25h\x1b[?1049l'; // show the cursor, back to the original screen (scrollback untouched)
const SYNC_START = '\x1b[?2026h';
const SYNC_END = '\x1b[?2026l';

const RESIZE_SETTLE_MS = 20;
const ANSI_SPLIT_RE = /(\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b)/g;
const GRAPHEME_SEG = typeof Intl !== 'undefined' && Intl.Segmenter
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;
const ZERO_WIDTH_RE = /^[\p{Mn}\p{Me}\p{Cf}\u200B-\u200D\uFEFF]+$/u;
const EMOJI_WIDE_RE = /\p{Extended_Pictographic}/u;

function isWideCodePoint(cp) {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/** Terminal cell width of a single grapheme cluster (0, 1, or 2). Nerd Font PUA glyphs are 1-cell. */
function graphemeWidth(g) {
  if (!g) return 0;
  const cp = g.codePointAt(0);
  if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return 0;
  if (ZERO_WIDTH_RE.test(g)) return 0;
  if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return 2;
  if (isWideCodePoint(cp)) return 2;
  // Emoji presentation (but not text-presentation symbols or Nerd Font PUA).
  if (!g.includes('\uFE0E') && (/\p{Emoji_Presentation}/u.test(g) || g.includes('\u20E3'))) return 2;
  if (g.includes('\uFE0F') && EMOJI_WIDE_RE.test(g)) return 2;
  return 1;
}

/** True when a line contains non-SGR escape sequences or raw control chars unsafe for column-span diffing. */
function hasUnsafeControl(line) {
  const s = String(line || '');
  if (/[\r\n\t\b\x00-\x08\x0b-\x1a\x1c-\x1f\x7f]/.test(s)) return true;
  const matches = s.match(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b/g);
  if (!matches) return false;
  for (const m of matches) {
    if (!m.startsWith('\x1b[') || !m.endsWith('m')) return true;
  }
  return false;
}

function shouldUse({ input = process.stdin, output = process.stdout, env = process.env } = {}) {
  if (env.TETHER_ALTSCREEN === '0') return false; // escape hatch: keep the old inline screen
  return !!(input && input.isTTY && output && output.isTTY) && supportsColor(output, env);
}

/** Splits an ANSI-styled line into column-indexed `{ sgr, ch, width, cont? }` cells for exact column-span diffing. */
function styledCells(line) {
  const cells = [];
  let sgr = '';
  for (const part of String(line || '').split(ANSI_SPLIT_RE)) {
    if (!part) continue;
    if (part.startsWith('\x1b[')) {
      if (part.endsWith('m')) sgr = (part === '\x1b[0m' || part === '\x1b[m') ? '' : (sgr + part);
      continue;
    }
    if (part === '\x1b') continue;
    if (SINGLE_CELL.test(part)) {
      for (const ch of part) cells.push({ sgr, ch, width: 1 });
      continue;
    }
    const segments = GRAPHEME_SEG ? GRAPHEME_SEG.segment(part) : [...part].map((segment) => ({ segment }));
    for (const { segment: g } of segments) {
      const w = graphemeWidth(g);
      if (w === 0) {
        if (cells.length > 0 && !cells[cells.length - 1].cont) cells[cells.length - 1].ch += g;
        continue;
      }
      cells.push({ sgr, ch: g, width: w });
      if (w === 2) cells.push({ sgr, ch: '', width: 0, cont: true });
    }
  }
  return cells;
}

/**
 * Renders a slice `[start..end]` (inclusive) of column-indexed `styledCells` back into an ANSI string.
 * Contract: assumes terminal SGR is reset (`''`) at slice entry and guarantees SGR is reset (`''`) at slice exit
 * so no style ever leaks into adjacent cells or subsequent diffs, with zero redundant resets on unstyled spans.
 */
function renderCellSlice(cells, start, end) {
  let out = '';
  let curSgr = '';
  for (let i = start; i <= end; i++) {
    const c = cells[i];
    if (c.cont) continue;
    if (c.sgr !== curSgr) {
      if (!c.sgr) out += '\x1b[0m';
      else out += curSgr ? `\x1b[0m${c.sgr}` : c.sgr;
      curSgr = c.sgr;
    }
    out += c.ch;
  }
  if (curSgr) out += '\x1b[0m';
  return out;
}

function cellEqual(a, b) {
  return a.ch === b.ch && a.sgr === b.sgr && a.width === b.width && !!a.cont === !!b.cont;
}

/**
 * Computes minimal terminal output to transition row `rowIdx` (0-based) from `prevLine` to `nextLine`.
 * When `prevLine` and `nextLine` have the same visible cell width and contain no unsafe control sequences,
 * writes ONLY the changed horizontal cell span `[first..last]` (expanded so wide chars are never split)
 * without emitting `\x1b[K`. Falls back safely to full-row repaint otherwise.
 */
function diffRow(rowIdx, prevLine, nextLine) {
  if (prevLine === nextLine) return '';
  const row = rowIdx + 1;
  const fullRow = () => {
    const hasEsc = nextLine && nextLine.includes('\x1b[');
    const tailReset = hasEsc && !nextLine.endsWith('\x1b[0m') ? '\x1b[0m' : '';
    return `\x1b[${row};1H${nextLine}${tailReset}\x1b[K`;
  };
  if (prevLine === undefined || prevLine === null) return fullRow();
  // Common case: only text inside one style run changed. Prove that raw
  // offsets correspond to cell offsets and that no escape crosses the span.
  if (prevLine.length === nextLine.length) {
    let start = 0, end = nextLine.length;
    while (start < end && prevLine[start] === nextLine[start]) start++;
    while (end > start && prevLine[end - 1] === nextLine[end - 1]) end--;
    const prefix = nextLine.slice(0, start);
    const oldText = prevLine.slice(start, end);
    const text = nextLine.slice(start, end);
    const suffix = nextLine.slice(end);
    // Only a simple printable suffix boundary or a complete SGR can follow.
    // Combining marks, selectors and split escapes take the grapheme path.
    const sameWidth = (SINGLE_CELL.test(oldText) && SINGLE_CELL.test(text)) ||
      (oldText.length === 1 && /^[\u4e00-\u9fff]$/.test(oldText) && /^[\u4e00-\u9fff]$/.test(text));
    if (sameWidth &&
        (!suffix || SINGLE_CELL.test(suffix[0]) || suffix.startsWith('\x1b['))) {
      if (SINGLE_CELL.test(prefix) && SINGLE_CELL.test(suffix)) {
        return `\x1b[${row};${start + 1}H${text}`;
      }
      let style = '';
      const before = prefix.replace(/\x1b\[[0-9;]*m/g, token => {
        style = token === '\x1b[0m' || token === '\x1b[m' ? '' : style + token;
        return '';
      });
      if (SINGLE_CELL.test(before) && !hasUnsafeControl(suffix)) {
        return `\x1b[${row};${before.length + 1}H${style}${text}${style ? '\x1b[0m' : ''}`;
      }
    }
  }
  if (hasUnsafeControl(prevLine) || hasUnsafeControl(nextLine)) return fullRow();
  const a = styledCells(prevLine);
  const b = styledCells(nextLine);
  if (a.length !== b.length || a.length === 0) return fullRow();
  let first = 0;
  while (first < a.length && cellEqual(a[first], b[first])) first++;
  if (first === a.length) return '';
  let last = a.length - 1;
  while (last > first && cellEqual(a[last], b[last])) last--;
  // Never split a 2-cell wide character at either boundary of the dirty span.
  if (first > 0 && (b[first].cont || a[first].cont)) first--;
  if (last + 1 < b.length && (b[last].width === 2 || a[last].width === 2)) last++;
  const slice = renderCellSlice(b, first, last);
  return `\x1b[${row};${first + 1}H${slice}`;
}

/**
 * Paints `lines` onto `output` differentially against the shared `output.tetherFrame` cache.
 * Returns the number of bytes written (0 when frame is identical).
 */
function paintFrame(output, lines, { rows = (output && output.rows) || 24, sync = true } = {}) {
  if (!output) return 0;
  const prev = Array.isArray(output.tetherFrame) ? output.tetherFrame : (output.tetherFrame = []);
  let body = '';
  for (let i = 0; i < rows; i++) {
    const nextLine = lines[i] || '';
    if (prev[i] === nextLine) continue;
    body += diffRow(i, prev[i], nextLine);
  }
  if (!body) return 0;
  const useSync = sync && !!(output.isTTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb');
  const payload = useSync ? `${SYNC_START}${body}${SYNC_END}` : body;
  try {
    output.write(payload);
  } catch (error) {
    output.tetherFrame = [];
    if (useSync) { try { output.write(SYNC_END); } catch {} }
    throw error;
  }
  output.tetherFrame = lines.slice(0, rows);
  while (output.tetherFrame.length < rows) output.tetherFrame.push('');
  return Buffer.byteLength(payload, 'utf8');
}

/**
 * onError(text) shows an error inside the session; every console.error made while the screen is up is also kept and
 * printed after the original screen is back, so a failure message is never lost with the alternate screen.
 */
function createFullscreen({ input = process.stdin, output = process.stdout, env = process.env, proc = process, cons = console, onError = null } = {}) {
  let entered = false;
  let left = false;
  let redraw = null;
  const deferred = [];
  const origError = cons.error;

  const rows = () => output.rows || 24;
  const cols = () => output.columns || 80;
  // Resizes settle for a moment (the last size wins), then the screen is cleared once, the home frame redraws and open
  // screens (watching 'tether-resize') lay themselves out again at the new size.
  let resizeTimer = null;
  const settle = () => {
    resizeTimer = null;
    if (left) return;
    output.tetherFrame = [];
    // Every overlay's cached rows become invalid, even on a same-size resize.
    output.tetherScreenEpoch = (output.tetherScreenEpoch || 0) + 1;
    output.write('\x1b[2J\x1b[H');
    if (redraw) redraw();
    output.emit('tether-resize');
  };
  const onResize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(settle, RESIZE_SETTLE_MS);
    if (resizeTimer.unref) resizeTimer.unref();
  };
  const onUncaught = (e) => { leave(); cons.error(e && e.stack ? e.stack : e); proc.exit(1); };

  function leave() {
    if (!entered || left) return false;
    left = true;
    clearTimeout(resizeTimer);
    output.tetherFullscreen = false;
    output.tetherFrame = [];
    if (output.off) output.off('resize', onResize);
    if (proc.off) { proc.off('exit', leave); proc.off('uncaughtException', onUncaught); proc.off('unhandledRejection', onUncaught); }
    cons.error = origError;
    try { output.write(LEAVE); } catch {}
    try { if (input && input.isTTY && input.setRawMode) input.setRawMode(false); } catch {}
    for (const t of deferred.splice(0)) cons.error(t);
    return true;
  }

  return {
    active: () => entered && !left,
    /** Switches to the alternate screen. Returns false (and does nothing) when this terminal should stay inline. */
    enter() {
      if (entered || !shouldUse({ input, output, env })) return false;
      entered = true;
      output.tetherFrame = [];
      output.write(ENTER);
      output.tetherFullscreen = true; // lets lists and blocks know to follow 'tether-resize' and show the too-small notice
      if (output.on) output.on('resize', onResize);
      proc.on('exit', leave);
      proc.on('uncaughtException', onUncaught);
      proc.on('unhandledRejection', onUncaught); // Node would print it onto the alternate screen, where it is lost on exit
      cons.error = (...a) => {
        const text = a.map((x) => (x && x.stack ? x.stack : String(x))).join(' ');
        deferred.push(text);
        if (onError) onError(text);
      };
      return true;
    },
    leave,
    /** Called after a resize, once the screen is cleared: draw everything again at the new size. */
    setRedraw(fn) { redraw = fn; },
    /** Paints exactly one frame: row i of `lines` goes to terminal row i; unchanged rows/columns are not rewritten. */
    paint(lines) {
      if (!entered || left) return 0;
      return paintFrame(output, lines, { rows: rows() });
    },
    /** Invalidates frame cache without flashing a blank screen; use `hard: true` only when an explicit clear is required. */
    clear({ hard = false } = {}) {
      if (hard) {
        output.tetherFrame = [];
        if (entered && !left) output.write('\x1b[2J\x1b[H');
      }
    },
    rows, cols,
  };
}

module.exports = { renderCellSlice, createFullscreen, shouldUse, paintFrame, diffRow, styledCells, ENTER, LEAVE, SYNC_START, SYNC_END };
