'use strict';
// Shared terminal-native layout & rounded-panel rendering engine for tether.
// Provides independently enclosed containers (╭ ╮ ╰ ╯ ─ │) with embedded titles, deterministic cell geometry,
// horizontal/vertical composition (hstack/vstack), responsive split/collapse, preserved tether anchor header,
// conditional right-column Notification space allocation, and compact Controls framing.
// Every glyph comes from lib/ui.js (GLYPHS), preserving single-cell width and ASCII fallbacks.
const { GLYPHS, createTheme, plain, kv, SINGLE_CELL } = require('./ui');
const { styledCells, renderCellSlice } = require('./fullscreen');
const { formatKeyToken } = require('./format');
const { tooSmallFrame, MIN_COLS, MIN_ROWS } = require('./listview');

const MIN_SIDE_WIDTH = 28; // Room for Last Active plus a value, padding and borders.
const SPLIT_MIN_BODY_H = 6;
const PANEL_GAP_X = 1; // 1-cell horizontal gap between independent adjacent containers
const PANEL_PAD_X = 1; // 1-cell horizontal interior padding inside every panel

/** Authoritative outer application width for a terminal of `cols` columns (never exceeds `cols`). */
function outerWidth(cols) {
  const n = Math.max(1, Number(cols) || 80);
  return n > 1 ? n - 1 : 1;
}

/** Visible terminal cell count (ANSI-stripped). All GLYPHS are single-cell non-emoji. */
function cellWidth(str) {
  const text = plain(str);
  return SINGLE_CELL.test(text) ? text.length : styledCells(text).length;
}

/** Truncates a possibly ANSI-styled string to at most `width` visible cells (adding ellipsis if cut). */
function clipCell(str, width) {
  const s = String(str == null ? '' : str);
  const max = Math.max(0, width);
  if (max === 0) return '';
  if (cellWidth(s) <= max) return s;
  const ell = GLYPHS.ellipsis;
  const ellLen = cellWidth(ell);
  const keep = Math.max(0, max - ellLen);
  const cells = styledCells(s);
  const end = cells[keep]?.cont ? keep - 2 : keep - 1;
  return renderCellSlice(cells, 0, end) + ell.slice(0, max);
}

/** Clips and right-pads a string to exact visible cell width `width`. */
function padCell(str, width) {
  const clipped = clipCell(str, width);
  const rem = Math.max(0, width - cellWidth(clipped));
  return rem ? `${clipped}${' '.repeat(rem)}` : clipped;
}

/** Left- and right-aligned text on one row of exact width `width` (truncates left first; drops right if tight). */
function alignLR(left, right, width, minGap = 2) {
  const w = Math.max(1, width);
  const rText = right ? String(right) : '';
  if (!rText) return clipCell(left, w);
  const rLen = cellWidth(rText);
  if (rLen + minGap + 4 > w) return clipCell(left, w);
  const lMax = w - rLen - minGap;
  const lClip = clipCell(left, lMax);
  const gap = Math.max(minGap, w - cellWidth(lClip) - rLen);
  return `${lClip}${' '.repeat(gap)}${rText}`;
}

/** Shared key-value column alignment helper with clipping to `width` cells. */
function alignKV(rows, width, { theme = createTheme(false), minWidth = 0, gap = 2 } = {}) {
  const valid = (rows || []).filter((r) => Array.isArray(r) && r.length >= 2 && r[1] !== undefined && r[1] !== null && r[1] !== '');
  if (!valid.length) return [];
  const labelW = Math.min(Math.max(4, Math.ceil(width * 0.45)), Math.max(minWidth, ...valid.map(([k]) => cellWidth(k))));
  const sep = ' '.repeat(gap);
  return valid.map(([k, v]) => {
    const label = padCell(String(k), labelW);
    return clipCell(`${theme.dim(label)}${sep}${v}`, width);
  });
}

/** Word-wraps plain text cleanly into lines of at most `width` cells. */
function wrapText(text, width) {
  const w = Math.max(8, width);
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const out = [];
  let line = '';
  for (const word of words) {
    if (!line) { line = word.slice(0, w); continue; }
    if (line.length + 1 + word.length <= w) line += ` ${word}`;
    else { out.push(line); line = word.slice(0, w); }
  }
  if (line) out.push(line);
  return out;
}

/** Compact two-column shortcut list for side panes: accent key left, dim description aligned. */
function keyRows(pairs, width, theme = createTheme(false)) {
  const valid = (pairs || []).filter((p) => Array.isArray(p) && p.length >= 2);
  if (!valid.length) return [];
  const keyW = Math.min(10, Math.max(4, ...valid.map(([k]) => cellWidth(k))));
  return valid.map(([k, desc]) => clipCell(`${theme.accent(padCell(String(k), keyW))}  ${theme.dim(desc)}`, width));
}

/**
 * Compact inline horizontal Controls line: "key label   key label".
 * Each item is `[key, label]` or `[key, label, priorityOrPin]`:
 *   - `true` or `1` = highest priority (kept on tight widths)
 *   - higher numeric priority (e.g. `2`, `3`, `4`, `5`) drops first when terminal width is constrained
 *   - ties drop from right to left (preserving left-to-right display order of surviving controls).
 */
function controlBar(pairs, { width = 80, theme = createTheme(false), gap = 3 } = {}) {
  const sep = ' '.repeat(gap);
  const renderOne = ([k, label]) => `${theme.accent(k)} ${label}`;
  const build = (ps) => ps.map(renderOne).join(sep);
  const priorityOf = (item) => {
    const p = item[2];
    if (p === true) return 1;
    if (typeof p === 'number' && Number.isFinite(p)) return p;
    if (item[0] === 'esc' || item[0] === 'ctrl+c' || item[0] === 'n / esc') return 1;
    return 3;
  };
  const list = (pairs || []).slice();
  const formatted = list.map((item) => {
    const tok = formatKeyToken(item[0]) || String(item[0] || '');
    return [tok, item[1], item[2]];
  });
  while (formatted.length > 1 && cellWidth(build(formatted)) > width) {
    let dropIdx = -1;
    let worstPri = -1;
    for (let i = formatted.length - 1; i >= 0; i--) {
      const pri = priorityOf(formatted[i]);
      if (pri > worstPri) { worstPri = pri; dropIdx = i; }
    }
    if (dropIdx < 0) break;
    formatted.splice(dropIdx, 1);
  }
  return clipCell(build(formatted), width);
}

/** Hairline section divider for compact / inline fallback views (`Title (N) ────`). */
function sectionRule(title, width, theme = createTheme(false), { meta = '' } = {}) {
  const w = Math.max(1, width);
  const rawTitle = String(title || '').trim();
  const rawMeta = String(meta || '').trim();
  if (!rawTitle) return theme.dim(GLYPHS.hline.repeat(w));
  const head = rawMeta ? `${theme.bold(rawTitle)} ${theme.dim(rawMeta)}` : theme.bold(rawTitle);
  const headLen = cellWidth(head);
  if (headLen >= w) return clipCell(head, w);
  const rem = w - headLen;
  if (rem < 3) return padCell(head, w);
  return `${head} ${theme.dim(GLYPHS.hline.repeat(rem - 1))}`;
}

/**
 * Renders one independently enclosed panel with rounded corners (`╭ ╮ ╰ ╯ ─ │`) and embedded top-border title.
 * Guaranteed: returns `height` lines (when `height` is provided, else `lines.length + 2`), each of exact visible width `width`.
 */
function renderPanel({
  title = '',
  meta = '',
  rightTitle = '',
  lines = [],
  width = 40,
  height = null,
  padX = PANEL_PAD_X,
  borderTone = 'dim',
  titleTone = 'bold',
  theme = createTheme(false),
} = {}) {
  const w = Math.max(6, width);
  const innerW = Math.max(1, w - 2 - padX * 2);
  const bStyle = borderTone === 'warning' ? theme.warning
    : borderTone === 'error' ? theme.error
      : borderTone === 'accent' ? theme.accent
        : borderTone === 'success' ? theme.success
          : theme.dim;
  const tStyle = titleTone === 'warning' ? (s) => theme.bold(theme.warning(s))
    : titleTone === 'error' ? (s) => theme.bold(theme.error(s))
      : titleTone === 'accent' ? (s) => theme.bold(theme.accent(s))
        : titleTone === 'success' ? (s) => theme.bold(theme.success(s))
          : theme.bold;

  const hSpan = w - 2; // cells between ╭ and ╮
  let topBar;
  const rawTitle = String(title || '').trim();
  const rawMeta = String(meta || '').trim();
  const rawRight = String(rightTitle || '').trim();
  if (!rawTitle && !rawRight) {
    topBar = `${bStyle(GLYPHS.tl + GLYPHS.hline.repeat(hSpan) + GLYPHS.tr)}`;
  } else {
    const leftLabel = rawTitle
      ? (rawMeta ? `${tStyle(rawTitle)} ${theme.dim(rawMeta)}` : tStyle(rawTitle))
      : '';
    const leftSeg = leftLabel ? `${bStyle(GLYPHS.hline)} ${leftLabel} ` : '';
    const rightSeg = rawRight ? ` ${theme.dim(rawRight)} ${bStyle(GLYPHS.hline)}` : '';
    const leftLen = cellWidth(leftSeg);
    const rightLen = cellWidth(rightSeg);
    if (leftLen + rightLen <= hSpan) {
      const fill = hSpan - leftLen - rightLen;
      topBar = `${bStyle(GLYPHS.tl)}${leftSeg}${bStyle(GLYPHS.hline.repeat(fill))}${rightSeg}${bStyle(GLYPHS.tr)}`;
    } else if (leftLabel) {
      // Drop rightTitle first, then clip left title so top border is always exact width `w`.
      const maxTitle = Math.max(1, hSpan - 3);
      const clipped = clipCell(leftLabel, maxTitle);
      const used = 1 + 1 + cellWidth(clipped) + 1;
      const fill = Math.max(0, hSpan - used);
      topBar = `${bStyle(GLYPHS.tl)}${bStyle(GLYPHS.hline)} ${clipped} ${bStyle(GLYPHS.hline.repeat(fill))}${bStyle(GLYPHS.tr)}`;
    } else {
      const clipped = clipCell(rawRight, Math.max(1, hSpan - 3));
      const fill = Math.max(0, hSpan - (cellWidth(clipped) + 3));
      topBar = `${bStyle(GLYPHS.tl)}${bStyle(GLYPHS.hline.repeat(fill))} ${theme.dim(clipped)} ${bStyle(GLYPHS.hline)}${bStyle(GLYPHS.tr)}`;
    }
  }

  const bodyRows = height !== null ? Math.max(0, height - 2) : (lines ? lines.length : 0);
  const padStr = ' '.repeat(padX);
  const vL = bStyle(GLYPHS.gutter);
  const vR = bStyle(GLYPHS.gutter);
  const out = [topBar];
  for (let i = 0; i < bodyRows; i++) {
    const content = padCell(lines && lines[i] !== undefined ? lines[i] : '', innerW);
    out.push(`${vL}${padStr}${content}${padStr}${vR}`);
  }
  out.push(bStyle(`${GLYPHS.bl}${GLYPHS.hline.repeat(hSpan)}${GLYPHS.br}`));
  return out;
}

/** Composes two or more rendered panel line arrays side by side with `gap` spaces (default 1 cell). */
function hstack(panels, gap = PANEL_GAP_X) {
  const valid = (panels || []).filter((p) => Array.isArray(p) && p.length > 0);
  if (!valid.length) return [];
  if (valid.length === 1) return valid[0].slice();
  const h = Math.max(...valid.map((p) => p.length));
  const widths = valid.map((p) => cellWidth(p[0] || ''));
  const sep = ' '.repeat(gap);
  const out = [];
  for (let r = 0; r < h; r++) {
    out.push(valid.map((p, idx) => padCell(p[r] !== undefined ? p[r] : '', widths[idx])).join(sep));
  }
  return out;
}

/** Stacks rendered panel line arrays vertically with `gap` blank rows (default 0 — independent borders carry separation). */
function vstack(panels, gap = 0) {
  const valid = (panels || []).filter((p) => Array.isArray(p) && p.length > 0);
  const out = [];
  for (let i = 0; i < valid.length; i++) {
    if (i > 0 && gap > 0) for (let g = 0; g < gap; g++) out.push('');
    out.push(...valid[i]);
  }
  return out;
}

/**
 * Formats Tether's real-time session status badge from either live `sessionState` snapshot or legacy model flags.
 */
function statusBadge(m, theme = createTheme(false)) {
  if (!m) return '';
  if (m.paused) {
    const tail = m.pausedNote
      ? ` ${GLYPHS.sep} ${m.pausedNote}`
      : m.lastActive ? ` ${GLYPHS.sep} Last Active ${m.lastActive}` : '';
    return theme.warning(`${GLYPHS.ring} Paused${tail}`);
  }
  if (m.phase === 'awaiting_approval') {
    return theme.warning(`${GLYPHS.dot} Awaiting Approval${m.currentTool ? ` ${GLYPHS.sep} ${m.currentTool}` : ''}`);
  }
  if (m.phase === 'working') {
    const extra = m.activeCount > 1 ? ` ${GLYPHS.sep} ${m.activeCount} Active` : '';
    return theme.accent(`${GLYPHS.dot} Working${m.currentTool ? ` ${GLYPHS.sep} ${m.currentTool}` : ''}${extra}`);
  }
  if (m.connected) {
    return `${theme.success(GLYPHS.dot)} Ready${m.lastActive ? theme.dim(` ${GLYPHS.sep} Last Active ${m.lastActive}`) : ''}`;
  }
  return theme.dim(`${GLYPHS.ring} Waiting For App${m.lastActive ? ` ${GLYPHS.sep} Last Active ${m.lastActive}` : ''}`);
}

/**
 * Builds the Tether header panel:
 *   ╭─ Tether (0.20.0) ────────────────────────────────────────────────────╮
 *   │ Session  tether                                                      │
 *   │ Project  tether  D:\computer-science\tether  +23 Read-Only           │
 *   │ Mode     Auto · Sandbox On                                           │
 *   ╰──────────────────────────────────────────────────────────────────────╯
 */
function renderHeaderPanel(m, { width = 80, theme = createTheme(false), compact = false, borderless = false } = {}) {
  if (!m) return [];
  const innerW = borderless ? width : Math.max(8, width - 2 - PANEL_PAD_X * 2);

  if (borderless) {
    const proj = m.project ? m.project.name : 'none';
    const left = `${theme.bold('Tether')} ${theme.dim(m.version ? `(${m.version})` : '')} ${theme.dim(GLYPHS.sep)} ${theme.bold(proj)} ${theme.dim(GLYPHS.sep)} ${theme.dim(m.modeText || '')}`;
    return [clipCell(left, width)];
  }

  const title = 'Tether';
  const meta = m.version ? `(${m.version})` : '';
  if (compact) {
    const proj = m.project ? m.project.name : 'none';
    const left = `${theme.dim('Session')} ${m.sessionId || 'main'}  ${theme.dim(GLYPHS.sep)}  ${theme.bold(proj)}  ${theme.dim(GLYPHS.sep)}  ${m.modeText || 'Ask'}`;
    return renderPanel({ title, meta, lines: [clipCell(left, innerW)], width, theme });
  }

  const projText = !m.project
    ? theme.warning('None Active')
    : `${theme.bold(m.project.name)}  ${m.project.path}${(() => {
      const tail = [m.project.readOnly ? 'Read-Only' : '', m.others ? `+${m.others} Read-Only` : ''].filter(Boolean);
      return tail.length ? `  ${theme.dim(tail.join(', '))}` : '';
    })()}`;

  const rows = [
    ['Session', m.sessionId || 'main'],
    ['Project', projText],
    ['Mode', m.modeText || 'Ask'],
  ];

  const labelW = Math.max(7, ...rows.map(([k]) => cellWidth(k)));
  const lines = rows.map(([k, v]) => clipCell(`${theme.dim(padCell(k, labelW))}  ${v}`, innerW));
  for (const w of m.warnings || []) lines.push(clipCell(theme.warning(`${GLYPHS.err} ${w}`), innerW));

  return renderPanel({ title, meta, lines, width, theme });
}

/**
 * Computes exact deterministic terminal-cell geometry for a dashboard screen BEFORE rendering windowed lists.
 * Supports:
 * - Fullscreen independently enclosed panels (Header + Main/Side + Controls)
 * - Conditional right-column Notification panel (subdivides right column ONLY when notification is active)
 * - Responsive collapse on narrow (`cols < 84`) and short (`rows <= 11`) terminals.
 */
function computeDashboardMetrics({
  mainWidth = null,
  minSideWidth = MIN_SIDE_WIDTH,
  headerModel = null,
  headerPanel = null,
  hasSide = false,
  notification = null,
  bottomPanel = null,
  bottomH: requestedBottomH = 0,
  rows = 24,
  cols = 80,
  theme = createTheme(false),
  fullscreen = true,
  controlsBordered = null,
  controlsLineCount = 1,
  compact = false,
  contentHeight = null,
} = {}) {
  if (fullscreen && (cols < MIN_COLS || rows < MIN_ROWS)) {
    return { tooSmall: true, rows, cols };
  }
  const outerW = outerWidth(cols);
  const borderlessHeader = rows <= 8;
  const compactHeader = !borderlessHeader && rows <= 12;
  let headLines = Array.isArray(headerPanel)
    ? headerPanel
    : headerModel
      ? renderHeaderPanel(headerModel, { width: outerW, theme, compact: compactHeader, borderless: borderlessHeader })
      : [];

  const ctrlRows = Math.max(1, Number(controlsLineCount) || 1);
  let useControlsPanel = controlsBordered !== null
    ? !!controlsBordered
    : (rows >= 10 && rows - headLines.length >= 6);
  let controlsH = useControlsPanel ? ctrlRows + 2 : ctrlRows;

  // Temporary bottom input strip (e.g. Search / Command): deducts from main-content height so Controls stays anchored.
  let bottomH = 0;
  let bottomCompact = false;
  if (Array.isArray(bottomPanel)) {
    bottomH = bottomPanel.length;
  } else if (bottomPanel && typeof bottomPanel === 'object') {
    const lineCount = Array.isArray(bottomPanel.lines) ? Math.max(1, bottomPanel.lines.length) : 1;
    bottomH = bottomPanel.compact ? 1 : lineCount + 2;
    bottomCompact = !!bottomPanel.compact;
  } else if (requestedBottomH > 0) {
    bottomH = requestedBottomH;
  }

  // Never let a tall custom header or bottom strip push Controls off-screen:
  // downgrade Controls to borderless first (when unspecified), then collapse bottomPanel if compactLine exists, then trim header.
  if (headLines.length + 3 + bottomH + controlsH > rows && useControlsPanel && controlsBordered === null) {
    useControlsPanel = false;
    controlsH = ctrlRows;
  }
  if (headLines.length + 3 + bottomH + controlsH > rows && bottomH > 1 && bottomPanel && typeof bottomPanel === 'object' && !Array.isArray(bottomPanel) && bottomPanel.compactLine !== undefined) {
    bottomCompact = true;
    bottomH = 1;
  }
  if (headLines.length + 3 + bottomH + controlsH > rows && headLines.length > 1) {
    const maxHead = Math.max(1, rows - 3 - bottomH - controlsH);
    headLines = headLines.slice(0, maxHead);
  }
  const maxBodyH = Math.max(3, rows - headLines.length - bottomH - controlsH);
  const bodyH = compact && contentHeight !== null
    ? Math.min(maxBodyH, Math.max(3, contentHeight + 2))
    : maxBodyH;

  // Named lists request a measured width. Activity needs room for the clock,
  // event glyph and a short description. Avoid clipping list labels to fit Details.
  const minMain = mainWidth || 30;
  const sideMin = Math.max(16, minSideWidth || MIN_SIDE_WIDTH);
  const split = !!(hasSide && outerW >= minMain + PANEL_GAP_X + sideMin && bodyH >= SPLIT_MIN_BODY_H);
  const preferredSide = mainWidth ? outerW - PANEL_GAP_X - mainWidth : Math.min(40, Math.floor(outerW * 0.34));
  const sideW = split ? Math.min(outerW - minMain - PANEL_GAP_X, Math.max(mainWidth ? sideMin : 31, preferredSide)) : 0;
  const mainW = split ? outerW - sideW - PANEL_GAP_X : outerW;
  const mainInnerW = Math.max(8, mainW - 2 - PANEL_PAD_X * 2);
  const sideInnerW = split ? Math.max(8, sideW - 2 - PANEL_PAD_X * 2) : 0;

  // Dynamic Notification sizing: NEVER reserves space when null; never alters header, main, or controls when split.
  let notifH = 0;
  let notifPlacement = 'none'; // 'side' | 'stack' | 'none'
  let notifLines = [];
  if (notification && notification.text) {
    const icon = notification.kind === 'ok' ? theme.success(GLYPHS.ok)
      : notification.kind === 'error' ? theme.error(GLYPHS.err)
        : notification.kind === 'warn' ? theme.warning(GLYPHS.err)
          : theme.accent(GLYPHS.dot);
    const suffix = notification.count > 1 ? ` ${theme.dim(`${GLYPHS.times}${notification.count}`)}` : '';
    const textW = split ? Math.max(8, sideInnerW - 2) : Math.max(8, mainInnerW - 2);
    const wrapped = wrapText(notification.text, textW).slice(0, 2);
    notifLines = wrapped.map((wl, i) => (i === 0 ? `${icon} ${wl}${wrapped.length === 1 ? suffix : ''}` : `  ${wl}${i === wrapped.length - 1 ? suffix : ''}`));
    const wanted = Math.max(3, notifLines.length + 2);
    if (split && bodyH >= wanted + 4) {
      notifH = wanted;
      notifPlacement = 'side';
    } else if (!split && bodyH >= wanted + 5) {
      notifH = wanted;
      notifPlacement = 'stack';
    }
  }

  const mainPanelH = notifPlacement === 'stack' ? bodyH - notifH : bodyH;
  const mainContentH = Math.max(1, mainPanelH - 2);
  const sideTopH = split ? (notifPlacement === 'side' ? bodyH - notifH : bodyH) : 0;
  const sideTopContentH = split ? Math.max(1, sideTopH - 2) : 0;

  // 1-based terminal row where interior line 0 of the primary panel renders.
  const mainContentStartRow = headLines.length + 2;
  const bodyTopRow = headLines.length + 1;
  const mainRect = { left: 1, right: mainW, top: bodyTopRow, bottom: bodyTopRow + mainPanelH - 1 };
  const mainContentRect = {
    left: 1 + 1 + PANEL_PAD_X,
    right: Math.max(1 + 1 + PANEL_PAD_X, mainW - 1 - PANEL_PAD_X),
    top: mainContentStartRow,
    bottom: mainContentStartRow + mainContentH - 1,
  };
  const sideLeft = split ? mainW + PANEL_GAP_X + 1 : 0;
  const sideRight = split ? sideLeft + sideW - 1 : 0;
  const sideTopRect = split ? { left: sideLeft, right: sideRight, top: bodyTopRow, bottom: bodyTopRow + sideTopH - 1 } : null;
  const sideTopContentRect = split ? {
    left: sideLeft + 1 + PANEL_PAD_X,
    right: Math.max(sideLeft + 1 + PANEL_PAD_X, sideRight - 1 - PANEL_PAD_X),
    top: bodyTopRow + 1,
    bottom: bodyTopRow + sideTopContentH,
  } : null;
  const notifRect = notifPlacement === 'side'
    ? { left: sideLeft, right: sideRight, top: bodyTopRow + sideTopH, bottom: bodyTopRow + sideTopH + notifH - 1 }
    : notifPlacement === 'stack'
      ? { left: 1, right: mainW, top: bodyTopRow + mainPanelH, bottom: bodyTopRow + mainPanelH + notifH - 1 }
      : null;
  const bottomTopRow = bodyTopRow + bodyH;
  const bottomRect = bottomH > 0 ? { left: 1, right: outerW, top: bottomTopRow, bottom: bottomTopRow + bottomH - 1 } : null;
  const controlsTopRow = bottomTopRow + bottomH;
  const controlsRect = { left: 1, right: outerW, top: controlsTopRow, bottom: controlsTopRow + controlsH - 1 };
  const regions = {
    header: headLines.length ? { left: 1, right: outerW, top: 1, bottom: headLines.length } : null,
    main: mainRect,
    mainContent: mainContentRect,
    sideTop: sideTopRect,
    sideTopContent: sideTopContentRect,
    notification: notifRect,
    bottom: bottomRect,
    controls: controlsRect,
  };

  return {
    tooSmall: false,
    rows,
    cols,
    outerW,
    headLines,
    useControlsPanel,
    controlsH,
    bottomH,
    bottomCompact,
    bodyH,
    split,
    mainW,
    mainInnerW,
    sideW,
    sideInnerW,
    mainPanelH,
    mainContentH,
    sideTopH,
    sideTopContentH,
    notifH,
    notifPlacement,
    notifLines,
    mainContentStartRow,
    regions,
  };
}

/** True when 1-based terminal coordinates `(col, row)` fall inside `rect` (inclusive). */
function rectContains(rect, col, row) {
  if (!rect || !Number.isFinite(col) || !Number.isFinite(row)) return false;
  return col >= rect.left && col <= rect.right && row >= rect.top && row <= rect.bottom;
}

/** Returns the first matching region name for 1-based `(col, row)`, or null when outside all interactive regions. */
function hitTestRegions(regions, col, row, order = ['mainContent', 'sideTopContent', 'notification', 'bottom', 'controls', 'header']) {
  if (!regions) return null;
  for (const name of order) {
    if (rectContains(regions[name], col, row)) return name;
  }
  return null;
}

/**
 * Composes a complete independently-enclosed terminal dashboard frame:
 *   Header panel (width W)
 *   Primary panel (left) [1-cell gap] Side panel(s) (right, optional dynamic Notification below)
 *   Optional temporary bottom input panel (width W, deducted from bodyH)
 *   Controls panel (width W, anchored at the bottom)
 * Every row is guaranteed <= `cols` visible cells, with exact aligned outer edges across all stacked panels.
 */
function renderDashboard({
  mainWidth = null,
  minSideWidth = MIN_SIDE_WIDTH,
  headerModel = null,
  headerPanel = null,
  main = { title: '', meta: '', rightTitle: '', lines: [], borderTone: 'dim', titleTone: 'bold' },
  sideTop = null,
  sideBottom = null,
  notification = null,
  bottomPanel = null,
  controlsText = '',
  controlsLines = null,
  controlsTitle = 'Controls',
  controlsBordered = null,
  compact = false,
  contentHeight = null,
  rows = 24,
  cols = 80,
  theme = createTheme(false),
  fullscreen = true,
} = {}) {
  const hasSide = !!(sideTop || sideBottom);
  const ctrlArr = Array.isArray(controlsLines) && controlsLines.length ? controlsLines : [controlsText];
  const m = computeDashboardMetrics({
    mainWidth, minSideWidth, headerModel, headerPanel, hasSide, notification, bottomPanel,
    rows, cols, theme, fullscreen, controlsBordered, controlsLineCount: ctrlArr.length, compact, contentHeight,
  });
  if (m.tooSmall) return tooSmallFrame(rows, cols);

  const mainPanel = renderPanel({
    title: main.title || '',
    meta: main.meta || '',
    rightTitle: main.rightTitle || '',
    lines: (main.lines || []).slice(0, m.mainContentH),
    width: m.mainW,
    height: m.mainPanelH,
    borderTone: main.borderTone || 'dim',
    titleTone: main.titleTone || 'bold',
    theme,
  });

  const makeNotifPanel = (w) => renderPanel({
    title: notification && notification.title ? notification.title : 'Notification',
    meta: '',
    lines: m.notifLines,
    width: w,
    height: m.notifH,
    borderTone: notification && notification.kind === 'error' ? 'error'
      : notification && notification.kind === 'warn' ? 'warning'
        : 'dim',
    titleTone: notification && notification.kind === 'error' ? 'error'
      : notification && notification.kind === 'warn' ? 'warning'
        : 'bold',
    theme,
  });

  let bodyLines;
  if (m.split) {
    let rightCol;
    if (m.notifPlacement === 'side') {
      // Dynamic right-column subdivision: top panel shrinks cleanly to fit Notification below; Activity & outer bounds stay fixed.
      const topPanel = renderPanel({
        title: (sideTop && sideTop.title) || '',
        meta: (sideTop && sideTop.meta) || '',
        lines: (sideTop && sideTop.lines) || [],
        width: m.sideW,
        height: m.sideTopH,
        borderTone: (sideTop && sideTop.borderTone) || 'dim',
        titleTone: (sideTop && sideTop.titleTone) || 'bold',
        theme,
      });
      rightCol = vstack([topPanel, makeNotifPanel(m.sideW)], 0);
    } else if (sideTop && sideBottom && m.bodyH >= 9) {
      const wantBot = Math.min((sideBottom.lines || []).length + 2, Math.max(4, Math.floor(m.bodyH * 0.45)));
      const botH = Math.min(wantBot, m.bodyH - 4);
      const topH = m.bodyH - botH;
      const topPanel = renderPanel({
        title: sideTop.title || '',
        meta: sideTop.meta || '',
        lines: sideTop.lines || [],
        width: m.sideW,
        height: topH,
        borderTone: sideTop.borderTone || 'dim',
        titleTone: sideTop.titleTone || 'bold',
        theme,
      });
      const botPanel = renderPanel({
        title: sideBottom.title || '',
        meta: sideBottom.meta || '',
        lines: sideBottom.lines || [],
        width: m.sideW,
        height: botH,
        borderTone: sideBottom.borderTone || 'dim',
        titleTone: sideBottom.titleTone || 'bold',
        theme,
      });
      rightCol = vstack([topPanel, botPanel], 0);
    } else {
      const only = sideTop || sideBottom;
      rightCol = renderPanel({
        title: (only && only.title) || '',
        meta: (only && only.meta) || '',
        lines: (only && only.lines) || [],
        width: m.sideW,
        height: m.bodyH,
        borderTone: (only && only.borderTone) || 'dim',
        titleTone: (only && only.titleTone) || 'bold',
        theme,
      });
    }
    bodyLines = hstack([mainPanel, rightCol], PANEL_GAP_X);
  } else if (m.notifPlacement === 'stack') {
    bodyLines = vstack([mainPanel, makeNotifPanel(m.mainW)], 0);
  } else {
    bodyLines = mainPanel;
  }

  let bottomLines = [];
  if (Array.isArray(bottomPanel)) {
    bottomLines = bottomPanel.slice(0, m.bottomH).map((l) => padCell(l, m.outerW));
  } else if (bottomPanel && typeof bottomPanel === 'object') {
    if (m.bottomCompact) {
      const raw = bottomPanel.compactLine !== undefined ? bottomPanel.compactLine : ((bottomPanel.lines && bottomPanel.lines[0]) || '');
      bottomLines = [padCell(raw, m.outerW)];
    } else {
      bottomLines = renderPanel({
        title: bottomPanel.title || '',
        meta: bottomPanel.meta || '',
        rightTitle: bottomPanel.rightTitle || '',
        lines: bottomPanel.lines || [''],
        width: m.outerW,
        height: m.bottomH,
        borderTone: bottomPanel.borderTone || 'dim',
        titleTone: bottomPanel.titleTone || 'bold',
        theme,
      });
    }
  }

  const controlsPanel = m.useControlsPanel
    ? renderPanel({
      title: controlsTitle,
      lines: ctrlArr,
      width: m.outerW,
      height: m.controlsH,
      theme,
    })
    : ctrlArr.map((l) => padCell(l, m.outerW));

  return vstack([m.headLines, bodyLines, bottomLines, controlsPanel], 0).slice(0, rows);
}

// Backwards-compatible alias for any callers referencing renderAnchorHeader
const renderAnchorHeader = (m, opts) => renderHeaderPanel(m, opts);

module.exports = {
  SPLIT_MIN_BODY_H,
  PANEL_GAP_X,
  PANEL_PAD_X,
  outerWidth,
  cellWidth,
  clipCell,
  padCell,
  alignLR,
  alignKV,
  wrapText,
  keyRows,
  controlBar,
  sectionRule,
  renderPanel,
  hstack,
  vstack,
  statusBadge,
  renderHeaderPanel,
  renderAnchorHeader,
  computeDashboardMetrics,
  rectContains,
  hitTestRegions,
  renderDashboard,
};
