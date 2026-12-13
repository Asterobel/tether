'use strict';
// Unified Command Palette & Inline Configuration screen for tether.
// Uses lib/frame.js independently enclosed rounded panels:
//   Header panel (live anchor header)
//   Settings panel (searchable actions + directly adjustable settings with live values) | Details panel
//   Controls panel
// No separate Settings overlay; settings display Current / Default / Scope and update live in place.
const { createTerminalIO } = require('./prompt');
const { createBlock, windowList, rowsOf, columnsOf, watchResize } = require('./listview');
const { GLYPHS, createTheme, keybar, plain } = require('./ui');
const { formatScope, formatKeyToken } = require('./format');
const {
  renderDashboard, computeDashboardMetrics, cellWidth, renderPanel, alignKV, clipCell, wrapText, controlBar, sectionRule,
} = require('./frame');

/**
 * Scores a palette entry (action or setting) against a multi-token query.
 * Every whitespace-separated token must match label, category, value, shortcut, description, or keywords.
 */
function scoreCommand(cmd, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return 0;
  const label = String(cmd.label || '').toLowerCase();
  const cat = String(cmd.category || '').toLowerCase();
  const val = String(cmd.value || '').toLowerCase();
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
    if (cat.includes(tok) || kw.includes(tok) || (val && val.includes(tok))) { score += 30; continue; }
    if (desc.includes(tok)) { score += 20; continue; }
    let j = 0;
    for (let i = 0; i < hay.length && j < tok.length; i++) {
      if (hay[i] === tok[j]) j++;
    }
    if (j < tok.length) return -1;
    score += 5;
  }
  return score;
}

/** Filters and ranks palette entries for a query, preserving original order on ties. */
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

/** Styles a live setting value badge consistently across the list and Details pane. */
function displayValue(value) {
  return ({ auto: 'Auto', ask: 'Ask', on: 'On', off: 'Off', 'auto (on)': 'Auto (On)' })[value] || String(value);
}

function formatValueBadge(cmd, theme) {
  if (cmd.value === undefined || cmd.value === null || cmd.value === '') return '';
  const text = displayValue(cmd.value);
  if (cmd.valueTone === 'success') return theme.success(text);
  if (cmd.valueTone === 'warning') return theme.warning(text);
  if (cmd.valueTone === 'accent') return theme.accent(text);
  if (cmd.valueTone === 'dim') return theme.dim(text);
  return theme.accent(text);
}

/**
 * Renders one flat, compact palette row inside `width` cells with full-row selection highlighting:
 * - Selected row: full-row selected highlight (`theme.selected`) with bold label (no persistent arrow/bullet clutter)
 * - Unselected row: clean plain/dim label with right-aligned setting value or shortcut hint
 */
function formatPaletteRow(cmd, { selected = false, width = 50, theme = createTheme(false) }) {
  const label = clipCell(cmd.label, width);
  return selected ? theme.selected(label + ' '.repeat(Math.max(0, width - cellWidth(label)))) : label;
}

/**
 * Builds the right-hand `Details` panel for the currently highlighted command or setting.
 * Prioritizes meaningful content (title, metadata, action hint, description) over decorative blank spacers
 * so Current/Default/Scope and interaction guidance remain visible on short terminals (e.g. 120x18).
 */
function buildDetailsPane(cmd, width, theme, maxHeight = 0) {
  if (!cmd) return [theme.dim('No matching commands or settings.')];
  const w = Math.max(12, width);
  const titleLine = theme.bold(clipCell(cmd.label, w));
  const descLines = cmd.description ? wrapText(cmd.description, w).map((wl) => theme.dim(wl)) : [];
  const metaRows = [];
  if (cmd.kind === 'setting') {
    if (cmd.value !== undefined && cmd.value !== '') metaRows.push(['Current', formatValueBadge(cmd, theme)]);
    if (cmd.defaultValue !== undefined && cmd.defaultValue !== '') metaRows.push(['Default', theme.dim(displayValue(cmd.defaultValue))]);
    if (cmd.scope) metaRows.push(['Scope', theme.dim(formatScope(cmd.scope))]);
  } else {
    if (cmd.category) metaRows.push(['Group', cmd.category]);
    if (cmd.shortcut) metaRows.push(['Shortcut', theme.accent(formatKeyToken(cmd.shortcut))]);
  }
  const metaLines = metaRows.length ? alignKV(metaRows, w, { theme, minWidth: 9, gap: 2 }) : [];
  const hintRaw = '';
  const hintLines = hintRaw ? wrapText(hintRaw, w).map((wl) => theme.dim(wl)) : [];

  const limit = maxHeight > 0 ? maxHeight : 99;
  const compactHint = hintRaw ? [theme.dim(clipCell(hintRaw, w))] : [];

  // Full-content line count without blank spacers.
  const baseCount = 1 + descLines.length + metaLines.length + hintLines.length;
  if (baseCount <= limit) {
    const slack = limit - baseCount;
    const out = [titleLine];
    if (descLines.length) {
      if (slack >= 3) out.push('');
      out.push(...descLines);
    }
    if (metaLines.length) {
      if (slack >= 1) out.push('');
      out.push(...metaLines);
    }
    if (hintLines.length) {
      if (slack >= 2) out.push('');
      out.push(...hintLines);
    }
    return out;
  }

  // Tight height: prioritize Title + Metadata + 1-line Hint, then fit as many Description lines as remain.
  const out = [titleLine];
  const reserved = 1 + metaLines.length + compactHint.length;
  const descBudget = limit - reserved;
  if (descLines.length && descBudget > 0) {
    if (descLines.length <= descBudget) {
      out.push(...descLines);
    } else {
      const kept = descLines.slice(0, descBudget);
      const lastPlain = plain(kept[kept.length - 1]);
      kept[kept.length - 1] = theme.dim(clipCell(`${lastPlain.replace(/\s+$/, '')} ${GLYPHS.ellipsis}`, w));
      out.push(...kept);
    }
  }
  if (metaLines.length) out.push(...metaLines);
  if (compactHint.length && out.length < limit) out.push(...compactHint);
  return out.slice(0, limit);
}

/**
 * Interactive searchable Command Palette & inline Settings screen.
 * Accepts static `commands` or live `getCommands()` plus optional `headerModel()` and `onNotice(text, opts)`.
 * Resolves to the chosen action command object, or null when cancelled.
 */
function openPalette({
  commands = [],
  getCommands = null,
  state = {},
  headerModel = null,
  title = 'Settings',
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

  let query = '';
  let searching = false;
  let cursor = state.cursor || 0;
  let offset = state.offset || 0;
  let prior;
  let busy = false;
  let inlineNotice = null; // { kind, text } shown temporarily in right column if changed inside palette
  let noticeTimer = null;
  let listStartRow = 0;
  let lastClick = { row: -1, at: 0 };

  const loadAll = () => {
    const raw = typeof getCommands === 'function' ? getCommands() : commands;
    return (raw || []).filter((c) => c && !c.disabled);
  };
  const visible = () => filterCommands(loadAll(), query);
  const currentHeader = () => (typeof headerModel === 'function' ? headerModel() : headerModel);
  const block = createBlock(out);

  const showInlineNotice = (text, kind = 'ok') => {
    clearTimeout(noticeTimer);
    inlineNotice = text ? { kind, text, count: 1 } : null;
    if (inlineNotice) {
      noticeTimer = setTimeout(() => { inlineNotice = null; render(); }, 3000);
      if (noticeTimer.unref) noticeTimer.unref();
    }
  };

  function render() {
    const all = loadAll();
    const list = filterCommands(all, query);
    const cols = columnsOf(out);
    const rows = Math.min(rowsOf(out), Math.max(12, all.length + 5) + (searching ? 3 : 0));
    const fullscreen = !!out.tetherFullscreen;
    const mainWidth = Math.max(27, ...all.map(c => cellWidth(c.label) + 5));
    const search = searching && rows >= 10 ? renderPanel({ title: 'Search', lines: [query + '_'], width: cols - 1, theme }) : [];
    const bodyRows = rows - search.length;

    const metaTag = query ? `(${list.length}/${all.length})` : '';

    if (fullscreen) {
      const metrics = computeDashboardMetrics({
        mainWidth,
        hasSide: true,
        notification: inlineNotice,
        rows: bodyRows,
        cols,
        theme,
        fullscreen: true,
      });

      if (metrics.tooSmall) {
        block.draw(renderDashboard({ mainWidth, rows, cols, theme, fullscreen: true }));
        return;
      }

      const showSearch = searching && !search.length;
      const showSearchSpacer = showSearch && metrics.mainContentH >= 6;
      const searchLine = `${theme.accent(GLYPHS.search)} ${query}_`;

      const showInlineDetail = !metrics.split && metrics.mainContentH >= 6;
      const overhead = (showSearch ? 1 : 0) + (showSearchSpacer ? 1 : 0) + (showInlineDetail ? 1 : 0);
      const height = Math.max(1, metrics.mainContentH - overhead);
      const win = windowList({ cursor, offset, total: list.length, height });
      cursor = win.cursor;
      offset = win.offset;

      const mainLines = [];
      if (showSearch) mainLines.push(searchLine);
      if (showSearchSpacer) mainLines.push('');
      if (win.up) mainLines.push(theme.dim(`  ${GLYPHS.up} ${offset} more`));
      listStartRow = metrics.mainContentStartRow + mainLines.length;

      if (!list.length) {
        mainLines.push(`  ${theme.dim('No matching commands or settings')}`);
      } else {
        const slice = list.slice(offset, offset + win.items);
        slice.forEach((cmd, idx) => {
          mainLines.push(formatPaletteRow(cmd, {
            selected: offset + idx === cursor,
            width: metrics.mainInnerW,
            theme,
          }));
        });
      }
      if (win.down) mainLines.push(theme.dim(`  ${GLYPHS.down} ${list.length - offset - win.items} more`));

      const active = list[cursor] || null;
      if (showInlineDetail) {
        mainLines.push(active && active.description ? `  ${theme.dim(clipCell(active.description, Math.max(8, metrics.mainInnerW - 2)))}` : '');
      }

      const isSetting = !!(active && active.kind === 'setting');
      const ud = `${GLYPHS.up}/${GLYPHS.down}`;
      const controlsText = controlBar([
        [ud, 'Navigate'],
        ['enter', 'Select'],
        ...(isSetting ? [[`${GLYPHS.left}/${GLYPHS.right}`, 'Adjust']] : []),
        ...(!searching ? [['/', 'Search']] : []),
        ['esc', searching ? 'Clear' : 'Close', 1],
      ], { width: metrics.useControlsPanel ? metrics.outerW - 4 : cols, theme });

      const frame = renderDashboard({
        mainWidth,
        main: { title, meta: metaTag, lines: mainLines },
        sideTop: { title: 'Details', lines: buildDetailsPane(active, metrics.sideInnerW || 30, theme, metrics.sideTopContentH) },
        notification: inlineNotice,
        controlsText,
        rows: bodyRows,
        cols,
        theme,
        fullscreen: true,
      });
      if (search.length) frame.splice(frame.length - (metrics.useControlsPanel ? 3 : 1), 0, ...search);
      block.draw(frame);
      return;
    }

    // Inline / non-fullscreen compact fallback
    const availW = Math.max(20, cols - 1);
    const showSearch = searching;
    const searchLine = query
      ? `${theme.accent(GLYPHS.search)} ${query}_`
      : `${theme.accent(GLYPHS.search)} ${theme.dim(`Type to filter commands${GLYPHS.ellipsis}`)}`;
    const height = Math.max(1, Math.min(pageSize, rows - 1 - (showSearch ? 4 : 3)));
    const win = windowList({ cursor, offset, total: list.length, height });
    cursor = win.cursor;
    offset = win.offset;

    const lines = [sectionRule(title, availW, theme, { meta: query ? `(${list.length}/${all.length})` : '' })];
    if (showSearch) lines.push(searchLine);
    if (win.up) lines.push(theme.dim(`  ${GLYPHS.up} ${offset} more`));
    if (!list.length) lines.push(`  ${theme.dim('No matching commands or settings')}`);
    else {
      const slice = list.slice(offset, offset + win.items);
      slice.forEach((cmd, idx) => lines.push(formatPaletteRow(cmd, { selected: offset + idx === cursor, width: availW, theme })));
    }
    if (win.down) lines.push(theme.dim(`  ${GLYPHS.down} ${list.length - offset - win.items} more`));
    if (inlineNotice) lines.push(theme.accent(`  ${GLYPHS.ok} ${inlineNotice.text}`));
    lines.push('');
    const ud = `${GLYPHS.up}/${GLYPHS.down}`;
    lines.push(keybar([[ud, 'navigate'], ['enter', 'select'], ['esc', query ? 'clear' : 'close']], { theme, width: cols }));
    block.draw(lines);
  }

  if (typeof term.setMouse === 'function') term.setMouse(true);
  const stopWatching = watchResize(out, render);
  render();

  return new Promise((resolve) => {
    const finish = (result) => {
      clearTimeout(noticeTimer);
      restore();
      stopWatching();
      if (typeof term.setMouse === 'function') term.setMouse(false);
      block.clear();
      if (ownIO) term.close();
      Object.assign(state, searching ? prior : { cursor, offset });
      resolve(result);
    };

    const activateItem = async (item, dir = 1) => {
      if (!item || busy) return;
      if (item.kind === 'setting' && typeof item.onToggle === 'function') {
        busy = true;
        try {
          const msg = await item.onToggle(dir);
          if (typeof msg === 'string' && msg) showInlineNotice(msg, 'ok');
        } catch (e) {
          showInlineNotice(`Failed: ${e && e.message ? e.message : String(e)}`, 'error');
        } finally {
          busy = false;
          render();
        }
        return;
      }
      finish(item);
    };

    const restore = term.setHandler((str, key = {}) => {
      if (busy) return;
      const list = visible();
      if (!searching && (key.name === 'paste' || (!key.ctrl && !key.meta && str && !/[\x00-\x1f\x7f]/.test(str) && str !== ' ' && key.name !== 'mouse'))) {
        prior = { cursor, offset };
        searching = true;
        if (str === '/' && key.name !== 'paste') { render(); return; }
      }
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
        if (key.action === 'down' && key.button === 0 && list.length && out.tetherFullscreen) {
          const idx = offset + (key.row - listStartRow);
          if (idx >= 0 && idx < list.length) {
            const now = Date.now();
            const isDouble = lastClick.row === key.row && now - lastClick.at < 450;
            lastClick = { row: key.row, at: now };
            cursor = idx;
            if (isDouble) { Promise.resolve(activateItem(list[cursor], 1)).catch(() => {}); return; }
            render();
          }
        }
        return;
      }

      if (key.name === 'escape') {
        if (searching) { searching = false; query = ''; ({ cursor, offset } = prior); render(); return; }
        finish(null);
        return;
      }
      if (key.name === 'return' || key.name === 'enter') {
        if (!list.length) return;
        Promise.resolve(activateItem(list[cursor], 1)).catch(() => {});
        return;
      }
      if (key.name === 'right' || key.name === 'left') {
        const cur = list[cursor];
        if (cur && cur.kind === 'setting') {
          Promise.resolve(activateItem(cur, key.name === 'right' ? 1 : -1)).catch(() => {});
        }
        return;
      }
      if ((key.name === 'space' || str === ' ') && !searching) {
        const cur = list[cursor];
        if (cur && cur.kind === 'setting') {
          Promise.resolve(activateItem(cur, 1)).catch(() => {});
          return;
        }
      }
      if (key.name === 'up' || (key.ctrl && key.name === 'k')) {
        if (list.length) cursor = (cursor + list.length - 1) % list.length;
        render();
        return;
      }
      if (key.name === 'down' || (key.ctrl && key.name === 'j')) {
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

module.exports = { openPalette, filterCommands, scoreCommand, formatPaletteRow, buildDetailsPane };
