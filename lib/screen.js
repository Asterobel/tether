'use strict';
// Pure renderers for tether's terminal screens: Home dashboard, Help, Connect, Approval prompts, event lines,
// and the hotkey dispatcher. Built on lib/frame.js (independently enclosed rounded panels + preserved tether
// anchor header + dynamic right-column Notification) and lib/ui.js (single-cell GLYPHS, 16-colour ANSI).
const { GLYPHS, kv, keybar, stamp, duration, time24, createTheme, plain, fit, rule, gutter } = require('./ui');
const {
  renderDashboard, computeDashboardMetrics, renderHeaderPanel, renderPanel,
  alignKV, keyRows, controlBar, clipCell, alignLR, sectionRule,
} = require('./frame');
const { modeSummary } = require('./policy');

/** The project row value: "name  path  +N read-only". `others` is how many other projects are read-only. */
function projectValue(project, others, theme) {
  if (!project) return theme.warning('none active');
  const tail = [project.readOnly ? 'read-only' : '', others ? `+${others} read-only` : ''].filter(Boolean);
  return `${theme.bold(project.name)}  ${project.path}${tail.length ? `  ${theme.dim(tail.join(', '))}` : ''}`;
}

/** Mode row from the ACTIVE project's own resolved policy (not the legacy approveTasks flag). */
function modeValue(active, { mode, sandboxActive, sandboxSupported }) {
  const policy = (active && active.policy) || null;
  if (!policy) return `${mode || 'ask'}`;
  return modeSummary(policy, mode || 'ask', { sandboxActive, sandboxSupported });
}

/** Hint pairs for inline/legacy keybars in priority order: `/ commands`, `u switch project`, `p pause`/`r resume`, `h help`, `ctrl+c quit`. */
function keysFor({ connected, paused, hasSupervisor, interactive }) {
  const keys = [];
  if (interactive) keys.push(['/', 'commands', 'for', true]);
  if (interactive) keys.push(['u', 'switch project']);
  if (hasSupervisor) keys.push(paused ? ['r', 'resume', 'to', true] : ['p', 'pause']);
  keys.push(['h', 'help', 'for']);
  keys.push(['ctrl+c', 'quit', 'to', true]);
  return keys;
}

/**
 * Compact pairs for the enclosed Controls panel on Home, in deliberate order of importance:
 *   `/ commands` -> `u switch project` -> `p pause` (or `r resume` when paused) -> `h help` -> `ctrl+c quit`
 * Numeric priorities (3rd tuple element) ensure graceful omission on tight widths while preserving display order.
 */
function homeControlsFor({ paused, hasSupervisor, interactive, hasNotification }) {
  const pairs = [];
  if (interactive) pairs.push(['/', 'commands', 1]);
  if (interactive) pairs.push(['u', 'switch project', 2]);
  if (hasSupervisor) pairs.push(paused ? ['r', 'resume', 1] : ['p', 'pause', 3]);
  pairs.push(['h', 'help', 4]);
  if (hasNotification) pairs.push(['esc', 'dismiss', 5]);
  pairs.push(['ctrl+c', 'quit', 1]);
  return pairs;
}

/**
 * The inline/parts header block (used by piped, NO_COLOR, and TETHER_ALTSCREEN=0 inline mode).
 */
function renderHeaderParts(m, theme = createTheme()) {
  const top = [`${theme.bold('Tether')} ${theme.dim(`(${m.version})  Session ${m.sessionId}`)}`];
  const rows = [];
  if (!m.connected) { rows.push(['URL', theme.accent(theme.bold(m.url))]); rows.push(['Code', theme.bold(theme.accent(m.code))]); }
  rows.push(['Project', projectValue(m.project, m.others, theme)]);
  for (const r of m.extra || []) rows.push(r);
  rows.push(['Mode', m.modeText]);
  top.push(...kv(rows, { theme, indent: 0, minWidth: 0 }));
  for (const w of m.warnings || []) top.push(theme.warning(`${GLYPHS.err} ${w}`));
  top.push('', rule(m.cols, theme, GLYPHS.hline));
  if (m.connected || m.paused || m.phase === 'working' || m.phase === 'awaiting_approval') {
    const statusText = m.paused
      ? theme.warning(`${GLYPHS.ring} paused${m.pausedNote ? ` ${GLYPHS.sep} ${m.pausedNote}` : ''}`)
      : m.phase === 'awaiting_approval'
        ? theme.warning(`${GLYPHS.dot} awaiting approval${m.currentTool ? ` ${GLYPHS.sep} ${m.currentTool}` : ''}`)
        : m.phase === 'working'
          ? theme.accent(`${GLYPHS.dot} working${m.currentTool ? ` ${GLYPHS.sep} ${m.currentTool}` : ''}${m.activeCount > 1 ? ` ${GLYPHS.sep} ${m.activeCount} active` : ''}`)
          : `${theme.success(GLYPHS.dot)} ready${m.lastActive ? theme.dim(` ${GLYPHS.sep} last active ${m.lastActive}`) : ''}`;
    top.push(statusText);
  }
  return { top, hint: keybar(keysFor({ ...m, paused: m.paused }), { theme, width: m.cols }) };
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

/** Builds the right-hand `Connections (N)` panel content (aligned metadata rows, zero duplication with header). */
function buildConnectionsPanel(m, width, theme) {
  const conns = Array.isArray(m.connections) ? m.connections : [];
  const rows = [];
  if (conns.length) {
    for (const cn of conns.slice(0, 3)) {
      const name = String(cn.name || 'App').slice(0, 14);
      rows.push([name, theme.success('connected')]);
    }
  } else {
    rows.push(['App', m.connected ? theme.success('connected') : theme.dim('waiting')]);
  }
  if (m.tunnel) rows.push(['Tunnel', m.tunnel]);
  if (m.hasSupervisor !== undefined) {
    rows.push(['Supervisor', m.hasSupervisor ? (m.paused ? theme.warning('paused') : theme.success('enabled')) : theme.dim('off')]);
  }
  if (m.t3codeEnabled !== undefined) {
    rows.push(['T3 Code', m.t3codeEnabled ? theme.success('on') : theme.dim('off')]);
  }
  if (m.skillsCount !== undefined) {
    rows.push(['Skills', m.skillsCount ? `${m.skillsCount} enabled` : theme.dim('none')]);
  }
  if (m.updateAvailable) {
    rows.push(['Update', theme.accent(`v${m.updateAvailable} available`)]);
  }
  const count = conns.length || (m.connected ? 1 : 0);
  return {
    title: 'Connections',
    meta: `(${count})`,
    lines: alignKV(rows, width, { theme, minWidth: 10, gap: 2 }),
  };
}

/**
 * Full-screen Home dashboard frame:
 *   Header panel (preserved version/session/project/mode + live status)
 *   Activity (N) panel  |  Connections (N) panel [+ conditional Notification panel below when active]
 *   Controls panel
 */
function layoutHome({ model = null, top = null, footer = null, events = [], notification = null, rows = 24, cols = 80, theme = createTheme() }) {
  const evList = Array.isArray(events) ? events : [];

  if (!model) {
    // Legacy top/footer call shape (used by unit tests passing raw top/footer arrays).
    const ruleChars = new Set(['-', GLYPHS.hline, GLYPHS.rule]);
    const isRuleLine = (l) => {
      const s = plain(l).trim();
      return s.length > 0 && [...s].every((ch) => ruleChars.has(ch));
    };
    const head = trimBlankEdges(top || []).filter((l) => !isRuleLine(l));
    const hint = Array.isArray(footer) ? (footer[0] || '') : (footer || '');
    const outerW = Math.max(20, cols - 1);
    const headerPanel = head.length
      ? renderPanel({ title: '', lines: head, width: outerW, theme })
      : [];
    const metrics = computeDashboardMetrics({ headerPanel, hasSide: false, notification, rows, cols, theme, fullscreen: true });
    if (metrics.tooSmall) return renderDashboard({ headerPanel, controlsText: hint, rows, cols, theme, fullscreen: true });
    return renderDashboard({
      headerPanel,
      main: {
        title: 'Activity',
        meta: `(${evList.length})`,
        lines: evList.length ? evList.slice(-metrics.mainContentH) : [theme.dim(`Waiting for activity${GLYPHS.ellipsis}`)],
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

  const idleLines = !m.connected
    ? [
      theme.dim(`Waiting for an app to connect${GLYPHS.ellipsis}`),
      theme.dim(`Gemini: Connected Apps ${GLYPHS.arrow} Custom app, then paste URL & code above.`),
      theme.dim('Press / for commands & settings, or h then c for Connect.'),
    ]
    : [
      theme.dim(`Ready on "${m.project ? m.project.name : 'no active project'}"${GLYPHS.ellipsis}`),
      theme.dim('Press / for commands & settings, or u to switch project.'),
    ];

  const shownEvents = evList.length ? evList.slice(-metrics.mainContentH) : idleLines;
  const sideTop = buildConnectionsPanel(m, metrics.sideInnerW || 30, theme);

  return renderDashboard({
    headerModel: m,
    main: {
      title: 'Activity',
      meta: `(${evList.length})`,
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
    ['/', 'command palette & settings'],
    [': / ctrl+p', 'command palette (alias)'],
    ['u', 'switch active project'],
    ['p / r', 'pause / resume'],
    ['a', 'add a folder (from help or palette)'],
    ['c', 'connect an app'],
    ...(m.t3codeEnabled ? [['t', 'T3 Code setup & diagnostics']] : []),
    ['h', 'help'],
    ['ctrl+c', 'quit'],
  ];
  const sessionRows = [
    ['ID', m.sessionId],
    ['Hub', m.hub],
    ['Supervisor', m.supervisor],
    ['Config', m.configFile],
    ['Audit', m.auditFile],
  ];

  if (m.fullscreen) {
    const metrics = computeDashboardMetrics({ headerModel: m.headerModel || null, hasSide: true, rows, cols, theme, fullscreen: true });
    const controlsText = controlBar([['esc', 'close'], ['/', 'commands'], ['a', 'add folder'], ['c', 'connect']], {
      width: metrics.tooSmall ? cols : (metrics.useControlsPanel ? metrics.outerW - 4 : cols),
      theme,
    });
    if (metrics.tooSmall) return renderDashboard({ headerModel: m.headerModel || null, controlsText, rows, cols, theme, fullscreen: true });
    const displayKeys = keys.length > metrics.mainContentH
      ? keys.filter(([k]) => k !== ': / ctrl+p').map(([k, v]) => (k === '/' ? ['/', `${v} (: / ctrl+p)`] : [k, v]))
      : keys;
    const mainLines = [
      ...alignKV(displayKeys, metrics.mainInnerW, { theme, minWidth: 11 }),
      ...(!metrics.split ? ['', theme.bold('Session'), ...alignKV(sessionRows, metrics.mainInnerW, { theme, minWidth: 11 })] : []),
    ];
    return renderDashboard({
      headerModel: m.headerModel || null,
      headerPanel: m.headerModel ? null : renderPanel({ title: 'Help', lines: [theme.dim(`Session ${m.sessionId || 'main'}`)], width: metrics.outerW, theme }),
      main: { title: 'Keys', lines: mainLines },
      sideTop: {
        title: 'Session',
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
  const hint = keybar([['esc', 'close'], ['/', 'commands', 'for'], ['a', 'add folder'], ['c', 'connect']], { theme, width: cols });
  return [
    sectionRule('Help', w, theme),
    theme.bold('Keys'),
    ...kv(keys, { theme, minWidth: 11 }),
    '',
    theme.bold('Session'),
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
    const metrics = computeDashboardMetrics({ headerModel: m.headerModel || null, hasSide: true, rows, cols, theme, fullscreen: true });
    const ctrlPairs = m.canRotate === false || m.connected
      ? [['esc', 'go back'], ['enter', 'done']]
      : [['esc', 'go back'], ['r', 'new code'], ['enter', 'done']];
    const controlsText = controlBar(ctrlPairs, {
      width: metrics.tooSmall ? cols : (metrics.useControlsPanel ? metrics.outerW - 4 : cols),
      theme,
    });
    if (metrics.tooSmall) return renderDashboard({ headerModel: m.headerModel || null, controlsText, rows, cols, theme, fullscreen: true });
    return renderDashboard({
      headerModel: m.headerModel || null,
      headerPanel: m.headerModel ? null : renderPanel({ title: 'Connect', lines: [statusLineText], width: metrics.outerW, theme }),
      main: { title: 'Connect', meta: m.connected ? '[connected]' : '[waiting]', lines: mainLines },
      sideTop: {
        title: 'Steps',
        lines: [
          '1. Open Gemini web',
          '2. Settings > Connected Apps',
          '3. Add a custom app',
          '4. Paste URL & approval code',
        ].map((s) => theme.dim(s)),
      },
      controlsText,
      rows,
      cols,
      theme,
      fullscreen: true,
    });
  }

  const w = Math.max(10, cols - 1);
  const hint = keybar(m.canRotate === false || m.connected
    ? [['esc', 'go back'], ['enter', 'done', 'when']]
    : [['esc', 'go back'], ['r', 'a new code', 'for'], ['enter', 'done', 'when']], { theme, width: cols });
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
      ['y', 'run once'],
      ['a', 'always allow'],
      ...(o.allowPrefix ? [['p', 'allow prefix']] : []),
      ['n / esc', 'decline', true],
    ];
    const compactCtrl = [
      ['y', 'once'],
      ['a', 'exact'],
      ...(o.allowPrefix ? [['p', 'prefix']] : []),
      ['n/esc', 'no', true],
    ];
    const ultraCompactCtrl = [
      [o.allowPrefix ? 'y/a/p' : 'y/a', 'allow'],
      ['n/esc', 'decline', true],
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
        `${theme.bold('y')} once`,
        `${theme.bold('a')} exact`,
        ...(o.allowPrefix ? [`${theme.bold('p')} prefix`] : []),
        `${theme.accent(GLYPHS.pointer)} ${theme.bold('n/esc')} No`,
      ].join(` ${theme.dim(GLYPHS.sep)} `)
      : `${theme.bold(o.allowPrefix ? 'y/a/p' : 'y/a')} allow ${theme.dim(GLYPHS.sep)} ${theme.accent(GLYPHS.pointer)} ${theme.bold('n/esc')} No`;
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
      headerPanel: headerModel ? null : renderPanel({ title: 'Approval required', lines: [theme.warning(`Run command in ${clean(o.cwd)}`)], width: metrics.outerW, borderTone: 'warning', titleTone: 'warning', theme }),
      main: {
        title: 'Run command',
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
  lines.push(...gutter(quote, theme), '', 'Allow this?', ...choices, '', keybar([['esc', 'decline']], { theme, width: cols }));
  return lines;
}

/** A non-command approval (text from tools). */
function renderApprovalText(text, { theme = createTheme(), clean = String, cols = 80, rows = 24, fullscreen = false, headerModel = null } = {}) {
  const choices = approvalOptions(theme, [['y', 'Yes']]);
  if (fullscreen) {
    const metrics = computeDashboardMetrics({ headerModel, hasSide: false, rows, cols, theme, fullscreen: true });
    const controlsText = controlBar([['y', 'approve', true], ['n / esc', 'decline', true]], {
      width: metrics.tooSmall ? cols : (metrics.useControlsPanel ? metrics.outerW - 4 : cols),
      theme,
    });
    if (metrics.tooSmall) return renderDashboard({ headerModel, controlsText, rows, cols, theme, fullscreen: true });
    const fullLines = [...gutter([clean(text)], theme), '', 'Allow this?', ...choices];
    const inlineDecision = `${theme.bold('y')} Yes ${theme.dim(GLYPHS.sep)} ${theme.accent(GLYPHS.pointer)} ${theme.bold('n/esc')} No`;
    const bodyLines = metrics.mainContentH >= fullLines.length
      ? fullLines
      : [...gutter([clean(text)], theme), inlineDecision];
    return renderDashboard({
      headerModel,
      headerPanel: headerModel ? null : renderPanel({ title: 'Approval required', lines: [theme.warning('Tool action requires approval')], width: metrics.outerW, borderTone: 'warning', titleTone: 'warning', theme }),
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
  return [sectionRule('Approve', w, theme), ...gutter([clean(text)], theme), '', 'Allow this?', ...choices, '', keybar([['esc', 'decline']], { theme, width: cols })];
}

function approvalOptions(theme, yes) {
  return [...yes.map(([k, label]) => `  ${theme.bold(k)}  ${label}`), `${theme.accent(GLYPHS.pointer)} ${theme.bold('n')}  No`];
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
 * `/` (plus `:`, `ctrl+p`, `ctrl+k`) opens the unified Command Palette & Settings from Home.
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
    if (interactive && (input.name === 'p' || input.name === 'k')) return { action: 'palette' };
    return null;
  }
  if (input.meta) return null;
  const raw = String(input.str || '');
  if ((raw === '/' || raw === ':') && interactive) return { action: 'palette' };
  switch (raw.toLowerCase()) {
    case 'h': return { action: 'help' };
    // No bare `c` or `a` on Home: connect and add-folder are opened intentionally from the Command Palette or Help.
    case 'p': return hasSupervisor ? { action: 'pause', reason: '' } : null;
    case 'r': return hasSupervisor ? { action: 'resume' } : null;
    case 'u': return interactive ? { action: 'switch' } : null;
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
