'use strict';
// Pure renderers for tether's terminal screens: Home dashboard, Help, Connect, Approval prompts, event lines,
// and the hotkey dispatcher. Built on lib/frame.js (independently enclosed rounded panels + preserved tether
// anchor header + dynamic right-column Notification) and lib/ui.js (single-cell GLYPHS, 16-colour ANSI).
const { GLYPHS, kv, keybar, stamp, duration, time24, createTheme, plain, fit, rule, gutter } = require('./ui');
const {
  renderDashboard, computeDashboardMetrics, renderHeaderPanel, renderPanel,
  alignKV, keyRows, controlBar, clipCell, alignLR, sectionRule, outerWidth,
} = require('./frame');
const { modeSummary } = require('./policy');

const {
  formatMode, formatSandbox, formatTunnel, formatSkillsCount, formatRelativeAge, formatKeyToken, emptyActivityMessage,
} = require('./format');

/** The project row value: "name  path  +N Read-Only". `others` is how many other projects are read-only. */
function projectValue(project, others, theme) {
  if (!project) return theme.warning('None Active');
  const tail = [project.readOnly ? 'Read-Only' : '', others ? `+${others} Read-Only` : ''].filter(Boolean);
  return `${theme.bold(project.name)}  ${project.path}${tail.length ? `  ${theme.dim(tail.join(', '))}` : ''}`;
}

/** Mode row from the ACTIVE project's own resolved policy (not the legacy approveTasks flag). */
function modeValue(active, { mode, sandboxActive, sandboxSupported }) {
  const policy = (active && active.policy) || null;
  const modeStr = formatMode(mode || 'ask');
  const sbStr = formatSandbox(sandboxActive, sandboxSupported);
  if (!policy) return `${modeStr} ${GLYPHS.sep} ${sbStr}`;
  const base = modeSummary(policy, mode || 'ask', { sandboxActive, sandboxSupported });
  return base.replace(/\b(ask|auto|deny)\b/i, (w) => formatMode(w)).replace(/\bsandbox on\b/i, 'Sandbox On').replace(/\bsandbox off\b/i, 'Sandbox Off');
}

/** Hint pairs for inline/legacy keybars in priority order: `/ commands`, `u switch project`, `p pause`/`r resume`, `h help`, `ctrl+c quit`. */
function keysFor({ connected, paused, hasSupervisor, interactive }) {
  const keys = [];
  if (interactive) keys.push(['/', 'Settings', 'for', true]);
  if (interactive) keys.push(['u', 'Projects']);
  if (hasSupervisor) keys.push(paused ? ['r', 'Resume', 'to', true] : ['p', 'Pause']);
  keys.push(['h', 'Help', 'for']);
  keys.push(['ctrl+c', 'Quit', 'to', true]);
  return keys;
}

/**
 * Compact pairs for the enclosed Controls panel on Home, in deliberate order of importance:
 *   `/ commands` -> `u switch project` -> `p pause` (or `r resume` when paused) -> `h help` -> `ctrl+c quit`
 * Numeric priorities (3rd tuple element) ensure graceful omission on tight widths while preserving display order.
 */
function homeControlsFor({ paused, hasSupervisor, interactive, hasNotification }) {
  const pairs = [];
  if (interactive) pairs.push(['/', 'Settings', 1]);
  if (interactive) pairs.push(['u', 'Projects', 2]);
  if (hasSupervisor) pairs.push(paused ? ['r', 'Resume', 1] : ['p', 'Pause', 3]);
  pairs.push(['h', 'Help', 4]);
  if (hasNotification) pairs.push(['esc', 'Dismiss', 5]);
  pairs.push(['ctrl+c', 'Quit', 1]);
  return pairs;
}

/**
 * The inline/parts header block (used by piped, NO_COLOR, and TETHER_ALTSCREEN=0 inline mode).
 */
function renderHeaderParts(m, theme = createTheme()) {
  const top = [`${theme.bold('Tether')} ${theme.dim(`(${m.version})  Session ${m.sessionId}`)}`];
  const rows = [];
  rows.push(['Project', projectValue(m.project, m.others, theme)]);
  for (const r of m.extra || []) rows.push(r);
  rows.push(['Mode', m.modeText]);
  top.push(...kv(rows, { theme, indent: 0, minWidth: 0 }));
  for (const w of m.warnings || []) top.push(theme.warning(`${GLYPHS.err} ${w}`));
  top.push('', rule(m.cols, theme, GLYPHS.hline));
  if (m.connected || m.paused || m.phase === 'working' || m.phase === 'awaiting_approval') {
    const statusText = m.paused
      ? theme.warning(`${GLYPHS.ring} Paused${m.pausedNote ? ` ${GLYPHS.sep} ${m.pausedNote}` : ''}`)
      : m.phase === 'awaiting_approval'
        ? theme.warning(`${GLYPHS.dot} Awaiting Approval${m.currentTool ? ` ${GLYPHS.sep} ${m.currentTool}` : ''}`)
        : m.phase === 'working'
          ? theme.accent(`${GLYPHS.dot} Working${m.currentTool ? ` ${GLYPHS.sep} ${m.currentTool}` : ''}${m.activeCount > 1 ? ` ${GLYPHS.sep} ${m.activeCount} Active` : ''}`)
          : `${theme.success(GLYPHS.dot)} Ready${m.lastActive ? theme.dim(` ${GLYPHS.sep} Last Active ${m.lastActive}`) : ''}`;
    top.push(statusText);
  }
  return { top, hint: controlBar(homeControlsFor(m), { theme, width: m.cols }) };
}

/** The inline header (piped or plain terminals): blank, the top block, blank, the hint line. */
function renderHeader(m, theme = createTheme()) {
  const { top, hint } = renderHeaderParts(m, theme);
  return ['', ...top, '', hint];
}

/** Drops blank rows at the top and bottom. */
function trimBlankEdges(lines) {
  let a = 0;
  let b = lines.length;
  while (a < b && plain(lines[a]).trim() === '') a++;
  while (b > a && plain(lines[b - 1]).trim() === '') b--;
  return lines.slice(a, b);
}

/** Builds the right-hand `Status` panel in exact semantic order: Session, Last Active, Google, Tunnel, Supervisor, Skills. */
function buildConnectionsPanel(m, width, theme) {
  const conns = Array.isArray(m.connections) ? m.connections : [];
  const rows = [];

  if (m.paused) {
    rows.push(['Session', theme.warning(`${GLYPHS.ring} Paused`)]);
  } else if (m.phase === 'working') {
    rows.push(['Session', theme.accent(`${GLYPHS.dot} Working`)]);
  } else if (m.phase === 'awaiting_approval') {
    rows.push(['Session', theme.warning(`${GLYPHS.dot} Awaiting Approval`)]);
  } else if (m.phase === 'starting') {
    rows.push(['Session', theme.warning(`${GLYPHS.ring} Starting`)]);
  } else if (m.connected || m.phase === 'ready') {
    rows.push(['Session', `${theme.success(GLYPHS.dot)} Ready`]);
  } else {
    rows.push(['Session', theme.dim(width < 27 ? 'Disconnected' : `${GLYPHS.ring} Disconnected`)]);
  }

  const lastActiveStr = m.lastActive || (m.lastActiveAt ? formatRelativeAge(m.lastActiveAt) : '');
  rows.push(['Last Active', lastActiveStr || theme.dim(GLYPHS.hline)]);

  const hasGoogle = conns.length > 0 || !!m.connected;
  rows.push(['Google', hasGoogle ? theme.success('Connected') : theme.dim('Disconnected')]);

  if (m.tunnel) rows.push(['Tunnel', formatTunnel(m.tunnel)]);

  if (m.hasSupervisor !== undefined) {
    rows.push(['Supervisor', m.hasSupervisor ? (m.paused ? theme.warning('Paused') : theme.success('Enabled')) : theme.dim('Disabled')]);
  }

  if (m.skillsCount !== undefined) {
    const skStr = formatSkillsCount(m.skillsCount);
    if (m.skillsOn === false) rows.push(['Skills', theme.dim(`Off (${m.skillsCount} selected)`)]);
    else rows.push(['Skills', m.skillsCount > 0 ? theme.success(skStr) : theme.dim(skStr)]);
  }

  if (m.updateAvailable) {
    rows.push(['Update', theme.accent(`v${m.updateAvailable} Available`)]);
  }

  return {
    title: 'Status',
    meta: '',
    lines: alignKV(rows, width, { theme, minWidth: 11, gap: width < 25 ? 1 : 2 }),
  };
}

/**
 * Full-screen Home dashboard frame:
 *   Header panel (version in dim gray + Session, Project, Mode)
 *   Activity panel  |  Status panel [+ conditional Notification panel below when active]
 *   Controls panel
 */
function layoutHome({ model = null, top = null, footer = null, events = [], notification = null, rows = 24, cols = 80, theme = createTheme() }) {
  const evList = Array.isArray(events) ? events : [];

  if (!model) {
    const ruleChars = new Set(['-', GLYPHS.hline, GLYPHS.rule]);
    const isRuleLine = (l) => {
      const s = plain(l).trim();
      return s.length > 0 && [...s].every((ch) => ruleChars.has(ch));
    };
    const head = trimBlankEdges(top || []).filter((l) => !isRuleLine(l));
    const hint = Array.isArray(footer) ? (footer[0] || '') : (footer || '');
    const outerW = outerWidth(cols);
    const headerPanel = head.length
      ? renderPanel({ title: '', lines: head, width: outerW, theme })
      : [];
    const metrics = computeDashboardMetrics({ headerPanel, hasSide: false, notification, rows, cols, theme, fullscreen: true });
    if (metrics.tooSmall) return renderDashboard({ headerPanel, controlsText: hint, rows, cols, theme, fullscreen: true });
    return renderDashboard({
      headerPanel,
      main: {
        title: 'Activity',
        meta: '',
        lines: evList.length ? evList.slice(-metrics.mainContentH) : [theme.dim(emptyActivityMessage(null, metrics.mainInnerW))],
      },
      notification,
      controlsText: hint,
      rows,
      cols,
      theme,
      fullscreen: true,
    });
  }

  const m = { ...model, cols };
  const metrics = computeDashboardMetrics({ headerModel: m, hasSide: true, notification, rows, cols, theme, fullscreen: true });
  const controlsText = controlBar(homeControlsFor({ ...m, hasNotification: !!notification }), {
    width: metrics.tooSmall ? cols : (metrics.useControlsPanel ? metrics.outerW - 4 : cols),
    theme,
  });
  if (metrics.tooSmall) {
    return renderDashboard({ headerModel: m, controlsText, rows, cols, theme, fullscreen: true });
  }

  const emptyLine = theme.dim(emptyActivityMessage(m, metrics.mainInnerW));
  const shownEvents = evList.length ? evList.slice(-metrics.mainContentH) : [emptyLine];
  const sideTop = buildConnectionsPanel(m, metrics.sideInnerW || 30, theme);

  return renderDashboard({
    headerModel: m,
    main: {
      title: 'Activity',
      meta: '',
      lines: shownEvents,
    },
    sideTop,
    notification,
    controlsText,
    rows,
    cols,
    theme,
    fullscreen: true,
  });
}

/** Help screen: Keys & Session details in independently enclosed rounded panels (fullscreen) or clean inline. */
function renderHelp(m, theme = createTheme()) {
  const cols = m.cols || 80;
  const rows = m.rows || 24;
  const keys = [
    ['/', 'Settings'], ['U', 'Projects'], ['P / R', 'Pause / Resume'],
    ['K', 'Skills On / Off'], ['A', 'Add Folders'], ['C', 'Connect an App'], ['H', 'Help'], ['Ctrl + C', 'Quit'],
  ];
  const sessionRows = [
    ['ID', m.sessionId],
    ['Hub', m.hub],
    ['Supervisor', m.supervisor],
    ['Config', m.configFile],
    ['Audit', m.auditFile],
  ];

  if (m.fullscreen) {
    const metrics = computeDashboardMetrics({ mainWidth: 31, headerModel: m.headerModel || null, hasSide: true, rows, cols, theme, fullscreen: true });
    const controlsText = controlBar([['esc', 'Close'], ['/', 'Settings'], ['a', 'Add Folders'], ['c', 'Connect']], {
      width: metrics.tooSmall ? cols : (metrics.useControlsPanel ? metrics.outerW - 4 : cols),
      theme,
    });
    if (metrics.tooSmall) return renderDashboard({ headerModel: m.headerModel || null, controlsText, rows, cols, theme, fullscreen: true });
    const displayKeys = keys;
    const mainLines = [
      ...displayKeys.map(([key, action]) => `${theme.accent(key.padEnd(10))}${action}`),
      ...(!metrics.split ? ['', theme.bold('Diagnostics'), ...alignKV(sessionRows, metrics.mainInnerW, { theme, minWidth: 11 })] : []),
    ];
    return renderDashboard({
      mainWidth: 31,
      headerModel: m.headerModel || null,
      headerPanel: m.headerModel ? null : renderPanel({ title: 'Help', lines: [theme.dim(`Session ${m.sessionId || 'main'}`)], width: metrics.outerW, theme }),
      main: { title: 'Shortcuts', lines: mainLines },
      sideTop: {
        title: 'Diagnostics',
        lines: alignKV(sessionRows, metrics.sideInnerW, { theme, minWidth: 10 }),
      },
      controlsText,
      rows,
      cols,
      theme,
      fullscreen: true,
    });
  }

  const w = Math.max(10, cols - 1);
  const hint = controlBar([['esc', 'Close'], ['/', 'Settings'], ['a', 'Add Folders'], ['c', 'Connect']], { theme, width: cols });
  return [
    sectionRule('Help', w, theme),
    theme.bold('Shortcuts'),
    ...kv(keys, { theme, minWidth: 11 }),
    '',
    theme.bold('Diagnostics'),
    ...kv(sessionRows, { theme, minWidth: 11 }),
    '',
    hint,
  ];
}

/** Connect screen: MCP URL & one-time approval code in a quote gutter, plus contextual setup steps. */
function renderConnect(m, theme = createTheme()) {
  const cols = m.cols || 80;
  const rows = m.rows || 24;
  const quote = [theme.accent(m.url)];
  if (m.dedicatedUrl) quote.push(`${theme.dim('Dedicated')}  ${theme.accent(m.dedicatedUrl)}`);
  quote.push('', `${theme.dim('Code')}   ${theme.bold(theme.accent(m.code))}`);
  const statusLineText = m.connected
    ? theme.success(`${GLYPHS.ok} connected`)
    : theme.dim(`Waiting for it to connect${GLYPHS.ellipsis}`);
  const mainLines = [
    'Add this as a custom app:',
    '',
    ...gutter(quote, theme),
    '',
    statusLineText,
    theme.dim('In Gemini: Connected Apps > Custom app'),
    ...(m.tunnel === 'quick' ? [theme.dim(`This address is temporary ${GLYPHS.sep} for a permanent one run: tether setup`)] : []),
    ...(m.known && m.known.length ? [theme.dim('To sign everything out: tether revoke')] : []),
  ];

  if (m.fullscreen) {
    const metrics = computeDashboardMetrics({ hasSide: true, rows, cols, theme, fullscreen: true });
    if (metrics.tooSmall) return renderDashboard({ controlsText: '', rows, cols, theme, fullscreen: true });
    const ctrlPairs = [
      ...(m.connected ? [['enter', 'Close']] : m.canRotate === false ? [] : [['r', 'New Code']]),
      ['esc', 'Back', 1], ...(m.setup ? [['q', 'Cancel Setup', 1]] : []),
    ];
    const controlsText = controlBar(ctrlPairs, {
      width: metrics.useControlsPanel ? metrics.outerW - 4 : metrics.outerW, theme,
    });
    const steps = ['1. Open Gemini Web', '2. Open Connected Apps', '3. Add a Custom App', '4. Enter URL and Code'];
    const lines = [];
    const address = (key, value) => {
      const size = Math.max(1, metrics.mainInnerW - 6);
      for (let i = 0; i < value.length; i += size) {
        lines.push(theme.dim(i ? '      ' : key.padEnd(6)) + theme.accent(value.slice(i, i + size)));
      }
    };
    address('URL', m.url || '');
    if (m.code) lines.push(theme.dim('Code  ') + theme.bold(theme.accent(m.code)));
    lines.push(m.connected ? theme.success('Connected') : theme.dim('Waiting for App'));
    if (m.dedicatedUrl) address('Solo', m.dedicatedUrl);
    if (!metrics.split) lines.push(...steps);
    return renderDashboard({
      main: { title: 'Connect', lines },
      sideTop: { title: 'Steps', lines: steps },
      controlsText, rows, cols, theme, fullscreen: true,
    });
  }

  const w = Math.max(10, cols - 1);
  const hint = controlBar([
    ...(m.connected ? [['enter', 'Close']] : m.canRotate === false ? [] : [['r', 'New Code']]),
    ['esc', 'Back', 1], ...(m.setup ? [['q', 'Cancel Setup', 1]] : []),
  ], { theme, width: cols });
  return [sectionRule('Connect', w, theme), ...mainLines, '', hint];
}

/**
 * The command approval prompt. `clean` turns a model-chosen string into something safe to print.
 * Choices: y once, a always allow exact, p always allow prefix (only if offered), n deny. Enter and Esc deny.
 */
function renderApproval(o, { theme = createTheme(), clean = String, cols = 80, rows = 24, fullscreen = false, headerModel = null } = {}) {
  const quote = [theme.bold(clean(o.command))];
  if (o.note) quote.push(theme.warning(clean(o.note)));
  const choices = approvalOptions(theme, [
    ['y', 'Yes, run once'],
    ['a', `Yes, and always allow "${clean(o.exact)}"`],
    ...(o.allowPrefix ? [['p', `Yes, and always allow "${clean(o.allowPrefix)}"`]] : []),
  ]);

  if (fullscreen) {
    const metrics = computeDashboardMetrics({ headerModel, hasSide: true, rows, cols, theme, fullscreen: true });
    const ctrlW = metrics.tooSmall ? cols : (metrics.useControlsPanel ? metrics.outerW - 4 : cols);
    const fullCtrl = [
      ['y', 'Run Once'],
      ['a', 'Always Allow'],
      ...(o.allowPrefix ? [['p', 'Allow Prefix']] : []),
      ['n / esc', 'Decline', true],
    ];
    const compactCtrl = [
      ['y', 'Once'],
      ['a', 'Exact'],
      ...(o.allowPrefix ? [['p', 'Prefix']] : []),
      ['N/Esc', 'No', true],
    ];
    const ultraCompactCtrl = [
      [o.allowPrefix ? 'Y/A/P' : 'Y/A', 'Allow'],
      ['N/Esc', 'Decline', true],
    ];
    const controlsText = controlBar(ctrlW >= 54 ? fullCtrl : (ctrlW >= 38 ? compactCtrl : ultraCompactCtrl), { width: ctrlW, theme });
    if (metrics.tooSmall) return renderDashboard({ headerModel, controlsText, rows, cols, theme, fullscreen: true });

    // Permanent invariant: security-sensitive approval prompts must never silently hide available decisions,
    // especially rejection/cancellation (n / esc). Adapt density to fit every decision inside mainContentH.
    const fullLines = [
      theme.dim(`Asks to run a command in ${clean(o.cwd)}`),
      '',
      ...gutter(quote, theme),
      '',
      'Allow this?',
      ...choices,
    ];
    const tightLines = [
      theme.dim(`Asks to run a command in ${clean(o.cwd)}`),
      ...gutter(quote, theme),
      'Allow this?',
      ...choices,
    ];
    const inlineDecision = metrics.mainInnerW >= 42
      ? [
        `${theme.accent('Y')} Once`,
        `${theme.accent('A')} Exact`,
        ...(o.allowPrefix ? [`${theme.accent('P')} Prefix`] : []),
        `${theme.accent('N/Esc')} No`,
      ].join(` ${theme.dim(GLYPHS.sep)} `)
      : `${theme.accent(o.allowPrefix ? 'Y/A/P' : 'Y/A')} Allow ${theme.dim(GLYPHS.sep)} ${theme.accent('N/Esc')} No`;
    let approvalLines;
    if (metrics.mainContentH >= fullLines.length) {
      approvalLines = fullLines;
    } else if (metrics.mainContentH >= tightLines.length) {
      approvalLines = tightLines;
    } else if (metrics.mainContentH >= quote.length + 2) {
      approvalLines = [
        theme.dim(`Run in ${clean(o.cwd)}`),
        ...gutter(quote, theme),
        inlineDecision,
      ];
    } else {
      approvalLines = [
        ...gutter(quote.slice(0, Math.max(1, metrics.mainContentH - 1)), theme),
        inlineDecision,
      ];
    }
    return renderDashboard({
      headerModel,
      headerPanel: headerModel ? null : renderPanel({ title: 'Approval Required', lines: [theme.warning(`Run command in ${clean(o.cwd)}`)], width: metrics.outerW, borderTone: 'warning', titleTone: 'warning', theme }),
      main: {
        title: 'Run Command',
        meta: o.project ? `[${clean(o.project)}]` : '',
        borderTone: 'warning',
        titleTone: 'warning',
        lines: approvalLines,
      },
      sideTop: {
        title: 'Details',
        lines: alignKV([
          ['Project', clean(o.project || 'none')],
          ['CWD', clean(o.cwd || '.')],
          ['Exact', clean(o.exact || '')],
          ...(o.allowPrefix ? [['Prefix', clean(o.allowPrefix)]] : []),
        ], metrics.sideInnerW, { theme, minWidth: 8 }),
      },
      controlsText,
      rows,
      cols,
      theme,
      fullscreen: true,
    });
  }

  const w = Math.max(10, cols - 1);
  const lines = [sectionRule('Run command', w, theme, { meta: o.project ? `[${clean(o.project)}]` : '' })];
  lines.push(theme.dim(`Asks to run a shell command in ${clean(o.cwd)}`));
  lines.push(rule(cols, theme, GLYPHS.dashed));
  lines.push(...gutter(quote, theme), '', 'Allow this?', ...choices, '', controlBar([['esc', 'Decline']], { theme, width: cols }));
  return lines;
}

/** A non-command approval (text from tools). */
function renderApprovalText(text, { theme = createTheme(), clean = String, cols = 80, rows = 24, fullscreen = false, headerModel = null } = {}) {
  const choices = approvalOptions(theme, [['y', 'Yes']]);
  if (fullscreen) {
    const metrics = computeDashboardMetrics({ headerModel, hasSide: false, rows, cols, theme, fullscreen: true });
    const controlsText = controlBar([['y', 'Approve', true], ['n / esc', 'Decline', true]], {
      width: metrics.tooSmall ? cols : (metrics.useControlsPanel ? metrics.outerW - 4 : cols),
      theme,
    });
    if (metrics.tooSmall) return renderDashboard({ headerModel, controlsText, rows, cols, theme, fullscreen: true });
    const fullLines = [...gutter([clean(text)], theme), '', 'Allow this?', ...choices];
    const inlineDecision = `${theme.accent('Y')} Yes ${theme.dim(GLYPHS.sep)} ${theme.accent('N/Esc')} No`;
    const bodyLines = metrics.mainContentH >= fullLines.length
      ? fullLines
      : [...gutter([clean(text)], theme), inlineDecision];
    return renderDashboard({
      headerModel,
      headerPanel: headerModel ? null : renderPanel({ title: 'Approval Required', lines: [theme.warning('Tool action requires approval')], width: metrics.outerW, borderTone: 'warning', titleTone: 'warning', theme }),
      main: {
        title: 'Approve',
        borderTone: 'warning',
        titleTone: 'warning',
        lines: bodyLines,
      },
      controlsText,
      rows,
      cols,
      theme,
      fullscreen: true,
    });
  }
  const w = Math.max(10, cols - 1);
  return [sectionRule('Approve', w, theme), ...gutter([clean(text)], theme), '', 'Allow this?', ...choices, '', controlBar([['esc', 'Decline']], { theme, width: cols })];
}

function approvalOptions(theme, yes) {
  return [...yes.map(([k, label]) => `${theme.accent(formatKeyToken(k))}  ${label}`), `${theme.accent('N')}  ${theme.warning('No (Default)')}`];
}

/** One event line on the shared grid. `strip` removes control characters from anything the model chose. */
function formatEvent(e, { theme = createTheme(), strip = String, now = Date.now(), width = 0 } = {}) {
  const g = GLYPHS;
  if (e.type === 'summary') {
    return stamp(e.lastAt, theme.success(g.ok), `${strip(e.text)}${e.open ? theme.dim(` ${g.ellipsis}`) : ''}`, theme);
  }
  if (e.kind === 'log') {
    const label = `${strip(e.logKind)}  ${strip(e.name)}`;
    const detail = e.detail ? theme.dim(`  ${strip(e.detail)}`) : '';
    if (e.logKind === 'blocked') {
      const warning = `${label}${e.detail ? `  ${strip(e.detail)}` : ''}`;
      return stamp(now, theme.warning(g.err), theme.warning(warning), theme);
    }
    if (e.logKind === 'auth' || e.logKind === 'git' || e.logKind === 'task') return stamp(now, theme.success(g.ok), `${label}${detail}`, theme);
    if (e.logKind === 'super') return stamp(now, theme.accent(g.dot), `${label}${detail}`, theme);
    return stamp(now, theme.dim(g.ring), `${theme.dim(label)}${detail}`, theme);
  }
  const rawName = strip(e.name);
  const rest = `${rawName}${e.target ? `  ${strip(e.target)}` : ''}${e.project ? theme.dim(`  [${strip(e.project)}]`) : ''}`;
  const tail = e.error
    ? theme.error(`failed: ${strip(e.error)}`)
    : (Number.isFinite(e.ms) ? theme.dim(duration(e.ms)) : '');
  const left = stamp(e.at, e.error ? theme.error(g.err) : theme.success(g.ok), rest, theme);
  if (width > 0 && tail) return alignLR(left, tail, width, 2);
  if (e.error) return `${left}  ${tail}`;
  return Number.isFinite(e.ms) ? `${left}${theme.dim(`  ${duration(e.ms)}`)}` : left;
}

/** A plain status event (project switched, paused, connected...). */
function statusLine(glyph, text, ts = Date.now()) { return stamp(ts, glyph, text); }

/**
 * Maps one keypress (or one typed line, off a terminal) to an action. Pure.
 * `/` opens Settings from Home.
 * `escape` on Home dismisses an active transient notification (no-op otherwise).
 */
function hotkeyAction(input, { asking = false, hasSupervisor = false, interactive = false, hasNotification = false } = {}) {
  if (input.ctrl && input.name === 'c') return { action: 'quit' };
  if (asking) return null;
  if (input.pasted || input.name === 'paste' || input.name === 'mouse') return null;
  if (typeof input.line === 'string') {
    const t = input.line.trim();
    const low = t.toLowerCase();
    if (low === 'h' || low === 'help') return { action: 'help' };
    if (hasSupervisor && (low === 'p' || low === 'pause' || low.startsWith('pause '))) return { action: 'pause', reason: low.startsWith('pause ') ? t.slice(6).trim() : '' };
    if (hasSupervisor && (low === 'r' || low === 'resume')) return { action: 'resume' };
    return null;
  }
  if (input.name === 'escape') return hasNotification ? { action: 'dismiss' } : null;
  if (input.ctrl) {
    return null;
  }
  if (input.meta) return null;
  const raw = String(input.str || '');
  if (raw === '/' && interactive) return { action: 'palette' };
  switch (raw.toLowerCase()) {
    case 'h': return { action: 'help' };
    // No bare `c` or `a` on Home: connect and add-folder are opened intentionally from the Command Palette or Help.
    case 'p': return hasSupervisor ? { action: 'pause', reason: '' } : null;
    case 'r': return hasSupervisor ? { action: 'resume' } : null;
    case 'u': return interactive ? { action: 'switch' } : null;
    case 'k': return interactive ? { action: 'skills' } : null;
    default: return null;
  }
}

/** Answer for a pending approval keypress/line, or null to keep waiting. */
function approvalAnswer(input, cmd) {
  const k = input.line !== undefined ? input.line.trim().toLowerCase() : String(input.name === 'escape' ? 'n' : input.name === 'return' || input.name === 'enter' ? 'n' : (input.str || '')).toLowerCase();
  if (input.line !== undefined) {
    if (!cmd) return k === 'y';
    return k === 'y' ? 'once' : k === 'a' ? 'exact' : k === 'p' && cmd.allowPrefix ? 'prefix' : 'deny';
  }
  if (!cmd) return k === 'y' ? true : k === 'n' ? false : null;
  if (k === 'y') return 'once';
  if (k === 'a') return 'exact';
  if (k === 'p' && cmd.allowPrefix) return 'prefix';
  if (k === 'n') return 'deny';
  return null;
}

const plainLength = (s) => plain(s).length;

module.exports = {
  plainLength,
  projectValue, modeValue, keysFor, homeControlsFor, buildConnectionsPanel,
  renderHeader, renderHeaderParts, layoutHome, trimBlankEdges, renderHelp, renderConnect, renderApproval, renderApprovalText,
  formatEvent, statusLine, hotkeyAction, approvalAnswer, time24,
  renderHeaderPanel, clipCell,
};
