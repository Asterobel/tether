#!/usr/bin/env node
'use strict';
// Zero-startup fast path for --version / -v: prints installed version and exits 0 with zero side effects
// (no state migration, no Hub, no tunnel, no sandbox, no onboarding, no update check, no config writes).
{
  const early = process.argv.slice(2);
  if (early.length === 1 && (early[0] === '--version' || early[0] === '-v')) {
    console.log(require('./package.json').version);
    process.exit(0);
  }
}
// Must run before anything loads lib/config.js (which fixes the settings folder at load time).
const movedSettings = require('./lib/migrate').migrateStateDir();
// tether: share the project folders you choose with Gemini (web) as a custom MCP app, through an outbound-only
// tunnel. Run `tether help`.
const fs = require('fs');
const { rmSync } = require('./lib/winfs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');
const {
  loadSettings, resolveProjects, setActive, readConfigFile, editConfig, changeCommandRule, folderProblem, slug,
  recordProjectUsage, STATE_DIR, DEFAULT_CONFIG_FILE,
} = require('./lib/config');
const { createServer, VERSION, defaultAppName } = require('./lib/server');
const { createRegistry, createWorkspace } = require('./lib/workspace');
const skillsLib = require('./lib/skills');
const { createMcp } = require('./lib/mcp');
const { newApprovalCode } = require('./lib/oauth');
const { startTunnel } = require('./lib/tunnel');
const { runSetup, chooseSkills } = require('./lib/setup');
const { createTerminalIO } = require('./lib/prompt');
const { createFullscreen } = require('./lib/fullscreen');
const { checkForUpdate, safeInstallRelease, installCommand, validateInstallDir } = require('./lib/update');
const { defaultSandbox } = require('./lib/sandbox');
const { createActivity, attachTerminal } = require('./lib/activity');
const banner = require('./lib/banner');
const supervisorLib = require('./lib/supervisor');
const { stripControl } = require('./lib/termsafe');
const hubLib = require('./lib/hub');
const { createTheme, GLYPHS, fit, keybar } = require('./lib/ui');
const listview = require('./lib/listview');
const screen = require('./lib/screen');
const modal = require('./lib/modal');
const { chooseFolder } = require('./lib/picker');
const { openPalette } = require('./lib/palette');
const { createSessionState, createAdmissionGate } = require('./lib/session-state');
const { createNotificationCenter } = require('./lib/notify');
const { createUsageTracker } = require('./lib/usage');

const c = createTheme(); // NO_COLOR / non-TTY aware
const fail = (msg) => { console.error(c.red(`Error: ${msg}`)); process.exit(2); };
const specPath = (p) => (typeof p === 'string' ? p : p && p.path) || '';

/** Folder picker for external `tether add` / `add-workspace` without a path. Returns the chosen path or null (cancelled). */
async function pickFolder(file, title) {
  const cfg = readConfigFile(file);
  const sharedPaths = [...Object.values(cfg.projects || {}).map(specPath), ...(cfg.workspaces || []).map(specPath)];
  const io = createTerminalIO();
  try { return await chooseFolder({ title, sharedPaths, validate: folderProblem, io }); } finally { io.close(); }
}

/** External CLI adapter: runs the shared `lib/cli.js` command engine and maps structured output/exit codes to stdout/stderr. */
async function runExternalCli(cmd, args, file) {
  const cli = require('./lib/cli');
  const res = await cli.executeCommand(cmd, args, {
    configFile: file,
    theme: c,
    mode: 'external',
    isTTY: !!process.stdin.isTTY,
    write: (line) => console.log(line),
    writeErr: (line) => console.error(c.red(line)),
    pickFolder,
    runSetup: async ({ configFile }) => {
      if (process.stdin.isTTY) {
        const display = createFullscreen();
        display.enter();
        const tio = createTerminalIO({ fullscreen: display.active });
        try { await runSetup({ configFile, io: tio }); } finally { tio.close(); display.leave(); }
        return;
      }
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
      const io = { ask: (q) => ask(rl, q), say: (t) => console.log(t) };
      try { await runSetup({ configFile, io }); } finally { rl.close(); }
    },
    chooseSkills: async ({ configFile }) => {
      if (process.stdin.isTTY) {
        const tio = createTerminalIO();
        try { await chooseSkills({ configFile, io: tio }); } finally { tio.close(); }
        return;
      }
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
      const io = { ask: (q) => ask(rl, q), say: (t) => console.log(t) };
      try { await chooseSkills({ configFile, io }); } finally { rl.close(); }
    },
  });
  if (!res.ok) {
    if (res.error) fail(res.error);
    process.exitCode = res.exitCode || 1;
  }
}

// Answers are buffered, so lines typed or pasted before a question is shown are not lost.
const pending = new WeakMap(); // rl -> { lines, waiters }
function ask(rl, question) {
  let q = pending.get(rl);
  if (!q) {
    q = { lines: [], waiters: [], active: true, closed: false };
    pending.set(rl, q);
    rl.on('line', (l) => { if (!q.active) return; if (q.waiters.length) q.waiters.shift().resolve(l); else if (q.lines.length < 100) q.lines.push(l); });
    rl.on('close', () => { q.closed = true; while (q.waiters.length) q.waiters.shift().reject(new Error('Input ended before setup finished.')); });
  }
  process.stdout.write(question);
  if (q.lines.length) {
    const l = q.lines.shift();
    if (!process.stdin.isTTY) process.stdout.write(`${l}\n`); // show piped answers; typed ones are already on screen
    return Promise.resolve(l);
  }
  if (q.closed) return Promise.reject(new Error('Input ended before setup finished.'));
  return new Promise((resolve, reject) => q.waiters.push({ resolve, reject }));
}

/**
 * Hidden detached router daemon (`tether --hub-daemon`): owns port 8787, OAuth, `/mcp` + `/s/<id>/mcp` routing,
 * `hub.json`, and the tunnel. Has no workspace of its own; every terminal attaches as an equal worker over loopback.
 * Auto-exits after a short grace period once the last worker closes (or all worker PIDs die).
 */
async function runHubDaemon(settings) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const errFile = path.join(STATE_DIR, 'hub-daemon.err');
  const writeErr = (msg) => { try { fs.writeFileSync(errFile, String(msg) + '\n', { mode: 0o600 }); } catch {} };
  try { rmSync(errFile, { force: true }); } catch {}
  // The daemon has no console (stdio ignored): a crash must leave its reason where the terminal can read it.
  process.on('uncaughtException', (e) => { writeErr(`Hub daemon crashed: ${e && e.stack ? e.stack : e}`); process.exit(2); });
  process.on('unhandledRejection', (e) => { writeErr(`Hub daemon crashed: ${e && e.stack ? e.stack : e}`); process.exit(2); });

  if (defaultSandbox().active(settings)) {
    try {
      await defaultSandbox().protectSelf();
      supervisorLib.setPrivateJsonProtector(defaultSandbox().descriptorProtector());
    } catch {}
  }

  const auditFile = path.join(STATE_DIR, 'audit.log');
  const audit = (entry) => fs.appendFile(auditFile, JSON.stringify({ t: new Date().toISOString(), daemon: true, ...entry }) + '\n', () => {});
  const log = (kind, what, detail) => audit({ kind, what, detail });
  const usageFile = path.join(STATE_DIR, 'usage.json');
  const hubFile = path.join(STATE_DIR, 'hub.json');

  let hub = null;
  const registry = createRegistry(settings);
  let approvalCode = newApprovalCode();
  let publicUrl = settings.tunnel === 'none' ? `http://127.0.0.1:${settings.port}` : settings.publicUrl;
  let tunnelReady = false;
  let tunnel = null;
  let stopping = false;
  let server = null;
  let oauth = null;

  const envGrace = process.env.TETHER_HUB_GRACE_MS !== undefined ? Number(process.env.TETHER_HUB_GRACE_MS) : NaN;
  const graceMs = Number.isFinite(envGrace) && envGrace >= 0 ? envGrace : (settings.tunnel === 'none' ? 250 : 10_000);
  const sweepMs = settings.tunnel === 'none' ? 250 : 2000;

  async function shutdown(code = 0) {
    if (stopping) return;
    stopping = true;
    audit({ kind: 'hub', what: 'daemon stopping', detail: `code=${code}` });
    if (oauth) { try { oauth.flush(); } catch {} }
    if (tunnel) { try { tunnel.stop(); } catch {} }
    registry.stop();
    await hub.close();
    if (server) { try { server.close(); } catch {} }
    setTimeout(() => process.exit(code), 250).unref();
  }

  hub = hubLib.createHub({
    hubFile,
    mainPort: settings.port,
    daemon: true,
    stateDir: STATE_DIR,
    graceMs,
    startupGraceMs: 20_000,
    sweepMs,
    onEmpty: () => shutdown(0),
    getPublicUrl: () => publicUrl || `http://127.0.0.1:${settings.port}`,
    getReady: () => tunnelReady,
    getApprovalCode: () => approvalCode,
    getConnections: () => (oauth ? oauth.connections() : []),
    onRotateCode: () => { approvalCode = newApprovalCode(); audit({ kind: 'auth', what: 'code refreshed' }); return approvalCode; },
  });

  const created = createServer({
    config: settings,
    registry,
    log,
    approve: async () => false,
    supervisor: null,
    hub,
    onUsage: (proj) => recordProjectUsage(proj, usageFile),
    stateFile: path.join(STATE_DIR, 'oauth.json'),
    requestLog: path.join(STATE_DIR, 'requests.log'),
    approvalCode: () => approvalCode,
    getBase: () => publicUrl || `http://127.0.0.1:${settings.port}`,
    allowLoopbackRedirects: settings.tunnel === 'none',
    onApproved: (name) => {
      approvalCode = newApprovalCode();
      hub.emitEvent({ type: 'approved', clientName: name || 'App', nextCode: approvalCode });
    },
    onSignedOut: (name) => hub.emitEvent({ type: 'signed-out', clientName: name || 'App', connections: oauth.connections() }),
    onActive: (name, sid) => hub.emitEvent({ type: 'active', clientName: name || 'App', sessionId: sid || null }),
  });
  server = created.server;
  oauth = created.oauth;

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(settings.port, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
    });
  } catch (e) {
    writeErr(e.code === 'EADDRINUSE' ? `Port ${settings.port} is busy. Is tether already running? (or use --port)` : `Cannot listen on 127.0.0.1:${settings.port}: ${e.message}`);
    process.exit(2);
  }

  await hub.listen(0);
  registry.watch();
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));

  function ready(url) {
    publicUrl = url;
    tunnelReady = true;
    oauth.useIssuer(publicUrl);
    hub.writeDescriptor();
    hub.emitEvent({ type: 'ready', publicUrl, approvalCode, connections: oauth.connections() });
  }

  if (settings.tunnel === 'none') {
    ready(publicUrl);
    return;
  }
  try {
    tunnel = await startTunnel(settings, {
      onReady: ready,
      onInfo: (text) => hub.emitEvent({ type: 'tunnel-info', text }),
      onExit: (message) => { hub.emitEvent({ type: 'tunnel-exit', message }); shutdown(1); },
      audit,
    });
  } catch (e) {
    writeErr(e.message);
    hub.emitEvent({ type: 'tunnel-exit', message: e.message });
    await shutdown(1);
  }
}

async function start(argv) {
  let settings;
  try { settings = loadSettings(argv); } catch (e) { fail(e.message); }
  if (settings.help) { console.log(require('./lib/cli').HELP); return; }
  if (settings.hubDaemon) { await runHubDaemon(settings); return; }

  // Remove npm's tether.ps1 here too, for installs whose postinstall didn't run (Windows global installs only; quiet
  // no-op otherwise). PowerShell then uses tether.cmd from the next launch on.
  if (process.platform === 'win32') require('./lib/remove-ps1-shim').cleanupAtStartup();

  // Offer a newer release before starting. Interactive terminals only; quiet when offline or unreachable.
  if (process.stdin.isTTY && settings.updateCheck !== false) {
    const update = await checkForUpdate({ version: VERSION, root: __dirname });
    if (update) {
      const io = createTerminalIO();
      const answer = (await io.ask(`Tether (${update.latest}) is available (you have ${update.current}). Update now? [Y/n] `)).trim().toLowerCase();
      io.close();
      if (answer !== 'n' && answer !== 'no') {
        const res = await safeInstallRelease(update, { currentRoot: __dirname, currentVersion: VERSION });
        if (res.ok && validateInstallDir(__dirname, update.latest).ok) {
          console.log(c.green(`Updated to ${update.latest}. Starting it${GLYPHS.ellipsis}\n`));
          const r = require('child_process').spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit' });
          process.exit(r.status === null ? 1 : r.status);
        }
        if (res.restored) {
          console.log(c.yellow(`Update to ${update.latest} did not finish (${res.reason}). Restored ${VERSION}; starting the current version.`));
        } else if (res.installedIntact && validateInstallDir(__dirname, VERSION).ok) {
          console.log(c.yellow(`Update to ${update.latest} did not finish (${res.reason}). Starting the current version.`));
        } else {
          console.error(c.red(`Update to ${update.latest} failed and the local installation is incomplete (${res.reason}).`));
          if (res.backupDir) console.error(c.dim(`Backup preserved at: ${res.backupDir}`));
          console.error(c.dim(`Recover by running: ${res.recoveryCommand || installCommand(update.latest)}`));
          process.exit(1);
        }
      }
    }
  }

  fs.mkdirSync(STATE_DIR, { recursive: true });

  // Sandboxed commands run as this user and can read other processes' memory unless the process object says no.
  // Every tether process (hub or worker) protects itself before it holds any token. Commands stay refused if this fails.
  if (defaultSandbox().active(settings)) {
    try {
      await defaultSandbox().protectSelf();
      // Descriptor files (supervisor*.json, hub.json) are born protected, even while a sandboxed command is running.
      supervisorLib.setPrivateJsonProtector(defaultSandbox().descriptorProtector());
    } catch (e) {
      // The sandbox cannot work in this session, so run_command is refused (ensure() fails the same way) and no sandboxed
      // child can exist; descriptors fall back to owner-only files and tether itself keeps starting.
      console.log(c.yellow(`  ! ${e.message}\n    run_command is refused until this works (or set "sandbox": "off").`));
    }
  }

  const fsx = createFullscreen({ onError: (t) => console.log(c.red(t)) });
  // Keep one alternate screen across setup, Connect and Home.
  if (!settings.only && !resolveProjects(readConfigFile(settings.configFile), settings).projects.length) {
    if (!process.stdin.isTTY) fail('Nothing is shared yet. Run: tether setup');
    fsx.enter();
    const io = createTerminalIO({ fullscreen: fsx.active });
    try {
      if (!await runSetup({ configFile: settings.configFile, io })) { fsx.leave(); return; }
    } catch (e) { fsx.leave(); fail(e.message); } finally { io.close(); }
    const startedAt = settings.startedAt;
    try { settings = loadSettings(argv); } catch (e) { fail(e.message); }
    // On this launch honor the reviewed choice even when setup was started in
    // another shared folder. Later launches retain ordinary cwd precedence.
    settings.startedAt = startedAt;
    if (!resolveProjects(readConfigFile(settings.configFile), settings).projects.length) fail('Nothing is shared yet. Run: tether setup');
    if (!fsx.active()) console.log('');
  }
  // Created after setup: the wizard reads keys in raw mode and must have the terminal to itself.
  // On a terminal every hotkey is one keystroke (raw mode); piped stdin keeps the old line-based behaviour.
  // The running session owns the terminal's alternate screen (lib/fullscreen.js); it stays inline when piped or plain.
  const io = process.stdin.isTTY ? createTerminalIO({ onExit: () => process.emit('SIGINT'), fullscreen: () => fsx.active() }) : null;
  const rl = io ? null : readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  // Leaving the alternate screen is the last thing before the process ends: the shell gets its own screen back untouched.
  const closeInput = () => { if (io) io.close(); else rl.close(); fsx.leave(); home.live = false; };

  const auditFile = path.join(STATE_DIR, 'audit.log');
  const audit = (entry) => fs.appendFile(auditFile, JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n', () => {});
  // While an overlay or the folder picker owns the bottom of the screen, other output waits so erasing stays exact.
  let holding = false;
  let homeRefreshPending = false;
  const held = [];
  // The home block (header plus the event lines printed under it) is the live region: a screen that opens replaces it
  // (erased), and it is drawn again on return. Only tracked on a terminal; line mode never erases.
  const cols = () => process.stdout.columns || 80;
  const termRows = () => process.stdout.rows || 24;
  const rowsOfLine = (l) => Math.max(1, Math.ceil(screen.plainLength(l) / cols()));
  const sumRows = (ls) => ls.reduce((n, l) => n + rowsOfLine(l), 0);
  const home = { dupKey: '', dupN: 0, live: false, header: [], events: [], trimmed: false, parts: { top: [], footer: [] }, open: null };
  const homeRows = () => (home.trimmed ? 0 : sumRows(home.header)) + sumRows(home.events);
  const trimHome = () => {
    while (homeRows() > termRows() - 1 && home.events.length) { home.events.shift(); home.trimmed = true; } // scrolled out of reach
    if (homeRows() > termRows() - 1) home.trimmed = true;
  };
  // Full screen: events are kept in a list and the whole frame is repainted (changed rows only) through fsx.
  const admissionGate = createAdmissionGate();
  let sessionState = null;
  let notifier = null;
  let availableUpdate = null;
  const paintHome = () => {
    if (!fsx.active() || !home.live) return;
    if (listview.tooSmall(process.stdout)) { fsx.paint(listview.tooSmallFrame(termRows(), cols())); return; }
    const events = home.open ? [...home.events, home.open] : home.events;
    if (home.ready) {
      fsx.paint(screen.layoutHome({
        model: currentModel(),
        events,
        notification: notifier ? notifier.get() : null,
        rows: termRows(),
        cols: cols(),
        theme: c,
      }));
      return;
    }
    fsx.paint(screen.layoutHome({ ...home.parts, events, notification: notifier ? notifier.get() : null, rows: termRows(), cols: cols(), theme: c }));
  };
  // Identical consecutive event lines (ignoring the clock) become one line with a count.
  const evKey = (l) => String(l).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/^\s*\d\d:\d\d:\d\d\s+/, '');
  const pushEvent = (l) => {
    if (!l.trim()) return;
    if (!/^\d\d:\d\d:\d\d  /.test(require('./lib/ui').plain(l))) {
      if (notifier) notifier.show(stripControl(l), { kind: 'info' });
      return;
    }
    const k = evKey(l);
    if (k.trim() && home.events.length && k === home.dupKey) { home.dupN++; home.events[home.events.length - 1] = `${l}${c.dim(` ${GLYPHS.times}${home.dupN}`)}`; return; }
    home.dupKey = k; home.dupN = 1; home.events.push(l);
  };
  // Full-screen screens start on row 1 and end on their last content row; inline ones keep their spacing.
  const flow = (lines) => (fsx.active() ? screen.trimBlankEdges(lines) : ['', ...lines]);
  const trackFull = (t) => {
    let text = String(t);
    if (text.startsWith('\r\x1b[2K')) { text = text.slice(5); home.open = null; }
    if (text === '') { /* an open line was cleared */ }
    else if (text.endsWith('\n')) { home.open = null; for (const l of text.slice(0, -1).split('\n')) pushEvent(l); }
    else home.open = text;
    if (home.events.length > 1000) home.events.splice(0, home.events.length - 1000);
    paintHome();
  };
  const track = (t) => {
    if (fsx.active() && home.live) { trackFull(t); return; }
    if (!io || !home.live) return;
    const text = String(t).replace(/^\r\x1b\[2K/, '');
    if (!text.endsWith('\n')) return;
    for (const l of text.slice(0, -1).split('\n')) home.events.push(l);
    trimHome();
  };
  const write = (t) => { track(t); if (!(fsx.active() && home.live)) process.stdout.write(t); };
  const eraseHome = () => {
    if (fsx.active()) { if (home.live) activity.flush(); home.live = false; fsx.clear(); return; }
    if (!io || !home.live) return;
    activity.flush();
    const n = Math.min(homeRows(), termRows() - 1);
    if (n > 0) process.stdout.write(`\x1b[${n}A\x1b[0J`);
    home.live = false;
  };
  const restoreHome = () => {
    if (fsx.active()) { home.live = true; fsx.clear(); paintHome(); return; }
    if (!io || !home.header.length) return;
    home.live = false;
    process.stdout.write(`${[...home.header, ...home.events].join('\n')}\n`);
    home.trimmed = false;
    home.live = true;
    trimHome();
  };
  const out = (t) => { if (holding) held.push(t); else write(t); };
  const flushHeld = () => { while (held.length) write(held.shift()); };
  const release = () => {
    holding = false;
    flushHeld();
    if (homeRefreshPending) refreshHome();
  };
  // One event stream for the screen (and, later, a supervisor feed). audit.log still gets every raw event first.
  let accessOf = () => undefined; // set once the server (and its tool registry) exists
  const activity = createActivity({ classify: (name) => accessOf(name) });
  const logEvent = (kind, what, detail) => activity.publish({ kind: 'log', logKind: kind, name: what, detail: detail || '' });
  const log = (kind, what, detail) => { audit({ kind, what, detail }); logEvent(kind, what, detail); };
  // Every field in an event can carry text Gemini chose (file names, search terms, error text): strip control characters
  // and escape sequences before it reaches the terminal. The colours are added after, by tether itself.
  // On a terminal an event is one row: cut to the width (ANSI-safe, ellipsis). Full screen repaints re-cut on resize.
  const lineFor = (e) => { const l = screen.formatEvent(e, { theme: c, strip: stripControl }); return io && !fsx.active() ? fit(l, cols()) : l; };
  attachTerminal(activity, { write: out, isTTY: !!process.stdout.isTTY, format: lineFor, filter: (e) => {
    // Pause state lives in the header; audit and supervisor subscribers still receive every event.
    if (e.kind === 'log' && e.logKind === 'super' && /^(pause|resume) /.test(e.name) && (io || /^(pause owner pause|resume owner resume)(:|$)/.test(e.name))) return false;
    const liveActivity = readConfigFile(settings.configFile).activity;
    const showActivity = liveActivity !== undefined ? liveActivity !== false : settings.activity !== false;
    return showActivity || e.kind === 'log' || e.kind === 'error';
  } });
  // Any other console output closes the open summary line first, so nothing is printed on top of it.
  const rawLog = console.log.bind(console);
  console.log = (...a) => { activity.flush(); if (holding) held.push(`${a.join(' ')}\n`); else { track(`${a.join(' ')}\n`); if (!(fsx.active() && home.live)) rawLog(...a); } };
  const say = (lines) => { for (const l of lines) console.log(l); };
  const note = (glyph, text) => { const l = screen.statusLine(glyph, text); console.log(io && !fsx.active() ? fit(l, cols()) : l); };
  if (io && (fsx.active() || fsx.enter())) {
    home.live = true; // the home frame owns the screen from the first line
    // After a resize (screen already cleared): the approval prompt prints again, or home lays out at the new size.
    fsx.setRedraw(() => {
      if (asking && !home.live) { if (asking.shown) process.stdout.write(`${asking.shown.join('\n')}\n`); return; }
      if (home.ready) home.parts = headerParts();
      paintHome();
    });
    home.parts = { top: [], footer: [keybar([['ctrl+c', 'quit']], { theme: c })] }; // until the header is ready
    paintHome();
  }

  // Terminal approvals: one question at a time, auto-decline after 2 minutes.
  const queue = [];
  let asking = null;
  let stack = []; // open screens (lib/modal.js): approvals wait for an empty stack so they are never hidden
  const clean = (t) => String(t).replace(/[\u0000-\u001f\u007f-\u009f]/g, '?'); // visible marker, C0 and C1
  const askNext = () => {
    if (asking || stack.length || !queue.length) return;
    asking = queue.shift();
    if (sessionState) sessionState.setAwaitingApproval({ tool: asking.cmd ? 'run_command' : 'approve', command: asking.cmd ? asking.cmd.command : '' });
    const prompt = asking.cmd
      ? screen.renderApproval(asking.cmd, { theme: c, clean, cols: cols(), rows: termRows(), fullscreen: fsx.active(), headerModel: fsx.active() ? currentModel() : null })
      : screen.renderApprovalText(String(asking.text).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '?'), { theme: c, clean: String, cols: cols(), rows: termRows(), fullscreen: fsx.active(), headerModel: fsx.active() ? currentModel() : null });
    const shown = fsx.active() ? prompt : flow(prompt);
    if (!fsx.active()) shown.push('');
    // On a terminal the prompt replaces the home block and is erased once answered (a one-line result replaces it);
    // other output waits meanwhile. Never truncated: a prompt with a line that would wrap stays in the scrollback.
    const fits = !!io && (fsx.active() || (shown.every((l) => screen.plainLength(l) < cols()) && shown.length < termRows()));
    if (fits) eraseHome();
    if (fsx.active()) fsx.paint(shown);
    else say(shown);
    asking.shown = shown;
    stack = modal.open(stack, 'approval');
    asking.erase = fits ? shown.length : 0;
    if (io) holding = true;
    asking.timer = setTimeout(() => { note(c.error(GLYPHS.err), c.dim('no answer, denied')); done(asking.cmd ? 'deny' : false); }, 120_000);
  };
  const done = (result) => {
    const a = asking; asking = null; clearTimeout(a.timer);
    if (sessionState) sessionState.setAwaitingApproval(null);
    stack = modal.close(stack, 'approval');
    if (a.erase) { if (!fsx.active()) process.stdout.write(`\x1b[${a.erase}A\x1b[0J`); restoreHome(); }
    holding = false;
    audit({ kind: 'approval', what: a.cmd ? `${a.text} [cwd ${a.cmd.cwd}]` : a.text, detail: a.cmd ? result : result ? 'allowed' : 'declined' });
    const ok = a.cmd ? result !== 'deny' : !!result;
    const what = a.cmd ? `  ${clean(a.cmd.command)}` : '';
    note(ok ? c.success(GLYPHS.ok) : c.error(GLYPHS.err), `${ok ? (a.cmd && result !== 'once' ? 'allowed' : 'run once') : 'denied'}${what}`);
    flushHeld();
    if (homeRefreshPending) refreshHome();
    a.resolve(result); askNext();
  };
  let supervisor = null;
  const idleWait = (name) => name === 'supervisor_inbox' && !!supervisor && supervisor.takeIdleWait(); // an empty wait folds into one activity line
  let started = false;
  let onActiveChanged = () => {};
  let linked = false; // an app approved or connected during this run
  let pendingConnect;
  let tunnelStarting = false;
  let conn = () => ({ url: '', dedicatedUrl: '', code: '', known: [], first: true }); // set per run mode
  let canRotate = () => true; // a hub from an older tether has no new-code route: the key is hidden there
  let rotateCode = async () => {}; // set per run mode: standalone rotates here, a worker asks the hub
  let hubText = '';
  let extraRows = [];

  const usageFile = path.join(STATE_DIR, 'usage.json');
  const metricsFile = path.join(STATE_DIR, 'metrics.json');
  let usageTracker = null;
  const interactive = !!io;
  const currentModel = () => {
    const cur = registry.current();
    const active = cur.projects.find((p) => !p.inactive);
    const live = readConfigFile(settings.configFile);
    const sb = defaultSandbox();
    const liveSandbox = { ...settings, sandbox: live.sandbox !== undefined ? live.sandbox : settings.sandbox };
    const cn = conn();
    const ps = supervisorEnabled ? supervisor.pauseState() : { paused: false };
    const snap = sessionState ? sessionState.snapshot() : null;
    const warnings = cur.errors.map((e) => `skipped ${e}`);
    if (!active && cur.projects.length) warnings.push('no active project: tether use <name>');
    const knownConns = snap && snap.connections.length ? snap.connections : (cn.known || []);
    const connected = (snap && snap.connected) || linked || !banner.needsFullSteps(knownConns);
    const lastActive = (snap && snap.lastActive) || (knownConns.length ? require('./lib/format').formatRelativeAge(banner.newest(knownConns)) : '');
    const enabledSkills = Array.isArray(live.skills) ? live.skills.length : (Array.isArray(settings.skills) ? settings.skills.length : 0);
    return {
      version: VERSION, sessionId,
      project: active ? { name: active.name, path: active.path, readOnly: active.readOnly } : null,
      others: cur.projects.length - (active ? 1 : 0),
      modeText: screen.modeValue(active, { mode: live.mode || 'ask', sandboxActive: sb.active(liveSandbox), sandboxSupported: sb.supported() }),
      paused: !!ps.paused, pausedNote: ps.ownerReason || ps.supervisorReason || '',
      phase: tunnelStarting ? 'starting' : snap ? snap.phase : (ps.paused ? 'paused' : (connected ? 'ready' : 'disconnected')),
      activeCount: snap ? snap.activeCount : 0,
      currentTool: snap ? snap.currentTool : '',
      connected: !tunnelStarting && connected,
      connections: knownConns,
      tunnel: settings.tunnel,
      skillsCount: enabledSkills,
      skillsOn: (live.skillsOn !== undefined ? live.skillsOn : settings.skillsOn) !== false,
      updateAvailable: availableUpdate ? availableUpdate.latest : '',
      url: cn.url, code: cn.code, lastActive, activityEnabled: live.activity !== false,
      extra: extraRows, warnings, hasSupervisor: supervisorEnabled, interactive, cols: cols(),
    };
  };
  sessionState = createSessionState({
    onChange: () => { if (started) refreshHome(); },
  });
  notifier = createNotificationCenter({
    onChange: () => { if (started && fsx.active() && home.live) paintHome(); },
  });
  const notify = (text, opts = {}) => { if (notifier) notifier.show(text, opts); };
  const notifyApp = (text, opts = {}) => { if (notifier) notifier.show(text, { ...opts, scope: 'app' }); };
  const headerLines = () => {
    let lines = screen.renderHeader(currentModel(), c);
    if (io) {
      if (lines.length > termRows() - 3) lines = lines.filter((l) => l !== ''); // small terminal: drop the spacing
      lines = lines.map((l) => fit(l, cols()));
    }
    return lines;
  };
  const headerParts = () => {
    const p = screen.renderHeaderParts(currentModel(), c);
    return { top: p.top, footer: [p.hint] };
  };
  const showTunnelProgress = () => {
    const text = 'Starting ' + require('./lib/format').formatTunnel(settings.tunnel) + ' tunnel' + GLYPHS.ellipsis;
    if (!fsx.active()) return rawLog(text);
    tunnelStarting = true;
    home.ready = true;
    notifyApp(text, { kind: 'info', ttlMs: Infinity });
  };
  const printHeader = () => {
    if (tunnelStarting) {
      tunnelStarting = false;
      notifyApp('Tunnel established.', { kind: 'ok' });
    }
    if (fsx.active()) { home.ready = true; home.parts = headerParts(); paintHome(); return; }
    const lines = headerLines();
    home.live = false;
    say(lines);
    home.header = io ? lines : [];
    home.events = [];
    home.trimmed = false;
    home.live = !!io;
    if (io) trimHome();
  };
  const refreshHome = () => {
    if (!io || (!home.header.length && !home.parts.top.length)) return;
    if (holding) { homeRefreshPending = true; return; }
    homeRefreshPending = false;
    activity.flush();
    if (fsx.active()) { home.parts = headerParts(); paintHome(); return; }
    const header = headerLines();
    const events = home.events.slice();
    let first = 0;
    let rows;
    if (home.trimmed) {
      const room = Math.max(0, termRows() - 1 - header.length);
      while (sumRows(events) > room && events.length) events.shift();
      rows = sumRows(events);
    } else {
      while (first < header.length && header[first] === home.header[first]) first++;
      if (first === header.length && first === home.header.length) return;
      rows = sumRows(home.header.slice(first)) + sumRows(events);
    }
    const move = rows ? `\x1b[${rows}A` : '';
    // For equal-height changes, overwrite only changed rows and return to the idle cursor.
    if (!home.trimmed && home.header.length === header.length && sumRows(home.header) === header.length) {
      let frame = '';
      for (let i = first; i < header.length; i++) {
        if (home.header[i] === header[i]) continue;
        const up = header.length - i + sumRows(events);
        frame += `\x1b[${up}A\r\x1b[2K${header[i]}\r\x1b[${up}B`;
      }
      process.stdout.write(frame);
    } else {
      process.stdout.write(`${move}\x1b[0J${[...header.slice(first), ...events].join('\n')}\n`);
    }
    home.header = header;
    home.events = events;
    home.trimmed = false;
    trimHome();
  };
  const helpModel = () => ({
    sessionId, hub: hubText, supervisor: supervisorEnabled ? `127.0.0.1:${supervisor.port}` : '', configFile: settings.configFile, auditFile,
    cols: cols(), rows: termRows(), fullscreen: fsx.active(), headerModel: fsx.active() ? currentModel() : null,
  });
  const connectModel = () => {
    const current = conn();
    const cm = currentModel();
    return {
      url: current.url || `http://127.0.0.1:${settings.port}/mcp`,
      dedicatedUrl: current.dedicatedUrl || '',
      code: current.code || '',
      tunnel: settings.tunnel,
      cols: cols(),
      rows: termRows(),
      fullscreen: fsx.active(),
      headerModel: fsx.active() ? cm : null,
      known: current.known || [],
      connected: cm.connected,
      canRotate: canRotate() && !cm.connected,
    };
  };
  const withOverlay = async (kind, fn) => {
    stack = modal.open(stack, kind);
    eraseHome();
    holding = true;
    try { return await fn(); } finally { stack = modal.close(stack, kind); restoreHome(); release(); askNext(); }
  };
  const addFolder = () => withOverlay('picker', async () => {
    const cfg = readConfigFile(settings.configFile);
    require('./lib/fonts').setIconConfirmations(cfg.nerdFontConfirmations);
    const sharedPaths = [...Object.values(cfg.projects || {}).map(specPath), ...(cfg.workspaces || []).map(specPath)];
    const { chooseFolders } = require('./lib/picker');
    const { reviewFolders, applyFolders } = require('./lib/projects');
    const draft = {};
    const cache = new Map();
    try {
      for (;;) {
        const folders = await chooseFolders({ io, sharedPaths, draft, iconStyle: cfg.iconStyle });
        if (!folders) return false;
        const review = await reviewFolders({ io, folders, setup: false, iconStyle: cfg.iconStyle, cache });
        if (!review) continue;
        if (review === 'cancel') return false;
        editConfig(settings.configFile, live => {
          if (!require('node:util').isDeepStrictEqual(live, cfg)) throw new Error('Configuration changed. Reopen Add Folders.');
          applyFolders(live, review);
        });
        notify('Folders shared', { kind: 'ok' });
        return true;
      }
    } catch (e) {
      note(c.yellow(GLYPHS.err), e.message);
      notify(e.message, { kind: 'error' });
    }
  });
  const switchProject = () => withOverlay('switch', async () => {
    const projects = registry.current().projects;
    if (!projects.length) return;
    try {
      const { chooseProject } = require('./lib/projects');
      const cfg = readConfigFile(settings.configFile);
      require('./lib/fonts').setIconConfirmations(cfg.nerdFontConfirmations);
      const picked = await chooseProject({ io, projects, iconStyle: cfg.iconStyle });
      if (!picked || picked === 'cancel') return false;
      const name = setActive(settings.configFile, picked.name, picked.path);
      notify(`Switched active project to ${name}`, { kind: 'ok' });
      return true;
    } catch (e) {
      note(c.yellow(GLYPHS.err), e.message);
      notify(e.message, { kind: 'error' });
    }
  });
  const showConnect = async (setup = false) => {
    let displayed;
    const draw = () => {
      const model = connectModel();
      displayed = model.code;
      const lines = screen.renderConnect({ ...model, setup }, c);
      return fsx.active() ? lines : flow(lines);
    };
    if (!io) { say(draw()); return false; }
    const waiting = !connectModel().connected;
    const attempt = new AbortController();
    let rotating;
    let quit = false;
    if (waiting) pendingConnect = attempt;
    try {
      await withOverlay('connect', async () => {
        await io.showOverlay(draw, {
          signal: attempt.signal, explicit: true,
          closeKeys: ['escape', ...(setup ? ['q'] : []), ...(waiting ? [] : ['enter', 'return'])],
          onKey: async (str, key = {}) => {
            if (key.ctrl || key.meta) return;
            if (setup && key.name === 'q') quit = true;
            if (str.toLowerCase() !== 'r' || rotating || !connectModel().canRotate) return;
            rotating = rotateCode(displayed);
            try {
              await rotating;
              if (!attempt.signal.aborted) return draw();
            } catch { notify('Code refresh failed', { kind: 'error' }); }
            finally { rotating = null; }
          },
        });
        const exitingCode = displayed;
        if (!attempt.signal.aborted && waiting && canRotate()) {
          attempt.abort();
          if (rotating) await rotating.catch(() => {});
          if (!linked) {
            try { await rotateCode(exitingCode); }
            catch { notify('Could not invalidate code. Stop the session.', { kind: 'error' }); }
          }
        }
      });
    } finally {
      if (pendingConnect === attempt) pendingConnect = undefined;
    }
    if (quit && !linked) process.emit('SIGINT');
    return waiting && linked;
  };
  const showInitialConnect = () => {
    if ((!io || settings.tunnel !== 'none') && !holding && !asking && !currentModel().connected) {
      showConnect(true).catch(() => notify('Could not open Connect', { kind: 'error' }));
    }
  };
  const runManualUpdateCheck = async () => {
    notifyApp('Checking for updates...', { kind: 'info', ttlMs: 3000 });
    let unavailable;
    const update = await checkForUpdate({ version: VERSION, root: __dirname, env: { ...process.env, TETHER_NO_UPDATE_CHECK: '' },
      onUnavailable: message => { unavailable = message; } });
    if (unavailable) {
      notifyApp(unavailable, { kind: 'warn' });
      return;
    }
    availableUpdate = update;
    if (update) {
      notifyApp(`Update v${update.latest} available (open / to install)`, { kind: 'update' });
      refreshHome();
    } else {
      notifyApp(`Tether (${VERSION}) is up to date`, { kind: 'ok' });
    }
  };
  const runGuidedUpdate = async () => {
    if (!availableUpdate) return;
    const isBusy = () => !!asking || queue.length > 0 || (sessionState && sessionState.snapshot().activeCount > 0);
    if (admissionGate.inflight > 0 || isBusy()) {
      notifyApp('Finish active requests or approvals before updating', { kind: 'warn' });
      return;
    }
    const target = availableUpdate.latest;
    const confirmed = await withOverlay('update', async () => {
      const i = await io.choose(`Install Tether (${target})`, [
        { label: `Install v${target} now`, status: 'ok', meta: 'runs npm install -g and restarts tether' },
        { label: 'Cancel', status: '', meta: 'stay on current version' },
      ], { initial: 1, cancellable: true, collapse: false, sub: `current v${VERSION}`, headerModel: fsx.active() ? currentModel : null });
      return i === 0;
    });
    if (!confirmed) return;
    // Authoritative synchronous request-admission barrier (works whether or not Supervisor is enabled).
    // If any request entered while the confirmation dialog was open, refuse atomically without altering pause state.
    const lock = admissionGate.beginExclusive({ isBusy });
    if (!lock.ok) {
      notifyApp('Update cancelled: active request or approval in progress', { kind: 'warn' });
      return;
    }
    try {
      closeInput();
      console.log(c.dim(`\n  Installing Tether (${target})${GLYPHS.ellipsis}`));
      const res = await safeInstallRelease(availableUpdate, { currentRoot: __dirname, currentVersion: VERSION });
      if (res.ok) {
        console.log(c.green(`Updated to ${target}. Restart tether to use the new version.`));
        process.exit(0);
      }
      lock.restore();
      const statusMsg = res.restored
        ? `Restored v${VERSION}.`
        : (res.installedIntact ? `Existing v${VERSION} installation is intact.` : 'Installation is incomplete.');
      console.error(c.red(`Update to v${target} did not finish (${res.reason}). ${statusMsg}`));
      if (res.backupDir) console.error(c.dim(`Backup preserved at: ${res.backupDir}`));
      console.error(c.dim(`Restart tether or run: ${res.recoveryCommand || installCommand(target)}`));
      process.exit(1);
    } catch (e) {
      lock.restore();
      throw e;
    }
  };
  const buildPaletteCommands = () => {
    const m = currentModel();
    const live = readConfigFile(settings.configFile);
    const sb = defaultSandbox();
    const curMode = live.mode || settings.mode || 'ask';
    const curSandbox = live.sandbox !== undefined ? live.sandbox : settings.sandbox;
    const curSkillsOn = (live.skillsOn !== undefined ? live.skillsOn : settings.skillsOn) !== false;
    const curSkillsCount = (Array.isArray(live.skills) ? live.skills : (Array.isArray(settings.skills) ? settings.skills : [])).length;
    const curActivity = live.activity !== undefined ? live.activity !== false : settings.activity !== false;
    const curAutoTasks = live.autoTasks !== undefined ? live.autoTasks !== false : settings.autoTasks !== false;
    const curUpdateCheck = live.updateCheck !== undefined ? live.updateCheck !== false : settings.updateCheck !== false;

    const saveSetting = (key, value, labelText) => {
      editConfig(settings.configFile, (cfg) => { cfg[key] = value; });
      settings[key] = value;
      registry.refresh();
      refreshHome();
      return labelText;
    };

    return [
      { id: 'add', kind: 'action', label: 'Add Folders', category: 'Projects', shortcut: 'H > A', description: 'Open the file browser to share a project folder.', keywords: ['project', 'folder', 'browse', 'file', 'share'] },
      { id: 'switch', kind: 'action', label: 'Projects', category: 'Projects', shortcut: 'u', description: 'Choose which shared project is active and writable.', keywords: ['use', 'active', 'project'] },
      { id: 'connect', kind: 'action', label: 'Connect an App', category: 'Apps', shortcut: 'H > C', description: 'Show the MCP connection URL and approval code.', keywords: ['gemini', 'mcp', 'oauth', 'url', 'code'] },
      ...(supervisorEnabled
        ? [m.paused
          ? { id: 'resume', kind: 'action', label: 'Resume Session', category: 'Supervisor', shortcut: 'r', description: 'Resume owner pause so tools can run again.', keywords: ['unpause', 'supervisor'] }
          : { id: 'pause', kind: 'action', label: 'Pause Session', category: 'Supervisor', shortcut: 'p', description: 'Pause tool execution immediately.', keywords: ['stop', 'supervisor'] }]
        : []),
      {
        id: 'setting-mode', kind: 'setting', label: 'Approval Mode', category: 'Settings',
        value: curMode, valueTone: curMode === 'auto' ? 'accent' : 'dim', defaultValue: 'ask', scope: 'global',
        actionHint: 'Enter or Left/Right to switch ask / auto',
        description: 'Ask confirms commits, pushes, merges, tasks, and commands; auto approves inside the sandbox.',
        keywords: ['settings', 'preferences', 'mode', 'ask', 'auto', 'approvals'],
        onToggle: async () => {
          const next = curMode === 'auto' ? 'ask' : 'auto';
          if (next === 'auto') {
            const choice = await io.choose('Allow Commands Without Confirmation?', [
              { label: 'Cancel' }, { label: 'Enable Auto Approval' },
            ], { cancellable: true, confirmation: true });
            if (choice !== 1) return;
          }
          return saveSetting('mode', next, `Approval mode set to ${next}`);
        },
      },
      ...(sb.supported() || curSandbox === 'off' ? [{
        id: 'setting-sandbox', kind: 'setting', label: 'Windows Sandbox', category: 'Settings',
        value: curSandbox === 'off' ? 'off' : 'on', valueTone: curSandbox === 'off' ? 'warning' : 'success', defaultValue: 'auto (on)', scope: 'global',
        description: 'Run commands inside the Windows capability-SID sandbox (writes restricted to active project).',
        keywords: ['settings', 'preferences', 'sandbox', 'windows', 'security'],
        onToggle: async () => {
          const next = curSandbox === 'off' ? 'auto' : 'off';
          if (next === 'off') {
            const choice = await io.choose('Disable Windows Sandbox?', [
              { label: 'Cancel' }, { label: 'Disable Sandbox' },
            ], { cancellable: true, confirmation: true });
            if (choice !== 1) return;
          }
          return saveSetting('sandbox', next, `Windows sandbox set to ${next === 'off' ? 'off' : 'on'}`);
        },
      }] : []),
      {
        id: 'setting-activity', kind: 'setting', label: 'Activity Feed', category: 'Settings',
        value: curActivity ? 'on' : 'off', valueTone: curActivity ? 'success' : 'dim', defaultValue: 'on', scope: 'global',
        description: 'Show tool call lines in the Activity panel (internal session activity tracking stays on).',
        keywords: ['settings', 'preferences', 'activity', 'feed', 'logs'],
        onToggle: () => {
          const next = !curActivity;
          return saveSetting('activity', next, `Activity feed turned ${next ? 'on' : 'off'}`);
        },
      },
      {
        id: 'setting-skills', kind: 'setting', label: 'Skills for Gemini', category: 'Skills',
        value: curSkillsOn ? 'on' : 'off', valueTone: curSkillsOn ? 'success' : 'dim', defaultValue: 'on', scope: 'global',
        description: 'Off hides all skills from Gemini and saves tokens. Your selection is kept. Hotkey: K.',
        keywords: ['settings', 'preferences', 'skills', 'tokens', 'switch'],
        onToggle: () => {
          const next = !curSkillsOn;
          return saveSetting('skillsOn', next, `Skills turned ${next ? 'on' : 'off'}`);
        },
      },
      {
        id: 'skills-choose', kind: 'action', label: 'Choose Skills', category: 'Skills', shortcut: '',
        description: `Select or deselect the skills Gemini may load, or select all at once. ${curSkillsCount} selected.`,
        keywords: ['skills', 'select', 'deselect', 'enable', 'disable', 'all'],
      },
      {
        id: 'setting-autotasks', kind: 'setting', label: 'Auto-Detect Tasks', category: 'Settings',
        value: curAutoTasks ? 'on' : 'off', valueTone: curAutoTasks ? 'success' : 'dim', defaultValue: 'on', scope: 'global',
        description: 'Detect build and test tasks from package.json, Maven, Gradle, Cargo, Go, .NET, pytest, and Make.',
        keywords: ['settings', 'preferences', 'tasks', 'detect', 'build'],
        onToggle: () => {
          const next = !curAutoTasks;
          return saveSetting('autoTasks', next, `Auto-detect tasks turned ${next ? 'on' : 'off'}`);
        },
      },
      {
        id: 'setting-updatecheck', kind: 'setting', label: 'Automatic Update Checks', category: 'Settings',
        value: curUpdateCheck ? 'on' : 'off', valueTone: curUpdateCheck ? 'success' : 'dim', defaultValue: 'on', scope: 'global',
        description: 'Check for newer Tether release tags on startup (skipped for git checkouts).',
        keywords: ['settings', 'preferences', 'update', 'releases', 'startup'],
        onToggle: () => {
          const next = !curUpdateCheck;
          return saveSetting('updateCheck', next, `Automatic update checks turned ${next ? 'on' : 'off'}`);
        },
      },
      {
        id: 'setting-icons', kind: 'setting', label: 'Icon Style', category: 'Settings',
        description: (() => {
          const fonts = require('./lib/fonts');
          const { formatIconStyle } = require('./lib/format');
          fonts.setIconConfirmations(live.nerdFontConfirmations);
          const cur = live.iconStyle || 'auto';
          const resolved = fonts.resolveIconStyle(cur);
          return cur === 'auto'
            ? `Automatic currently resolves to ${formatIconStyle(resolved)}. Visual verification confirms live Nerd Font rendering; installing Symbols Only preserves your primary typeface.`
            : 'Automatic uses Nerd Font only when live glyphs are visually verified, else Standard. Installing Symbols Only preserves your terminal font.';
        })(),
        value: require('./lib/format').formatIconStyle(live.iconStyle || 'auto'), defaultValue: 'Automatic', scope: 'global',
        keywords: ['settings', 'icons', 'nerd', 'font', 'ascii', 'standard'],
        onToggle: async (direction) => {
          const fonts = require('./lib/fonts');
          const { formatIconStyle } = require('./lib/format');
          const { runNerdFontWorkflow } = require('./lib/font-workflow');
          fonts.setIconConfirmations(live.nerdFontConfirmations);
          const styles = ['auto', 'nerd', 'standard', 'ascii'];
          const curVal = styles.includes(live.iconStyle) ? live.iconStyle : 'auto';
          const next = styles[(styles.indexOf(curVal) + direction + styles.length) % styles.length];
          const saveIconState = ({ iconStyle: nextStyle, fontPromptDeclined, confirmation } = {}, noticeText) => {
            editConfig(settings.configFile, (cfg) => {
              if (nextStyle !== undefined) cfg.iconStyle = nextStyle;
              if (fontPromptDeclined !== undefined) cfg.fontPromptDeclined = fontPromptDeclined;
              if (confirmation && confirmation.terminalKey && confirmation.entry) {
                if (!cfg.nerdFontConfirmations || typeof cfg.nerdFontConfirmations !== 'object' || Array.isArray(cfg.nerdFontConfirmations)) {
                  cfg.nerdFontConfirmations = {};
                }
                cfg.nerdFontConfirmations[confirmation.terminalKey] = confirmation.entry;
              }
            });
            const updated = readConfigFile(settings.configFile);
            settings.iconStyle = updated.iconStyle || 'auto';
            settings.fontPromptDeclined = Boolean(updated.fontPromptDeclined);
            settings.nerdFontConfirmations = updated.nerdFontConfirmations || {};
            fonts.setIconConfirmations(settings.nerdFontConfirmations);
            fonts.resetDetectionCache();
            registry.refresh();
            refreshHome();
            return noticeText;
          };
          if (next === 'nerd') {
            return runNerdFontWorkflow({ io, saveIconState, fonts });
          }
          const resolved = fonts.resolveIconStyle(next, { force: true, confirmations: live.nerdFontConfirmations });
          const suffix = next === 'auto' ? ` (${formatIconStyle(resolved)})` : '';
          return saveIconState({ iconStyle: next }, `Icon style set to ${formatIconStyle(next)}${suffix}.`);
        },
      },
      ...(availableUpdate ? [{
        id: 'install-update', kind: 'action', label: `Install update v${availableUpdate.latest}`, category: 'Updates', shortcut: '',
        description: `Upgrade from v${VERSION} to v${availableUpdate.latest} after confirmation. Finish active requests first.`,
        keywords: ['update', 'upgrade', 'release', 'version'],
      }] : []),
      { id: 'check-updates', kind: 'action', label: 'Check for Updates', category: 'Updates', shortcut: '', description: 'Check published GitHub releases for a newer Tether release.', keywords: ['update', 'upgrade', 'version', 'release'] },
      { id: 'help', kind: 'action', label: 'Help', category: 'Help', shortcut: 'h', description: 'View keyboard shortcuts, hub/supervisor ports, and file paths.', keywords: ['keys', 'paths', 'config', 'audit'] },
      { id: 'quit', kind: 'action', label: 'Quit', category: 'Session', shortcut: 'ctrl+c', description: 'Stop sharing and exit cleanly.', keywords: ['exit', 'stop'] },
    ];
  };
  const syncRuntimeFromConfig = (effect = 'config') => {
    const live = readConfigFile(settings.configFile);
    for (const k of ['mode', 'sandbox', 'activity', 'autoTasks', 'updateCheck', 'skills', 'skillsOn', 'iconStyle', 'fontPromptDeclined', 'nerdFontConfirmations', 'tunnel', 'publicUrl', 'appName']) {
      if (live[k] !== undefined) settings[k] = live[k];
    }
    const fonts = require('./lib/fonts');
    fonts.setIconConfirmations(settings.nerdFontConfirmations);
    fonts.resetDetectionCache();
    if (effect === 'registry' || effect === 'config') registry.refresh();
    if (effect === 'supervisor' && supervisor && sessionState) sessionState.setPause(supervisor.pauseState());
    refreshHome();
  };
  const showPalette = async (state = {}, initialNotice = null) => {
    if (!io) return;
    const picked = await withOverlay('palette', () => openPalette({
      getCommands: buildPaletteCommands,
      headerModel: fsx.active() ? currentModel : null,
      title: 'Settings',
      state,
      allowCli: true,
      createNoticeScope: notifier ? (name, opts) => notifier.createScope(name, opts) : null,
      initialNotice,
      getCliContext: () => ({
        configFile: settings.configFile,
        projects: registry.current().projects.map((p) => p.name),
        skills: Array.isArray(readConfigFile(settings.configFile).skills) ? readConfigFile(settings.configFile).skills : [],
      }),
      onRunCli: async ({ commandLine, parsed }) => {
        const cli = require('./lib/cli');
        const targetCfg = (parsed && parsed.configFile) || settings.configFile;
        if (parsed.requiresReview) {
          const beforeCfg = readConfigFile(targetCfg);
          const detail = [commandLine, ...(parsed.reviewSummary ? [parsed.reviewSummary] : [])];
          const choice = await io.choose(parsed.reviewTitle || 'Review Command', [
            { label: 'Cancel', detail: ['Return to Settings without running this command.'] },
            { label: parsed.confirmLabel || 'Run Command', detail },
          ], { cancellable: true, confirmation: true });
          if (choice !== 1) return { cancelled: true };
          const rechecked = cli.inspectCliLine(commandLine, { inSession: true, configFile: settings.configFile });
          if (!rechecked.valid || rechecked.command !== parsed.command || rechecked.category !== parsed.category) {
            return { ok: false, error: 'Command could not be revalidated. Review again.', lines: [] };
          }
          const res = await cli.executeCliLine(commandLine, {
            configFile: settings.configFile,
            theme: c,
            mode: 'session',
            sessionId,
            isTTY: true,
            expectedConfig: beforeCfg,
          });
          if (res.delegate) return res;
          if (res.ok && res.changed) {
            syncRuntimeFromConfig(res.effect || 'config');
          }
          return res;
        }
        const res = await cli.executeCliLine(commandLine, {
          configFile: settings.configFile,
          theme: c,
          mode: 'session',
          sessionId,
          isTTY: true,
          metricsFile,
          liveUsageSnapshot: usageTracker ? usageTracker.snapshot() : null,
          onResetUsage: (epoch) => { if (usageTracker) usageTracker.reset(epoch); },
        });
        if (res.delegate) return res;
        if (res.ok && res.changed) {
          syncRuntimeFromConfig(res.effect || 'config');
        }
        return res;
      },
      io,
    }));
    if (!picked) return;
    if (picked.kind === 'cli-delegate' && picked.delegate) {
      const { kind, configFile: targetFile, flags } = picked.delegate;
      if (kind === 'add') {
        const completed = await addFolder();
        if (!completed) return showPalette(state);
        return;
      }
      if (kind === 'add-workspace') {
        let delegateNotice = null;
        await withOverlay('picker', async () => {
          const cfg = readConfigFile(targetFile || settings.configFile);
          require('./lib/fonts').setIconConfirmations(cfg.nerdFontConfirmations);
          const sharedPaths = [...Object.values(cfg.projects || {}).map(specPath), ...(cfg.workspaces || []).map(specPath)];
          const folder = await chooseFolder({ title: 'Add Workspace', sharedPaths, validate: folderProblem, io, iconStyle: cfg.iconStyle });
          if (!folder) return;
          const cli = require('./lib/cli');
          const msg = cli.addWorkspace(targetFile || settings.configFile, folder, flags || {});
          syncRuntimeFromConfig('registry');
          delegateNotice = { text: msg, kind: 'ok' };
        });
        return showPalette(state, delegateNotice);
      }
      if (kind === 'skills-select') {
        await withOverlay('skills', async () => {
          await chooseSkills({ configFile: targetFile || settings.configFile, io });
          syncRuntimeFromConfig('config');
        });
        return showPalette(state, { text: 'Skills updated', kind: 'ok' });
      }
      if (kind === 'setup') {
        let ok = false;
        await withOverlay('setup', async () => {
          ok = await runSetup({ configFile: targetFile || settings.configFile, io });
          if (ok) syncRuntimeFromConfig('registry');
        });
        return showPalette(state, ok ? { text: 'Setup updated', kind: 'ok' } : null);
      }
      return showPalette(state);
    }
    if (['add', 'switch', 'connect'].includes(picked.id)) {
      const completed = await ({ add: addFolder, switch: switchProject, connect: showConnect })[picked.id]();
      if (!completed) return showPalette(state);
      return;
    }
    if (picked.id === 'pause') return onAction({ action: 'pause', reason: '' });
    if (picked.id === 'resume') return onAction({ action: 'resume' });
    if (picked.id === 'skills-choose') {
      let none = false;
      await withOverlay('skills', async () => {
        if (!require('./lib/setup').availableSkills(readConfigFile(settings.configFile)).length) { none = true; return; }
        await chooseSkills({ configFile: settings.configFile, io });
        syncRuntimeFromConfig('config');
      });
      return showPalette(state, none
        ? { text: 'No skills found. A skill is a folder with a SKILL.md (see tether skills).', kind: 'warn' }
        : { text: 'Skills updated', kind: 'ok' });
    }
    if (picked.id === 'install-update') return runGuidedUpdate();
    if (picked.id === 'check-updates') return runManualUpdateCheck();
    if (picked.id === 'help') return showHelp();
    if (picked.id === 'quit') return onAction({ action: 'quit' });
  };
  const showHelp = async () => {
    const lines = () => (fsx.active() ? screen.renderHelp(helpModel(), c) : flow(screen.renderHelp(helpModel(), c)));
    if (!io) { say(lines()); return; }
    for (;;) {
      let next = null;
      await withOverlay('help', () => io.showOverlay(lines, {
        closeKeys: ['escape', 'enter', 'q', 'h', 'c', 'a', '/'],
        onKey: (str, key = {}) => {
          const k = (key.ctrl && key.name ? `ctrl+${key.name}` : (key.name || str || '')).toLowerCase();
          if (k === 'c') next = 'connect';
          else if (k === 'a') next = 'add';
          else if (k === '/') next = 'palette';
        },
      }));
      if (!next) break;
      if (next === 'add') { await addFolder(); break; }
      if (next === 'palette') { await showPalette(); break; }
      if (await showConnect()) break;
    }
  };
  const toggleSkills = () => {
    try {
      const live = readConfigFile(settings.configFile);
      const r = skillsLib.setSwitch(settings.configFile, live.skillsOn === false);
      settings.skillsOn = r.on;
      registry.refresh();
      refreshHome();
      const text = r.on ? `Skills on (${r.count})` : `Skills off ${GLYPHS.sep} saves tokens. Press K to turn them back on.`;
      if (io) notify(text, { kind: 'ok' }); else note(c.green(GLYPHS.ok), text);
    } catch (e) { if (io) notify(e.message, { kind: 'error' }); else note(c.yellow(GLYPHS.err), e.message); }
  };
  const onAction = ({ action, reason }) => {
    if (action === 'quit') { process.emit('SIGINT'); return; }
    if (action === 'dismiss') { if (notifier) notifier.dismiss(); return; }
    if (action === 'help') return showHelp();
    if (action === 'palette') return showPalette();
    if (action === 'add') return addFolder();
    if (action === 'switch') return switchProject();
    if (action === 'skills') return toggleSkills();
    if (action === 'pause') {
      const st = supervisor.ownerPause(reason || '');
      if (sessionState) sessionState.setPause(st);
      if (!io) note(c.yellow(GLYPHS.ring), `paused${reason ? ` ${GLYPHS.sep} ${reason}` : ''}`);
    } else if (action === 'resume') {
      const st = supervisor.ownerResume();
      if (sessionState) sessionState.setPause(st);
      if (!io) {
        if (st.paused) note(c.yellow(GLYPHS.ring), `still paused by supervisor${st.supervisorReason ? ` ${GLYPHS.sep} ${st.supervisorReason}` : ''}`);
        else note(c.green(GLYPHS.dot), 'resumed');
      }
    }
  };
  const hotkeyState = () => ({ asking: !!asking, hasSupervisor: !!supervisor && supervisorEnabled, interactive, hasNotification: !!(notifier && notifier.active) });
  if (io) {
    // Screens (help, palette, chooser, picker) own the keys while open (io handler stack); this root handler sees keys only when
    // none is open, and routes them through the pure state machine in lib/modal.js.
    io.setHandler((str, key = {}) => {
      const r = modal.route(stack, { str, name: key.name, ctrl: key.ctrl, meta: key.meta, pasted: key.pasted }, hotkeyState());
      if (r.to === 'screen') {
        if (r.screen === 'approval' && asking) { const ans = screen.approvalAnswer({ str, name: key.name }, asking.cmd); if (ans !== null) done(ans); }
        return;
      }
      stack = r.stack;
      if (r.action) onAction(r.action);
    });
  } else {
    rl.on('line', (line) => {
      if (asking) { done(screen.approvalAnswer({ line }, asking.cmd)); return; }
      const act = screen.hotkeyAction({ line }, hotkeyState());
      if (act) onAction(act);
    });
  }
  const approve = (text) => new Promise((resolve) => { queue.push({ text, resolve }); askNext(); });
  const approveCommand = async (text, options = {}) => {
    const choice = await new Promise((resolve) => { queue.push({ text, resolve, cmd: options }); askNext(); });
    if (choice !== 'exact' && choice !== 'prefix') return choice;
    const rule = choice === 'prefix' && options.allowPrefix ? options.allowPrefix : options.exact;
    if (!rule) return 'once';
    // The project's own list when it is registered by name; workspace and flag projects have none, so the global list.
    try {
      let out;
      try { out = changeCommandRule(settings.configFile, { project: options.project, list: 'allow', rule }); }
      catch { out = changeCommandRule(settings.configFile, { project: null, list: 'allow', rule }); }
      note(c.green(GLYPHS.ok), `saved rule "${rule}" for ${out.where || (options.project ? `${options.project} (all projects)` : 'all projects')}`);
    } catch (e) { note(c.yellow(GLYPHS.err), `rule not saved: ${e.message}`); }
    return choice;
  };

  const hubFile = path.join(STATE_DIR, 'hub.json');
  // Only the active project is listed: it is the one Gemini can change. The rest stay readable (list_projects).
  // Before the header is printed this only records usage; afterwards it reports changes as one event line.
  const showProjects = (projects, errors) => {
    const active = projects.find((p) => !p.inactive);
    if (active) recordProjectUsage(active.name, usageFile);
    if (started) {
      if (!projects.length) note(c.yellow(GLYPHS.err), 'no projects shared');
      else if (active) note(c.success(GLYPHS.ok), `project  ${c.bold(active.name)}  ${active.path}${active.readOnly ? c.yellow('  read-only') : ''}`);
      else note(c.yellow(GLYPHS.err), c.yellow('no active project: tether use <name>'));
      for (const e of errors) note(c.yellow(GLYPHS.err), c.yellow(`skipped ${e}`));
    }
    onActiveChanged(active ? active.name : null);
  };
  const registry = createRegistry(settings, { onChange: (p, e) => { if (started) showProjects(p, e); }, onError: (m) => console.log(c.yellow(m)) });

  let sessionId = hubLib.sanitizeSessionId(registry.current().active || 'main', 'main');
  const supervisorEnabled = settings.supervisor !== false;
  supervisor = supervisorLib.createSupervisor({
    stateFile: path.join(STATE_DIR, 'supervisor.json'),
    activity,
    getContext: () => ({ active: registry.current().active || null, sessionId }),
    onAction: (action, detail, fullText) => {
      audit({ kind: 'super', action, what: `${action} ${detail}`, text: fullText });
      logEvent('super', `${action} ${detail}`, fullText && fullText.length > 160 ? fullText.slice(0, 160) + GLYPHS.ellipsis : (fullText || ''));
      if (action === 'pause' || action === 'resume') {
        if (sessionState) sessionState.setPause(supervisor.pauseState());
        refreshHome();
      }
    },
  });

  // Multi-session routing: with hub enabled (default), a hidden detached router daemon (`--hub-daemon`) owns the
  // tunnel, port 8787, OAuth and `hub.json`, and every terminal attaches as an equal worker over loopback. Closing the
  // first terminal causes zero downtime for other terminals, and the daemon auto-exits after the last terminal closes.
  const explicitPort = argv.includes('--port');
  const hubEnabled = settings.hub !== false; // default on; "hub": false means no hub daemon, no hub.json, and a second terminal is refused as before 0.12
  const hubLockFile = path.join(STATE_DIR, 'hub.lock');
  const hubErrFile = path.join(STATE_DIR, 'hub-daemon.err');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function ensureHubDaemon() {
    let probed = await hubLib.probeHub(hubFile);
    if (probed) return probed;
    let locked = hubLib.acquireHubLock(hubLockFile);
    let spawnedPid = 0;
    try {
      if (locked) {
        probed = await hubLib.probeHub(hubFile);
        if (probed) return probed;
        try { rmSync(hubErrFile, { force: true }); } catch {}
        const dArgs = [__filename, '--hub-daemon', '--config', settings.configFile, '--port', String(settings.port), '--tunnel', settings.tunnel];
        if (settings.publicUrl) dArgs.push('--public-url', settings.publicUrl);
        // windowsHide + detached + stdio: 'ignore' guarantees Windows never flashes a console window.
        const child = spawn(process.execPath, dArgs, {
          cwd: os.tmpdir(),
          env: process.env,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        spawnedPid = child.pid || 0;
        child.unref();
      }
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        probed = await hubLib.probeHub(hubFile);
        if (probed) return probed;
        if (spawnedPid && !hubLib.isPidAlive(spawnedPid)) {
          let errText = '';
          try { errText = fs.readFileSync(hubErrFile, 'utf8').trim(); } catch {}
          throw new Error(errText || 'Tether hub daemon exited before starting.');
        }
        await sleep(60);
      }
      let errText = '';
      try { errText = fs.readFileSync(hubErrFile, 'utf8').trim(); } catch {}
      throw new Error(errText || 'Timed out waiting for the tether hub daemon to start.');
    } finally {
      if (locked) hubLib.releaseHubLock(hubLockFile);
    }
  }

  const initialProbe = hubEnabled ? await hubLib.probeHub(hubFile) : null;
  const useHubDaemon = hubEnabled && !(explicitPort && initialProbe && initialProbe.desc.mainPort !== settings.port);

  if (useHubDaemon) {
    let curHub;
    try { curHub = initialProbe || await ensureHubDaemon(); }
    catch (e) { fail(e.message); }

    let liveSessions = [];
    usageTracker = createUsageTracker({ sessionId: settings.session || registry.current().active || path.basename(settings.cwd), file: metricsFile, persist: true });
    const tools = createWorkspace({
      settings, approve, approveCommand, log, registry, supervisor, usage: usageTracker,
      extraActiveProjects: () => new Set(liveSessions.filter((s) => s.id !== sessionId && s.project).map((s) => s.project.toLowerCase())),
      getSessions: () => liveSessions,
    });
    accessOf = tools.accessOf;
    let hubPublicUrl = (curHub.health && curHub.health.publicUrl) || curHub.desc.publicUrl || `http://127.0.0.1:${curHub.desc.mainPort}`;
    const appName = settings.appName || defaultAppName(hubPublicUrl);
    const serverInfo = { name: slug(appName).toLowerCase(), title: appName, version: VERSION };
    const mcp = createMcp({ tools, serverInfo, supervisor, usage: usageTracker });
    const workerServer = hubLib.createWorkerServer({
      mcp,
      admissionGate,
      onCallStart: ({ name, project, clientName, background }) => {
        linked = true;
        return sessionState.startCall({ name, project, clientName, background });
      },
      onCall: ({ callId, name, project, target, clientName, ms, error }) => {
        const isIdle = idleWait(name);
        sessionState.finishCall(callId, { name, clientName, idle: isIdle });
        if (project) recordProjectUsage(project, usageFile);
        activity.publish({ name, project, target, ms, error, idle: isIdle });
      },
    });
    const wInfo = await workerServer.listen();
    const folderName = path.basename(settings.cwd);
    const reg = await hubLib.registerWithHub(curHub.desc, {
      requestedId: settings.session || registry.current().active || folderName,
      project: registry.current().active || null,
      folder: folderName,
      cwd: settings.cwd,
      pid: process.pid,
      readOnly: !!settings.readOnly,
      isolated: !!settings.isolated,
      port: wInfo.port,
      token: wInfo.token,
    });
    sessionId = reg.id;
    liveSessions = Array.isArray(reg.sessions) ? reg.sessions : [];
    const isFirstSession = liveSessions.length <= 1;

    let supFile = null;
    if (supervisorEnabled) {
      const defaultSup = path.join(STATE_DIR, 'supervisor.json');
      const curSup = supervisorLib.readDescriptor(defaultSup);
      supFile = (!curSup || !hubLib.isPidAlive(curSup.pid)) ? defaultSup : path.join(STATE_DIR, `supervisor-${sessionId}.json`);
      await supervisor.listen(0, supFile);
      await hubLib.updateHubSession(curHub.desc, sessionId, { supervisorFile: supFile });
    }
    onActiveChanged = (activeName) => { hubLib.updateHubSession(curHub.desc, sessionId, { project: activeName || '' }); };

    const hubState = {
      publicUrl: reg.publicUrl || hubPublicUrl,
      ready: !!reg.ready,
      approvalCode: reg.approvalCode || (curHub.health && curHub.health.approvalCode) || '',
      connections: Array.isArray(reg.connections) ? reg.connections : (curHub.health && curHub.health.connections) || [],
    };
    sessionState.syncConnections(hubState.connections, { isConnected: !isFirstSession || !banner.needsFullSteps(hubState.connections) });
    conn = () => ({ url: `${hubState.publicUrl || `http://127.0.0.1:${curHub.desc.mainPort}`}/mcp`, dedicatedUrl: reg.sessionUrl || '', code: hubState.approvalCode, known: hubState.connections, first: isFirstSession });
    const hubCaps = Array.isArray(curHub.health && curHub.health.capabilities) ? curHub.health.capabilities : [];
    canRotate = () => hubCaps.includes('rotate-code');
    // The hub owns the code: ask it for a new one; the answer (and the hub's event) update this copy.
    rotateCode = async expected => {
      const replacement = await hubLib.rotateApprovalCode(curHub.desc, expected);
      if (replacement && (!expected || hubState.approvalCode === expected)) hubState.approvalCode = replacement;
      refreshHome();
    };
    hubText = `127.0.0.1:${curHub.desc.mainPort}  pid ${curHub.desc.pid}`;
    if (!isFirstSession && reg.sessionUrl) extraRows = [[settings.isolated ? 'Chat URL' : 'Dedicated', reg.sessionUrl]];

    if (movedSettings) console.log(c.dim(`  (neon-bridge is now tether: settings moved to ${movedSettings})`));
    showProjects(registry.current().projects, registry.current().errors);
    started = true;
    if (!settings.only) registry.watch();

    let bannerShown = false;
    const printReady = () => {
      if (bannerShown) return;
      bannerShown = true;
      printHeader();
      showInitialConnect();
    };

    if (!canRotate()) note(c.yellow(GLYPHS.err), 'the hub is from an older tether; quit every tether window and start again to update it');
    if (hubState.ready) printReady();
    else if (settings.tunnel !== 'none') showTunnelProgress();

    let stopping = false;
    let tunnelExited = false;
    let eventSub = null;
    let reconnecting = false;

    const attachEvents = () => {
      if (eventSub) eventSub.close();
      eventSub = hubLib.subscribeHubEvents(curHub.desc, {
        onEvent: (ev) => {
          if (!ev || typeof ev !== 'object') return;
          if (ev.type === 'snapshot') {
            if (ev.publicUrl) hubState.publicUrl = ev.publicUrl;
            if (ev.approvalCode) hubState.approvalCode = ev.approvalCode;
            if (Array.isArray(ev.connections)) { hubState.connections = ev.connections; sessionState.syncConnections(ev.connections); }
            if (Array.isArray(ev.sessions)) liveSessions = ev.sessions;
            if (ev.ready) { hubState.ready = true; printReady(); }
          } else if (ev.type === 'ready') {
            if (ev.publicUrl) hubState.publicUrl = ev.publicUrl;
            if (ev.approvalCode) hubState.approvalCode = ev.approvalCode;
            if (Array.isArray(ev.connections)) { hubState.connections = ev.connections; sessionState.syncConnections(ev.connections); }
            hubState.ready = true;
            printReady();
          } else if (ev.type === 'sessions' && Array.isArray(ev.sessions)) {
            liveSessions = ev.sessions;
          } else if (ev.type === 'approved') {
            if (ev.nextCode) hubState.approvalCode = ev.nextCode;
            linked = true;
            pendingConnect?.abort();
            sessionState.touchActivity({ clientName: stripControl(ev.clientName || 'App') });
            note(c.green(GLYPHS.ok), `${stripControl(ev.clientName || 'App')} approved`);
            notifyApp(`${stripControl(ev.clientName || 'App')} connected`, { kind: 'ok' });
            refreshHome();
          } else if (ev.type === 'code-rotated') {
            if (ev.approvalCode) hubState.approvalCode = ev.approvalCode;
            refreshHome();
          } else if (ev.type === 'active') {
            linked = true;
            sessionState.touchActivity({ clientName: stripControl(ev.clientName || 'App') });
            note(c.green(GLYPHS.dot), `${stripControl(ev.clientName || 'App')} connected`);
          } else if (ev.type === 'signed-out') {
            if (Array.isArray(ev.connections)) {
              hubState.connections = ev.connections;
              linked = !banner.needsFullSteps(ev.connections);
              sessionState.syncConnections(ev.connections, { isConnected: linked });
            }
            note(c.yellow(GLYPHS.ring), `${stripControl(ev.clientName || 'App')} signed out`);
            notifyApp(`${stripControl(ev.clientName || 'App')} signed out`, { kind: 'warn' });
          } else if (ev.type === 'tunnel-info' && ev.text) {
            if (!tunnelStarting) notifyApp(stripControl(ev.text), { kind: 'info' });
          } else if (ev.type === 'tunnel-exit') {
            tunnelExited = true;
            console.error(c.red(`${ev.message || 'Tunnel stopped.'} Nothing is shared any more; restart tether.`));
            shutdownWorker(1);
          }
        },
        onEnd: async () => {
          if (stopping || tunnelExited || reconnecting) return;
          reconnecting = true;
          try {
            await sleep(250);
            if (stopping || tunnelExited) return;
            curHub = await ensureHubDaemon();
            const re = await hubLib.registerWithHub(curHub.desc, {
              requestedId: sessionId,
              project: registry.current().active || null,
              folder: folderName,
              cwd: settings.cwd,
              pid: process.pid,
              readOnly: !!settings.readOnly,
              isolated: !!settings.isolated,
              port: wInfo.port,
              token: wInfo.token,
            });
            sessionId = re.id;
            liveSessions = Array.isArray(re.sessions) ? re.sessions : [];
            if (supFile) await hubLib.updateHubSession(curHub.desc, sessionId, { supervisorFile: supFile });
            logEvent('config', `reconnected to hub daemon (pid ${curHub.desc.pid})`, `session ${sessionId}`);
            attachEvents();
          } catch (e) {
            if (!stopping) console.error(c.red(`Lost connection to tether hub daemon (${e.message}). Restart tether.`));
          } finally {
            reconnecting = false;
          }
        },
      });
    };
    attachEvents();

    const shutdownWorker = async (code = 0) => {
      if (stopping) return;
      stopping = true;
      console.log(c.dim(`\n  Stopping session "${sessionId}"${GLYPHS.ellipsis}`));
      if (sessionState) sessionState.close();
      if (usageTracker) usageTracker.flush();
      if (notifier) notifier.close();
      if (eventSub) eventSub.close();
      await hubLib.unregisterFromHub(curHub.desc, sessionId);
      await supervisor.close();
      await workerServer.close();
      registry.stop();
      closeInput();
      setTimeout(() => process.exit(code), 300).unref();
    };
    process.on('SIGINT', () => shutdownWorker(0));
    process.on('SIGTERM', () => shutdownWorker(0));
    return;
  }

  let approvalCode = newApprovalCode();
  let publicUrl = settings.tunnel === 'none' ? `http://127.0.0.1:${settings.port}` : settings.publicUrl;
  const hub = null;

  usageTracker = createUsageTracker({ sessionId: settings.session || registry.current().active || 'standalone', file: metricsFile, persist: true });
  const { server, oauth, tools: toolRegistry } = createServer({
    config: settings, registry, log, approve, approveCommand, supervisor, hub, admissionGate, usage: usageTracker,
    onUsage: (proj) => recordProjectUsage(proj, usageFile),
    stateFile: path.join(STATE_DIR, 'oauth.json'),
    requestLog: path.join(STATE_DIR, 'requests.log'),
    approvalCode: () => approvalCode,
    getBase: () => publicUrl || `http://127.0.0.1:${settings.port}`,
    allowLoopbackRedirects: settings.tunnel === 'none',
    onApproved: (name) => {
      approvalCode = newApprovalCode();
      linked = true;
      pendingConnect?.abort();
      sessionState.touchActivity({ clientName: stripControl(name || 'App') });
      note(c.green(GLYPHS.ok), `${stripControl(name || 'App')} approved`);
      notifyApp(`${stripControl(name || 'App')} connected`, { kind: 'ok' });
      refreshHome();
    },
    onSignedOut: (name) => {
      linked = !banner.needsFullSteps(oauth.connections());
      sessionState.syncConnections(oauth.connections(), { isConnected: linked });
      note(c.yellow(GLYPHS.ring), `${stripControl(name)} signed out`);
      notifyApp(`${stripControl(name)} signed out`, { kind: 'warn' });
    },
    onCallStart: ({ name, project, clientName, background }) => {
      linked = true;
      return sessionState.startCall({ name, project, clientName, background });
    },
    // One line per action, so a stall can be read off this window: silence while Gemini says "Connecting" means
    // Gemini sent nothing. Turn off with "activity": false in the config (internal session tracking stays active).
    onCall: ({ callId, name, project, target, clientName, ms, error }) => {
      const isIdle = idleWait(name);
      sessionState.finishCall(callId, { name, clientName, idle: isIdle });
      activity.publish({ name, project, target, ms, error, idle: isIdle });
    },
    onActive: (name) => {
      linked = true;
      sessionState.touchActivity({ clientName: stripControl(name) });
      note(c.green(GLYPHS.dot), `${stripControl(name)} connected`);
    },
  });

  accessOf = toolRegistry.accessOf;
  server.on('error', (e) => fail(e.code === 'EADDRINUSE' ? `Port ${settings.port} is busy. Is tether already running? (or use --port)` : `Cannot listen on 127.0.0.1:${settings.port}: ${e.message}`));
  await new Promise((r) => server.listen(settings.port, '127.0.0.1', r));
  if (hub) await hub.listen(0);
  if (supervisorEnabled) await supervisor.listen(0);
  hubText = `127.0.0.1:${settings.port}`;
  if (movedSettings) console.log(c.dim(`  (neon-bridge is now tether: settings moved to ${movedSettings})`));
  showProjects(registry.current().projects, registry.current().errors);
  started = true;
  if (!settings.only) registry.watch();

  conn = () => ({ url: `${publicUrl || `http://127.0.0.1:${settings.port}`}/mcp`, dedicatedUrl: '', code: approvalCode, known: oauth.connections(), first: true });
  rotateCode = async expected => {
    if (expected && expected !== approvalCode) return;
    approvalCode = newApprovalCode();
    audit({ kind: 'auth', what: 'code refreshed' });
    refreshHome();
  };
  function ready(url) {
    publicUrl = url;
    oauth.useIssuer(publicUrl);
    sessionState.syncConnections(oauth.connections(), { isConnected: !banner.needsFullSteps(oauth.connections()) });
    if (hub) hub.writeDescriptor();
    printHeader();
    showInitialConnect();
  }

  let tunnel = null;
  let stopping = false;
  async function shutdown(code = 0) {
    if (stopping) return;
    stopping = true;
    console.log(c.dim(`\n  Stopping${GLYPHS.ellipsis}`));
    if (sessionState) sessionState.close();
    if (usageTracker) usageTracker.flush();
    if (notifier) notifier.close();
    if (oauth) { try { oauth.flush(); } catch {} }
    if (tunnel) tunnel.stop();
    registry.stop();
    if (hub) await hub.close();
    await supervisor.close();
    server.close();
    closeInput();
    setTimeout(() => process.exit(code), 500).unref();
  }
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));

  if (settings.tunnel === 'none') { ready(publicUrl); return; }
  showTunnelProgress();
  try {
    tunnel = await startTunnel(settings, {
      onReady: ready,
      onInfo: (t) => { if (!tunnelStarting) notifyApp(stripControl(t), { kind: 'info' }); },
      onExit: (m) => { console.error(c.red(`${m} Nothing is shared any more; restart tether.`)); shutdown(1); },
      audit,
    });
  } catch (e) {
    console.error(c.red(e.message));
    shutdown(1);
  }
}

const argv = process.argv.slice(2);
if (argv[0] === '--help' || argv[0] === '-h') console.log(require('./lib/cli').HELP);
else if (argv.length && !argv[0].startsWith('-')) {
  Promise.resolve(runExternalCli(argv[0], argv.slice(1), DEFAULT_CONFIG_FILE)).catch((e) => fail(e && e.message ? e.message : String(e)));
} else start(argv).catch((e) => { console.error(e); process.exit(1); });
