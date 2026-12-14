'use strict';
// Unified Settings & Commands screen for tether.
// Uses lib/frame.js independently enclosed rounded panels:
//   Settings panel (actions + directly adjustable settings with live values) | Details panel
//   Optional temporary Commands bottom panel (prefilled `tether ` CLI entry)
//   Controls panel (bottom-anchored)
// Settings entries are never filtered; pressing `/` opens Commands directly.
const { createTerminalIO } = require('./prompt');
const { createBlock, windowList, rowsOf, columnsOf, watchResize } = require('./listview');
const { GLYPHS, createTheme, keybar, plain } = require('./ui');
const { formatScope, formatKeyToken } = require('./format');
const {
  renderDashboard, computeDashboardMetrics, rectContains, cellWidth, renderPanel, alignKV, clipCell, wrapText, controlBar, sectionRule, outerWidth,
} = require('./frame');
const { createNotifier } = require('./notify');
const { stripControl } = require('./termsafe');

const CLI_PREFIX = 'tether ';
let _cli = null;
const getCli = () => (_cli || (_cli = require('./cli')));

/** Normalizes pasted command text: strips control chars/newlines and removes a duplicate leading `tether ` prefix when empty. */
function normalizeCommandPaste(raw, currentArgs = '') {
  const clean = String(raw || '').replace(/[\r\n]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').trimEnd();
  if (!clean) return '';
  if (!String(currentArgs || '').trim()) {
    return clean.replace(/^\s*tether(?:\s+|$)/i, '');
  }
  return clean;
}

/** Keeps the trailing input cursor visible when a Command string exceeds the panel's inner width. */
function fitInputTail(text, maxWidth) {
  const s = String(text || '');
  const max = Math.max(4, maxWidth);
  if (cellWidth(s) <= max) return s;
  const ell = GLYPHS.ellipsis;
  const ellW = cellWidth(ell);
  const chars = [...s];
  let out = '';
  for (let i = chars.length - 1; i >= 0; i--) {
    const next = chars[i] + out;
    if (cellWidth(next) + ellW > max) break;
    out = next;
  }
  return `${ell}${out}`;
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
 * Builds the contextual `Details` panel when the Settings Commands bar is open.
 * Shows only information relevant to the command being entered (title, description, parsed fields,
 * validation errors, security review status, Tab-completion hints, or concise execution output).
 */
function buildCommandDetailsPane(parsed, { result = null, completionHint = '' } = {}, width, theme, maxHeight = 0) {
  const w = Math.max(12, width);
  const limit = maxHeight > 0 ? maxHeight : 99;
  if (!parsed) return [theme.dim('Enter a Tether CLI command.')];

  const out = [];
  const pushBlank = () => { if (out.length && out[out.length - 1] !== '' && out.length < limit) out.push(''); };

  out.push(theme.bold(clipCell(parsed.title || 'Commands', w)));
  if (parsed.description) {
    for (const wl of wrapText(parsed.description, w).slice(0, 2)) out.push(theme.dim(wl));
  }

  if (result) {
    pushBlank();
    const badge = result.ok ? theme.success(`${GLYPHS.ok} Done`) : theme.error(`${GLYPHS.err} Failed`);
    out.push(badge);
    const bodyLines = (result.lines && result.lines.length ? result.lines : [result.error || result.summary || ''])
      .filter((l) => l !== undefined && l !== null);
    for (const rawLine of bodyLines) {
      if (out.length >= limit) break;
      const safe = stripControl(String(rawLine));
      if (!safe.trim()) continue;
      for (const wl of wrapText(safe, w)) {
        if (out.length >= limit) break;
        out.push(result.ok ? wl : theme.error(wl));
      }
    }
    return out.slice(0, limit);
  }

  if (Array.isArray(parsed.summaryRows) && parsed.summaryRows.length) {
    pushBlank();
    out.push(...alignKV(parsed.summaryRows.map(([k, v]) => [k, stripControl(String(v))]), w, { theme, minWidth: 9, gap: 2 }));
  }

  if (parsed.incomplete) {
    if (Array.isArray(parsed.matches) && parsed.matches.length) {
      pushBlank();
      out.push(theme.dim('Available Matches:'));
      const footerLines = 2; // blank + "Press Tab to complete."
      const listRoom = Math.max(1, limit - out.length - footerLines);
      if (parsed.matches.length <= listRoom) {
        for (const m of parsed.matches) out.push(clipCell(m, w));
      } else {
        for (const wl of wrapText(parsed.matches.join('  '), w).slice(0, listRoom)) out.push(wl);
      }
      if (out.length < limit) {
        pushBlank();
        if (out.length < limit) out.push(theme.dim('Press Tab to complete.'));
      }
    } else {
      pushBlank();
      out.push(...wrapText(`Usage: ${parsed.usage}`, w).map((wl) => theme.dim(wl)));
      if (Array.isArray(parsed.options) && parsed.options.length && out.length < limit) {
        pushBlank();
        const sample = parsed.options.slice(0, 10).join('  ');
        out.push(...wrapText(`Commands: ${sample}`, w).map((wl) => theme.dim(wl)));
      }
    }
  } else if (!parsed.valid && parsed.error) {
    pushBlank();
    const tone = parsed.unsupported ? theme.warning : theme.error;
    for (const wl of wrapText(parsed.error, w)) out.push(tone(wl));
    if (parsed.expected && out.length < limit) {
      for (const wl of wrapText(`Expected: ${parsed.expected}`, w)) out.push(theme.dim(wl));
    }
    if (parsed.usage && !/^Usage:/i.test(parsed.error) && out.length < limit - 1) {
      pushBlank();
      out.push(...wrapText(`Usage: ${parsed.usage}`, w).map((wl) => theme.dim(wl)));
    }
  } else if (parsed.requiresReview) {
    pushBlank();
    out.push(theme.warning(clipCell(`${GLYPHS.err} Review Command`, w)));
    out.push(...wrapText('Review required before execution.', w).map((wl) => theme.dim(wl)));
    if (parsed.securityNote && out.length < limit - 1) {
      for (const wl of wrapText(parsed.securityNote, w)) out.push(theme.dim(wl));
    }
  } else if (parsed.category === 'interactive') {
    pushBlank();
    out.push(theme.accent('Press Enter to open interactive view.'));
  } else if (parsed.valid) {
    pushBlank();
    out.push(theme.success('Ready to execute.'));
  }

  if (completionHint && !(parsed.incomplete && parsed.matches && parsed.matches.length) && out.length < limit - 1) {
    pushBlank();
    out.push(...wrapText(`Matches: ${completionHint}`, w).slice(0, 2).map((wl) => theme.dim(wl)));
  }

  return out.slice(0, limit);
}

/**
 * Width-aware line wrapper for scrollable command output that preserves leading indentation and
 * avoids silently discarding text on long lines (such as `tether help` descriptions or file paths).
 */
function wrapOutputLines(lines, width) {
  const maxW = Math.max(8, width);
  const out = [];
  for (const raw of lines) {
    const s = String(raw == null ? '' : raw);
    if (!s.trim()) { out.push(''); continue; }
    if (cellWidth(s) <= maxW) { out.push(s); continue; }
    const leadMatch = /^(\s+)/.exec(s);
    const lead = leadMatch ? leadMatch[1] : '';
    const contIndentLen = Math.min(Math.max(lead.length + 2, 4), Math.max(2, Math.floor(maxW * 0.25)));
    const contIndent = ' '.repeat(contIndentLen);
    const tokens = s.slice(lead.length).split(/(\s+)/).filter((t) => t.length > 0);
    let cur = lead;
    let isFirstLine = true;
    const flush = () => {
      out.push(cur.replace(/\s+$/, ''));
      cur = contIndent;
      isFirstLine = false;
    };
    const pushLongToken = (tok) => {
      let chunk = '';
      for (const ch of tok) {
        if (cellWidth(cur + chunk + ch) > maxW) {
          if (cur.trim() || chunk) {
            cur += chunk;
            flush();
            chunk = '';
          }
        }
        chunk += ch;
      }
      cur += chunk;
    };
    for (const tok of tokens) {
      if (/^\s+$/.test(tok)) {
        if (!cur.trim()) continue;
        // Collapse multi-space column gaps on continuation lines, keep original spacing on first line when it fits.
        const sp = isFirstLine ? tok : ' ';
        if (cellWidth(cur + sp) <= maxW) cur += sp;
        else flush();
        continue;
      }
      if (cellWidth(cur + tok) <= maxW) {
        cur += tok;
      } else {
        if (cur.trim()) flush();
        if (cellWidth(cur + tok) <= maxW) cur += tok;
        else pushLongToken(tok);
      }
    }
    if (cur.trim()) out.push(cur.replace(/\s+$/, ''));
  }
  return out;
}

/**
 * Bounded scrollable output view for CLI commands that produce substantial multi-line output
 * (e.g. `tether help`, `tether commands`, `tether list`, `tether status`, `tether doctor`).
 * Uses width-aware wrapping with preserved indentation and vertical scrolling so no content is silently truncated.
 */
function showCommandOutput({ title = 'Command Output', lines = [], summary = '', io, input = process.stdin, output = process.stdout, color = undefined } = {}) {
  const ownIO = !io;
  const term = io || createTerminalIO({ input, output, color });
  const out = term.output || output;
  const theme = term.theme || createTheme(color);
  const block = createBlock(out);
  const rawContent = (Array.isArray(lines) ? lines : String(lines || '').split('\n')).map((l) => stripControl(String(l)));
  let scroll = 0;

  function render() {
    const cols = columnsOf(out);
    const rows = rowsOf(out);
    const fullscreen = !!out.tetherFullscreen;
    const metrics = computeDashboardMetrics({ hasSide: false, rows, cols, theme, fullscreen });
    if (metrics.tooSmall) {
      block.draw(renderDashboard({ rows, cols, theme, fullscreen: true }));
      return;
    }
    const innerW = fullscreen ? metrics.mainInnerW : Math.max(20, cols - 1);
    const content = wrapOutputLines(rawContent, innerW);
    const cap = Math.max(1, metrics.mainContentH);
    const maxScroll = Math.max(0, content.length - cap);
    scroll = Math.max(0, Math.min(scroll, maxScroll));
    const shown = content.slice(scroll, scroll + cap);
    const posTag = maxScroll > 0 ? `${scroll + 1}-${Math.min(content.length, scroll + cap)}/${content.length}` : '';
    const ud = `${GLYPHS.up}/${GLYPHS.down}`;
    const controlsText = controlBar([
      ...(maxScroll > 0 ? [[ud, 'Scroll'], ['pgup', 'Page Up', 3], ['pgdn', 'Page Down', 3]] : []),
      ['enter', 'Back', 1],
      ['esc', 'Back', 1],
    ], { width: metrics.useControlsPanel ? metrics.outerW - 4 : metrics.outerW, theme });
    if (fullscreen) {
      block.draw(renderDashboard({
        main: { title, meta: summary ? `(${summary})` : '', rightTitle: posTag, lines: shown },
        controlsText,
        rows,
        cols,
        theme,
        fullscreen: true,
      }));
      return;
    }
    const availW = Math.max(20, cols - 1);
    block.draw([
      sectionRule(title, availW, theme, { meta: posTag }),
      ...shown.map((l) => clipCell(l, availW)),
      '',
      keybar([[ud, 'scroll'], ['esc', 'back']], { theme, width: cols }),
    ]);
  }

  const stopWatching = watchResize(out, render);
  render();

  return new Promise((resolve) => {
    const finish = () => {
      restore();
      stopWatching();
      block.clear();
      if (ownIO) term.close();
      resolve();
    };
    const restore = term.setHandler((str, key = {}) => {
      if (key.name === 'paste' || key.pasted) return;
      if (key.name === 'mouse') {
        if (key.action === 'wheelup') { scroll = Math.max(0, scroll - 1); render(); }
        else if (key.action === 'wheeldown') { scroll += 1; render(); }
        return;
      }
      if (key.name === 'escape' || key.name === 'return' || key.name === 'enter' || (!key.ctrl && !key.meta && str && str.toLowerCase() === 'q')) {
        finish();
        return;
      }
      if (key.name === 'up' || str === 'k') { scroll = Math.max(0, scroll - 1); render(); return; }
      if (key.name === 'down' || str === 'j') { scroll += 1; render(); return; }
      if (key.name === 'pageup') { scroll = Math.max(0, scroll - 10); render(); return; }
      if (key.name === 'pagedown') { scroll += 10; render(); return; }
      if (key.name === 'home' || str === 'g') { scroll = 0; render(); return; }
      if (key.name === 'end' || str === 'G') { scroll = Number.MAX_SAFE_INTEGER; render(); return; }
    });
  });
}

/**
 * Interactive Settings & Commands screen.
 * Accepts static `commands` or live `getCommands()` plus optional `headerModel()`, `getCliContext()`, and `onRunCli()`.
 * Pressing `/` inside Settings opens the Commands bar with `tether ` prefilled; Settings entries are never filtered.
 * Resolves to the chosen action command object, CLI handoff payload, or null when cancelled.
 */
function openPalette({
  commands = [],
  getCommands = null,
  state = {},
  headerModel = null,
  title = 'Settings',
  allowCli = true,
  getCliContext = null,
  onRunCli = null,
  notifierScope = null,
  createNoticeScope = null,
  initialNotice = null,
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

  let commandMode = false;
  let commandArgs = '';
  let cursor = state.cursor || 0;
  let offset = state.offset || 0;
  let prior = { cursor, offset };
  let busy = false;
  let closed = false;
  let listStartRow = 0;
  let listHitRect = null;
  let mainHitRect = null;
  let lastClick = { row: -1, at: 0 };
  let lastCliResult = null;
  let completionHint = '';

  const ownScope = !notifierScope;
  const settingsNotifier = notifierScope || (typeof createNoticeScope === 'function'
    ? createNoticeScope('settings', { onChange: () => { if (!closed) render(); } })
    : createNotifier({
      scope: 'settings',
      onChange: () => { if (!closed) render(); },
    }));
  let commandsNotifier = null;
  const activeNotice = () => (commandMode && commandsNotifier ? (commandsNotifier.get() || settingsNotifier.get()) : settingsNotifier.get());
  const disposeCommandsNotifier = () => {
    if (commandsNotifier) {
      commandsNotifier.dispose();
      commandsNotifier = null;
    }
  };
  const showInlineNotice = (text, kind = 'ok', opts = {}) => {
    if (closed) return null;
    const target = (commandMode && commandsNotifier) ? commandsNotifier : settingsNotifier;
    return target.show(text, { kind, ...opts });
  };
  if (initialNotice && initialNotice.text) {
    settingsNotifier.show(initialNotice.text, { kind: initialNotice.kind || 'ok', ttlMs: initialNotice.ttlMs });
  }

  const fullCommandLine = () => `${CLI_PREFIX}${commandArgs}`;
  const loadAll = () => {
    const raw = typeof getCommands === 'function' ? getCommands() : commands;
    return (raw || []).filter((c) => c && !c.disabled);
  };
  const readCliContext = () => (typeof getCliContext === 'function' ? (getCliContext() || {}) : {});
  const inspectCurrentCli = () => {
    if (!commandMode) return null;
    const ctx = readCliContext();
    return getCli().inspectCliLine(fullCommandLine(), { inSession: true, configFile: ctx.configFile });
  };
  const block = createBlock(out);

  function render() {
    if (closed || busy) return;
    const inlineNotice = activeNotice();
    const list = loadAll();
    const parsedCli = commandMode ? inspectCurrentCli() : null;
    const cliComp = commandMode ? getCli().completeCliLine(fullCommandLine(), readCliContext()) : null;
    const hasCompletion = !!(cliComp && (cliComp.completed || (cliComp.candidates && cliComp.candidates.length > 1)));
    const cols = columnsOf(out);
    const rows = rowsOf(out);
    const fullscreen = !!out.tetherFullscreen;
    const mainWidth = Math.max(27, ...list.map(c => cellWidth(c.label) + 5));

    if (fullscreen) {
      const cmdRaw = `${fullCommandLine()}_`;
      const inputInnerW = Math.max(8, outerWidth(cols) - 4);
      const inputText = fitInputTail(cmdRaw, inputInnerW);
      const compactInputText = fitInputTail(cmdRaw, Math.max(8, outerWidth(cols) - 3));
      const bottomPanel = commandMode
        ? {
          title: 'Commands',
          borderTone: parsedCli && parsedCli.requiresReview ? 'warning' : 'accent',
          titleTone: parsedCli && parsedCli.requiresReview ? 'warning' : 'accent',
          lines: [inputText],
          compactLine: `${theme.accent(GLYPHS.pointer)} ${compactInputText}`,
        }
        : null;
      const metrics = computeDashboardMetrics({
        mainWidth,
        hasSide: true,
        notification: inlineNotice,
        bottomPanel,
        rows,
        cols,
        theme,
        fullscreen: true,
      });

      if (metrics.tooSmall) {
        listHitRect = null;
        mainHitRect = null;
        block.draw(renderDashboard({ mainWidth, rows, cols, theme, fullscreen: true }));
        return;
      }

      const showInlineDetail = !metrics.split && metrics.mainContentH >= 6;
      const overhead = showInlineDetail ? 1 : 0;
      const height = Math.max(1, metrics.mainContentH - overhead);
      const win = windowList({ cursor, offset, total: list.length, height });
      cursor = win.cursor;
      offset = win.offset;

      const mainLines = [];
      if (win.up) mainLines.push(theme.dim(`  ${GLYPHS.up} ${offset} more`));
      listStartRow = metrics.mainContentStartRow + mainLines.length;
      mainHitRect = metrics.regions.mainContent;
      listHitRect = win.items > 0
        ? {
          left: metrics.regions.mainContent.left,
          right: metrics.regions.mainContent.right,
          top: listStartRow,
          bottom: listStartRow + win.items - 1,
        }
        : null;

      if (!list.length) {
        mainLines.push(`  ${theme.dim('No settings available')}`);
      } else {
        const slice = list.slice(offset, offset + win.items);
        slice.forEach((cmd, idx) => {
          mainLines.push(formatPaletteRow(cmd, {
            selected: !commandMode && offset + idx === cursor,
            width: metrics.mainInnerW,
            theme,
          }));
        });
      }
      if (win.down) mainLines.push(theme.dim(`  ${GLYPHS.down} ${list.length - offset - win.items} more`));

      const active = list[cursor] || null;
      if (showInlineDetail) {
        if (commandMode && parsedCli) {
          const hint = lastCliResult
            ? (lastCliResult.summary || lastCliResult.error || '')
            : (!parsedCli.valid && parsedCli.error)
              ? parsedCli.error
              : parsedCli.requiresReview
                ? 'Review Command'
                : parsedCli.description;
          mainLines.push(hint ? `  ${theme.dim(clipCell(stripControl(hint), Math.max(8, metrics.mainInnerW - 2)))}` : '');
        } else {
          mainLines.push(active && active.description ? `  ${theme.dim(clipCell(active.description, Math.max(8, metrics.mainInnerW - 2)))}` : '');
        }
      }

      const isSetting = !!(active && active.kind === 'setting');
      const ud = `${GLYPHS.up}/${GLYPHS.down}`;
      const ctrlPairs = commandMode
        ? [
          ...(parsedCli && parsedCli.valid ? [['enter', parsedCli.requiresReview ? 'Review Command' : 'Execute', 1]] : []),
          ...(hasCompletion ? [['tab', 'Complete', 2]] : []),
          ['esc', 'Back', 1],
        ]
        : [
          [ud, 'Navigate'],
          ['enter', 'Select'],
          ...(isSetting ? [[`${GLYPHS.left}/${GLYPHS.right}`, 'Adjust']] : []),
          ...(allowCli ? [['/', 'Commands']] : []),
          ['esc', 'Close', 1],
        ];
      const controlsText = controlBar(ctrlPairs, { width: metrics.useControlsPanel ? metrics.outerW - 4 : metrics.outerW, theme });

      const sideLines = commandMode
        ? buildCommandDetailsPane(parsedCli, { result: lastCliResult, completionHint }, metrics.sideInnerW || 30, theme, metrics.sideTopContentH)
        : buildDetailsPane(active, metrics.sideInnerW || 30, theme, metrics.sideTopContentH);

      const frame = renderDashboard({
        mainWidth,
        main: { title, meta: '', lines: mainLines },
        sideTop: { title: 'Details', lines: sideLines },
        notification: inlineNotice,
        bottomPanel,
        controlsText,
        rows,
        cols,
        theme,
        fullscreen: true,
      });
      block.draw(frame);
      return;
    }

    // Inline / non-fullscreen compact fallback
    const availW = Math.max(20, cols - 1);
    const inlineTail = fitInputTail(`${fullCommandLine()}_`, Math.max(8, availW - 3));
    const cmdLine = `${theme.accent(GLYPHS.pointer)} ${inlineTail}`;
    const height = Math.max(1, Math.min(pageSize, rows - 1 - (commandMode ? 4 : 3)));
    const win = windowList({ cursor, offset, total: list.length, height });
    cursor = win.cursor;
    offset = win.offset;

    const lines = [sectionRule(title, availW, theme)];
    if (commandMode) lines.push(cmdLine);
    if (commandMode && parsedCli) {
      const detail = buildCommandDetailsPane(parsedCli, { result: lastCliResult, completionHint }, availW, theme, Math.max(3, height));
      lines.push(...detail);
    } else {
      if (win.up) lines.push(theme.dim(`  ${GLYPHS.up} ${offset} more`));
      if (!list.length) lines.push(`  ${theme.dim('No settings available')}`);
      else {
        const slice = list.slice(offset, offset + win.items);
        slice.forEach((cmd, idx) => lines.push(formatPaletteRow(cmd, { selected: offset + idx === cursor, width: availW, theme })));
      }
      if (win.down) lines.push(theme.dim(`  ${GLYPHS.down} ${list.length - offset - win.items} more`));
    }
    if (inlineNotice) lines.push(theme.accent(`  ${GLYPHS.ok} ${inlineNotice.text}`));
    lines.push('');
    const ud = `${GLYPHS.up}/${GLYPHS.down}`;
    lines.push(keybar(commandMode
      ? [
        ...(parsedCli && parsedCli.valid ? [['enter', parsedCli.requiresReview ? 'review command' : 'execute']] : []),
        ...(hasCompletion ? [['tab', 'complete']] : []),
        ['esc', 'back'],
      ]
      : [[ud, 'navigate'], ['enter', 'select'], ...(allowCli ? [['/', 'commands']] : []), ['esc', 'close']], { theme, width: cols }));
    block.draw(lines);
  }

  if (typeof term.setMouse === 'function') term.setMouse(true);
  const stopWatching = watchResize(out, render);
  render();

  return new Promise((resolve) => {
    const finish = (result) => {
      if (closed) return;
      closed = true;
      disposeCommandsNotifier();
      if (typeof settingsNotifier.dispose === 'function') settingsNotifier.dispose();
      else if (ownScope && typeof settingsNotifier.close === 'function') settingsNotifier.close();
      restore();
      stopWatching();
      if (typeof term.setMouse === 'function') term.setMouse(false);
      block.clear();
      if (ownIO) term.close();
      Object.assign(state, commandMode ? prior : { cursor, offset });
      resolve(result);
    };

    const activateItem = async (item, dir = 1) => {
      if (!item || busy || closed) return;
      if (item.kind === 'setting' && typeof item.onToggle === 'function') {
        busy = true;
        try {
          const msg = await item.onToggle(dir);
          if (!closed && typeof msg === 'string' && msg) showInlineNotice(msg, 'ok');
        } catch (e) {
          if (!closed) showInlineNotice(`Failed: ${e && e.message ? e.message : String(e)}`, 'error');
        } finally {
          busy = false;
          if (!closed) render();
        }
        return;
      }
      finish(item);
    };

    const executeCliEntry = async () => {
      if (busy || closed || !commandMode) return;
      const commandLine = fullCommandLine().trim();
      const parsed = inspectCurrentCli();
      if (!parsed) return;
      if (!parsed.valid) {
        lastCliResult = null;
        if (parsed.error) showInlineNotice(parsed.error, parsed.unsupported ? 'warn' : 'error');
        render();
        return;
      }
      if (typeof onRunCli !== 'function') {
        finish({ kind: 'cli', commandLine, parsed });
        return;
      }
      busy = true;
      completionHint = '';
      try {
        const res = await onRunCli({ commandLine, parsed, showInlineNotice });
        if (closed) return;
        if (res && res.delegate) {
          finish({ kind: 'cli-delegate', commandLine, parsed, delegate: res.delegate });
          return;
        }
        if (res && res.cancelled) {
          showInlineNotice('Command cancelled.', 'info');
          return;
        }
        if (res) {
          lastCliResult = res;
          if (!res.ok) {
            showInlineNotice(res.error || res.summary || 'Command failed.', 'error');
          } else if (res.lines && res.lines.length > 6) {
            await showCommandOutput({
              title: parsed.title || 'Command Output',
              lines: res.lines,
              summary: res.summary || '',
              io: term,
            });
            if (closed) return;
            lastCliResult = null;
            if (res.summary) showInlineNotice(res.summary, 'ok');
          } else if (res.summary) {
            showInlineNotice(res.summary, 'ok');
          }
        }
      } catch (e) {
        if (closed) return;
        const msg = e && e.message ? e.message : String(e);
        lastCliResult = { ok: false, error: msg, lines: [msg] };
        showInlineNotice(msg, 'error');
      } finally {
        busy = false;
        if (!closed) render();
      }
    };

    const openCommands = (initialArgs = '') => {
      prior = { cursor, offset };
      commandMode = true;
      commandArgs = initialArgs;
      lastCliResult = null;
      completionHint = '';
      disposeCommandsNotifier();
      commandsNotifier = typeof settingsNotifier.createChildScope === 'function'
        ? settingsNotifier.createChildScope('commands', { onChange: () => { if (!closed) render(); } })
        : createNotifier({ scope: 'commands', onChange: () => { if (!closed) render(); } });
      render();
    };

    const restore = term.setHandler((str, key = {}) => {
      if (busy || closed) return;
      const list = loadAll();

      if (!commandMode) {
        if (key.name === 'mouse') {
          if (key.action === 'wheelup' && list.length) {
            if (!out.tetherFullscreen || rectContains(mainHitRect, key.col, key.row)) {
              cursor = (cursor + list.length - 1) % list.length;
              render();
            }
            return;
          }
          if (key.action === 'wheeldown' && list.length) {
            if (!out.tetherFullscreen || rectContains(mainHitRect, key.col, key.row)) {
              cursor = (cursor + 1) % list.length;
              render();
            }
            return;
          }
          if (key.action === 'down' && key.button === 0 && list.length && out.tetherFullscreen) {
            if (!rectContains(listHitRect, key.col, key.row)) return;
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
          finish(null);
          return;
        }
        if (key.name === 'paste') {
          if (allowCli) {
            const cleaned = normalizeCommandPaste(str, '');
            if (cleaned && /^\s*tether\s+/i.test(String(str || ''))) {
              openCommands(cleaned);
            }
          }
          return;
        }
        if (key.pasted) return;
        if (!key.ctrl && !key.meta && str === '/' && allowCli) {
          openCommands('');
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
        if (key.name === 'space' || str === ' ') {
          const cur = list[cursor];
          if (cur && cur.kind === 'setting') {
            Promise.resolve(activateItem(cur, 1)).catch(() => {});
          }
          return;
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
        return;
      }

      // Commands mode input handling
      if (key.name === 'mouse') return;
      if (key.name === 'escape') {
        disposeCommandsNotifier();
        commandMode = false;
        commandArgs = '';
        lastCliResult = null;
        completionHint = '';
        ({ cursor, offset } = prior);
        render();
        return;
      }
      if (key.name === 'return' || key.name === 'enter') {
        if (key.pasted) return;
        Promise.resolve(executeCliEntry()).catch(() => {});
        return;
      }
      if (key.name === 'tab') {
        const ctx = readCliContext();
        const comp = getCli().completeCliLine(fullCommandLine(), ctx);
        if (comp) {
          if (comp.completed && comp.completed.toLowerCase().startsWith(CLI_PREFIX)) {
            commandArgs = comp.completed.slice(CLI_PREFIX.length);
            lastCliResult = null;
          }
          completionHint = comp.candidates.length > 1 ? comp.candidates.slice(0, 8).join(', ') : '';
          render();
        }
        return;
      }
      if (key.name === 'backspace') {
        if (commandArgs) {
          commandArgs = commandArgs.slice(0, -1);
          lastCliResult = null;
          completionHint = '';
          render();
        }
        return;
      }
      if (key.ctrl && key.name === 'u') {
        if (commandArgs) {
          commandArgs = '';
          lastCliResult = null;
          completionHint = '';
          render();
        }
        return;
      }
      if (key.name === 'paste') {
        const added = normalizeCommandPaste(str, commandArgs);
        if (added) {
          commandArgs += added;
          lastCliResult = null;
          completionHint = '';
          render();
        }
        return;
      }
      if (!key.ctrl && !key.meta && str && !/[\x00-\x1f\x7f]/.test(str)) {
        commandArgs += str;
        lastCliResult = null;
        completionHint = '';
        render();
      }
    });
  });
}

module.exports = {
  CLI_PREFIX,
  normalizeCommandPaste,
  wrapOutputLines,
  openPalette,
  formatPaletteRow,
  buildDetailsPane,
  buildCommandDetailsPane,
  showCommandOutput,
};
