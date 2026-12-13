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
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const screen = require('../lib/screen');
const frame = require('../lib/frame');
const palette = require('../lib/palette');
const picker = require('../lib/picker');
const t3code = require('../lib/t3code');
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
];

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

function buildFixtures() {
  const host = ['tether', 'example', 'test'].join('.');
  const urlMain = ['https', '://', host, '/mcp'].join('');
  const urlDed = ['https', '://', host, '/s/tether/mcp'].join('');

  const baseModel = {
    version: '0.19.0',
    sessionId: 'tether',
    project: { name: 'tether', path: 'D:\\code\\tether', readOnly: false },
    others: 22,
    modeText: 'auto \u00b7 sandbox on',
    paused: false,
    connected: true,
    phase: 'ready',
    activeCount: 0,
    currentTool: '',
    lastActive: 'just now',
    connections: [{ name: 'Google', since: 1000, used: 2000 }],
    tunnel: 'cloudflare',
    hasSupervisor: true,
    t3codeEnabled: false,
    skillsCount: 2,
    interactive: true,
    url: urlMain,
    dedicatedUrl: urlDed,
    code: 'ABCDE-FGHIJ',
  };

  const events = [
    '22:01:12  \u2713 read_file  lib/frame.js  4ms',
    '22:01:14  \u2713 edit_file  lib/screen.js  11ms',
    '22:01:15  \u2713 read_file \u00d73',
    '22:01:18  \u2713 run_command  node --test  420ms',
  ];

  const notification = { kind: 'ok', title: 'Notification', text: 'Approval mode set to auto', count: 1 };

  const paletteCommands = [
    { id: 'add', kind: 'action', label: 'Add folder', category: 'Projects', shortcut: 'h > a', description: 'Open the file browser to share a project folder.' },
    { id: 'switch', kind: 'action', label: 'Switch project', category: 'Projects', shortcut: 'u', description: 'Choose which shared project is active and writable.' },
    { id: 'connect', kind: 'action', label: 'Connect an app', category: 'Session', shortcut: 'h > c', description: 'Show the server URL, approval code, and sign-in steps.' },
    { id: 'setting-mode', kind: 'setting', label: 'Approval mode', category: 'Settings', value: 'auto', defaultValue: 'ask', scope: 'global', description: 'Ask confirms commits, pushes, merges, tasks, and commands; auto approves inside the sandbox.', actionHint: 'Enter or Left/Right to switch ask / auto' },
    { id: 'setting-sandbox', kind: 'setting', label: 'Windows sandbox', category: 'Settings', value: 'on', defaultValue: 'auto (on)', scope: 'global', description: 'Run commands inside the Windows capability-SID sandbox.', actionHint: 'Enter to toggle on / off' },
    { id: 'setting-t3code', kind: 'setting', label: 'T3 Code compatibility', category: 'Integrations', value: 'off', defaultValue: 'off', scope: 'global', description: 'Enable optional local T3 Code integration and setup panel.', actionHint: 'Enter to toggle on / off' },
    { id: 'setting-activity', kind: 'setting', label: 'Activity feed', category: 'Settings', value: 'on', defaultValue: 'on', scope: 'global', description: 'Stream real-time tool calls and summaries in the Activity panel.', actionHint: 'Enter to toggle on / off' },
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
  const sgrAt = color ? Array.from({ length: rows }, () => new Map()) : null;
  let activeSgr = '';
  const tokenRe = /\x1b\[[0-9;]*m|\x1b\[(?:\?[0-9;]*[a-zA-Z]|[0-9;]*[ -/]*[@-~])|\r|\n|\x08/g;
  let markFrame;
  const frameReady = new Promise((resolve) => { markFrame = resolve; });

  const onOutputData = (d) => {
    markFrame();
    const chunk = d.toString();
    if (!color) {
      vs.write(chunk);
      return;
    }
    let last = 0;
    let match;
    const pushPlain = (txt) => {
      if (!txt) return;
      const startCol = vs.c;
      for (let k = 0; k < txt.length; k++) {
        if (activeSgr && sgrAt[vs.r]) sgrAt[vs.r].set(startCol + k, activeSgr);
      }
      vs.write(txt);
    };
    while ((match = tokenRe.exec(chunk)) !== null) {
      pushPlain(chunk.slice(last, match.index));
      const tok = match[0];
      if (/^\x1b\[[0-9;]*m$/.test(tok)) {
        activeSgr = (tok === '\x1b[0m' || tok === '\x1b[m') ? '' : tok;
      } else if (tok === '\r' || tok === '\n' || tok === '\b' || tok.startsWith('\x1b[')) {
        vs.write(tok);
      }
      last = match.index + tok.length;
    }
    pushPlain(chunk.slice(last));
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
    const plainLines = vs.visible();
    const rendered = !color
      ? plainLines.map((l) => l.replace(/\s+$/, ''))
      : plainLines.map((rowText, rIdx) => {
        const colMap = sgrAt[rIdx] || new Map();
        let outRow = '';
        let curStyle = '';
        for (let c = 0; c < rowText.length; c++) {
          const st = colMap.get(c) || '';
          if (st !== curStyle) {
            if (curStyle) outRow += '\x1b[0m';
            if (st) outRow += st;
            curStyle = st;
          }
          outRow += rowText[c];
        }
        if (curStyle) outRow += '\x1b[0m';
        return outRow.replace(/\s+$/, '');
      });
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

function createRenderers(fx) {
  const { baseModel, events, notification, paletteCommands } = fx;
  return {
    home: async (cols, rows, theme) => screen.layoutHome({ model: baseModel, events, notification: null, rows, cols, theme }),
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
    palette: async (cols, rows, _theme, color) =>
      captureInteractive(cols, rows, color, (input, output) =>
        palette.openPalette({ commands: paletteCommands, headerModel: baseModel, title: 'Commands & Settings', input, output, color })),
    'palette-setting': async (cols, rows, _theme, color) =>
      captureInteractive(cols, rows, color, (input, output) =>
        palette.openPalette({ commands: paletteCommands.slice(3), headerModel: baseModel, title: 'Commands & Settings', input, output, color })),
    'palette-filtered': async (cols, rows, _theme, color) =>
      captureInteractive(cols, rows, color, (input, output) => ({
        done: palette.openPalette({ commands: paletteCommands, headerModel: baseModel, title: 'Commands & Settings', input, output, color }),
        afterRender: async (inp) => {
          inp.write('sand');
          await new Promise((r) => setImmediate(r));
        },
      }), { dismissKeys: ['\x1b', '\x1b'] }),
    picker: async (cols, rows, _theme, color) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-prev-'));
      try {
        for (const d of ['alpha', 'beta', 'gamma']) fs.mkdirSync(path.join(root, d));
        fs.writeFileSync(path.join(root, 'README.md'), '# hello\n');
        fs.writeFileSync(path.join(root, 'config.toml'), 'mode = "ask"\n');
        return await captureInteractive(cols, rows, color, (input, output) =>
          picker.chooseFolder({ startDir: root, headerModel: baseModel, sharedPaths: [path.join(root, 'beta')], input, output, color, platform: 'win32' }), { dismissKeys: ['q'] });
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    chooser: async (cols, rows, _theme, color) =>
      captureInteractive(cols, rows, color, (input, output) => {
        const io = createTerminalIO({ input, output, color, fullscreen: () => true });
        return io.choose('Switch project', [
          { label: 'tether', status: 'dot', meta: 'active \u00b7 D:\\code\\tether' },
          { label: 'germanium', status: '', meta: 'D:\\code\\minecraft-server-core' },
          { label: 'limbus-sim', status: '', meta: 'D:\\code\\limbus-sim' },
        ], { cancellable: true, sub: '3 projects', headerModel: baseModel }).finally(() => io.close());
      }),
    help: async (cols, rows, theme) => screen.renderHelp({
      sessionId: 'tether',
      hub: '127.0.0.1:8787  pid 42',
      supervisor: '127.0.0.1:9001',
      configFile: '~/.tether/config.json',
      auditFile: '~/.tether/audit.log',
      t3codeEnabled: true,
      cols,
      rows,
      fullscreen: true,
      headerModel: baseModel,
    }, theme),
    connect: async (cols, rows, theme) => screen.renderConnect({
      url: baseModel.url,
      dedicatedUrl: baseModel.dedicatedUrl,
      code: baseModel.code,
      tunnel: 'cloudflare',
      connected: false,
      canRotate: true,
      cols,
      rows,
      fullscreen: true,
      headerModel: baseModel,
    }, theme),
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
    t3code: async (cols, rows, theme) => t3code.renderT3CodeSetup({
      enabled: true,
      sessionId: 'tether',
      diag: { t3code: true, codex: true, claude: false, opencode: true },
      cols,
      rows,
      fullscreen: true,
      headerModel: { ...baseModel, t3codeEnabled: true },
    }, theme),
    update: async (cols, rows, _theme, color) =>
      captureInteractive(cols, rows, color, (input, output) => {
        const io = createTerminalIO({ input, output, color, fullscreen: () => true });
        return io.choose('Install Tether (0.19.0)', [
          { label: 'Install v0.19.0 now', status: 'ok', meta: 'runs npm install -g and restarts tether' },
          { label: 'Cancel', status: '', meta: 'stay on current version' },
        ], { initial: 1, cancellable: true, sub: 'current v0.18.0', headerModel: baseModel }).finally(() => io.close());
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
        if (!fn) continue;
        const lines = await fn(cols, rows, theme, false);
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
