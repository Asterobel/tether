'use strict';
// Shared fullscreen Nerd Font setup, fallback consent, installation progress,
// and labeled visual glyph verification workflow built on lib/frame.js primitives.
const {
  renderDashboard, computeDashboardMetrics, controlBar, alignKV, clipCell, padCell, wrapText, cellWidth,
} = require('./frame');
const { createBlock, windowList, rowsOf, columnsOf, watchResize } = require('./listview');
const { GLYPHS, createTheme, plain } = require('./ui');
const { iconFor } = require('./file-icons');
const defaultFonts = require('./fonts');

const GLYPH_SAMPLES = [
  { label: 'Drive', entry: { drive: true, name: 'C:\\' } },
  { label: 'Folder', entry: { isDir: true, name: 'src' } },
  { label: 'File', entry: { name: 'notes.txt' } },
  { label: 'JavaScript', entry: { name: 'index.js' } },
  { label: 'JSON', entry: { name: 'package.json' } },
  { label: 'Workspace', entry: { workspace: true, isDir: true, name: 'workspace' } },
];

/**
 * Builds labeled Standard vs. Nerd Font comparison lines using the live production icon registry.
 * Preserves column alignment without flattening whitespace or stripping ANSI colors.
 */
function buildGlyphComparisonLines(width, theme = createTheme(false)) {
  const w = Math.max(20, width);
  const labelW = Math.max(10, ...GLYPH_SAMPLES.map((s) => s.label.length));
  const lines = [];
  if (w >= labelW + 18) {
    lines.push(theme.dim(`${padCell('Type', labelW)}  ${padCell('Standard', 8)}  Nerd Font`));
    for (const sample of GLYPH_SAMPLES) {
      const std = iconFor(sample.entry, 'standard', theme);
      const nerd = iconFor(sample.entry, 'nerd', theme);
      lines.push(clipCell(`${padCell(sample.label, labelW)}  ${padCell(std, 8)}  ${nerd}`, w));
    }
  } else {
    for (const sample of GLYPH_SAMPLES) {
      const std = iconFor(sample.entry, 'standard', theme);
      const nerd = iconFor(sample.entry, 'nerd', theme);
      lines.push(clipCell(`${sample.label}: ${std} / ${nerd}`, w));
    }
  }
  return lines;
}

/** Expands structured side-pane blocks (plain strings, blank lines, preformatted rows, kv tables) cleanly. */
function formatDetailBlocks(blocks, width, theme = createTheme(false)) {
  const w = Math.max(12, width);
  const out = [];
  for (const block of blocks || []) {
    if (block === null || block === undefined) continue;
    if (typeof block === 'string') {
      if (!block.trim()) {
        if (out.length && out[out.length - 1] !== '') out.push('');
      } else {
        for (const wl of wrapText(block, w)) out.push(theme.dim(wl));
      }
      continue;
    }
    if (block.kind === 'heading') {
      out.push(theme.bold(clipCell(block.text, w)));
    } else if (block.kind === 'raw') {
      for (const l of block.lines || []) out.push(clipCell(l, w));
    } else if (block.kind === 'kv') {
      out.push(...alignKV(block.rows || [], w, { theme, minWidth: 9, gap: 2 }));
    } else if (block.kind === 'glyphs') {
      out.push(...buildGlyphComparisonLines(w, theme));
    } else if (block.kind === 'notice') {
      const tone = block.tone === 'error' ? theme.error
        : block.tone === 'warning' ? theme.warning
          : block.tone === 'success' ? theme.success
            : theme.accent;
      for (const wl of wrapText(block.text || '', w)) out.push(tone(wl));
    }
  }
  return out;
}

/**
 * Pure fullscreen renderer for all primary font setup, consent, verification, restart, and failure screens.
 * Uses the exact same lib/frame.js dashboard geometry, panel styling, and bottom-anchored Controls as Settings and Setup.
 */
function renderFontChoiceScreen({
  title = 'Terminal Icons',
  meta = '',
  items = [],
  index = 0,
  offset = 0,
  sideTitle = 'Details',
  sideBlocks = null,
  controls = null,
  borderTone = 'dim',
  titleTone = 'bold',
  cancellable = true,
  cols = 80,
  rows = 24,
  theme = createTheme(false),
  fullscreen = true,
} = {}) {
  const safeItems = items.length ? items : [{ label: 'Back' }];
  const mainWidth = Math.min(44, Math.max(28, cellWidth(title) + 6, ...safeItems.map((it) => cellWidth(it.label) + 5)));
  const metrics = computeDashboardMetrics({
    mainWidth,
    minSideWidth: 30,
    hasSide: true,
    rows,
    cols,
    theme,
    fullscreen,
  });

  const ud = `${GLYPHS.up}/${GLYPHS.down}`;
  const cur = safeItems[Math.min(Math.max(index, 0), safeItems.length - 1)];
  const ctrlPairs = controls || [
    [ud, 'Navigate', 4],
    ['enter', cur.action || 'Select', 2],
    ...(cancellable ? [['esc', 'Back', 1]] : []),
  ];
  const ctrlWidth = metrics.tooSmall ? cols : (metrics.useControlsPanel ? metrics.outerW - 4 : metrics.outerW);
  const controlsText = controlBar(ctrlPairs, { width: ctrlWidth, theme, gap: cols < 60 ? 1 : 3 });

  if (metrics.tooSmall) {
    return {
      lines: renderDashboard({ mainWidth, controlsText, rows, cols, theme, fullscreen }),
      cursor: index,
      offset,
    };
  }

  const blocks = typeof sideBlocks === 'function'
    ? sideBlocks(cur, index)
    : (sideBlocks || [
      { kind: 'heading', text: cur.label },
      ...(cur.detail ? ['', ...cur.detail] : []),
    ]);

  const inlineSummary = !metrics.split && metrics.mainContentH >= 5
    ? formatDetailBlocks(blocks, metrics.mainInnerW, theme)
    : [];
  const maxInline = inlineSummary.length ? Math.min(inlineSummary.length, Math.max(1, metrics.mainContentH - Math.min(safeItems.length, 3) - 1)) : 0;
  const listCap = Math.max(1, metrics.mainContentH - (maxInline ? maxInline + 1 : 0));
  const win = windowList({ cursor: index, offset, total: safeItems.length, height: listCap });

  const mainLines = [];
  if (win.up) mainLines.push(theme.dim(`  ${GLYPHS.up} ${win.offset} more`));
  const shown = safeItems.slice(win.offset, win.offset + win.items);
  shown.forEach((it, idx) => {
    const label = padCell(clipCell(it.label, metrics.mainInnerW), metrics.mainInnerW);
    mainLines.push(win.offset + idx === win.cursor ? theme.selected(label) : label);
  });
  if (win.down) mainLines.push(theme.dim(`  ${GLYPHS.down} ${safeItems.length - win.offset - win.items} more`));
  if (maxInline > 0) {
    mainLines.push('');
    mainLines.push(...inlineSummary.slice(0, maxInline));
  }

  const sideLines = metrics.split
    ? formatDetailBlocks(blocks, metrics.sideInnerW, theme).slice(0, metrics.sideTopContentH)
    : [];

  const lines = renderDashboard({
    mainWidth,
    minSideWidth: 30,
    main: { title, meta, lines: mainLines, borderTone, titleTone },
    sideTop: { title: sideTitle, lines: sideLines },
    controlsText,
    rows,
    cols,
    theme,
    fullscreen,
  });
  return { lines, cursor: win.cursor, offset: win.offset };
}

/**
 * Pure fullscreen renderer for asynchronous installation progress (with Esc Cancel).
 */
function renderFontProgressScreen({
  title = 'Installing Nerd Font',
  stage = 'manifest',
  statusText = 'Preparing installation...',
  steps = null,
  detailLines = [],
  cols = 80,
  rows = 24,
  theme = createTheme(false),
  fullscreen = true,
} = {}) {
  const defaultSteps = steps || [
    { id: 'manifest', label: 'Verify Official SHA-256 Manifest' },
    { id: 'download', label: 'Download Symbols Only Archive' },
    { id: 'extract', label: 'Extract And Validate Font File' },
    { id: 'install', label: 'Install For Current User' },
    { id: 'register', label: 'Register Font With Operating System' },
  ];
  const stageIdx = Math.max(0, defaultSteps.findIndex((s) => s.id === stage));
  const metrics = computeDashboardMetrics({
    mainWidth: 38,
    minSideWidth: 28,
    hasSide: true,
    rows,
    cols,
    theme,
    fullscreen,
  });
  const ctrlWidth = metrics.tooSmall ? cols : (metrics.useControlsPanel ? metrics.outerW - 4 : metrics.outerW);
  const controlsText = controlBar([['esc', 'Cancel', 1]], { width: ctrlWidth, theme });

  if (metrics.tooSmall) {
    return renderDashboard({ mainWidth: 38, controlsText, rows, cols, theme, fullscreen });
  }

  const mainLines = [
    theme.bold(clipCell('Symbols Nerd Font Mono', metrics.mainInnerW)),
    '',
    ...defaultSteps.map((s, idx) => {
      const glyph = idx < stageIdx ? theme.success(GLYPHS.ok)
        : idx === stageIdx ? theme.accent(GLYPHS.dot)
          : theme.dim(GLYPHS.ring);
      const text = idx === stageIdx ? theme.bold(s.label) : idx < stageIdx ? s.label : theme.dim(s.label);
      return clipCell(`${glyph} ${text}`, metrics.mainInnerW);
    }),
    '',
    ...wrapText(statusText, metrics.mainInnerW).map((l) => theme.dim(l)),
  ];

  const sideLines = metrics.split
    ? formatDetailBlocks([
      { kind: 'heading', text: 'Current User Installation' },
      '',
      'Installs only SymbolsNerdFontMono-Regular.ttf from the official Nerd Fonts GitHub Release.',
      '',
      'Your primary terminal font, size, weight, ligatures, and existing fonts remain untouched.',
      ...(detailLines.length ? ['', ...detailLines] : []),
    ], metrics.sideInnerW, theme).slice(0, metrics.sideTopContentH)
    : [];

  return renderDashboard({
    mainWidth: 38,
    minSideWidth: 28,
    main: { title, lines: mainLines },
    sideTop: { title: 'Details', lines: sideLines },
    controlsText,
    rows,
    cols,
    theme,
    fullscreen,
  });
}

/** Interactive fullscreen choice prompt backed by `renderFontChoiceScreen`. */
function chooseFontScreen({
  io,
  title,
  meta = '',
  items,
  initial = 0,
  cancellable = true,
  sideTitle = 'Details',
  sideBlocks = null,
  borderTone = 'dim',
  titleTone = 'bold',
} = {}) {
  return new Promise((resolve) => {
    const out = io.output;
    const theme = io.theme || createTheme(false);
    const block = createBlock(out);
    let cursor = Math.min(Math.max(initial, 0), Math.max(0, items.length - 1));
    let offset = 0;

    const draw = () => {
      const cols = columnsOf(out);
      const isFull = !!out.tetherFullscreen;
      const rows = rowsOf(out) - (isFull ? 0 : 1);
      const frame = renderFontChoiceScreen({
        title, meta, items, index: cursor, offset, sideTitle, sideBlocks,
        borderTone, titleTone, cancellable, cols, rows, theme, fullscreen: true,
      });
      cursor = frame.cursor;
      offset = frame.offset;
      block.draw(frame.lines);
    };

    const finish = (result) => {
      restore();
      stopResize();
      block.clear();
      resolve(result);
    };

    const stopResize = watchResize(out, draw);
    draw();
    const restore = io.setHandler((str, key = {}) => {
      if (key.name === 'paste' || key.pasted) return;
      if (key.name === 'mouse') {
        if (key.action === 'wheelup') { cursor = (cursor + items.length - 1) % items.length; draw(); }
        else if (key.action === 'wheeldown') { cursor = (cursor + 1) % items.length; draw(); }
        return;
      }
      if (cancellable && key.name === 'escape') { finish(-1); return; }
      if (key.name === 'up' || key.name === 'k') { cursor = (cursor + items.length - 1) % items.length; draw(); return; }
      if (key.name === 'down' || key.name === 'j' || key.name === 'tab') { cursor = (cursor + 1) % items.length; draw(); return; }
      if (key.name === 'home') { cursor = 0; draw(); return; }
      if (key.name === 'end') { cursor = Math.max(0, items.length - 1); draw(); return; }
      const n = Number(str);
      if (str && /^\d$/.test(str) && n >= 1 && n <= items.length && items.length < 10) {
        finish(n - 1);
        return;
      }
      if (key.name === 'return' || key.name === 'enter') { finish(cursor); }
    });
  });
}

function terminalLifecycleRows(support) {
  const t = support.terminal || {};
  const fontStatus = support.symbolsOnlyValid
    ? 'Installed'
    : support.fileValid
      ? 'Other Nerd Font Installed'
      : support.filePresent
        ? 'Incomplete File On Disk'
        : 'Not Installed';
  const cfgStatus = support.terminalConfigured
    ? 'Configured'
    : t.canConfigureFallback
      ? 'Ready To Append Fallback'
      : t.supportsFallback
        ? 'Manual Configuration Only'
        : 'Fallback Unavailable';
  const liveStatus = support.glyphsVerified
    ? 'Verified'
    : support.glyphsFailed
      ? 'Missing Glyphs Reported'
      : 'Not Yet Verified';
  return [
    ['Terminal', t.label || 'Unknown'],
    ['Font Files', fontStatus],
    ['Fallback', cfgStatus],
    ['Glyphs', liveStatus],
    ...(t.configuredFont ? [['Typeface', t.configuredFont]] : []),
  ];
}

/**
 * Full interactive Nerd Font setup, fallback configuration, and visual glyph verification flow.
 * - Preserves previous configuration on cancellation at any step.
 * - Never auto-enables Nerd Font until the user explicitly confirms visual glyph rendering.
 * - Persists fingerprint-scoped confirmation so Automatic uses Nerd Font without repeated prompts.
 */
async function runNerdFontWorkflow({
  io,
  saveIconState,
  fonts = defaultFonts,
  detectOpts = {},
  installFont = null,
  configureVscode = null,
  configureWindowsTerminal = null,
} = {}) {
  const detect = () => fonts.detectNerdFontSupport({ force: true, ...detectOpts });
  const doInstall = installFont || ((opts) => fonts.installSymbolsNerdFont(opts));
  const doConfigVscode = configureVscode || (() => fonts.configureVscodeIconFallback(detectOpts));
  const doConfigWt = configureWindowsTerminal || (() => fonts.configureWindowsTerminalIconFallback(detectOpts));

  let support = detect();

  // If live glyphs are already visually verified for this exact terminal + font configuration, activate immediately.
  if (support.glyphsVerified) {
    return saveIconState({ iconStyle: 'nerd', fontPromptDeclined: false }, 'Using Nerd Font icons.');
  }

  let installedNow = false;
  let configuredNow = false;

  // Step 1: Entry screen (existing font detection vs. fresh installation).
  if (support.symbolsOnlyValid || support.fileValid) {
    const canAutoFallback = (support.terminal.kind === 'vscode' || support.terminal.kind === 'windows-terminal')
      && !support.terminalConfigured
      && support.terminal.canConfigureFallback;
    const items = [
      ...(canAutoFallback ? [{
        id: 'configure',
        label: `Configure ${support.terminal.label} Fallback`,
        action: 'Continue',
        detail: [
          `Append ${fonts.TARGET_FONT_FAMILY} after your existing ${support.terminal.label} font.`,
          'Your primary typeface, size, weight, ligatures, and comments remain unchanged.',
        ],
      }] : []),
      {
        id: 'verify',
        label: 'Verify Existing Icons',
        action: 'Verify',
        detail: [
          'Preview labeled Standard and Nerd Font icons without reinstalling any font.',
          'Nerd Font icons activate only after you confirm the symbols render cleanly.',
        ],
      },
      ...(!support.symbolsOnlyValid ? [{
        id: 'install',
        label: 'Install Symbols Only Font',
        action: 'Install',
        detail: [
          'Download official Symbols Nerd Font Mono for this user without admin privileges.',
          'Your existing fonts and primary terminal typeface stay untouched.',
        ],
      }] : []),
      {
        id: 'standard',
        label: 'Use Standard Icons',
        action: 'Select',
        detail: ['Keep Standard icons and preserve your current terminal settings.'],
      },
    ];
    const choice = await chooseFontScreen({
      io,
      title: 'Existing Nerd Font Detected',
      items,
      sideTitle: 'Details',
      sideBlocks: (cur) => [
        { kind: 'heading', text: cur.label },
        '',
        ...cur.detail,
        '',
        { kind: 'kv', rows: terminalLifecycleRows(support) },
      ],
    });
    if (choice < 0) return null;
    const picked = items[choice].id;
    if (picked === 'standard') {
      return saveIconState({ iconStyle: 'standard', fontPromptDeclined: true }, 'Using Standard icons.');
    }
    if (picked === 'verify') {
      return runGlyphVerificationStep();
    }
    if (picked === 'configure') {
      const cfgOk = await runConfigureFallbackStep();
      if (cfgOk === 'cancel') return null;
      if (cfgOk === 'standard') return saveIconState({ iconStyle: 'standard', fontPromptDeclined: true }, 'Using Standard icons.');
      if (configuredNow) return runRestartStep();
      return runGlyphVerificationStep();
    }
    if (picked === 'install') {
      const instOk = await runInstallStep();
      if (instOk !== 'installed') return instOk === 'standard' ? saveIconState({ iconStyle: 'standard', fontPromptDeclined: true }, 'Using Standard icons.') : null;
    }
  } else {
    const items = [
      {
        id: 'install',
        label: support.symbolsOnlyPresent ? 'Repair Nerd Font Installation' : 'Install Nerd Font',
        action: 'Install',
        detail: [
          support.symbolsOnlyPresent
            ? 'Replace the incomplete Symbols Only font file and re-register for this user.'
            : 'Download official Nerd Fonts Symbols Only for this user (no admin rights required).',
          'Your primary terminal typeface, size, weight, and ligatures stay unchanged.',
        ],
      },
      {
        id: 'verify',
        label: 'Test Existing Font',
        action: 'Verify',
        detail: [
          'Preview labeled Standard and Nerd Font icons without downloading anything.',
          'Useful if your terminal already provides Nerd Font glyphs or a patched font.',
        ],
      },
      {
        id: 'standard',
        label: 'Use Standard Icons',
        action: 'Select',
        detail: ['Keep Standard icons without installing fonts or editing terminal settings.'],
      },
    ];
    const choice = await chooseFontScreen({
      io,
      title: 'Terminal Icons',
      items,
      sideTitle: 'Details',
      sideBlocks: (cur) => [
        { kind: 'heading', text: cur.label },
        '',
        ...cur.detail,
        '',
        { kind: 'kv', rows: terminalLifecycleRows(support) },
      ],
    });
    if (choice < 0) return null;
    const picked = items[choice].id;
    if (picked === 'standard') {
      return saveIconState({ iconStyle: 'standard', fontPromptDeclined: true }, 'Using Standard icons.');
    }
    if (picked === 'verify') {
      return runGlyphVerificationStep();
    }
    const instOk = await runInstallStep();
    if (instOk !== 'installed') {
      return instOk === 'standard'
        ? saveIconState({ iconStyle: 'standard', fontPromptDeclined: true }, 'Using Standard icons.')
        : null;
    }
  }

  // Step 2: Optional explicit-consent terminal fallback configuration (VS Code / Windows Terminal).
  support = detect();
  if ((support.terminal.kind === 'vscode' || support.terminal.kind === 'windows-terminal') && !support.terminalConfigured) {
    const cfgOk = await runConfigureFallbackStep();
    if (cfgOk === 'cancel') return null;
    if (cfgOk === 'standard') return saveIconState({ iconStyle: 'standard', fontPromptDeclined: true }, 'Using Standard icons.');
  }

  // Step 3: Restart instructions if newly installed or terminal settings changed.
  support = detect();
  if (installedNow || configuredNow) {
    return runRestartStep();
  }
  return runGlyphVerificationStep();

  async function runInstallStep() {
    for (;;) {
      const ac = new AbortController();
      const out = io.output;
      const theme = io.theme || createTheme(false);
      const block = createBlock(out);
      let stage = 'manifest';
      let statusText = 'Connecting to official Nerd Fonts GitHub Release...';

      const drawProgress = () => {
        const cols = columnsOf(out);
        const isFull = !!out.tetherFullscreen;
        const rows = rowsOf(out) - (isFull ? 0 : 1);
        block.draw(renderFontProgressScreen({
          title: 'Installing Nerd Font',
          stage,
          statusText,
          cols,
          rows,
          theme,
          fullscreen: true,
        }));
      };
      const stopResize = watchResize(out, drawProgress);
      const restore = io.setHandler((_str, key = {}) => {
        if (key.name === 'escape') ac.abort();
      });
      drawProgress();

      let res;
      try {
        res = await doInstall({
          signal: ac.signal,
          onProgress: (nextStage, nextDetail) => {
            stage = nextStage;
            statusText = nextDetail || statusText;
            drawProgress();
          },
        });
      } catch (e) {
        res = { ok: false, error: e && e.message ? e.message : String(e) };
      } finally {
        restore();
        stopResize();
        block.clear();
      }

      if (res && res.ok) {
        installedNow = !res.alreadyInstalled || Boolean(res.recoveredRegistration) || Boolean(res.restartRequired);
        support = detect();
        return 'installed';
      }
      if (res && res.cancelled) return 'cancel';

      // Fullscreen Installation Failure screen with Retry / Standard / Back.
      const failItems = [
        { id: 'retry', label: 'Retry Installation', action: 'Retry', detail: ['Attempt downloading and registering Symbols Nerd Font Mono again.'] },
        { id: 'standard', label: 'Use Standard Icons', action: 'Select', detail: ['Keep Standard icons safely without installing Nerd Fonts.'] },
        { id: 'back', label: 'Back To Settings', action: 'Back', detail: ['Return to Settings without changing your previous icon style.'] },
      ];
      const failChoice = await chooseFontScreen({
        io,
        title: 'Installation Failed',
        borderTone: 'error',
        titleTone: 'error',
        items: failItems,
        sideTitle: 'Details',
        sideBlocks: (cur) => [
          { kind: 'heading', text: cur.label },
          '',
          { kind: 'notice', tone: 'error', text: (res && res.error) || 'Font installation did not complete.' },
          '',
          ...cur.detail,
        ],
      });
      if (failChoice < 0 || failItems[failChoice].id === 'back') return 'cancel';
      if (failItems[failChoice].id === 'standard') return 'standard';
    }
  }

  async function runConfigureFallbackStep() {
    const t = support.terminal;
    if (!t.canConfigureFallback) {
      const items = [
        { id: 'verify', label: 'Verify Icons Without Changes', action: 'Verify', detail: ['Check whether your current terminal already renders Nerd Font symbols.'] },
        { id: 'standard', label: 'Use Standard Icons', action: 'Select', detail: ['Keep Standard icons and leave your terminal configuration untouched.'] },
      ];
      const choice = await chooseFontScreen({
        io,
        title: `${t.label} Font Limitation`,
        items,
        sideTitle: 'Details',
        sideBlocks: (cur) => [
          { kind: 'heading', text: cur.label },
          '',
          { kind: 'notice', tone: 'warning', text: t.note },
          '',
          'Tether never replaces an unspecified default terminal font with a generic font just to add icon fallback.',
          '',
          ...cur.detail,
        ],
      });
      if (choice < 0) return 'cancel';
      return items[choice].id;
    }

    const previewTarget = fonts.appendIconFallbackToList(t.configuredFont, { quote: t.kind === 'vscode' });
    const items = [
      {
        id: 'apply',
        label: 'Add Icon Fallback',
        action: 'Apply',
        detail: [
          `Append ${fonts.TARGET_FONT_FAMILY} after your existing ${t.label} typeface.`,
          'Comments, formatting, profiles, font size, weight, and ligatures stay intact.',
        ],
      },
      {
        id: 'skip',
        label: 'Skip Configuration',
        action: 'Continue',
        detail: [`Leave ${t.label} settings.json untouched and test icons as-is.`],
      },
      {
        id: 'standard',
        label: 'Use Standard Icons',
        action: 'Select',
        detail: ['Keep Standard icons without modifying terminal configuration.'],
      },
    ];
    const choice = await chooseFontScreen({
      io,
      title: `Configure ${t.label} Fallback`,
      items,
      sideTitle: 'Details',
      sideBlocks: (cur) => [
        { kind: 'heading', text: cur.label },
        '',
        ...cur.detail,
        '',
        {
          kind: 'kv',
          rows: [
            ['Settings', t.settingsPath || 'settings.json'],
            ['Current', t.configuredFont],
            ...(previewTarget ? [['Updated', previewTarget.fontFamily]] : []),
          ],
        },
      ],
    });
    if (choice < 0) return 'cancel';
    const picked = items[choice].id;
    if (picked === 'standard') return 'standard';
    if (picked === 'skip') return 'skip';

    const cfgRes = t.kind === 'vscode' ? doConfigVscode() : doConfigWt();
    if (!cfgRes || !cfgRes.ok) {
      const manualItems = [
        { id: 'standard', label: 'Use Standard Icons', action: 'Select', detail: ['Keep Standard icons until you update your terminal settings manually.'] },
        { id: 'verify', label: 'Verify Icons Anyway', action: 'Verify', detail: ['Open the visual glyph check now.'] },
      ];
      const mChoice = await chooseFontScreen({
        io,
        title: `${t.label} Manual Setup`,
        borderTone: 'warning',
        titleTone: 'warning',
        items: manualItems,
        sideTitle: 'Details',
        sideBlocks: () => [
          { kind: 'heading', text: 'Settings Left Untouched' },
          '',
          { kind: 'notice', tone: 'warning', text: (cfgRes && cfgRes.error) || 'Could not update settings safely.' },
          ...(cfgRes && cfgRes.snippet ? ['', 'Add manually:', cfgRes.snippet] : []),
        ],
      });
      if (mChoice < 0) return 'cancel';
      return manualItems[mChoice].id;
    }
    if (cfgRes.changed) configuredNow = true;
    support = detect();
    return 'configured';
  }

  async function runRestartStep() {
    const t = support.terminal;
    const summary = installedNow && configuredNow
      ? `Symbols Nerd Font Mono is installed and ${t.label} icon fallback is configured.`
      : installedNow
        ? 'Symbols Nerd Font Mono is installed and registered for the current user.'
        : `${t.label} icon fallback has been configured while preserving your primary font.`;
    const items = [
      {
        id: 'keep-standard',
        label: 'Keep Standard Until Restart',
        action: 'Select',
        detail: [
          `Close and reopen ${t.label || 'your terminal'}, then select Icon Style again to verify glyphs.`,
          'Tether keeps Standard icons active until you confirm the new glyphs render cleanly.',
        ],
      },
      {
        id: 'verify',
        label: 'Verify Icons Now',
        action: 'Verify',
        detail: ['Open the side-by-side glyph preview immediately to check whether icons are already live.'],
      },
    ];
    const choice = await chooseFontScreen({
      io,
      title: 'Restart Required',
      items,
      sideTitle: 'Details',
      sideBlocks: (cur) => [
        { kind: 'heading', text: 'Font Ready After Restart' },
        '',
        { kind: 'notice', tone: 'success', text: summary },
        '',
        `Most terminal apps (${t.label || 'VS Code / Windows Terminal'}) load newly registered fonts only after restarting the application.`,
        '',
        ...cur.detail,
      ],
    });
    if (choice < 0) return null;
    if (items[choice].id === 'verify') return runGlyphVerificationStep();
    return saveIconState(
      { iconStyle: 'standard', fontPromptDeclined: false },
      `Font ready. Restart ${t.label || 'your terminal'} and verify Icon Style again.`,
    );
  }

  async function runGlyphVerificationStep() {
    support = detect();
    const t = support.terminal;
    const items = [
      {
        id: 'standard',
        label: 'Icons Are Missing (Use Standard)',
        action: 'Select',
        detail: [
          'Choose this if the Nerd Font column shows boxes, question marks, or wrong symbols.',
          `Restores Standard icons immediately. Restart ${t.label || 'your terminal'} if you just installed the font.`,
        ],
      },
      {
        id: 'nerd',
        label: 'Icons Look Good (Use Nerd Font)',
        action: 'Confirm',
        detail: [
          'Choose this only if all 6 labeled Nerd Font icons render cleanly.',
          'Saves Nerd Font as active and remembers this verified configuration for Automatic mode.',
        ],
      },
      {
        id: 'cancel',
        label: 'Keep Previous Setting',
        action: 'Back',
        detail: ['Return to Settings without changing your previous working icon style.'],
      },
    ];
    const choice = await chooseFontScreen({
      io,
      title: 'Verify Terminal Icons',
      items,
      initial: 0,
      sideTitle: 'Icon Preview',
      sideBlocks: (cur) => [
        { kind: 'glyphs' },
        '',
        { kind: 'heading', text: cur.label },
        ...cur.detail,
      ],
    });
    if (choice < 0 || items[choice].id === 'cancel') return null;

    const picked = items[choice].id;
    const rec = fonts.buildConfirmationRecord(support, picked === 'nerd' ? 'verified' : 'failed');
    if (picked === 'nerd') {
      return saveIconState(
        { iconStyle: 'nerd', fontPromptDeclined: false, confirmation: rec },
        'Nerd Font icons verified and enabled.',
      );
    }
    return saveIconState(
      { iconStyle: 'standard', fontPromptDeclined: true, confirmation: rec },
      'Using Standard icons. Restart your terminal if you recently installed Nerd Fonts.',
    );
  }
}

/** Deterministic preview state definitions used by `scripts/preview-tui.js` and geometry tests. */
function buildPreviewSpecs() {
  const sampleSupport = {
    filePresent: false,
    fileValid: false,
    symbolsOnlyPresent: false,
    symbolsOnlyValid: false,
    terminalConfigured: false,
    glyphsVerified: false,
    glyphsFailed: false,
    terminal: {
      kind: 'vscode',
      label: 'VS Code',
      settingsPath: 'C:\\Users\\demo\\AppData\\Roaming\\Code\\User\\settings.json',
      supportsFallback: true,
      canConfigureFallback: true,
      configuredFont: 'Cascadia Code, monospace',
    },
  };
  const existingSupport = {
    ...sampleSupport,
    filePresent: true,
    fileValid: true,
    symbolsOnlyPresent: true,
    symbolsOnlyValid: true,
  };
  const verifiedSupport = {
    ...existingSupport,
    terminalConfigured: true,
    glyphsVerified: true,
    terminal: {
      ...sampleSupport.terminal,
      configuredFont: "Cascadia Code, 'Symbols Nerd Font Mono', monospace",
    },
  };

  return {
    'font-icons': (cols, rows, theme) => renderFontChoiceScreen({
      title: 'Terminal Icons',
      items: [
        { label: 'Install Nerd Font', action: 'Install', detail: ['Download official Nerd Fonts Symbols Only for this user (no admin rights required).', 'Your primary terminal typeface, size, weight, and ligatures stay unchanged.'] },
        { label: 'Test Existing Font', action: 'Verify', detail: ['Preview labeled Standard and Nerd Font icons without downloading anything.'] },
        { label: 'Use Standard Icons', action: 'Select', detail: ['Keep Standard icons without installing fonts or editing terminal settings.'] },
      ],
      index: 0,
      sideTitle: 'Details',
      sideBlocks: (cur) => [
        { kind: 'heading', text: cur.label },
        '',
        ...cur.detail,
        '',
        { kind: 'kv', rows: terminalLifecycleRows(sampleSupport) },
      ],
      cols, rows, theme,
    }).lines,
    'font-existing': (cols, rows, theme) => renderFontChoiceScreen({
      title: 'Existing Nerd Font Detected',
      items: [
        { label: 'Configure VS Code Fallback', action: 'Continue', detail: ['Append Symbols Nerd Font Mono after your existing VS Code font.'] },
        { label: 'Verify Existing Icons', action: 'Verify', detail: ['Preview labeled Standard and Nerd Font icons without reinstalling any font.'] },
        { label: 'Use Standard Icons', action: 'Select', detail: ['Keep Standard icons and preserve your current terminal settings.'] },
      ],
      index: 0,
      sideTitle: 'Details',
      sideBlocks: (cur) => [
        { kind: 'heading', text: cur.label },
        '',
        ...cur.detail,
        '',
        { kind: 'kv', rows: terminalLifecycleRows(existingSupport) },
      ],
      cols, rows, theme,
    }).lines,
    'font-install': (cols, rows, theme) => renderFontProgressScreen({
      title: 'Installing Nerd Font',
      stage: 'register',
      statusText: 'Registering Symbols Nerd Font Mono in HKCU for current user...',
      cols, rows, theme,
    }),
    'font-consent': (cols, rows, theme) => renderFontChoiceScreen({
      title: 'Configure VS Code Fallback',
      items: [
        { label: 'Add Icon Fallback', action: 'Apply', detail: ['Append Symbols Nerd Font Mono after your existing VS Code typeface.', 'Comments, formatting, profiles, font size, weight, and ligatures stay intact.'] },
        { label: 'Skip Configuration', action: 'Continue', detail: ['Leave VS Code settings.json untouched and test icons as-is.'] },
        { label: 'Use Standard Icons', action: 'Select', detail: ['Keep Standard icons without modifying terminal configuration.'] },
      ],
      index: 0,
      sideTitle: 'Details',
      sideBlocks: (cur) => [
        { kind: 'heading', text: cur.label },
        '',
        ...cur.detail,
        '',
        {
          kind: 'kv',
          rows: [
            ['Settings', sampleSupport.terminal.settingsPath],
            ['Current', 'Cascadia Code, monospace'],
            ['Updated', "Cascadia Code, 'Symbols Nerd Font Mono', monospace"],
          ],
        },
      ],
      cols, rows, theme,
    }).lines,
    'font-verify': (cols, rows, theme) => renderFontChoiceScreen({
      title: 'Verify Terminal Icons',
      items: [
        { label: 'Icons Are Missing (Use Standard)', action: 'Select', detail: ['Choose this if the Nerd Font column shows boxes, question marks, or wrong symbols.'] },
        { label: 'Icons Look Good (Use Nerd Font)', action: 'Confirm', detail: ['Choose this only if all 6 labeled Nerd Font icons render cleanly.', 'Saves Nerd Font as active and remembers this verified configuration for Automatic mode.'] },
        { label: 'Keep Previous Setting', action: 'Back', detail: ['Return to Settings without changing your previous working icon style.'] },
      ],
      index: 1,
      sideTitle: 'Icon Preview',
      sideBlocks: (cur) => [
        { kind: 'glyphs' },
        '',
        { kind: 'heading', text: cur.label },
        ...cur.detail,
      ],
      cols, rows, theme,
    }).lines,
    'font-success': (cols, rows, theme) => renderFontChoiceScreen({
      title: 'Terminal Icons Configured',
      borderTone: 'success',
      titleTone: 'success',
      items: [
        { label: 'Return To Settings', action: 'Done', detail: ['Nerd Font icons are verified and active across Tether.'] },
      ],
      index: 0,
      sideTitle: 'Details',
      sideBlocks: () => [
        { kind: 'notice', tone: 'success', text: 'Nerd Font icons verified and enabled.' },
        '',
        { kind: 'glyphs' },
        '',
        { kind: 'kv', rows: terminalLifecycleRows(verifiedSupport) },
      ],
      cols, rows, theme,
    }).lines,
    'font-unsupported': (cols, rows, theme) => renderFontChoiceScreen({
      title: 'Verify Terminal Icons',
      borderTone: 'warning',
      titleTone: 'warning',
      items: [
        { label: 'Icons Are Missing (Use Standard)', action: 'Select', detail: ['Restores Standard icons immediately and records missing glyphs for this configuration.'] },
        { label: 'Icons Look Good (Use Nerd Font)', action: 'Confirm', detail: ['Choose this only if all 6 labeled Nerd Font icons render cleanly.'] },
        { label: 'Keep Previous Setting', action: 'Back', detail: ['Return to Settings without changing your previous working icon style.'] },
      ],
      index: 0,
      sideTitle: 'Icon Preview',
      sideBlocks: (cur) => [
        { kind: 'glyphs' },
        '',
        { kind: 'notice', tone: 'warning', text: 'Seeing boxes? Keep Standard icons or restart your terminal app after installation.' },
        '',
        ...cur.detail,
      ],
      cols, rows, theme,
    }).lines,
    'font-restart': (cols, rows, theme) => renderFontChoiceScreen({
      title: 'Restart Required',
      items: [
        { label: 'Keep Standard Until Restart', action: 'Select', detail: ['Close and reopen VS Code, then select Icon Style again to verify glyphs.', 'Tether keeps Standard icons active until you confirm the new glyphs render cleanly.'] },
        { label: 'Verify Icons Now', action: 'Verify', detail: ['Open the side-by-side glyph preview immediately to check whether icons are already live.'] },
      ],
      index: 0,
      sideTitle: 'Details',
      sideBlocks: (cur) => [
        { kind: 'heading', text: 'Font Ready After Restart' },
        '',
        { kind: 'notice', tone: 'success', text: 'Symbols Nerd Font Mono is installed and VS Code icon fallback is configured.' },
        '',
        'Most terminal apps (VS Code / Windows Terminal) load newly registered fonts only after restarting the application.',
        '',
        ...cur.detail,
      ],
      cols, rows, theme,
    }).lines,
    'font-error': (cols, rows, theme) => renderFontChoiceScreen({
      title: 'Installation Failed',
      borderTone: 'error',
      titleTone: 'error',
      items: [
        { label: 'Retry Installation', action: 'Retry', detail: ['Attempt downloading and registering Symbols Nerd Font Mono again.'] },
        { label: 'Use Standard Icons', action: 'Select', detail: ['Keep Standard icons safely without installing Nerd Fonts.'] },
        { label: 'Back To Settings', action: 'Back', detail: ['Return to Settings without changing your previous icon style.'] },
      ],
      index: 0,
      sideTitle: 'Details',
      sideBlocks: (cur) => [
        { kind: 'heading', text: cur.label },
        '',
        { kind: 'notice', tone: 'error', text: 'Windows font registration failed: Access is denied.' },
        '',
        ...cur.detail,
      ],
      cols, rows, theme,
    }).lines,
  };
}

module.exports = {
  GLYPH_SAMPLES,
  buildGlyphComparisonLines,
  renderFontChoiceScreen,
  renderFontProgressScreen,
  chooseFontScreen,
  runNerdFontWorkflow,
  buildPreviewSpecs,
};
