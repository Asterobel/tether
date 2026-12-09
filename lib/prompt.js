'use strict';
// Raw-mode terminal I/O: arrow-key menus, line input, single-keystroke overlays, and keypress delegation.
// Interactive terminals only; non-TTY / piped input falls back to plain line reading.
const { StringDecoder } = require('string_decoder');
const { createKeyParser } = require('./keys');
const { createBlock, windowList, rowsOf, columnsOf, watchResize } = require('./listview');
const { GLYPHS, plain, createTheme, supportsColor, keybar, listRow, titleBlock, statusGlyph } = require('./ui');

const ESC = '\x1b[';

function createTerminalIO({ input = process.stdin, output = process.stdout, onExit = null, color = undefined, fullscreen = () => false } = {}) {
  const theme = createTheme(color !== undefined ? color : supportsColor(output));
  let handler = null;
  let closed = false;

  const onKey = (str, key = {}) => {
    if (key.ctrl && key.name === 'c') {
      if (typeof onExit === 'function') { onExit(); return; }
      close();
      output.write('\n');
      process.exit(130);
    }
    if (handler) handler(str, key);
  };
  // Our own parser instead of readline's: readline waits 500 ms to tell a lone Esc from an arrow sequence.
  const parser = createKeyParser();
  const decoder = new StringDecoder('utf8');
  let escTimer = null;
  const dispatch = (keys) => { for (const k of keys) onKey(k.str || '', k); };
  const onData = (chunk) => {
    clearTimeout(escTimer);
    dispatch(parser.feed(typeof chunk === 'string' ? chunk : decoder.write(chunk)));
    if (parser.pending()) { escTimer = setTimeout(() => dispatch(parser.flush()), 40); if (escTimer.unref) escTimer.unref(); }
  };
  input.on('data', onData);
  if (input.isTTY) {
    try { input.setRawMode(true); } catch {}
  }
  input.resume();

  function close() {
    if (closed) return;
    closed = true;
    handler = null;
    clearTimeout(escTimer);
    input.off('data', onData);
    try { if (input.isTTY) input.setRawMode(false); } catch {}
    input.pause();
  }

  /** Installs a temporary keypress handler and returns a restore function. */
  function setHandler(fn) {
    const prev = handler;
    handler = fn;
    return () => { if (handler === fn) handler = prev; };
  }

  const say = (text) => output.write(`${text}\n`);

  /** One line of text. Typing, pasting and Backspace work; Enter submits. */
  function ask(question) {
    return new Promise((resolve) => {
      let buf = '';
      output.write(question);
      const restore = setHandler((str, key) => {
        if (key.name === 'return' || key.name === 'enter') { restore(); output.write('\n'); resolve(buf); return; }
        if (key.name === 'backspace') { if (buf) { buf = buf.slice(0, -1); output.write('\b \b'); } return; }
        if (key.ctrl || key.meta) return;
        if (str && !/[\x00-\x1f\x7f]/.test(str)) { buf += str; output.write(str); }
      });
    });
  }

  /**
   * Arrow-key menu. items: [{ label, note?, detail?: string[] }]. Only the highlighted item's detail is shown.
   * Long lists scroll in a window sized from the terminal height (recomputed on resize); selection wraps.
   * Number keys pick directly when items.length < 10. Resolves with the chosen index, or -1 on Esc/q when cancellable.
   */
  function choose(title, items, { initial = 0, cancellable = false, collapse = true, sub = '' } = {}) {
    return new Promise((resolve) => {
      let i = Math.min(Math.max(initial, 0), Math.max(0, items.length - 1));
      let offset = 0;
      const block = createBlock(output);
      const render = () => {
        const cols = columnsOf(output);
        let details = (items[i] && items[i].detail) || [];
        // Inline: leave room for shell context above the menu (including VS Code's sticky prompt). Full screen: all rows.
        const maxH = rowsOf(output) - (fullscreen() ? 1 : rowsOf(output) >= 15 ? 4 : 1);
        // Layout: title block (title, sub line, rule), blank, list (with its more-lines), details, blank, hint line.
        const head = [...titleBlock(title, sub, cols, theme), ''];
        // Size the window for the tallest detail so the list keeps its height while the highlight moves.
        const detailRows = items.reduce((n, it) => Math.max(n, (it.detail || []).length), 0);
        const cap = fullscreen() ? Infinity : 12;
        let height = maxH - head.length - 2 - detailRows;
        if (height < 3) { details = []; height = maxH - head.length - 2; }
        height = Math.max(1, Math.min(cap, height));
        const win = windowList({ cursor: i, offset, total: items.length, height });
        i = win.cursor; offset = win.offset;
        const lines = [...head];
        if (win.up) lines.push(theme.dim(`  ${GLYPHS.up} ${offset} more`));
        const shown = items.slice(offset, offset + win.items);
        const num = (k) => (items.length < 10 ? `${k + 1}. ` : '');
        const nameWidth = Math.min(28, shown.reduce((n, it, k) => Math.max(n, plain(`${num(offset + k)}${it.label}`).length), 0));
        shown.forEach((it, k) => {
          lines.push(listRow({ selected: offset + k === i, status: statusGlyph(it.status, theme), prefix: num(offset + k), name: it.label, meta: it.meta || it.note || '', nameWidth, width: cols, theme }));
        });
        if (win.down) lines.push(theme.dim(`  ${GLYPHS.down} ${items.length - offset - win.items} more`));
        for (const d of details) lines.push(`    ${theme.dim(d)}`);
        const keys = [[`${GLYPHS.up}/${GLYPHS.down}`, 'navigate'], ['enter', 'select']];
        if (cancellable) keys.push(['esc', 'go back']);
        lines.push('');
        lines.push(keybar(keys, { theme, width: cols }));
        block.draw(lines);
      };
      const finish = (cancelled, result) => {
        restore();
        stopWatching();
        block.clear();
        if (!cancelled && collapse && items[i]) output.write(`${theme.bold(title)}  ${theme.success(GLYPHS.ok)} ${items[i].label}\n`);
        resolve(result);
      };
      const stopWatching = watchResize(output, render);
      render();
      const restore = setHandler((str, key) => {
        if (cancellable && (key.name === 'escape' || str === 'q')) { finish(true, -1); return; }
        if (key.name === 'up' || key.name === 'k') { i = (i + items.length - 1) % items.length; render(); return; }
        if (key.name === 'down' || key.name === 'j' || key.name === 'tab') { i = (i + 1) % items.length; render(); return; }
        const n = Number(str);
        if (str && /^\d$/.test(str) && n >= 1 && n <= items.length && items.length < 10) i = n - 1;
        else if (key.name !== 'return' && key.name !== 'enter') return;
        finish(false, i);
      });
    });
  }

  /** Shows a transient block of lines until Esc/Enter/Space/q/closeKeys is pressed, then erases it cleanly. */
  function showOverlay(lines, { closeKeys = [], onKey = null } = {}) {
    return new Promise((resolve) => {
      // `lines` may be a function: it is asked again whenever the terminal is resized.
      const get = typeof lines === 'function' ? lines : () => lines;
      const fitHeight = (ls) => {
        const maxH = rowsOf(output) - 1;
        if (ls.length <= maxH) return ls;
        // too tall for this terminal: keep the first lines that fit plus the closing hint
        const body = ls.filter((l) => plain(l).trim());
        return [...body.slice(0, Math.max(1, maxH - 2)), '', body[body.length - 1]];
      };
      const block = createBlock(output);
      block.draw(fitHeight(get()));
      const stopWatching = watchResize(output, () => block.draw(fitHeight(get())));
      let over = false;
      const closeSet = new Set(closeKeys.map((k) => k.toLowerCase()));
      const restore = setHandler((str, key = {}) => {
        if (typeof onKey === 'function') {
          // onKey may answer with new lines (or a promise of them): the overlay redraws in place.
          Promise.resolve(onKey(str, key)).then((next) => { if (Array.isArray(next) && !over) block.draw(fitHeight(next)); }).catch(() => {});
        }
        const name = (key.name || str || '').toLowerCase();
        if (name === 'escape' || name === 'return' || name === 'enter' || name === 'space' || name === 'q' || closeSet.has(name)) {
          over = true;
          stopWatching();
          restore();
          block.clear();
          resolve();
        }
      });
    });
  }

  /** Waits for `promise`; meanwhile pressing a key in `keys` ({ r: fn }) runs it. */
  async function waitWithKeys(promise, keys) {
    const restore = setHandler((str, key) => {
      const fn = keys[(key.name || str || '').toLowerCase()];
      if (fn) fn();
    });
    try { return await promise; } finally { restore(); }
  }

  return { ask, say, choose, showOverlay, waitWithKeys, setHandler, close, output, input, theme, interactive: true };
}

module.exports = { createTerminalIO, plain };
