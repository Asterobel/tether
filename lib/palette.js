'use strict';
// Searchable command palette screen for tether. Follows docs/design/tui.md:
// top-anchored title + rule, live search row, ranked fuzzy/substring filtering,
// fixed-height sliding list, keyboard + mouse wheel/click navigation, Esc to clear/close.
const { createTerminalIO } = require('./prompt');
const { createBlock, windowList, rowsOf, columnsOf, watchResize } = require('./listview');
const { GLYPHS, createTheme, keybar, listRow, plain, titleBlock } = require('./ui');

/**
 * Scores a command against a multi-token query. Every whitespace-separated token must match
 * label, category, shortcut, description, or keywords (substring or ordered fuzzy subsequence).
 * Returns -1 when no match, else a non-negative rank (higher is better).
 */
function scoreCommand(cmd, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return 0;
  const label = String(cmd.label || '').toLowerCase();
  const cat = String(cmd.category || '').toLowerCase();
  const shortcut = String(cmd.shortcut || '').toLowerCase();
  const desc = String(cmd.description || '').toLowerCase();
  const kw = Array.isArray(cmd.keywords) ? cmd.keywords.join(' ').toLowerCase() : String(cmd.keywords || '').toLowerCase();
  const hay = `${label} ${kw}`;
  const tokens = q.split(/\s+/).filter(Boolean);
  let score = 0;
  for (const tok of tokens) {
    if (label === tok) { score += 120; continue; }
    if (label.startsWith(tok)) { score += 80; continue; }
    if (label.includes(tok)) { score += 50; continue; }
    if (shortcut === tok || shortcut.includes(tok)) { score += 40; continue; }
    if (cat.includes(tok) || kw.includes(tok)) { score += 30; continue; }
    if (desc.includes(tok)) { score += 20; continue; }
    // Ordered subsequence fallback on label + keywords only (not long descriptions)
    let j = 0;
    for (let i = 0; i < hay.length && j < tok.length; i++) {
      if (hay[i] === tok[j]) j++;
    }
    if (j < tok.length) return -1;
    score += 5;
  }
  return score;
}

/** Filters and ranks commands for a search query, preserving original order on ties. */
function filterCommands(commands, query) {
  const list = Array.isArray(commands) ? commands : [];
  const q = String(query || '').trim();
  if (!q) return list;
  const scored = [];
  for (let idx = 0; idx < list.length; idx++) {
    const s = scoreCommand(list[idx], q);
    if (s >= 0) scored.push({ cmd: list[idx], score: s, idx });
  }
  scored.sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
  return scored.map((x) => x.cmd);
}

/**
 * Interactive searchable command palette.
 * commands: [{ id, label, category?, shortcut?, description?, keywords?, disabled? }]
 * Resolves to the chosen command object, or null when cancelled.
 */
function openPalette({
  commands = [],
  title = 'Commands',
  io = null,
  input = process.stdin,
  output = process.stdout,
  pageSize = 14,
  color = undefined,
} = {}) {
  const ownIO = !io;
  const term = io || createTerminalIO({ input, output, color });
  const out = term.output || output;
  const theme = term.theme || createTheme(color);
  const enabledCommands = (commands || []).filter((c) => c && !c.disabled);

  let query = '';
  let cursor = 0;
  let offset = 0;
  let listStartRow = 0; // 1-based terminal row where the first visible item renders
  let lastClick = { row: -1, at: 0 };

  const visible = () => filterCommands(enabledCommands, query);
  const block = createBlock(out);

  function render() {
    const list = visible();
    const cols = columnsOf(out);
    const rows = rowsOf(out);
    const total = enabledCommands.length;
    const sub = query
      ? `${list.length} of ${total} command${total === 1 ? '' : 's'}`
      : `${total} command${total === 1 ? '' : 's'}`;
    const showSub = rows >= 10;
    const showSearch = rows >= 9 || query.length > 0;
    const head = [...titleBlock(title, showSub ? sub : '', cols, theme)];
    const searchText = query ? `${query}_` : `${theme.dim('Type to filter commands' + GLYPHS.ellipsis)}`;
    const searchLine = ` ${theme.accent(GLYPHS.search)} ${searchText}`;
    // Fixed lines: head, optional searchLine, optional detail line (1), blank line, keybar.
    const maxRows = rows - 1;
    const showDetail = cols >= 60 && maxRows >= 11;
    const fixed = head.length + (showSearch ? 1 : 0) + (showDetail ? 1 : 0) + 2;
    const cap = out.tetherFullscreen ? Infinity : pageSize;
    const height = Math.max(1, Math.min(cap, maxRows - fixed));
    const win = windowList({ cursor, offset, total: list.length, height });
    cursor = win.cursor;
    offset = win.offset;

    const lines = showSearch ? [...head, searchLine] : [...head];
    if (win.up) lines.push(theme.dim(`  ${GLYPHS.up} ${offset} more`));
    listStartRow = lines.length + 1; // 1-based row on alternate screen
    if (!list.length) {
      lines.push(`  ${theme.dim('No matching commands')}`);
    } else {
      const slice = list.slice(offset, offset + win.items);
      const nameWidth = Math.min(28, Math.max(...slice.map((c) => plain(c.label).length)));
      slice.forEach((cmd, idx) => {
        const metaParts = [cmd.shortcut || '', cmd.category || ''].filter(Boolean);
        lines.push(listRow({
          selected: offset + idx === cursor,
          status: '',
          name: cmd.label,
          meta: metaParts.join(` ${GLYPHS.sep} `),
          nameWidth,
          width: cols,
          theme,
        }));
      });
    }
    if (win.down) lines.push(theme.dim(`  ${GLYPHS.down} ${list.length - offset - win.items} more`));
    if (showDetail) {
      const active = list[cursor];
      lines.push(active && active.description ? `    ${theme.dim(active.description)}` : '');
    }
    lines.push('');
    const ud = `${GLYPHS.up}/${GLYPHS.down}`;
    lines.push(keybar([
      [ud, 'navigate'],
      ['enter', 'run'],
      ['esc', query ? 'clear' : 'close'],
    ], { theme, width: cols }));
    block.draw(lines);
  }

  if (typeof term.setMouse === 'function') term.setMouse(true);
  const stopWatching = watchResize(out, render);
  render();

  return new Promise((resolve) => {
    const finish = (result) => {
      restore();
      stopWatching();
      if (typeof term.setMouse === 'function') term.setMouse(false);
      block.clear();
      if (ownIO) term.close();
      resolve(result);
    };

    const restore = term.setHandler((str, key = {}) => {
      const list = visible();
      if (key.name === 'mouse') {
        if (key.action === 'wheelup' && list.length) {
          cursor = (cursor + list.length - 1) % list.length;
          render();
          return;
        }
        if (key.action === 'wheeldown' && list.length) {
          cursor = (cursor + 1) % list.length;
          render();
          return;
        }
        // Left-click selects; double-click runs. Right-click is ignored.
        if (key.action === 'down' && key.button === 0 && list.length && out.tetherFullscreen) {
          const idx = offset + (key.row - listStartRow);
          if (idx >= 0 && idx < list.length) {
            const now = Date.now();
            const isDouble = lastClick.row === key.row && now - lastClick.at < 450;
            lastClick = { row: key.row, at: now };
            cursor = idx;
            if (isDouble) { finish(list[cursor]); return; }
            render();
          }
        }
        return;
      }

      if (key.name === 'escape') {
        if (query) { query = ''; cursor = 0; offset = 0; render(); return; }
        finish(null);
        return;
      }
      if (key.name === 'return' || key.name === 'enter') {
        if (!list.length) return;
        finish(list[cursor] || null);
        return;
      }
      if (key.name === 'up' || (key.ctrl && key.name === 'k')) {
        if (list.length) cursor = (cursor + list.length - 1) % list.length;
        render();
        return;
      }
      if (key.name === 'down' || key.name === 'tab' || (key.ctrl && key.name === 'j')) {
        if (list.length) cursor = (cursor + 1) % list.length;
        render();
        return;
      }
      if (key.name === 'pageup') {
        if (list.length) cursor = Math.max(0, cursor - 8);
        render();
        return;
      }
      if (key.name === 'pagedown') {
        if (list.length) cursor = Math.min(list.length - 1, cursor + 8);
        render();
        return;
      }
      if (key.name === 'home') { cursor = 0; render(); return; }
      if (key.name === 'end') { if (list.length) cursor = list.length - 1; render(); return; }
      if (key.name === 'backspace') {
        if (query) { query = query.slice(0, -1); cursor = 0; offset = 0; render(); }
        return;
      }
      if (key.ctrl && key.name === 'u') {
        if (query) { query = ''; cursor = 0; offset = 0; render(); }
        return;
      }
      if (key.name === 'paste') {
        const clean = String(str || '').replace(/[\x00-\x1f\x7f]/g, '');
        if (clean) { query += clean; cursor = 0; offset = 0; render(); }
        return;
      }
      if (!key.ctrl && !key.meta && str && !/[\x00-\x1f\x7f]/.test(str)) {
        query += str;
        cursor = 0;
        offset = 0;
        render();
      }
    });
  });
}

module.exports = { openPalette, filterCommands, scoreCommand };
