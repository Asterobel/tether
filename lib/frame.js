'use strict';
// Shared terminal-native layout & rounded-panel rendering engine for tether.
// Provides independently enclosed containers (╭ ╮ ╰ ╯ ─ │) with embedded titles, deterministic cell geometry,
// horizontal/vertical composition (hstack/vstack), responsive split/collapse, preserved tether anchor header,
// conditional right-column Notification space allocation, and compact Controls framing.
// Every glyph comes from lib/ui.js (GLYPHS), preserving single-cell width and ASCII fallbacks.
const { GLYPHS, createTheme, plain, kv } = require('./ui');
const { tooSmallFrame, MIN_COLS, MIN_ROWS } = require('./listview');

const SPLIT_MIN_COLS = 84;
const SPLIT_MIN_BODY_H = 6;
const PANEL_GAP_X = 1; // 1-cell horizontal gap between independent adjacent containers
const PANEL_PAD_X = 1; // 1-cell horizontal interior padding inside every panel

/** Visible terminal cell count (ANSI-stripped). All GLYPHS are single-cell non-emoji. */
function cellWidth(str) {
  return [...plain(str)].length;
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
  let out = '';
  let n = 0;
  let styled = false;
  for (const tok of s.match(/\x1b\[[0-9;?]*[ -/]*[@-~]|[^\x1b]|\x1b/gu) || []) {
    if (tok.length > 1 || tok === '\x1b') { out += tok; styled = true; continue; }
    if (n >= keep) continue;
    out += tok;
    n++;
  }
  const suffix = keep > 0 || max >= ellLen ? ell.slice(0, max - n) : '';
  return `${out}${suffix}${styled ? '\x1b[0m' : ''}`;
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
  const labelW = Math.min(Math.max(4, Math.floor(width * 0.45)), Math.max(minWidth, ...valid.map(([k]) => cellWidth(k))));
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
  const renderOne = ([k, label]) => `${theme.accent(k)} ${theme.dim(label)}`;
  const build = (ps) => ps.map(renderOne).join(sep);
  const priorityOf = (item) => {
    const p = item[2];
    if (p === true) return 1;
    if (typeof p === 'number' && Number.isFinite(p)) return p;
    if (item[0] === 'esc' || item[0] === 'ctrl+c' || item[0] === 'n / esc') return 1;
    return 3;
  };
  const list = (pairs || []).slice();
  while (list.length > 1 && cellWidth(build(list)) > width) {
    let dropIdx = -1;
    let worstPri = -1;
    for (let i = list.length - 1; i >= 0; i--) {
      const pri = priorityOf(list[i]);
      if (pri > worstPri) { worstPri = pri; dropIdx = i; }
    }
    if (dropIdx < 0) break;
    list.splice(dropIdx, 1);
  }
  return clipCell(build(list), width);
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
      : m.lastActive ? ` ${GLYPHS.sep} last active ${m.lastActive}` : '';
    return theme.warning(`${GLYPHS.ring} paused${tail}`);
  }
  if (m.phase === 'awaiting_approval') {
    return theme.warning(`${GLYPHS.dot} awaiting approval${m.currentTool ? ` ${GLYPHS.sep} ${m.currentTool}` : ''}`);
  }
  if (m.phase === 'working') {
    const extra = m.activeCount > 1 ? ` ${GLYPHS.sep} ${m.activeCount} active` : '';
    return theme.accent(`${GLYPHS.dot} working${m.currentTool ? ` ${GLYPHS.sep} ${m.currentTool}` : ''}${extra}`);
  }
  if (m.connected) {
    return `${theme.success(GLYPHS.dot)} ready${m.lastActive ? theme.dim(` ${GLYPHS.sep} last active ${m.lastActive}`) : ''}`;
  }
  return theme.dim(`${GLYPHS.ring} waiting for app${m.lastActive ? ` ${GLYPHS.sep} last active ${m.lastActive}` : ''}`);
}

/**
 * Builds the preserved Tether anchor header panel:
 *   ╭─ Tether (0.19.0) ────────────────────────────────────────────────────╮
 *   │ Session  tether                      ● ready · last active just now  │
 *   │ Project  tether  D:\code\tether  +23 read-only                       │
 *   │ Mode     auto · sandbox on                                           │
 *   ╰──────────────────────────────────────────────────────────────────────╯
 * Automatically compacts on very short terminals (`rows <= 11`) so primary content stays usable.
 */
function renderHeaderPanel(m, { width = 80, theme = createTheme(false), compact = false, borderless = false } = {}) {
  if (!m) return [];
  const innerW = borderless ? width : Math.max(8, width - 2 - PANEL_PAD_X * 2);
  const badge = statusBadge(m, theme);

  if (borderless) {
    const proj = m.project ? m.project.name : 'none';
    const left = `${theme.bold('Tether')} ${theme.dim(m.version ? `(${m.version})` : '')} ${theme.dim(GLYPHS.sep)} ${theme.bold(proj)} ${theme.dim(GLYPHS.sep)} ${theme.dim(m.modeText || '')}`;
    return [alignLR(left, badge, width, 2)];
  }

  const title = 'Tether';
  const meta = m.version ? `(${m.version})` : '';
  if (compact) {
    const proj = m.project ? m.project.name : 'none';
    const left = `${theme.dim('Session')} ${m.sessionId || 'main'}  ${theme.dim(GLYPHS.sep)}  ${theme.bold(proj)}  ${theme.dim(GLYPHS.sep)}  ${m.modeText || 'ask'}`;
    return renderPanel({ title, meta, lines: [alignLR(left, badge, innerW, 2)], width, theme });
  }

  const projText = !m.project
    ? theme.warning('none active')
    : `${theme.bold(m.project.name)}  ${m.project.path}${(() => {
      const tail = [m.project.readOnly ? 'read-only' : '', m.others ? `+${m.others} read-only` : ''].filter(Boolean);
      return tail.length ? `  ${theme.dim(tail.join(', '))}` : '';
    })()}`;

  const rows = [];
  if (!m.connected && m.url) rows.push(['URL', theme.accent(theme.bold(m.url))]);
  if (!m.connected && m.code) rows.push(['Code', theme.bold(theme.accent(m.code))]);
  rows.push(['Session', m.sessionId || 'main']);
  rows.push(['Project', projText]);
  for (const r of m.extra || []) rows.push(r);
  rows.push(['Mode', m.modeText || 'ask']);

  const labelW = Math.max(7, ...rows.map(([k]) => cellWidth(k)));
  const lines = rows.map(([k, v], idx) => {
    const left = `${theme.dim(padCell(k, labelW))}  ${v}`;
    if (k === 'Session' || (idx === 0 && !rows.some(([rk]) => rk === 'Session'))) {
      return alignLR(left, badge, innerW, 2);
    }
    return clipCell(left, innerW);
  });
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
  headerModel = null,
  headerPanel = null,
  hasSide = false,
  notification = null,
  rows = 24,
  cols = 80,
  theme = createTheme(false),
  fullscreen = true,
  controlsBordered = null,
} = {}) {
  if (fullscreen && (cols < MIN_COLS || rows < MIN_ROWS)) {
    return { tooSmall: true, rows, cols };
  }
  const outerW = Math.max(20, cols - 1);
  const borderlessHeader = rows <= 8;
  const compactHeader = !borderlessHeader && rows <= 12;
  let headLines = Array.isArray(headerPanel)
    ? headerPanel
    : headerModel
      ? renderHeaderPanel(headerModel, { width: outerW, theme, compact: compactHeader, borderless: borderlessHeader })
      : [];

  let useControlsPanel = controlsBordered !== null
    ? !!controlsBordered
    : (rows >= 10 && rows - headLines.length >= 6);
  let controlsH = useControlsPanel ? 3 : 1;
  // Never let a tall custom header push Controls off-screen: fall back to borderless Controls first, then trim header if needed.
  if (headLines.length + 3 + controlsH > rows && useControlsPanel && controlsBordered === null) {
    useControlsPanel = false;
    controlsH = 1;
  }
  if (headLines.length + 3 + controlsH > rows && headLines.length > 1) {
    const maxHead = Math.max(1, rows - 3 - controlsH);
    headLines = headLines.slice(0, maxHead);
  }
  const bodyH = Math.max(3, rows - headLines.length - controlsH);

  const split = !!(hasSide && outerW >= SPLIT_MIN_COLS && bodyH >= SPLIT_MIN_BODY_H);
  const sideW = split ? Math.min(40, Math.max(28, Math.floor(outerW * 0.34))) : 0;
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

  return {
    tooSmall: false,
    rows,
    cols,
    outerW,
    headLines,
    useControlsPanel,
    controlsH,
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
  };
}

/**
 * Composes a complete independently-enclosed terminal dashboard frame:
 *   Header panel (width W)
 *   Primary panel (left) [1-cell gap] Side panel(s) (right, optional dynamic Notification below)
 *   Controls panel (width W)
 * Every row is guaranteed <= `cols` visible cells, with exact aligned outer edges across all stacked panels.
 */
function renderDashboard({
  headerModel = null,
  headerPanel = null,
  main = { title: '', meta: '', rightTitle: '', lines: [], borderTone: 'dim', titleTone: 'bold' },
  sideTop = null,
  sideBottom = null,
  notification = null,
  controlsText = '',
  controlsTitle = 'Controls',
  rows = 24,
  cols = 80,
  theme = createTheme(false),
  fullscreen = true,
} = {}) {
  const hasSide = !!(sideTop || sideBottom);
  const m = computeDashboardMetrics({ headerModel, headerPanel, hasSide, notification, rows, cols, theme, fullscreen });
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

  const controlsPanel = m.useControlsPanel
    ? renderPanel({
      title: controlsTitle,
      lines: [controlsText],
      width: m.outerW,
      height: 3,
      theme,
    })
    : [clipCell(controlsText, cols)];

  return vstack([m.headLines, bodyLines, controlsPanel], 0).slice(0, rows);
}

// Backwards-compatible alias for any callers referencing renderAnchorHeader
const renderAnchorHeader = (m, opts) => renderHeaderPanel(m, opts);

module.exports = {
  SPLIT_MIN_COLS,
  SPLIT_MIN_BODY_H,
  PANEL_GAP_X,
  PANEL_PAD_X,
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
  renderDashboard,
};
