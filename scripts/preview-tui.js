#!/usr/bin/env node
'use strict';
/**
 * Reusable TUI preview & geometry verification utility for Tether.
 * Renders real Tether screens directly through the production rendering engine
 * with deterministic fixtures — no live tunnels, OAuth, or external services required.
 *
 * Usage:
 *   node scripts/preview-tui.js --list
 *   node scripts/preview-tui.js --screen home,palette-setting --size 120x18
 *   node scripts/preview-tui.js --screen picker,chooser,help,connect --size 120x18 --verify
 *   node scripts/preview-tui.js --screen home --size 120x18 --color
 *   node scripts/preview-tui.js --matrix --verify
 */
const path = require('path');
const { PassThrough } = require('stream');
const screen = require('../lib/screen');
const frame = require('../lib/frame');
const palette = require('../lib/palette');
const picker = require('../lib/picker');
const { renderProjects } = require('../lib/projects');
const { createTerminalIO } = require('../lib/prompt');
const { createTheme, plain } = require('../lib/ui');
const { VScreen } = require('../test/helpers/vscreen');

const TARGET_SIZES = [
  [30, 7],
  [40, 10],
  [60, 24],
  [80, 24],
  [90, 8],
  [120, 18],
  [135, 18],
  [160, 40],
  [200, 48],
];

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

function buildFixtures() {
  const host = ['tether', 'example', 'test'].join('.');
  const urlMain = ['https', '://', host, '/mcp'].join('');
  const urlDed = ['https', '://', host, '/s/tether/mcp'].join('');

  const baseModel = {
    version: require('../package.json').version,
    sessionId: 'tether',
    project: { name: 'tether', path: 'D:\\code\\tether', readOnly: false },
    others: 23,
    modeText: 'Auto \u00b7 Sandbox On',
    paused: false,
    connected: true,
    phase: 'ready',
    activeCount: 0,
    currentTool: '',
    lastActive: 'Now',
    connections: [{ name: 'Google', since: 1000, used: 2000 }],
    tunnel: 'cloudflare',
    hasSupervisor: true,
    skillsCount: 1,
    interactive: true,
    url: urlMain,
    dedicatedUrl: urlDed,
    code: 'ABCDE-FGHIJ',
  };

  const events = ['Read README.md', 'Listed projects', 'Read package.json'].map((text, i) =>
    screen.formatEvent({ type: 'summary', lastAt: +new Date(2026, 0, 1, 1, 34, 18 + i), text }, { theme: createTheme(false) }));

  const notification = { kind: 'ok', title: 'Notification', text: 'Tunnel established.', count: 1 };
  const setting = (id, label, description, value = 'on', defaultValue = 'on') =>
    ({ id, kind: 'setting', label, description, value, defaultValue, scope: 'global' });
  const action = (id, label, category, shortcut, description) => ({ id, kind: 'action', label, category, shortcut, description });
  const paletteCommands = [
    action('add', 'Add Folders', 'Projects', 'H > A', 'Open the file browser to share a project folder.'),
    action('switch', 'Projects', 'Projects', 'u', 'Choose which shared project is active and writable.'),
    action('connect', 'Connect an App', 'Apps', 'H > C', 'Show the MCP connection URL and approval code.'),
    action('pause', 'Pause Session', 'Supervisor', 'p', 'Pause tool execution immediately.'),
    setting('setting-mode', 'Approval Mode', 'Ask confirms commits, pushes, merges, tasks, and commands; auto approves inside the sandbox.', 'auto', 'ask'),
    setting('setting-sandbox', 'Windows Sandbox', 'Run commands inside the Windows capability-SID sandbox (writes restricted to active project).', 'on', 'auto (on)'),
    setting('setting-activity', 'Activity Feed', 'Stream real-time tool calls and summaries in the Activity panel.'),
    setting('setting-skills', 'Skills for Gemini', 'Off hides all skills from Gemini and saves tokens. Your selection is kept. Hotkey: K.'),
    action('skills-choose', 'Choose Skills', 'Skills', '', 'Select or deselect the skills Gemini may load, or select all at once. 2 selected.'),
    setting('setting-autotasks', 'Auto-Detect Tasks', 'Detect tasks in the active project.'),
    setting('setting-updatecheck', 'Automatic Update Checks', 'Check published releases on startup.'),
    setting('setting-icons', 'Icon Style', 'Automatic uses Nerd Font icons when supported, else Standard. Installing Symbols Only preserves your terminal font.', 'Automatic', 'Automatic'),
    action('check-updates', 'Check for Updates', 'Updates', '', 'Check published GitHub releases for a newer Tether release.'),
    action('help', 'Help', 'Help', 'h', 'View keyboard shortcuts, hub/supervisor ports, and file paths.'),
    action('quit', 'Quit', 'Session', 'ctrl+c', 'Stop sharing and exit cleanly.'),
  ];

  return { baseModel, events, notification, paletteCommands };
}

function checkGeometry(lines, cols, rows) {
  const issues = [];
  if (lines.length > rows) issues.push(`height ${lines.length} > ${rows}`);
  for (let i = 0; i < lines.length; i++) {
    const w = frame.cellWidth(lines[i]);
    if (w > cols) issues.push(`row ${i} width ${w} > ${cols}`);
  }
  return issues;
}

function withBoundedTimeout(promise, timeoutMs, label) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function captureInteractive(cols, rows, color, fn, { timeoutMs = 3000, dismissKeys = ['\x1b'] } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.columns = cols;
  output.rows = rows;
  output.tetherFullscreen = true;

  const vs = new VScreen({ rows, columns: cols });
  let markFrame;
  const frameReady = new Promise((resolve) => { markFrame = resolve; });
  const onOutputData = d => {
    vs.write(d.toString());
    markFrame();
  };
  output.on('data', onOutputData);
  let rawOp;
  let done;
  try {
    rawOp = fn(input, output);
    done = rawOp && rawOp.done ? rawOp.done : Promise.resolve(rawOp);
    await withBoundedTimeout(frameReady, Math.min(timeoutMs, 1500), 'initial interactive frame');
    if (rawOp && typeof rawOp.afterRender === 'function') {
      await rawOp.afterRender(input);
    }
    await new Promise((r) => setImmediate(r));
    // Preserve the exact SGR sequences, including layered backgrounds, from the
    // production frame. Plain captures still exercise the emitted cursor diffs.
    const rendered = color && output.tetherFrame
      ? output.tetherFrame.slice()
      : vs.visible().map(l => l.trimEnd());
    for (const dk of dismissKeys) {
      if (dk) input.write(dk);
      await new Promise((r) => setImmediate(r));
    }
    await withBoundedTimeout(done, timeoutMs, 'Interactive screen capture');
    return rendered;
  } finally {
    output.removeListener('data', onOutputData);
    if (done && typeof done.catch === 'function') done.catch(() => {});
    // Defer stream destruction until after the screen/IO promise settles so in-flight
    // handlers (such as io.close()) complete without premature EOF/error noise.
    setImmediate(() => {
      try { input.destroy(); } catch {}
      try { output.destroy(); } catch {}
    });
  }
}

// A virtual filesystem keeps preview paths deterministic and independent of the host.
function browserPreview(tabs = 0, iconStyle = 'standard', setup = false, selected = true, keys = [], opts = {}) {
  const startDir = 'D:\\code';
  const dirs = ['assets', 'germanium', 'minecraft-server', 'tether', 'tools'];
  const files = [['backup.zip', 13002342], ['config.json', 2176], ['index.js', 3686], ['README.md', 4915]];
  const entries = [
    ...dirs.map(name => ({ isDir: true, name, fullPath: path.win32.join(startDir, name) })),
    ...files.map(([name, size]) => ({ isDir: false, name, size, fullPath: path.win32.join(startDir, name) })),
  ];
  const initialSelected = Array.isArray(selected)
    ? selected
    : (selected ? ['C:\\Projects\\Roblox-Game', entries[1].fullPath, entries[3].fullPath] : []);
  return (cols, rows, _theme, color) => captureInteractive(cols, rows, color, (input, output) => ({
    done: picker.chooseFolders({
      input, output, color, iconStyle, setup, startDir, pathApi: path.win32,
      listDrives: () => ['C:\\', 'D:\\', 'E:\\'],
      readDirectory: dir => ({ entries: dir === startDir ? entries.slice() : [], error: '' }),
      validate: target => entries.some(e => e.isDir && e.fullPath === target) || target === startDir ? '' : 'Unavailable in this fixture.',
      draft: { selected: initialSelected },
    }),
    afterRender: async inp => {
      inp.write('\x1b[B');
      for (let i = 0; i < tabs; i++) inp.write('\t');
      for (const key of keys) {
        await tick(10);
        inp.write(key);
        if (key === '\x1b') await tick(65);
      }
      if (opts.waitMs) await tick(opts.waitMs);
    },
  }), { dismissKeys: opts.dismissKeys || ['q'] });
}

function createRenderers(fx) {
  const { baseModel, events, notification, paletteCommands } = fx;
  const settings = (cursor = 0, commandArgs = null, { allowCli = true, afterKeys = [], onRunCli = null } = {}) => (cols, rows, _theme, color) =>
    captureInteractive(cols, rows, color, (input, output) => ({
      done: palette.openPalette({
        commands: paletteCommands,
        title: 'Settings',
        state: { cursor },
        allowCli,
        getCliContext: () => ({ projects: ['tether', 'germanium', 'personal-website'], skills: ['review-docs', 'test-plan'] }),
        onRunCli,
        input,
        output,
        color,
      }),
      afterRender: async inp => {
        if (commandArgs !== null) {
          inp.write('/');
          if (commandArgs) inp.write(commandArgs);
        }
        for (const k of afterKeys) {
          await tick(10);
          inp.write(k);
          if (k === '\x1b') await tick(60);
        }
        await tick(15);
      },
    }), { dismissKeys: commandArgs !== null ? ['\x1b', '\x1b'] : ['\x1b'] });
  const commandOutputPreview = () => (cols, rows, _theme, color) =>
    captureInteractive(cols, rows, color, (input, output) => ({
      done: palette.showCommandOutput({
        title: 'Help',
        summary: 'Tether CLI Help',
        lines: require('../lib/cli').HELP.split('\n'),
        input,
        output,
        color,
      }),
    }), { dismissKeys: ['\x1b'] });
  const usageOutputPreview = () => (cols, rows, _theme, color) => {
    const usageLib = require('../lib/usage');
    const tracker = usageLib.createUsageTracker({ sessionId: 'tether' });
    tracker.recordProtocol({ method: 'initialize', requestBytes: 180, responseBytes: 940, instructionsBytes: 620 });
    tracker.recordProtocol({ method: 'tools/list', requestBytes: 64, responseBytes: 6420, schemaBytes: 6340 });
    tracker.recordProtocol({ method: 'tools/call', requestBytes: 310, responseBytes: 1850 });
    tracker.recordToolCall({ name: 'read_file', ok: true, requestBytes: 310, responseBytes: 1850, latencyMs: 6, ops: 5, unchangedReadSkips: 2, incrementalDiffReads: 1 });
    tracker.recordProtocol({ method: 'tools/call', requestBytes: 420, responseBytes: 510 });
    tracker.recordToolCall({ name: 'edit_file', ok: true, requestBytes: 420, responseBytes: 510, latencyMs: 9, ops: 4 });
    tracker.recordProtocol({ method: 'tools/call', requestBytes: 140, responseBytes: 480 });
    tracker.recordToolCall({ name: 'run_task', ok: true, requestBytes: 140, responseBytes: 480, latencyMs: 1200, ops: 1, summarized: true, rawOutputBytesSaved: 24800 });
    const agg = usageLib.aggregateMetrics({ sessions: [tracker.snapshot()] });
    const reportLines = usageLib.formatUsageReport(agg, { showSessions: true, showTools: true });
    return captureInteractive(cols, rows, color, (input, output) => ({
      done: palette.showCommandOutput({
        title: 'Usage',
        summary: '3 tool calls (7 saved)',
        lines: reportLines,
        input,
        output,
        color,
      }),
    }), { dismissKeys: ['\x1b'] });
  };
  const fontWorkflowPreviews = require('../lib/font-workflow').buildPreviewSpecs();
  const fontReturnPreview = () => (cols, rows, _theme, color) =>
    captureInteractive(cols, rows, color, (input, output) => ({
      done: palette.openPalette({
        commands: paletteCommands.map((item) => item.id === 'setting-icons' ? { ...item, value: 'Standard' } : item),
        title: 'Settings',
        state: { cursor: 9 },
        allowCli: true,
        initialNotice: { text: 'Using Standard icons. Restart your terminal if you recently installed Nerd Fonts.', kind: 'ok' },
        input,
        output,
        color,
      }),
    }), { dismissKeys: ['\x1b'] });
  const paletteNoticePreview = () => (cols, rows, _theme, color) => {
    const cmds = paletteCommands.map((item) => item.id === 'setting-mode'
      ? { ...item, onToggle: () => 'Approval mode set to auto' }
      : item);
    return captureInteractive(cols, rows, color, (input, output) => ({
      done: palette.openPalette({
        commands: cmds,
        title: 'Settings',
        state: { cursor: 4 },
        allowCli: true,
        input,
        output,
        color,
      }),
      afterRender: async (inp) => {
        await tick(10);
        inp.write('\r');
        await tick(15);
      },
    }), { dismissKeys: ['\x1b'] });
  };
  const overflowSelection = Array.from({ length: 12 }, (_, i) => `D:\\code\\service-${String(i + 1).padStart(2, '0')}`);
  const reviewConfirmPreview = () => (cols, rows, theme) =>
    require('../lib/prompt').choiceFrame({
      title: 'Review Command',
      items: [
        { label: 'Cancel', detail: ['Return to Settings without running this command.'] },
        {
          label: 'Save Allow Rule',
          detail: [
            'tether commands allow "npm test" --project demo',
            'Saves allow rule "npm test" (Project demo), permitting matching commands without confirmation.',
          ],
        },
      ],
      index: 1,
      rows,
      cols,
      theme,
      confirmation: true,
    });
  const skills = (index, enabled) => (cols, rows, theme) => {
    const found = ['format', 'review', 'test-plan', 'write-docs'].map(name => ({ name, description: 'Example project skill.' }));
    const items = require('../lib/setup').skillItems(found, new Set(enabled));
    return require('../lib/prompt').choiceFrame({ title: 'Skills', items, index, cols, rows, theme, setup: true, multi: true });
  };
  const code = 'D:/code', web = 'D:/web';
  const project = (name, workspace, inactive = true) => ({
    name, path: (workspace || 'C:/Projects') + '/' + name, workspace, inactive, readOnly: inactive,
  });
  const projects = [
    project('germanium', code), project('minecraft-server', code), project('tether', code, false),
    project('germanium-api', web), project('dashboard', web), project('Roblox-Game'), project('personal-website'),
  ];
  const review = [{ name: 'code', path: code, type: 'workspace', scope: 'marked', children: projects.slice(0, 3) }, ...projects.slice(-2)];
  const selected = [projects[5], projects[0], projects[2]].map(p => ({ ...p, workspace: undefined }));
  const selector = (overrides = {}) => (cols, rows, theme) => renderProjects({ cols, rows, theme, projects, ...overrides });
  const empty = (overrides = {}, notice = null) => (cols, rows, theme) => screen.layoutHome({
    model: { ...baseModel, lastActive: '', ...overrides }, events: [], notification: notice, rows, cols, theme,
  });
  const connection = (overrides = {}) => (cols, rows, theme) => screen.renderConnect({
    url: baseModel.url, dedicatedUrl: baseModel.dedicatedUrl, code: baseModel.code,
    tunnel: 'cloudflare', connected: false, canRotate: true, cols, rows, fullscreen: true, ...overrides,
  }, theme);
  let lastSetup;
  const setupFrame = name => async (cols, rows, theme) => {
    if (lastSetup?.cols !== cols || lastSetup.rows !== rows || lastSetup.theme !== theme) {
      const frames = await require('./setup-preview').setupPreviews({ cols, rows, theme });
      lastSetup = { cols, rows, theme, frames };
    }
    if (!lastSetup.frames[name]) throw new Error('Missing setup frame ' + name);
    return lastSetup.frames[name];
  };
  return {
    skills: skills(1, []),
    'skills-all': skills(1, ['format', 'review', 'test-plan', 'write-docs']),
    'skills-exception': skills(3, ['format', 'test-plan', 'write-docs']),
    home: async (cols, rows, theme) => screen.layoutHome({ model: baseModel, events, notification: null, rows, cols, theme }),
    'home-empty': empty(),
    'home-first': (cols, rows, theme) => screen.layoutHome({ model: baseModel, events: events.slice(0, 1), rows, cols, theme }),
    'home-disabled': empty({ activityEnabled: false }),
    'home-paused-empty': empty({ paused: true, phase: 'paused' }),
    'home-starting': empty({ phase: 'starting', connected: false, connections: [] },
      { kind: 'info', title: 'Notification', text: 'Starting Cloudflare tunnel.', count: 1 }),
    'home-minute': (cols, rows, theme) => screen.layoutHome({ model: { ...baseModel, lastActive: '1m Ago' }, events, rows, cols, theme }),
    'home-notification': async (cols, rows, theme) => screen.layoutHome({ model: baseModel, events, notification, rows, cols, theme }),
    'home-working': async (cols, rows, theme) => screen.layoutHome({
      model: { ...baseModel, phase: 'working', currentTool: 'read_file', activeCount: 1 },
      events, notification: null, rows, cols, theme,
    }),
    'home-concurrent': async (cols, rows, theme) => screen.layoutHome({
      model: { ...baseModel, phase: 'working', currentTool: 'edit_file', activeCount: 3 },
      events, notification: null, rows, cols, theme,
    }),
    'home-awaiting': async (cols, rows, theme) => screen.layoutHome({
      model: { ...baseModel, phase: 'awaiting_approval', currentTool: 'run_command', activeCount: 1 },
      events, notification: null, rows, cols, theme,
    }),
    'home-paused': async (cols, rows, theme) => screen.layoutHome({
      model: { ...baseModel, paused: true, phase: 'paused', pausedNote: 'reviewing diff' },
      events, notification: null, rows, cols, theme,
    }),
    'home-disconnected': async (cols, rows, theme) => screen.layoutHome({
      model: { ...baseModel, connected: false, connections: [], phase: 'disconnected', lastActive: '' },
      events: [], notification: null, rows, cols, theme,
    }),
    palette: settings(),
    'palette-setting': settings(4),
    'palette-scroll': settings(12),
    'palette-cmd-open': settings(0, ''),
    'palette-cmd': settings(0, 'add "D:\\code\\germanium" --read-only'),
    'palette-cmd-incomplete': settings(0, 'approvals'),
    'palette-cmd-complete': settings(0, 's', { afterKeys: ['\t'] }),
    'palette-cmd-invalid': settings(0, 'mode bogus'),
    'palette-cmd-info': settings(0, '--version', {
      afterKeys: ['\r'],
      onRunCli: async () => ({ ok: true, lines: [require('../package.json').version], summary: `Tether ${require('../package.json').version}` }),
    }),
    'palette-cmd-config': settings(0, 'use germanium', {
      afterKeys: ['\r'],
      onRunCli: async () => ({ ok: true, lines: ['Active project: germanium. Every other project is read-only for Gemini.'], summary: 'Active project set to germanium', changed: true }),
    }),
    'palette-cmd-review': settings(0, 'commands allow "npm test" --project demo'),
    'palette-cmd-confirm': reviewConfirmPreview(),
    'palette-cmd-cancelled': settings(0, 'revoke', {
      afterKeys: ['\r'],
      onRunCli: async () => ({ cancelled: true }),
    }),
    'palette-cmd-output': commandOutputPreview(),
    'palette-usage-output': usageOutputPreview(),
    'palette-notice': paletteNoticePreview(),
    'palette-cmd-return': settings(4, 'status', { afterKeys: ['\x1b'] }),
    ...fontWorkflowPreviews,
    'font-return': fontReturnPreview(),
    picker: browserPreview(),
    'picker-auto': browserPreview(0, 'auto'),
    'picker-continue': browserPreview(1),
    'picker-selection': browserPreview(2),
    'picker-drives': browserPreview(3),
    'picker-disabled': browserPreview(0, 'standard', false, false),
    'picker-overflow': browserPreview(2, 'standard', false, overflowSelection),
    'picker-unsaved': browserPreview(0, 'standard', false, false, ['\r', '\x1b'], { waitMs: 25, dismissKeys: ['\x1b[B', '\r'] }),
    'picker-drive-switch': browserPreview(3, 'standard', false, true, ['\r']),
    'picker-nerd': browserPreview(0, 'nerd'),
    'picker-ascii': browserPreview(0, 'ascii'),
    'setup-folders': browserPreview(0, 'standard', true, false),
    'setup-continue': browserPreview(1, 'standard', true, true),
    'setup-restored': browserPreview(0, 'standard', true),
    'setup-replaced': browserPreview(0, 'standard', true, true, ['\x1b[B', '\r', '\x1b[B', '\r']),
    ...Object.fromEntries(['setup-tunnel', 'setup-review', 'setup-edit', 'setup-return', 'setup-cancel',
      'setup-resume', 'setup-error', 'setup-discard'].map(name => [name, setupFrame(name)])),
    chooser: selector(),
    projects: selector(),
    'projects-workspace': selector({ workspace: code, cursor: 2 }),
    'projects-standalone': selector({ cursor: 2 }),
    'projects-search': selector({ query: 'germanium' }),
    sharing: selector({ review, action: true }),
    'setup-sharing': selector({ review: selected, setup: true }),
    'setup-revised': selector({ review: [selected[0], selected[2], { ...projects[1], workspace: undefined }], setup: true }),
    help: async (cols, rows, theme) => screen.renderHelp({
      sessionId: 'tether',
      hub: '127.0.0.1:8787  pid 42',
      supervisor: '127.0.0.1:9001',
      configFile: '~/.tether/config.json',
      auditFile: '~/.tether/audit.log',
      cols,
      rows,
      fullscreen: true,
      headerModel: baseModel,
    }, theme),
    connect: connection(),
    'setup-connect': connection({ setup: true }),
    'connect-replaced': connection({ setup: true, url: 'https://replacement.example.test/mcp', dedicatedUrl: '', code: 'KLMNO-PQRST' }),
    'connect-ready': connection({ connected: true, code: '' }),
    approval: async (cols, rows, theme) => screen.renderApproval({
      project: 'tether',
      command: 'npm test',
      cwd: 'D:\\code\\tether',
      exact: 'npm test',
      allowPrefix: 'npm *',
    }, {
      theme,
      cols,
      rows,
      fullscreen: true,
      headerModel: { ...baseModel, phase: 'awaiting_approval', currentTool: 'run_command' },
    }),
    update: async (cols, rows, _theme, color) =>
      captureInteractive(cols, rows, color, (input, output) => {
        const io = createTerminalIO({ input, output, color, fullscreen: () => true });
        return io.choose('Install Tether (' + baseModel.version + ')', [
          { label: 'Install v' + baseModel.version + ' now', status: 'ok', meta: 'runs npm install -g and restarts tether' },
          { label: 'Cancel', status: '', meta: 'stay on current version' },
        ], { initial: 1, cancellable: true, sub: 'current v0.19.1', headerModel: { ...baseModel, version: '0.19.1' } }).finally(() => io.close());
      }),
  };
}

function parseArgs(argv) {
  const opts = {
    screens: ['home'],
    cols: 120,
    rows: 18,
    color: false,
    matrix: false,
    verify: false,
    list: false,
    all: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list') opts.list = true;
    else if (a === '--all') opts.all = true;
    else if (a === '--matrix') opts.matrix = true;
    else if (a === '--verify') opts.verify = true;
    else if (a === '--color') opts.color = true;
    else if (a === '--plain') opts.color = false;
    else if (a === '--screen' && argv[i + 1]) opts.screens = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--size' && argv[i + 1]) {
      const m = /^(\d+)x(\d+)$/i.exec(argv[++i]);
      if (m) { opts.cols = Number(m[1]); opts.rows = Number(m[2]); }
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const fx = buildFixtures();
  const renderers = createRenderers(fx);
  const allNames = Object.keys(renderers);

  if (opts.list) {
    console.log('Available screens:\n  ' + allNames.join('\n  '));
    return;
  }

  const theme = createTheme(opts.color);
  let failures = 0;

  if (opts.matrix) {
    const names = opts.all ? allNames : (opts.screens.length ? opts.screens : allNames);
    for (const [cols, rows] of TARGET_SIZES) {
      const results = [];
      for (const name of names) {
        const fn = renderers[name];
        if (!fn) throw new Error('Unknown screen ' + name);
        const lines = await fn(cols, rows, theme, opts.color);
        const issues = checkGeometry(lines, cols, rows);
        if (issues.length) {
          failures++;
          results.push(`${name}:FAIL(${issues.join('; ')})`);
        } else {
          results.push(`${name}:OK(${lines.length}r)`);
        }
      }
      console.log(`${String(cols).padStart(3)}x${String(rows).padEnd(2)} | ${results.join('  ')}`);
    }
    if (opts.verify && failures > 0) process.exit(1);
    return;
  }

  const names = opts.all ? allNames : opts.screens;
  for (const name of names) {
    const fn = renderers[name];
    if (!fn) {
      console.error(`Unknown screen: ${name} (use --list)`);
      failures++;
      continue;
    }
    const lines = await fn(opts.cols, opts.rows, theme, opts.color);
    const issues = checkGeometry(lines, opts.cols, opts.rows);
    if (issues.length) failures++;
    console.log(`\n=== ${name.toUpperCase()} (${opts.cols}x${opts.rows}) ${issues.length ? 'ISSUES: ' + issues.join('; ') : 'OK'} ===`);
    console.log(lines.map((l) => (opts.color ? l : plain(l))).join('\n'));
  }

  if (opts.verify && failures > 0) process.exit(1);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

module.exports = { buildFixtures, createRenderers, checkGeometry, TARGET_SIZES };
