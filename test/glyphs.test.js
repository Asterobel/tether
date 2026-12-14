'use strict';
require('./_env');
// The glyph tokens live in lib/ui.js only. Everything else asks for GLYPHS.<name>; a literal glyph elsewhere would
// ignore the ASCII fallback (TERM=dumb, TETHER_ASCII=1, non-UTF-8 locale).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeGlyphs } = require('../lib/ui');
const listview = require('../lib/listview');

const ROOT = path.join(__dirname, '..');
// The terminal UI files. lib/ui.js (the token module) is the one exception; tools.js and supervisor.js produce text
// for the model, not the terminal, and are out of scope.
const TUI_FILES = ['tether.js', 'lib/cli.js', 'lib/frame.js', 'lib/notify.js', 'lib/session-state.js', 'lib/screen.js', 'lib/prompt.js', 'lib/picker.js', 'lib/projects.js', 'lib/multiselect.js', 'lib/palette.js', 'lib/listview.js', 'lib/activity.js', 'lib/setup.js', 'lib/fullscreen.js', 'lib/modal.js', 'lib/font-workflow.js'];

// Every token character plus the look-alikes that used to be hard-coded (arrows, bullets, pause/warn emoji, ticks).
const GLYPH_CHARS = new Set([
  ...Object.values(makeGlyphs(false)).join(''),
  ...'›→←↑↓✓✔✗✕✖●○▸▶•⏸⚠✅❌⌕─▔╌│↳',
]);
// \uXXXX / \u{...} escapes of the same characters.
const ESCAPE_RE = /\\u(?:\{([0-9a-fA-F]+)\}|([0-9a-fA-F]{4}))/g;

/** Findings in a piece of source: literal glyph characters and escapes of them, ignoring comment-only lines. */
function strayGlyphs(source) {
  const found = [];
  source.split('\n').forEach((raw, i) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(raw)) return;
    const line = raw.replace(/\s\/\/\s.*$/, ''); // a trailing "// comment"
    for (const ch of line) if (GLYPH_CHARS.has(ch) && ch.charCodeAt(0) > 0x7f) found.push({ line: i + 1, what: ch });
    for (const m of line.matchAll(ESCAPE_RE)) {
      const ch = String.fromCodePoint(parseInt(m[1] || m[2], 16));
      if (GLYPH_CHARS.has(ch)) found.push({ line: i + 1, what: m[0] });
    }
  });
  return found;
}

test('no glyph literals or escapes in the terminal UI outside lib/ui.js', () => {
  for (const f of TUI_FILES) {
    const file = path.join(ROOT, f);
    if (!fs.existsSync(file)) continue;
    assert.deepStrictEqual(strayGlyphs(fs.readFileSync(file, 'utf8')), [], `${f} must use GLYPHS tokens, not literals`);
  }
});

test('the glyph guard bites: a stray literal, an escape or an old arrow is reported; comments and ASCII are not', () => {
  assert.strictEqual(strayGlyphs("const x = '✓ done';").length, 1);
  assert.strictEqual(strayGlyphs("const x = '\\u2713 done';").length, 1);
  assert.strictEqual(strayGlyphs("const x = '\\u{2713}';").length, 1);
  assert.strictEqual(strayGlyphs("const x = 'a › b';").length, 1);
  assert.strictEqual(strayGlyphs("const x = '⏸ paused';").length, 1);
  assert.strictEqual(strayGlyphs("const x = 'ok'; // ✓ in a comment").length, 0);
  assert.strictEqual(strayGlyphs(' * ✓ doc line').length, 0);
  assert.strictEqual(strayGlyphs("const x = 'plain ascii -> text';").length, 0);
});

test('windowList: constant height, cursor always visible, no gaps, indicators only when needed (brute force)', () => {
  for (let total = 1; total <= 30; total++) {
    for (let height = 3; height <= 14; height++) {
      let offset = 0;
      const heights = new Set();
      for (const cursor of [...Array(total).keys(), ...[...Array(total).keys()].reverse(), 0]) {
        const w = listview.windowList({ cursor, offset, total, height });
        offset = w.offset;
        const shown = w.up + w.items + w.down;
        if (total >= height) heights.add(shown);
        else assert.strictEqual(shown, total);
        assert.ok(w.cursor >= w.offset && w.cursor < w.offset + w.items, `cursor ${cursor} visible (total ${total}, height ${height})`);
        assert.strictEqual(w.up, w.offset > 0 ? 1 : 0, 'up indicator iff rows are above');
        assert.strictEqual(w.down, w.offset + w.items < total ? 1 : 0, 'down indicator iff rows are below');
        assert.ok(w.offset >= 0 && w.offset + w.items <= total);
      }
      if (total > height) assert.deepStrictEqual([...heights], [height], `constant ${height} lines for ${total} items`);
    }
  }
});

test('windowList is monotonic: moving the cursor down never moves the window up, and vice versa', () => {
  const total = 40, height = 9;
  let offset = 0;
  for (let cursor = 0; cursor < total; cursor++) {
    const w = listview.windowList({ cursor, offset, total, height });
    assert.ok(w.offset >= offset, `down at ${cursor}`);
    offset = w.offset;
  }
  for (let cursor = total - 1; cursor >= 0; cursor--) {
    const w = listview.windowList({ cursor, offset, total, height });
    assert.ok(w.offset <= offset, `up at ${cursor}`);
    offset = w.offset;
  }
});
