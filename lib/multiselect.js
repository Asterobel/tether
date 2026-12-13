'use strict';
// Zero-dependency xplr-inspired interactive multi-select TUI for tether setup & configuration.
// Follows docs/design/tui.md and lib/picker.js conventions: top-anchored title + rule, status/filter bar,
// aligned tabular columns with tri-state checkboxes ([ ] / [-] / [x]), interactive group headers with tree
// connectors, right-hand Selection + Keys side panel on wide terminals (cols >= 100, rows >= 14),
// live `/` search, `f` view filter, `a` / Ctrl+A Select/Deselect All, `n` Deselect All, mouse wheel/click
// (right-click ignored), and full 60/80/120-column + NO_COLOR + TERM=dumb compatibility.
const { createBlock, windowList, rowsOf, columnsOf, watchResize } = require('./listview');
const { GLYPHS, createTheme, keybar, plain, titleBlock } = require('./ui');

const FILTER_MODES = ['all', 'enabled', 'disabled'];

/** Truncates plain text cleanly to `max` cells with GLYPHS.ellipsis. */
function clip(text, max) {
  const s = String(text || '');
  if (max <= 0) return '';
  if (s.length <= max) return s;
  if (max <= GLYPHS.ellipsis.length) return s.slice(0, max);
  return `${s.slice(0, max - GLYPHS.ellipsis.length)}${GLYPHS.ellipsis}`;
}

/** Pads a possibly-styled string to `width` visible cells (clips if wider). */
function padCell(styled, width) {
  const len = plain(styled).length;
  if (len <= width) return styled + ' '.repeat(width - len);
  return clip(plain(styled), width);
}

/** Word-wraps plain text to at most `maxLines` lines of `maxWidth` cells each. */
function wordWrap(text, maxWidth, maxLines = 4) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean || maxWidth <= 0 || maxLines <= 0) return [];
  const words = clean.split(' ');
  const out = [];
  let line = '';
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (!line) {
      line = w.length > maxWidth ? clip(w, maxWidth) : w;
    } else if (line.length + 1 + w.length <= maxWidth) {
      line = `${line} ${w}`;
    } else {
      out.push(line);
      if (out.length >= maxLines) {
        out[maxLines - 1] = clip(`${out[maxLines - 1]} ${w}`, maxWidth);
        return out;
      }
      line = w.length > maxWidth ? clip(w, maxWidth) : w;
    }
  }
  if (line && out.length < maxLines) out.push(line);
  return out;
}

/** Applies a theme colour role safely. */
function paintRole(theme, role, text) {
  return typeof theme[role] === 'function' ? theme[role](text) : String(text);
}

/** Tri-state selection check over `keys`: 'none' | 'partial' | 'all'. */
function selectionState(keys, selectedSet) {
  if (!keys.length) return 'none';
  let n = 0;
  for (const k of keys) if (selectedSet.has(k)) n++;
  if (n === 0) return 'none';
  if (n === keys.length) return 'all';
  return 'partial';
}

/** Styled 3-cell ASCII checkbox token paired with 16-colour role: [x], [-], [ ]. */
function checkboxToken(state, theme) {
  if (state === 'all' || state === true) return theme.success('[x]');
  if (state === 'partial') return theme.warning('[-]');
  return theme.dim('[ ]');
}

/**
 * Toggles every key in `keys`: if all are currently selected, deselects them all;
 * otherwise (none or partial), selects them all. Mutates `selectedSet`.
 */
function toggleAllKeys(keys, selectedSet) {
  const st = selectionState(keys, selectedSet);
  if (st === 'all') {
    for (const k of keys) selectedSet.delete(k);
    return { action: 'deselected', count: keys.length };
  }
  for (const k of keys) selectedSet.add(k);
  return { action: 'selected', count: keys.length };
}

/** Deselects every key in `keys`. Mutates `selectedSet`. */
function clearKeys(keys, selectedSet) {
  let removed = 0;
  for (const k of keys) {
    if (selectedSet.delete(k)) removed++;
  }
  return { action: 'deselected', count: removed };
}

/** Filters items by search query and view filter ('all' | 'enabled' | 'disabled'). */
function filterItems(items, selectedSet, { query = '', filterMode = 'all' } = {}) {
  const q = String(query || '').trim().toLowerCase();
  return items.filter((it) => {
    const on = selectedSet.has(it.key);
    if (filterMode === 'enabled' && !on) return false;
    if (filterMode === 'disabled' && on) return false;
    if (!q) return true;
    const hay = `${it.label || ''} ${it.key || ''} ${it.group || ''} ${it.kind || ''} ${it.description || ''} ${it.meta || ''}`.toLowerCase();
    return hay.includes(q);
  });
}

/**
 * Builds the flat navigable row list:
 * - Row 0: Master Select All / Deselect All row (reflecting none / partial / all over visible items)
 * - Group header rows (when `showGroups` and items have groups) with per-group tri-state toggle
 * - Individual item rows nested under their group with tree connectors
 */
function buildRows(items, selectedSet, {
  query = '',
  filterMode = 'all',
  showGroups = true,
  groupMeta = {},
  selectAllLabel = 'Select all',
  deselectAllLabel = 'Deselect all',
} = {}) {
  const visible = filterItems(items, selectedSet, { query, filterMode });
  const visibleKeys = visible.map((it) => it.key);
  const filtered = Boolean(query) || filterMode !== 'all';
  const masterState = selectionState(visibleKeys, selectedSet);
  const enabledVisible = visibleKeys.filter((k) => selectedSet.has(k)).length;

  const rows = [];
  if (visible.length > 0) {
    const baseLabel = masterState === 'all' ? deselectAllLabel : selectAllLabel;
    const masterLabel = filtered ? `${baseLabel} visible` : baseLabel;
    const masterDesc = masterState === 'all'
      ? `Deselect all ${visible.length} ${filtered ? 'matching ' : ''}items at once (shortcut: a or ctrl+a).`
      : masterState === 'partial'
        ? `${enabledVisible} of ${visible.length} enabled. Press space or a to select all, or n to deselect all.`
        : `Enable all ${visible.length} ${filtered ? 'matching ' : ''}items at once (shortcut: a or ctrl+a).`;
    rows.push({
      type: 'all',
      key: '__all__',
      label: masterLabel,
      keys: visibleKeys,
      state: masterState,
      enabledCount: enabledVisible,
      totalCount: visible.length,
      kind: 'bulk',
      glyph: 'config',
      color: 'accent',
      description: masterDesc,
      summary: `${enabledVisible}/${visible.length} ${masterState}`,
    });
  }

  const hasGroups = showGroups && visible.some((it) => it.group);
  if (!hasGroups) {
    visible.forEach((it, idx) => {
      const checked = selectedSet.has(it.key);
      rows.push({
        type: 'item',
        key: it.key,
        item: it,
        label: it.label,
        state: checked ? 'all' : 'none',
        checked,
        grouped: false,
        isLast: idx === visible.length - 1,
        kind: it.kind || '',
        glyph: it.glyph || (checked ? 'dot' : 'ring'),
        color: it.color || (checked ? 'success' : 'dim'),
        stateLabel: checked ? (it.stateOn || 'enabled') : (it.stateOff || 'disabled'),
        description: it.description || '',
        summary: it.meta || it.description || '',
      });
    });
    return { rows, visible, visibleKeys };
  }

  const order = [];
  const byGroup = new Map();
  for (const it of visible) {
    const g = it.group || 'Other';
    if (!byGroup.has(g)) { byGroup.set(g, []); order.push(g); }
    byGroup.get(g).push(it);
  }

  for (const g of order) {
    const groupItems = byGroup.get(g);
    const groupKeys = groupItems.map((it) => it.key);
    const gState = selectionState(groupKeys, selectedSet);
    const gEnabled = groupKeys.filter((k) => selectedSet.has(k)).length;
    const gm = groupMeta[g] || {};
    rows.push({
      type: 'group',
      key: `__group__:${g}`,
      group: g,
      label: g,
      keys: groupKeys,
      state: gState,
      enabledCount: gEnabled,
      totalCount: groupItems.length,
      kind: gm.kind || 'group',
      glyph: gm.glyph || 'dir',
      color: gm.color || 'blue',
      description: gm.description || `Toggle every item in ${g} (${gEnabled} of ${groupItems.length} enabled).`,
      summary: `${gEnabled}/${groupItems.length} ${gState}`,
    });
    groupItems.forEach((it, idx) => {
      const checked = selectedSet.has(it.key);
      rows.push({
        type: 'item',
        key: it.key,
        group: g,
        item: it,
        label: it.label,
        state: checked ? 'all' : 'none',
        checked,
        grouped: true,
        isLast: idx === groupItems.length - 1,
        kind: it.kind || g.toLowerCase(),
        glyph: it.glyph || 'file',
        color: it.color || (checked ? 'cyan' : 'dim'),
        stateLabel: checked ? (it.stateOn || 'enabled') : (it.stateOff || 'disabled'),
        description: it.description || '',
        summary: it.meta || it.description || '',
      });
    });
  }

  return { rows, visible, visibleKeys };
}

/**
 * Renders one tabular multi-select row (left pane), fitting strictly inside `width` cells without wrapping.
 * Matches lib/picker.js formatBrowserRow grammar: pointer, optional idx, checkbox, optional tree, glyph, name, metadata.
 */
function formatMultiRow({
  row,
  selected,
  absIndex,
  relIndex,
  width,
  showIndex,
  showTree,
  showState,
  showKind,
  showSummary,
  theme,
}) {
  const pointer = selected ? theme.accent(GLYPHS.pointer) : ' ';
  const parts = [`${pointer} `];

  if (showIndex) {
    const rel = relIndex === 0 ? ' 0' : String(relIndex).padStart(2);
    const abs = String(absIndex).padStart(2);
    const idxText = `${rel} ${abs}`;
    parts.push(`${selected ? theme.accent(idxText) : theme.dim(idxText)} `);
  }

  parts.push(`${checkboxToken(row.state, theme)} `);

  if (showTree) {
    if (row.type === 'item' && row.grouped) {
      parts.push(`${theme.dim(row.isLast ? GLYPHS.treeEnd : GLYPHS.treeMid)} `);
    } else {
      parts.push('  ');
    }
  }

  const glyphChar = GLYPHS[row.glyph] || GLYPHS.file;
  const glyphRole = row.type === 'all' ? 'accent' : row.type === 'group' ? (row.color || 'blue') : (row.checked ? (row.color || 'cyan') : 'dim');
  parts.push(`${paintRole(theme, glyphRole, glyphChar)} `);

  const rightCols = [];
  if (showState) {
    let rawState;
    let styledState;
    if (row.type === 'all' || row.type === 'group') {
      rawState = `${row.enabledCount}/${row.totalCount}`;
      const padded = clip(rawState, 9).padStart(9);
      styledState = row.state === 'all' ? theme.success(padded) : row.state === 'partial' ? theme.warning(padded) : theme.dim(padded);
    } else {
      rawState = row.stateLabel || (row.checked ? 'enabled' : 'disabled');
      const padded = clip(rawState, 9).padStart(9);
      styledState = row.checked ? theme.success(padded) : theme.dim(padded);
    }
    rightCols.push({ width: 9, text: styledState });
  }

  if (showKind) {
    const kStr = clip(row.kind || '', 12).padEnd(12);
    const styledKind = row.type === 'all' ? theme.accent(kStr) : row.type === 'group' ? theme.blue(kStr) : theme.dim(kStr);
    rightCols.push({ width: 12, text: styledKind });
  }

  if (showSummary) {
    const sStr = clip(row.summary || '', 22).padEnd(22);
    rightCols.push({ width: 22, text: theme.dim(sStr) });
  }

  const prefixLen = plain(parts.join('')).length;
  const rightWidth = rightCols.reduce((n, c) => n + c.width + 2, 0);
  const availName = Math.max(8, width - prefixLen - rightWidth);

  const rawLabel = row.type === 'group' ? `${row.label}` : row.label;
  const clippedName = clip(rawLabel, availName);
  const padName = ' '.repeat(Math.max(0, availName - clippedName.length));

  let styledName;
  if (row.type === 'all') styledName = theme.bold(theme.accent(clippedName));
  else if (row.type === 'group') styledName = theme.bold(paintRole(theme, row.color || 'blue', clippedName));
  else if (selected) styledName = theme.bold(row.checked ? theme.accent(clippedName) : clippedName);
  else if (row.checked) styledName = theme.bold(clippedName);
  else styledName = theme.dim(clippedName);

  const tail = rightCols.map((c) => `  ${c.text}`).join('');
  return `${parts.join('')}${styledName}${tail ? `${padName}${tail}` : ''}`;
}

/** Builds the right-hand Selection & Keys side panel for wide terminals (cols >= 100, rows >= 14). */
function buildMultiSidePanel({ row, items, selectedSet, cancellable, width, height, theme }) {
  const lines = [];
  const w = Math.max(18, width);
  const put = (s) => { if (lines.length < height) lines.push(padCell(s, w)); };

  const enabledItems = items.filter((it) => selectedSet.has(it.key));
  const total = items.length;
  const st = selectionState(items.map((it) => it.key), selectedSet);

  put(theme.bold(`Selection (${enabledItems.length}/${total})`));
  if (row) {
    put(theme.bold(theme.accent(clip(row.label, w))));
    const statusWord = row.type === 'item'
      ? (row.stateLabel || (row.checked ? 'enabled' : 'disabled'))
      : `${row.enabledCount}/${row.totalCount} ${row.state}`;
    const metaParts = [row.kind, statusWord].filter(Boolean);
    const metaLine = metaParts.join(` ${GLYPHS.sep} `);
    put((row.state === 'all' ? theme.success : row.state === 'partial' ? theme.warning : theme.dim)(clip(metaLine, w)));
    if (row.description) {
      const descLines = wordWrap(row.description, w, Math.max(2, Math.min(4, height - 10)));
      for (const dl of descLines) put(theme.dim(dl));
    }
  } else {
    put(theme.dim('(no matching items)'));
  }

  // Enabled preview list (mirrors xplr Selection panel)
  if (lines.length + 3 < height) {
    put('');
    const stateTag = st === 'all' ? 'all enabled' : st === 'partial' ? 'partial' : 'none enabled';
    put(theme.dim(clip(`Active: ${stateTag}`, w)));
    if (enabledItems.length) {
      const preview = enabledItems.slice(0, 2).map((it) => it.label).join(', ');
      const extra = enabledItems.length > 2 ? ` +${enabledItems.length - 2} more` : '';
      put(theme.success(clip(`${GLYPHS.ok} ${preview}${extra}`, w)));
    }
  }

  if (lines.length + 2 < height) put('');
  if (lines.length < height) put(theme.bold('Keys'));
  const helpRows = [
    ['space', 'toggle item / group'],
    ['a / ^A', 'select / deselect all'],
    ['n', 'deselect all'],
    ['/', 'search'],
    ['f', 'filter (all/on/off)'],
    ['g / G', 'top / bottom'],
    ['enter', 'save & continue'],
    ...(cancellable ? [['esc', 'go back']] : []),
  ];
  for (const [k, desc] of helpRows) {
    if (lines.length >= height) break;
    const keyCol = k.padEnd(7);
    put(`${theme.accent(keyCol)}${theme.dim(clip(desc, Math.max(4, w - 7)))}`);
  }
  while (lines.length < height) lines.push(' '.repeat(w));
  return lines;
}

/**
 * Interactive xplr-style multi-select screen.
 * Resolves to an array of selected item keys (in original item order), or null when cancelled (`cancellable: true`).
 */
function chooseMulti({
  title = 'Select items',
  subtitle = '',
  items = [],
  selected = null,
  cancellable = false,
  collapse = true,
  showGroups = true,
  groupMeta = {},
  selectAllLabel = 'Select all',
  deselectAllLabel = 'Deselect all',
  io = null,
  input = process.stdin,
  output = process.stdout,
  pageSize = 14,
  color = undefined,
} = {}) {
  const { createTerminalIO } = require('./prompt');
  const ownIO = !io;
  const term = io || createTerminalIO({ input, output, color });
  const out = term.output || output;
  const theme = term.theme || createTheme(color);

  const selectedSet = new Set(
    selected !== null
      ? [...selected]
      : items.filter((it) => it.selected).map((it) => it.key),
  );
  const allKeys = items.map((it) => it.key);

  let query = '';
  let filtering = false;
  let filterMode = 'all';
  let cursor = 0;
  let offset = 0;
  let notice = '';
  let listStartRow = 0;
  let listHitRect = null;
  let mainHitRect = null;
  let lastClick = { row: -1, at: 0 };

  const block = createBlock(out);

  const currentModel = () => buildRows(items, selectedSet, {
    query,
    filterMode,
    showGroups,
    groupMeta,
    selectAllLabel,
    deselectAllLabel,
  });

  function render() {
    const { rows: rowList, visible, visibleKeys } = currentModel();
    const cols = columnsOf(out);
    const rows = rowsOf(out);
    const availW = Math.max(20, cols - 1);

    const totalEnabled = allKeys.filter((k) => selectedSet.has(k)).length;
    const globalState = selectionState(allKeys, selectedSet);
    const countPart = `${totalEnabled} of ${items.length} enabled (${globalState})`;
    const subText = subtitle ? `${subtitle} ${GLYPHS.sep} ${countPart}` : countPart;
    const showSub = rows >= 10;
    const head = [...titleBlock(title, showSub ? subText : '', cols, theme)];

    const meta = [];
    if (filtering) meta.push(`${GLYPHS.search} ${query}_`);
    else if (query) meta.push(`${GLYPHS.search} ${query}`);
    if (notice) meta.push(theme.accent(notice));

    const showSide = cols >= 100 && rows >= 14;
    const sideWidth = showSide ? Math.min(36, Math.max(26, Math.floor(availW * 0.32))) : 0;
    const mainWidth = showSide ? availW - sideWidth - 3 : availW;

    const showStatusBar = rows >= 13 || filterMode !== 'all' || Boolean(query);
    const showColHead = rows >= 12 && mainWidth >= 50;

    const showIndex = mainWidth >= 74;
    const showTree = showGroups && visible.some((it) => it.group) && mainWidth >= 60;
    const showState = mainWidth >= 48;
    const showKind = mainWidth >= 66;
    const showSummary = !showSide && mainWidth >= 92;
    const showDetail = !showSide && rows >= 11 && cols >= 44;

    const cap = out.tetherFullscreen ? Infinity : pageSize;
    const overhead = head.length
      + (showStatusBar ? 1 : 0)
      + (showColHead ? 1 : 0)
      + (showDetail ? 1 : 0)
      + (meta.length ? 1 : 0)
      + 2;
    const height = Math.max(1, Math.min(cap, rows - 1 - overhead));
    const win = windowList({ cursor, offset, total: rowList.length, height });
    cursor = win.cursor;
    offset = win.offset;

    const lines = [...head];

    if (showStatusBar) {
      const pills = [`view: ${filterMode}`, `selected: ${totalEnabled}/${items.length}`];
      if (query) pills.push(`matches: ${visible.length}`);
      lines.push(theme.dim(clip(`filter: ${pills.join(` ${GLYPHS.sep} `)}`, availW)));
    }

    const bodyLeft = [];
    if (showColHead) {
      const hParts = ['  '];
      if (showIndex) hParts.push('idx   ');
      hParts.push('    '); // "[x] "
      if (showTree) hParts.push('  ');
      hParts.push('  '); // glyph + space
      const rightW = (showState ? 11 : 0) + (showKind ? 14 : 0) + (showSummary ? 24 : 0);
      const nameW = Math.max(8, mainWidth - hParts.join('').length - rightW);
      let hdr = `${hParts.join('')}${'item'.padEnd(nameW)}`;
      if (showState) hdr += `  ${'state'.padStart(9)}`;
      if (showKind) hdr += `  ${'type'.padEnd(12)}`;
      if (showSummary) hdr += `  ${'description'.padEnd(22)}`;
      bodyLeft.push(theme.dim(clip(hdr, mainWidth)));
    }

    if (win.up) bodyLeft.push(theme.dim(`  ${GLYPHS.up} ${offset} more`));
    listStartRow = lines.length + bodyLeft.length + 1;
    mainHitRect = { left: 1, right: mainWidth, top: listStartRow, bottom: listStartRow + Math.max(1, height) - 1 };
    listHitRect = win.items > 0 ? { left: 1, right: mainWidth, top: listStartRow, bottom: listStartRow + win.items - 1 } : null;

    if (!rowList.length) {
      bodyLeft.push(`  ${theme.dim('No matching items (press esc or f to reset filter)')}`);
    } else {
      const slice = rowList.slice(offset, offset + win.items);
      slice.forEach((row, idx) => {
        const absIdx = offset + idx;
        bodyLeft.push(formatMultiRow({
          row,
          selected: absIdx === cursor,
          absIndex: absIdx,
          relIndex: absIdx - cursor,
          width: mainWidth,
          showIndex,
          showTree,
          showState,
          showKind,
          showSummary,
          theme,
        }));
      });
    }
    if (win.down) bodyLeft.push(theme.dim(`  ${GLYPHS.down} ${rowList.length - offset - win.items} more`));

    if (showSide) {
      const curRow = rowList[cursor] || null;
      const panelHeight = Math.max(bodyLeft.length, Math.min(height + (showColHead ? 1 : 0), 15));
      const right = buildMultiSidePanel({ row: curRow, items, selectedSet, cancellable, width: sideWidth, height: panelHeight, theme });
      const totalBody = Math.max(bodyLeft.length, right.length);
      const sep = ` ${theme.dim(GLYPHS.gutter)} `;
      for (let i = 0; i < totalBody; i++) {
        const l = padCell(bodyLeft[i] || '', mainWidth);
        const r = right[i] || '';
        lines.push(r ? `${l}${sep}${r}` : l);
      }
    } else {
      lines.push(...bodyLeft);
    }

    if (showDetail) {
      const curRow = rowList[cursor];
      lines.push(curRow && curRow.description ? `    ${theme.dim(clip(curRow.description, availW - 4))}` : '');
    }
    if (meta.length) lines.push(theme.dim(meta.join('   ')));
    lines.push('');

    const ud = `${GLYPHS.up}/${GLYPHS.down}`;
    const visState = selectionState(visibleKeys, selectedSet);
    const allHint = visState === 'all' ? 'deselect all' : 'select all';
    const pairs = filtering
      ? [['enter', 'apply'], ['esc', 'clear']]
      : [
        [ud, 'navigate'],
        ['space', 'toggle'],
        ['a', allHint],
        ['/', 'search'],
        ['enter', 'save', 'to', true],
        ...(cancellable ? [['esc', 'go back']] : []),
      ];
    lines.push(keybar(pairs, { theme, width: cols }));
    block.draw(lines);
  }

  if (typeof term.setMouse === 'function') term.setMouse(true);
  const stopWatching = watchResize(out, render);
  render();

  return new Promise((resolve) => {
    const finish = (cancelled) => {
      restore();
      stopWatching();
      if (typeof term.setMouse === 'function') term.setMouse(false);
      block.clear();
      const result = cancelled ? null : allKeys.filter((k) => selectedSet.has(k));
      if (!cancelled && collapse) {
        const names = items.filter((it) => selectedSet.has(it.key)).map((it) => it.label);
        const summary = names.length === 0
          ? 'none'
          : names.length === items.length
            ? `all (${names.length})`
            : `${names.length} of ${items.length} (${names.slice(0, 3).join(', ')}${names.length > 3 ? `, +${names.length - 3}` : ''})`;
        out.write(`${theme.bold(title)}  ${theme.success(GLYPHS.ok)} ${summary}\n`);
      }
      if (ownIO) term.close();
      resolve(result);
    };

    const toggleRow = (row) => {
      if (!row) return;
      if (row.type === 'all') {
        const res = toggleAllKeys(row.keys, selectedSet);
        notice = `${res.action === 'selected' ? 'Selected' : 'Deselected'} all ${res.count} item${res.count === 1 ? '' : 's'}.`;
      } else if (row.type === 'group') {
        const res = toggleAllKeys(row.keys, selectedSet);
        notice = `${res.action === 'selected' ? 'Enabled' : 'Disabled'} ${row.group} (${res.count}).`;
      } else if (row.type === 'item') {
        if (selectedSet.has(row.key)) {
          selectedSet.delete(row.key);
          notice = `Disabled ${row.label}.`;
        } else {
          selectedSet.add(row.key);
          notice = `Enabled ${row.label}.`;
        }
      }
      render();
    };

    const restore = term.setHandler((str, key = {}) => {
      const { rows: rowList, visibleKeys } = currentModel();

      if (key.name === 'mouse') {
        const { rectContains } = require('./frame');
        if (key.action === 'wheelup' && rowList.length) {
          if (!out.tetherFullscreen || rectContains(mainHitRect, key.col, key.row)) {
            cursor = (cursor + rowList.length - 1) % rowList.length;
            notice = '';
            render();
          }
          return;
        }
        if (key.action === 'wheeldown' && rowList.length) {
          if (!out.tetherFullscreen || rectContains(mainHitRect, key.col, key.row)) {
            cursor = (cursor + 1) % rowList.length;
            notice = '';
            render();
          }
          return;
        }
        // Left-click focuses; clicking an already-focused row or double-clicking toggles it. Right-click ignored.
        if (key.action === 'down' && key.button === 0 && rowList.length && out.tetherFullscreen) {
          if (!rectContains(listHitRect, key.col, key.row)) return;
          const idx = offset + (key.row - listStartRow);
          if (idx >= 0 && idx < rowList.length) {
            const now = Date.now();
            const isRepeat = cursor === idx || (lastClick.row === key.row && now - lastClick.at < 450);
            lastClick = { row: key.row, at: now };
            cursor = idx;
            if (isRepeat) toggleRow(rowList[cursor]);
            else { notice = ''; render(); }
          }
        }
        return;
      }

      if (filtering) {
        if (key.name === 'escape') { query = ''; filtering = false; cursor = 0; offset = 0; notice = ''; render(); return; }
        if (key.name === 'return' || key.name === 'enter') { filtering = false; render(); return; }
        if (key.name === 'backspace') { query = query.slice(0, -1); cursor = 0; offset = 0; render(); return; }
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
        return;
      }

      if (key.name === 'paste' || key.pasted) return;

      if (key.name === 'escape') {
        if (query || filterMode !== 'all') {
          query = '';
          filterMode = 'all';
          cursor = 0;
          offset = 0;
          notice = '';
          render();
          return;
        }
        if (cancellable) finish(true);
        return;
      }
      if (str === 'q' && cancellable) {
        finish(true);
        return;
      }
      if (str === '/') {
        filtering = true;
        notice = '';
        render();
        return;
      }
      if (str === 'f') {
        filterMode = FILTER_MODES[(FILTER_MODES.indexOf(filterMode) + 1) % FILTER_MODES.length];
        cursor = 0;
        offset = 0;
        notice = `Showing ${filterMode} items.`;
        render();
        return;
      }
      if ((key.ctrl && key.name === 'a') || str === 'a' || str === 'A') {
        if (!visibleKeys.length) return;
        const res = toggleAllKeys(visibleKeys, selectedSet);
        notice = `${res.action === 'selected' ? 'Selected' : 'Deselected'} all ${res.count} item${res.count === 1 ? '' : 's'}.`;
        render();
        return;
      }
      if (str === 'n' || str === 'N') {
        if (!visibleKeys.length) return;
        clearKeys(visibleKeys, selectedSet);
        notice = `Deselected all ${visibleKeys.length} item${visibleKeys.length === 1 ? '' : 's'}.`;
        render();
        return;
      }
      if (key.name === 'up' || str === 'k') {
        if (rowList.length) cursor = (cursor + rowList.length - 1) % rowList.length;
        notice = '';
        render();
        return;
      }
      if (key.name === 'down' || str === 'j' || key.name === 'tab') {
        if (rowList.length) cursor = (cursor + 1) % rowList.length;
        notice = '';
        render();
        return;
      }
      if (key.name === 'pageup') {
        if (rowList.length) cursor = Math.max(0, cursor - 10);
        notice = '';
        render();
        return;
      }
      if (key.name === 'pagedown') {
        if (rowList.length) cursor = Math.min(rowList.length - 1, cursor + 10);
        notice = '';
        render();
        return;
      }
      if (key.name === 'home' || str === 'g') {
        cursor = 0;
        notice = '';
        render();
        return;
      }
      if (key.name === 'end' || str === 'G') {
        if (rowList.length) cursor = rowList.length - 1;
        notice = '';
        render();
        return;
      }
      if (key.name === 'space' || str === ' ') {
        toggleRow(rowList[cursor]);
        return;
      }
      if (key.name === 'return' || key.name === 'enter') {
        finish(false);
      }
    });
  });
}

module.exports = {
  chooseMulti,
  selectionState,
  checkboxToken,
  toggleAllKeys,
  clearKeys,
  filterItems,
  buildRows,
  formatMultiRow,
  buildMultiSidePanel,
  wordWrap,
  FILTER_MODES,
};
