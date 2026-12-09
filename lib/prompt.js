'use strict';
// Raw-mode terminal I/O: arrow-key menus, line input, single-keystroke overlays, and keypress delegation.
// Interactive terminals only; non-TTY / piped input falls back to plain line reading.
const readline = require('readline');
const { GLYPHS, plain, fit, createTheme, supportsColor, keybar } = require('./ui');

const ESC = '\x1b[';

function createTerminalIO({ input = process.stdin, output = process.stdout, onExit = null, color = undefined } = {}) {
  readline.emitKeypressEvents(input);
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
  input.on('keypress', onKey);
  if (input.isTTY) {
    try { input.setRawMode(true); } catch {}
  }
  input.resume();

  function close() {
    if (closed) return;
    closed = true;
    handler = null;
    input.off('keypress', onKey);
    try { if (input.isTTY) input.setRawMode(false); } catch {}
    input.pause();
  }

  /** Installs a temporary keypress handler and returns a restore function. */
  function setHandler(fn) {
    const prev = handler;
    handler = fn;
    return () => { if (handler === fn) handler = prev; };
  }

  const fitLine = (line) => fit(line, output.columns || 100);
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
   * Number keys pick directly when items.length < 10. Resolves with chosen index, or -1 if cancellable and Esc pressed.
   */
  function choose(title, items, { initial = 0, cancellable = false, collapse = true } = {}) {
    return new Promise((resolve) => {
      let i = Math.min(Math.max(initial, 0), Math.max(0, items.length - 1));
      let drawn = 0;
      const clear = () => { if (drawn) { output.write(`${ESC}${drawn}A${ESC}0J`); drawn = 0; } };
      const render = (done, cancelled = false) => {
        clear();
        if (done) {
          if (!cancelled && collapse && items[i]) {
            output.write(`  ${theme.bold(title)}  ${theme.green(GLYPHS.ok)} ${items[i].label}\n`);
          }
          return;
        }
        const lines = [];
        lines.push(`  ${theme.bold(title)}`);
        items.forEach((it, k) => {
          const num = items.length < 10 ? `${k + 1}. ` : '';
          const note = it.note ? theme.dim(`  ${it.note}`) : '';
          lines.push(fitLine(k === i
            ? `  ${theme.cyan(`${GLYPHS.arrow} ${num}${it.label}`)}${note}`
            : `    ${num}${it.label}${note}`));
        });
        for (const d of (items[i] && items[i].detail) || []) lines.push(fitLine(`      ${theme.dim(d)}`));
        const keys = [['↑↓', 'move'], ['enter', 'select']];
        if (items.length < 10) keys.push([`1-${items.length}`, 'pick']);
        if (cancellable) keys.push(['esc', 'cancel']);
        lines.push(fitLine(keybar(keys, { indent: 2, theme })));
        output.write(lines.join('\n') + '\n');
        drawn = lines.length;
      };
      render(false);
      const restore = setHandler((str, key) => {
        if (cancellable && (key.name === 'escape' || str === 'q')) { restore(); render(true, true); resolve(-1); return; }
        if (key.name === 'up' || key.name === 'k') { i = (i + items.length - 1) % items.length; render(false); return; }
        if (key.name === 'down' || key.name === 'j' || key.name === 'tab') { i = (i + 1) % items.length; render(false); return; }
        const n = Number(str);
        if (str && /^\d$/.test(str) && n >= 1 && n <= items.length && items.length < 10) i = n - 1;
        else if (key.name !== 'return' && key.name !== 'enter') return;
        restore();
        render(true, false);
        resolve(i);
      });
    });
  }

  /** Shows a transient block of lines until Esc, Enter, Space, a close key (or any key with `anyKey`) is pressed, then erases it. */
  function showOverlay(lines, { closeKeys = [], anyKey = false } = {}) {
    return new Promise((resolve) => {
      const out = lines.map((l) => fitLine(l));
      output.write(out.join('\n') + '\n');
      const count = out.length;
      const closeSet = new Set(closeKeys.map((k) => k.toLowerCase()));
      const restore = setHandler((str, key) => {
        const name = (key.name || str || '').toLowerCase();
        if (anyKey || name === 'escape' || name === 'return' || name === 'enter' || name === 'space' || name === 'q' || closeSet.has(name)) {
          restore();
          if (count) output.write(`${ESC}${count}A${ESC}0J`);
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
