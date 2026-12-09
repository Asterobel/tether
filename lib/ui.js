'use strict';
// Shared minimalist TUI primitives: NO_COLOR/TTY-aware styling, single-cell glyphs,
// auto-aligned key-value blocks, compact keybars, and unified 24-hour timestamps.

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

function plain(s) {
  return String(s == null ? '' : s).replace(ANSI_RE, '');
}

/** Colour only on a real terminal; NO_COLOR (non-empty, per no-color.org) and TERM=dumb always win. */
function supportsColor(stream = process.stdout, env = process.env) {
  if (env.NO_COLOR) return false;
  if (env.FORCE_COLOR === '0') return false;
  if (env.TERM === 'dumb') return false;
  if (env.FORCE_COLOR) return true;
  return !!(stream && stream.isTTY);
}

function createTheme(enabled = supportsColor()) {
  const wrap = (code) => (s) => (enabled ? `\x1b[${code}m${s}\x1b[0m` : String(s));
  return {
    enabled,
    bold: wrap(1),
    dim: wrap(2),
    red: wrap(31),
    green: wrap(32),
    yellow: wrap(33),
    cyan: wrap(36),
    magenta: wrap(35),
  };
}

/** Single-cell glyphs; plain ASCII stand-ins when the terminal cannot show them (TERM=dumb). */
function makeGlyphs(ascii) {
  return ascii
    ? { dot: '*', pause: '|', ring: 'o', arrow: '>', caret: '>', ok: '+', err: 'x', sep: '|', ellipsis: '...', up: '^', down: 'v' }
    : { dot: '\u25cf', pause: '\u23f8', ring: '\u25cb', arrow: '\u203a', caret: '\u25b8', ok: '\u2713', err: '\u2715', sep: '\u00b7', ellipsis: '\u2026', up: '\u2191', down: '\u2193' };
}
const GLYPHS = makeGlyphs(process.env.TERM === 'dumb');

/** Cuts a line to the terminal width minus one (so it never wraps), keeping colour codes intact. */
function fit(line, columns = 100) {
  const width = Math.max(8, (columns || 100) - 1);
  if (plain(line).length <= width) return line;
  const keep = width - GLYPHS.ellipsis.length;
  let out = '';
  let n = 0;
  let styled = false;
  for (const tok of String(line).match(/\x1b\[[0-9;?]*[ -/]*[@-~]|[^\x1b]|\x1b/gu) || []) {
    if (tok.length > 1 || tok === '\x1b') { out += tok; styled = true; continue; }
    if (n >= keep) continue;
    out += tok; n++;
  }
  return `${out}${GLYPHS.ellipsis}${styled ? '\x1b[0m' : ''}`;
}

/** Unified 24-hour HH:MM:SS clock. */
function time24(ts = Date.now()) {
  const d = ts instanceof Date ? ts : new Date(ts);
  return d.toTimeString().slice(0, 8);
}

/** One event line: 2-space gutter, HH:MM:SS, one glyph cell, text. A theme dims only the clock. */
function stamp(ts, glyph, text, theme = null) {
  const clock = theme ? theme.dim(time24(ts)) : time24(ts);
  return `  ${clock}  ${glyph}  ${text}`;
}

/** Compact duration: "18ms", "1.4s". */
function duration(ms) {
  if (!Number.isFinite(ms)) return '';
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Renders aligned key-value rows: [[key, value], ...]. Falsy rows are skipped.
 * Every label pads to the widest key (at least `minWidth`), keeping one clean grid.
 */
function kv(rows, { indent = 2, minWidth = 8, gap = 2, theme = createTheme() } = {}) {
  const valid = rows.filter((r) => Array.isArray(r) && r.length >= 2 && r[1] !== undefined && r[1] !== null && r[1] !== '');
  if (!valid.length) return [];
  const width = Math.max(minWidth, ...valid.map(([k]) => plain(k).length));
  const pad = ' '.repeat(indent);
  const sep = ' '.repeat(gap);
  return valid.map(([k, v]) => {
    const label = String(k).padEnd(width);
    return `${pad}${theme.dim(label)}${sep}${v}`;
  });
}

/** Compact single-line shortcut bar: [['h', 'help'], ['p', 'pause'], ...]. */
function keybar(pairs, { indent = 2, theme = createTheme(), width = Infinity } = {}) {
  const pad = ' '.repeat(indent);
  const sep = theme.dim(`  ${GLYPHS.sep}  `);
  const build = (ps) => pad + ps.map(([k, label]) => `${theme.bold(k)} ${theme.dim(label)}`).join(sep);
  // Narrow terminal: drop hints from the right, but never the way out (esc, ctrl+c).
  let list = pairs.slice();
  while (list.length > 1 && plain(build(list)).length > width - 1) {
    let i = list.length - 1;
    while (i >= 0 && (list[i][0] === 'esc' || list[i][0] === 'ctrl+c')) i--;
    if (i < 0) break;
    list.splice(i, 1);
  }
  return build(list);
}

module.exports = {
  ANSI_RE,
  GLYPHS,
  makeGlyphs,
  stamp,
  plain,
  supportsColor,
  createTheme,
  fit,
  time24,
  duration,
  kv,
  keybar,
};
