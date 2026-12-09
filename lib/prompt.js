'use strict';
// Raw-mode terminal I/O: arrow-key menus, line input, single-keystroke overlays, and keypress delegation.
// Interactive terminals only; non-TTY / piped input falls back to plain line reading.
const { StringDecoder } = require('string_decoder');
const { createKeyParser } = require('./keys');
const { createBlock, slideViewport, moreLines, rowsOf } = require('./listview');
const { GLYPHS, plain, createTheme, supportsColor, keybar } = require('./ui');

const ESC = '\x1b[';

function createTerminalIO({ input = process.stdin, output = process.stdout, onExit = null, color = undefined } = {}) {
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
  function choose(title, items, { initial = 0, cancellable = false, collapse = true } = {}) {
    return new Promise((resolve) => {
      let i = Math.min(Math.max(initial, 0), Math.max(0, items.length - 1));
      let offset = 0;
      const block = createBlock(output);
      const render = () => {
        let details = (items[i] && items[i].detail) || [];
        // Leave room for shell context above the menu (including VS Code's sticky prompt).
        const maxH = rowsOf(output) - (rowsOf(output) >= 15 ? 4 : 1);
        const gap = maxH >= 10 ? 1 : 0;
        let rows = items.length;
        if (rows > 12 || rows + details.length + 2 + gap > maxH) {
          rows = Math.min(12, maxH - 4 - gap - details.length);
          if (rows < 3) { details = []; rows = Math.max(1, Math.min(12, maxH - 4 - gap)); }
        }
        ({ cursor: i, offset } = slideViewport({ cursor: i, offset, total: items.length, rows }));
        const scrolls = items.length > rows;
        const more = moreLines({ offset, rows, total: items.length }, theme);
        const lines = [`  ${theme.bold(title)}`];
        if (scrolls) lines.push(more.up);
        for (let k = offset; k < Math.min(items.length, offset + rows); k++) {
          const it = items[k];
          const num = items.length < 10 ? `${k + 1}. ` : '';
          const note = it.note ? theme.dim(`  ${it.note}`) : '';
          lines.push(k === i ? `  ${theme.cyan(`${GLYPHS.arrow} ${num}${it.label}`)}${note}` : `    ${num}${it.label}${note}`);
        }
        if (scrolls) lines.push(more.down);
        for (const d of details) lines.push(`      ${theme.dim(d)}`);
        const keys = [[`${GLYPHS.up}${GLYPHS.down}`, 'move'], ['enter', 'select']];
        if (items.length < 10) keys.push([`1-${items.length}`, 'pick']);
        if (cancellable) keys.push(['esc', 'cancel']);
        if (gap) lines.push('');
        lines.push(keybar(keys, { indent: 2, theme }));
        block.draw(lines);
      };
      const finish = (cancelled, result) => {
        restore();
        if (output.off) output.off('resize', render);
        block.clear();
        if (!cancelled && collapse && items[i]) output.write(`  ${theme.bold(title)}  ${theme.green(GLYPHS.ok)} ${items[i].label}\n`);
        resolve(result);
      };
      if (output.on) output.on('resize', render);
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

  /** Shows a transient block of lines until any key is pressed (or Esc/Enter/Space/q/closeKeys), then erases it exactly. */
  function showOverlay(lines, { closeKeys = [], anyKey = false } = {}) {
    return new Promise((resolve) => {
      const maxH = rowsOf(output) - 1;
      let shown = lines;
      if (shown.length > maxH) { // too tall for this terminal: keep the first lines that fit plus the closing hint
        const body = shown.filter((l) => plain(l).trim());
        shown = [...body.slice(0, Math.max(1, maxH - 1)), body[body.length - 1]];
      }
      const block = createBlock(output);
      block.draw(shown);
      const closeSet = new Set(closeKeys.map((k) => k.toLowerCase()));
      const restore = setHandler((str, key) => {
        const name = (key.name || str || '').toLowerCase();
        if (anyKey || name === 'escape' || name === 'return' || name === 'enter' || name === 'space' || name === 'q' || closeSet.has(name)) {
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
