'use strict';
// Raw-mode terminal I/O: arrow-key menus, line input, single-keystroke overlays, and keypress delegation.
// Interactive terminals only; non-TTY / piped input falls back to plain line reading.
const { StringDecoder } = require('string_decoder');
const { createKeyParser } = require('./keys');
const { createBlock, windowList, rowsOf, columnsOf, watchResize } = require('./listview');
const { GLYPHS, plain, createTheme, supportsColor, keybar, listRow, titleBlock, statusGlyph } = require('./ui');
const { renderDashboard, computeDashboardMetrics, renderPanel, controlBar, clipCell, wrapText, hstack, padCell, cellWidth, outerWidth } = require('./frame');
const { chooseMulti } = require('./multiselect');

const ESC = '\x1b[';
const BRACKETED_PASTE_ON = '\x1b[?2004h';
const BRACKETED_PASTE_OFF = '\x1b[?2004l';
const MOUSE_ON = '\x1b[?1000h\x1b[?1006h';
const MOUSE_OFF = '\x1b[?1006l\x1b[?1000l';

function choiceFrame({ title, items, index, rows, cols, theme, setup, multi = false, confirmation = false }) {
  const width = outerWidth(cols);
  const cur = items[index];
  const action = cur.action || (title === 'Review Setup' ? 'Edit' : 'Select');
  const useControlsPanel = rows >= 10;
  const controlsH = useControlsPanel ? 3 : 1;
  const controls = controlBar([[`${GLYPHS.up}${GLYPHS.down}`, 'Navigate', 4], ['Enter', action, 2], ...(multi && index ? [['Tab', 'Done', 2]] : []), ['Esc', 'Back', 1],
    ...(setup ? [['Q', 'Cancel Setup', 1]] : [])], { width: useControlsPanel ? width - 4 : width, theme, gap: width < 60 ? 1 : 3 });
  const room = Math.max(1, rows - controlsH - 2);
  const height = confirmation ? Math.min(room, Math.max(items.length, 5)) + 2 : room + 2;
  const split = width >= 54 && height >= 6;
  const left = split ? Math.min(width - 30, Math.max(22, ...items.map(it => cellWidth(it.label) + 5))) : width;
  const right = split ? width - left - 1 : width;
  const lines = (cur.detail || []).flatMap(d => wrapText(plain(d).replace(/[\x00-\x1f\x7f]/g, ' '), right - 4));
  const bodyCap = Math.max(1, height - 2);
  const limit = split ? bodyCap : Math.max(1, bodyCap - Math.min(lines.length, Math.floor(bodyCap / 2)));
  const view = windowList({ cursor: index, offset: 0, total: items.length, height: limit });
  const labels = items.slice(view.offset, view.offset + view.items).map((it, i) => {
    const label = padCell(clipCell(it.label, left - 4), left - 4);
    return view.offset + i === index ? theme.selected(label) : it.checked ? theme.success(label) : label;
  });
  const main = renderPanel({ title, width: left, theme, height,
    lines: split ? labels : [...labels, ...lines.slice(0, Math.max(0, bodyCap - labels.length)).map(theme.dim)] });
  const body = split ? hstack([main, renderPanel({ title: 'Details', width: right, height,
    lines: [theme.bold(cur.label), ...lines], theme })]) : main;
  const controlsPanel = useControlsPanel
    ? renderPanel({ title: 'Controls', width, theme, lines: [controls] })
    : [padCell(controls, width)];
  return [...body, ...controlsPanel];
}

function createTerminalIO({ input = process.stdin, output = process.stdout, onExit = null, color = undefined, fullscreen = () => false } = {}) {
  const theme = createTheme(color !== undefined ? color : supportsColor(output));
  let handler = null;
  let closed = false;
  let bracketedPaste = false;
  let mouseEnabled = false;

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
  const isPrintableChar = (k) => !k.ctrl && !k.meta && k.name !== 'mouse' && k.name !== 'paste' && k.str && k.str.length === 1 && !/[\x00-\x1f\x7f]/.test(k.str);
  const dispatch = (keys) => {
    // Fallback for terminals without bracketed paste (e.g. right-click paste in legacy conhost): any contiguous run of
    // >=2 distinct printable characters in one read chunk is tagged `pasted: true` so it never fires single-key Home
    // hotkeys—even when preceded by a mouse or escape sequence in the same chunk—while held-key repeat ('rrrrrrrr')
    // and single-key writes stay un-tagged.
    let i = 0;
    while (i < keys.length) {
      if (!isPrintableChar(keys[i])) {
        onKey(keys[i].str || '', keys[i]);
        i++;
        continue;
      }
      let j = i + 1;
      while (j < keys.length && isPrintableChar(keys[j])) j++;
      const run = keys.slice(i, j);
      const distinct = new Set(run.map((k) => k.str));
      const pasted = run.length >= 2 && distinct.size > 1;
      for (const k of run) onKey(k.str || '', pasted ? { ...k, pasted: true } : k);
      i = j;
    }
  };
  const onData = (chunk) => {
    clearTimeout(escTimer);
    dispatch(parser.feed(typeof chunk === 'string' ? chunk : decoder.write(chunk)));
    if (parser.pending()) { escTimer = setTimeout(() => dispatch(parser.flush()), 40); if (escTimer.unref) escTimer.unref(); }
  };
  input.on('data', onData);
  if (input.isTTY) {
    try { input.setRawMode(true); } catch {}
    if (output && output.isTTY) {
      try { output.write(BRACKETED_PASTE_ON); bracketedPaste = true; } catch {}
    }
  }
  input.resume();

  function setMouse(on) {
    if (closed || !input.isTTY || !output || !output.isTTY) return;
    const want = !!on;
    if (want === mouseEnabled) return;
    mouseEnabled = want;
    try { output.write(want ? MOUSE_ON : MOUSE_OFF); } catch {}
  }

  function close() {
    if (closed) return;
    closed = true;
    handler = null;
    clearTimeout(escTimer);
    input.off('data', onData);
    if (mouseEnabled) { mouseEnabled = false; try { output.write(MOUSE_OFF); } catch {} }
    if (bracketedPaste) { bracketedPaste = false; try { output.write(BRACKETED_PASTE_OFF); } catch {} }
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

  function editText(question, { back, secret = false } = {}) {
    return new Promise((resolve, reject) => {
      let value = '';
      const block = createBlock(output);
      const draw = () => {
        const cols = columnsOf(output);
        const rows = rowsOf(output) - (fullscreen() && output.tetherFullscreen ? 0 : 1);
        const width = outerWidth(cols);
        const text = secret ? '*'.repeat(value.length) : value;
        const label = wrapText(question, width - 4).slice(0, Math.max(1, rows - 6));
        const ctrl = controlBar([['Enter', 'Submit'], ['Esc', 'Back']], { width: rows >= 10 ? width - 4 : width, theme });
        if (fullscreen() && output.tetherFullscreen) {
          block.draw(renderDashboard({
            main: { title: 'Connection', lines: [...label, text.slice(5 - width) + '_'] },
            controlsText: ctrl,
            rows, cols, theme, fullscreen: true,
          }));
          return;
        }
        block.draw([...renderPanel({ title: 'Connection', width, theme, lines: [...label, text.slice(5 - width) + '_'] }),
          ...renderPanel({ title: 'Controls', width, theme, lines: [ctrl] })]);
      };
      const stop = watchResize(output, draw);
      const restore = setHandler((str, key) => {
        if (key.name === 'mouse' || key.ctrl || key.meta) return;
        if (['escape', 'enter', 'return'].includes(key.name)) {
          restore();
          stop();
          block.clear();
          if (key.name === 'escape') reject(back);
          else resolve(value);
          return;
        }
        if (key.name === 'backspace') value = value.slice(0, -1);
        else if (key.name === 'paste' || str.length === 1) value = (value + str.replace(/[\x00-\x1f\x7f-\x9f]/g, '')).slice(0, 2048);
        draw();
      });
      draw();
    });
  }

  /** One line of text. Typing, pasting and Backspace work; Enter submits. */
  function ask(question) {
    return new Promise((resolve) => {
      let buf = '';
      output.write(question);
      const restore = setHandler((str, key) => {
        if (key.name === 'mouse') return;
        if (key.name === 'paste') {
          const clean = String(str || '').replace(/[\r\n]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '');
          if (clean) { buf += clean; output.write(clean); }
          return;
        }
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
  function choose(title, items, { initial = 0, cancellable = false, collapse = true, sub = '', headerModel = null, setup = false, confirmation = false, expand = false, multi = false } = {}) {
    return new Promise((resolve) => {
      let i = Math.min(Math.max(initial, 0), Math.max(0, items.length - 1));
      let offset = 0;
      const block = createBlock(output);
      const render = () => {
        const cols = columnsOf(output);
        const rows = rowsOf(output);
        const isFull = !!(fullscreen() && output.tetherFullscreen);
        if (setup || confirmation) {
          block.draw(choiceFrame({ title, items, index: i, rows: rows - (isFull ? 0 : 1), cols, theme, setup, multi, confirmation: confirmation && !expand }));
          return;
        }
        if (isFull) {
          const hdr = typeof headerModel === 'function' ? headerModel() : headerModel;
          const outerW = outerWidth(cols);
          const customHeader = hdr ? null : (rows <= 8 ? [theme.bold(title)] : renderPanel({ title, meta: sub ? `(${sub})` : '', lines: [theme.dim('Select an option below')], width: outerW, theme }));
          const metrics = computeDashboardMetrics({ headerModel: hdr, headerPanel: customHeader, hasSide: true, rows, cols, theme, fullscreen: true });
          const ud = `${GLYPHS.up}/${GLYPHS.down}`;
          const ctrlPairs = [[ud, 'navigate'], ['enter', 'select'], ...(cancellable ? [['esc', 'go back']] : [])];
          const controlsText = controlBar(ctrlPairs, { width: metrics.tooSmall ? cols : (metrics.useControlsPanel ? metrics.outerW - 4 : cols), theme });
          if (metrics.tooSmall) {
            block.draw(renderDashboard({ headerModel: hdr, headerPanel: customHeader, controlsText, rows, cols, theme, fullscreen: true }));
            return;
          }
          const win = windowList({ cursor: i, offset, total: items.length, height: Math.max(1, metrics.mainContentH) });
          i = win.cursor; offset = win.offset;
          const mainLines = [];
          if (win.up) mainLines.push(theme.dim(`  ${GLYPHS.up} ${offset} more`));
          const shown = items.slice(offset, offset + win.items);
          const num = (k) => (items.length < 10 ? `${k + 1}. ` : '');
          const nameWidth = Math.min(28, shown.reduce((n, it, k) => Math.max(n, plain(`${num(offset + k)}${it.label}`).length), 0));
          shown.forEach((it, k) => {
            mainLines.push(listRow({ selected: offset + k === i, status: statusGlyph(it.status, theme), prefix: num(offset + k), name: it.label, meta: it.meta || it.note || '', nameWidth, width: metrics.mainInnerW + 1, theme }));
          });
          if (win.down) mainLines.push(theme.dim(`  ${GLYPHS.down} ${items.length - offset - win.items} more`));
          const cur = items[i];
          const sideLines = cur ? [
            theme.bold(clipCell(cur.label, metrics.sideInnerW || 28)),
            ...(cur.meta || cur.note ? ['', ...wrapText(plain(cur.meta || cur.note), metrics.sideInnerW || 28).map((l) => theme.dim(l))] : []),
            ...((cur.detail || []).length ? ['', ...cur.detail.map((d) => theme.dim(clipCell(d, metrics.sideInnerW || 28)))] : []),
          ] : [theme.dim('(empty)')];
          block.draw(renderDashboard({
            headerModel: hdr,
            headerPanel: customHeader,
            main: { title, meta: sub ? `(${sub})` : `(${items.length})`, lines: mainLines },
            sideTop: { title: 'Selection', lines: sideLines },
            controlsText,
            rows,
            cols,
            theme,
            fullscreen: true,
          }));
          return;
        }

        let details = (items[i] && items[i].detail) || [];
        // Inline: leave room for shell context above the menu (including VS Code's sticky prompt). Full screen: all rows.
        const maxH = rows - (fullscreen() ? 1 : rows >= 15 ? 4 : 1);
        // Layout: title block (title, sub line, rule), blank, list (with its more-lines), details, blank, hint line.
        const head = [...titleBlock(title, sub, cols, theme)];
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
        if (key.name === 'paste' || key.pasted) return;
        if (key.name === 'mouse') {
          if (key.action === 'wheelup') { i = (i + items.length - 1) % items.length; render(); }
          else if (key.action === 'wheeldown') { i = (i + 1) % items.length; render(); }
          return;
        }
        if (cancellable && key.name === 'escape') { finish(true, -1); return; }
        if (cancellable && !key.meta && !key.ctrl && str.toLowerCase() === 'q') { finish(true, setup ? -2 : -1); return; }
        if (multi && key.name === 'tab') { i = 0; render(); return; }
        if (multi && key.name === 'space' && i > 1) { finish(false, i); return; }
        if ((setup || confirmation) && !['up', 'down', 'return', 'enter'].includes(key.name)) return;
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
  function showOverlay(lines, { closeKeys = [], onKey = null, signal, explicit = false } = {}) {
    return new Promise((resolve) => {
      // `lines` may be a function: it is asked again whenever the terminal is resized.
      const get = typeof lines === 'function' ? lines : () => lines;
      const fitHeight = (ls) => {
        if (fullscreen() && output.tetherFullscreen) return ls.slice(0, rowsOf(output));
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
      const finish = () => {
        if (over) return;
        over = true;
        signal?.removeEventListener('abort', finish);
        stopWatching();
        restore();
        block.clear();
        resolve();
      };
      const closeSet = new Set(closeKeys.map((k) => k.toLowerCase()));
      const restore = setHandler((str, key = {}) => {
        if (key.name === 'mouse' || key.name === 'paste' || key.pasted) return;
        if (typeof onKey === 'function') {
          // onKey may answer with new lines (or a promise of them): the overlay redraws in place.
          Promise.resolve(onKey(str, key)).then((next) => { if (Array.isArray(next) && !over) block.draw(fitHeight(next)); }).catch(() => {});
        }
        const name = (key.ctrl && key.name ? `ctrl+${key.name}` : (key.name || str || '')).toLowerCase();
        if ((!explicit && ['escape', 'return', 'enter', 'space', 'q'].includes(name)) || closeSet.has(name)) finish();
      });
      if (signal?.aborted) finish();
      else signal?.addEventListener('abort', finish, { once: true });
    });
  }

  /** Waits for `promise`; meanwhile pressing a key in `keys` ({ r: fn }) runs it. */
  async function waitWithKeys(promise, keys) {
    const restore = setHandler((str, key) => {
      if (key.name === 'mouse' || key.name === 'paste' || key.pasted) return;
      const fn = keys[(key.name || str || '').toLowerCase()];
      if (fn) fn();
    });
    try { return await promise; } finally { restore(); }
  }

  const api = { ask, editText, say, choose, showOverlay, waitWithKeys, setHandler, setMouse, close, output, input, theme, interactive: true };
  api.chooseMulti = (opts) => chooseMulti({ ...opts, io: api });
  return api;
}

module.exports = { createTerminalIO, choiceFrame, plain, BRACKETED_PASTE_ON, BRACKETED_PASTE_OFF, MOUSE_ON, MOUSE_OFF };
