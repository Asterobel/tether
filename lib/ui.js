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

/**
 * Colour roles (16-colour ANSI only, docs/design/tui.md section 2): accent cyan, success green, warning yellow,
 * error red, dim = faint. Bold and inverse are not colour: they stay when only NO_COLOR is set on a terminal.
 * Every colour is paired with a glyph or a word by the callers.
 */
function createTheme(enabled = supportsColor(), { styled } = {}) {
  const keepStyle = styled !== undefined ? styled : (!enabled && !!process.stdout.isTTY && process.env.TERM !== 'dumb');
  const wrap = (code, always = false) => (s) => ((enabled || (always && keepStyle)) ? `\x1b[${code}m${s}\x1b[0m` : String(s));
  const theme = {
    enabled,
    bold: wrap(1, true),
    inverse: wrap(7, true),
    dim: wrap(2),
    red: wrap(31),
    green: wrap(32),
    yellow: wrap(33),
    blue: wrap(34),
    magenta: wrap(35),
    cyan: wrap(36),
    selected: (s) => (enabled ? `\x1b[48;5;23m\x1b[97m${s}\x1b[0m` : (keepStyle ? `\x1b[7m${s}\x1b[0m` : String(s))),
  };
  return { ...theme, accent: theme.cyan, success: theme.green, warning: theme.yellow, error: theme.red };
}

/** ASCII glyphs for TERM=dumb, TETHER_ASCII=1, or a locale that is not UTF-8 (not on Windows, which is always UTF-16 here). */
function useAscii(env = process.env, platform = process.platform) {
  if (env.TERM === 'dumb' || env.TETHER_ASCII === '1') return true;
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || '';
  return platform !== 'win32' && locale !== '' && !/utf-?8/i.test(locale);
}

/**
 * THE glyph tokens (docs/design/tui.md section 2). Every glyph the interface draws comes from here, never a literal
 * elsewhere (test/glyphs.test.js guards that). Single cell, no emoji presentation; ASCII stand-ins on plain terminals.
 */
function makeGlyphs(ascii) {
  return ascii
    ? {
      pointer: '>', ok: '+', err: 'x', dot: '*', ring: 'o', up: '^', down: 'v', left: '<', right: '>', result: '\\',
      rule: '-', hline: '-', dashed: '-', gutter: '|', sep: '-', ellipsis: '...', search: '/', times: 'x', arrow: '->',
      tl: '+', tr: '+', bl: '+', br: '+', jT: '+', jB: '+', jL: '+', jR: '+', jX: '+',
      dir: 'd', drive: '=', link: '@', code: '#', config: '*', doc: '~', exec: '!', hidden: '.', file: '-',
      treeMid: '|', treeEnd: '\\', dash: '-',
    }
    : {
      pointer: '\u276f', ok: '\u2713', err: '\u2717', dot: '\u25cf', ring: '\u25cb', up: '\u2191', down: '\u2193', left: '\u2190', right: '\u2192', result: '\u23bf',
      rule: '\u2594', hline: '\u2500', dashed: '\u254c', gutter: '\u2502', sep: '\u00b7', ellipsis: '\u2026', search: '\u2315', times: '\u00d7', arrow: '\u2192',
      tl: '\u256d', tr: '\u256e', bl: '\u2570', br: '\u256f', jT: '\u252c', jB: '\u2534', jL: '\u251c', jR: '\u2524', jX: '\u253c',
      dir: '\u25a3', drive: '\u25c8', link: '\u21b3', code: '\u25c7', config: '\u2299', doc: '\u2261', exec: '\u2726', hidden: '\u25cc', file: '\u25e6',
      treeMid: '\u251c', treeEnd: '\u2570', dash: '\u2014',
    };
}
const GLYPHS = makeGlyphs(useAscii());

/** A dim full-width rule (one cell short of the width, so no terminal wraps it). */
function rule(width = 80, theme = createTheme(false), glyph = GLYPHS.rule) {
  return theme.dim(glyph.repeat(Math.max(1, (width || 80) - 1)));
}

/** Gutter lines for quoted text (URLs, commands, the code): "  \u2502 text". */
function gutter(lines, theme = createTheme(false)) {
  return lines.map((l) => (l === '' ? `  ${theme.dim(GLYPHS.gutter)}` : `  ${theme.dim(GLYPHS.gutter)} ${l}`));
}

/**
 * One list row, left to right: pointer (2 cells), status (2 cells), bold name padded to `nameWidth`, dim metadata
 * (starts at a fixed column). Truncated to `width`: the metadata goes first, then the name; never wraps.
 * item: { name, status?: styled glyph, meta?: text, prefix?: text before the name }.
 */
function listRow({ selected = false, status = '', name = '', meta = '', prefix = '', nameWidth = 0, width = 80, theme = createTheme(false) }) {
  const lead = status ? `${status} ` : '';
  const head = plain(lead).length;
  const label = `${prefix}${name}`;
  const nameCell = Math.max(nameWidth, plain(label).length);
  let shownName = label;
  let shownMeta = meta;
  const avail = Math.max(8, width - 1) - head;
  if (shownMeta) {
    // The metadata is cut first; on a narrow row it goes altogether before the name is shortened.
    const room = avail - nameCell - 2;
    if (room < 8) shownMeta = '';
    else if (plain(shownMeta).length > room) shownMeta = `${plain(shownMeta).slice(0, room - GLYPHS.ellipsis.length)}${GLYPHS.ellipsis}`;
  }
  if (plain(shownName).length > avail) shownName = `${plain(shownName).slice(0, Math.max(1, avail - GLYPHS.ellipsis.length))}${GLYPHS.ellipsis}`;
  const pad = ' '.repeat(Math.max(0, nameCell - plain(shownName).length));
  const row = `${lead}${shownName}${shownMeta ? `${pad}  ${shownMeta}` : ''}`;
  const { padCell, clipCell } = require('./frame');
  return selected ? theme.selected(padCell(plain(row), width - 1)) : clipCell(row, width - 1);
}

/** The status column glyph for a list item: 'ok' (done), 'dot' (live), 'ring' (idle), 'err' (failed), or blank. */
function statusGlyph(kind, theme = createTheme(false)) {
  if (kind === 'ok') return theme.success(GLYPHS.ok);
  if (kind === 'dot') return theme.success(GLYPHS.dot);
  if (kind === 'ring') return theme.dim(GLYPHS.ring);
  if (kind === 'err') return theme.error(GLYPHS.err);
  return '';
}

/** Bold title with an optional dim line under it, a blank line, then a full-width top-aligned rule (its cell carries the gap below). */
function titleBlock(title, sub, width, theme = createTheme(false)) {
  return [theme.bold(title), ...(sub ? [theme.dim(sub)] : []), '', rule(width, theme)];
}

/** Cuts a line to the terminal width minus one (so it never wraps), keeping colour codes intact. */
function fit(line, columns = 100) {
  const width = Math.max(8, (columns || 100) - 1);
  return require('./frame').clipCell(line, width);
}

/** Unified 24-hour HH:MM:SS clock. */
function time24(ts = Date.now()) {
  const d = ts instanceof Date ? ts : new Date(ts);
  return d.toTimeString().slice(0, 8);
}

/** One event line: HH:MM:SS (dim), two spaces, one glyph cell, a space, text. Flush left. */
function stamp(ts, glyph, text, theme = null) {
  const clock = theme ? theme.dim(time24(ts)) : time24(ts);
  return `${clock}  ${glyph}  ${text}`;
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

/**
 * The hint line (section 5): "key to verb", joined by " · ", all dim. A pair is [key, text] or [key, text, word] where
 * word replaces "to" ("h for help", "enter when done"). Flush left.
 */
function keybar(pairs, { indent = 0, theme = createTheme(), width = Infinity } = {}) {
  const pad = ' '.repeat(indent);
  const sep = ` ${GLYPHS.sep} `;
  const build = (ps) => pad + theme.dim(ps.map(([k, label, word = 'to']) => `${k} ${word} ${label}`).join(sep));
  // Narrow terminal: drop hints from the right, but never the way out (esc, ctrl+c).
  let list = pairs.slice();
  while (list.length > 1 && plain(build(list)).length > width) { // the hint line may use the full width: nothing follows it
    let i = list.length - 1;
    while (i >= 0 && (list[i][0] === 'esc' || list[i][0] === 'ctrl+c' || list[i][3] === true)) i--; // a 4th element `true` pins a hint
    if (i < 0) break;
    list.splice(i, 1);
  }
  return build(list);
}

// Fast path for printable ASCII, Latin-1 except soft hyphen, text symbols and BMP private use.
// Printable text and known narrow UI glyphs. Let the cluster path handle
// other symbols, presentation selectors and user-supplied private-use icons.
const SINGLE_CELL = /^[\x20-\x7e\xa0-\xac\xae-\xff\u2013\u2014\u2018\u2019\u201c\u201d\u2026\u2190-\u2193\u21b3\u2261\u2299\u2315\u23bf\u2500-\u257f\u2594\u25b8\u25c7\u25c8\u25cb\u25cc\u25cf\u25e6\u2713\u2717\u2726\u276f]*$/;

module.exports = {
  SINGLE_CELL,
  ANSI_RE,
  GLYPHS,
  makeGlyphs,
  useAscii,
  rule,
  gutter,
  listRow,
  statusGlyph,
  titleBlock,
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
