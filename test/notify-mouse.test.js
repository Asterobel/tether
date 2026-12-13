'use strict';
require('./_env');
// Regression tests for:
// 1. Notification ownership & lifecycle isolation (Home vs app-wide vs Settings/Commands scopes)
// 2. Geometry-aware mouse hit testing across split panels (Settings, Projects, Multi-select)
const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { createNotificationCenter } = require('../lib/notify');
const palette = require('../lib/palette');
const frame = require('../lib/frame');
const { chooseProject } = require('../lib/projects');
const { createTerminalIO } = require('../lib/prompt');
const { plain } = require('../lib/ui');
const { VScreen } = require('./helpers/vscreen');

const tick = (ms = 25) => new Promise((r) => setTimeout(r, ms));

function fakeTerm(cols = 100, rows = 24, fullscreen = true) {
  const input = new PassThrough();
  const output = new PassThrough();
  const vs = new VScreen({ rows, columns: cols });
  let writes = 0;
  output.on('data', (d) => {
    writes++;
    vs.write(d.toString());
  });
  output.columns = cols;
  output.rows = rows;
  output.tetherFullscreen = fullscreen;
  return { input, output, vs, text: () => vs.visible().join('\n'), writes: () => writes };
}

function makeFakeClock() {
  let nowMs = 10_000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => nowMs,
    setTimer(fn, delay) {
      const id = nextId++;
      const entry = { id, fn, at: nowMs + delay, cleared: false };
      timers.set(id, entry);
      return { id, unref() {} };
    },
    clearTimer(handle) {
      if (handle && timers.has(handle.id)) {
        timers.get(handle.id).cleared = true;
        timers.delete(handle.id);
      }
    },
    advance(ms) {
      nowMs += ms;
      for (const [id, entry] of [...timers.entries()]) {
        if (!entry.cleared && entry.at <= nowMs) {
          timers.delete(id);
          entry.fn();
        }
      }
    },
    pendingCount: () => timers.size,
  };
}

test('NotificationCenter isolates Settings/Commands scopes from Home and preserves app-wide and Home notifications', () => {
  const clock = makeFakeClock();
  const homeChanges = [];
  const center = createNotificationCenter({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onChange: (n) => homeChanges.push(n ? `${n.scope}:${n.text}` : null),
  });

  // Legitimate app-wide notification persists across overlay lifecycle
  center.show('Starting Cloudflare Quick tunnel...', { kind: 'info', ttlMs: Infinity, scope: 'app' });
  assert.equal(center.get().text, 'Starting Cloudflare Quick tunnel...');
  assert.equal(center.get().scope, 'app');

  // Independent Home notification takes foreground without erasing app-wide notification
  center.show('Switched active project to demo', { kind: 'ok', ttlMs: 3000, scope: 'home' });
  assert.equal(center.get().text, 'Switched active project to demo');
  assert.equal(center.get().scope, 'home');

  // Settings & Commands child scopes never touch Home/app channels
  const settingsEvents = [];
  const settingsScope = center.createScope('settings', { onChange: (n) => settingsEvents.push(n ? n.text : null) });
  const commandsEvents = [];
  const commandsScope = settingsScope.createChildScope('commands', { onChange: (n) => commandsEvents.push(n ? n.text : null) });

  settingsScope.show('Approval mode set to auto', { kind: 'ok', ttlMs: 3000 });
  commandsScope.show('Command completed', { kind: 'ok', ttlMs: 3000 });
  assert.equal(settingsScope.get().text, 'Approval mode set to auto');
  assert.equal(commandsScope.get().text, 'Command completed');
  assert.equal(center.get().text, 'Switched active project to demo', 'Home notification is untouched by Settings/Commands');
  assert.equal(center.scopeCount, 2);

  // Disposing Settings recursively disposes Commands and cancels their timers immediately
  settingsScope.dispose();
  assert.equal(settingsScope.disposed, true);
  assert.equal(commandsScope.disposed, true);
  assert.equal(settingsScope.hasTimer, false);
  assert.equal(commandsScope.hasTimer, false);
  assert.equal(center.hasScopeTimer(), false);
  assert.equal(center.scopeCount, 0);

  // Delayed async callback targeting disposed scopes is a strict no-op
  const beforeSettingsCount = settingsEvents.length;
  const beforeCommandsCount = commandsEvents.length;
  assert.equal(settingsScope.show('Late Settings callback', { kind: 'error' }), null);
  assert.equal(commandsScope.show('Late Command result', { kind: 'ok' }), null);
  assert.equal(settingsEvents.length, beforeSettingsCount);
  assert.equal(commandsEvents.length, beforeCommandsCount);
  assert.equal(center.get().text, 'Switched active project to demo');

  // When transient Home notification expires, persistent app-wide notification is restored automatically
  clock.advance(3000);
  assert.equal(center.get().text, 'Starting Cloudflare Quick tunnel...');
  assert.equal(center.get().scope, 'app');
  assert.equal(clock.pendingCount(), 0);
  center.close();
});

test('Settings & Commands notifications never leak onto Home on Esc, rapid reopen, failed commands, or delayed async completion', async () => {
  const center = createNotificationCenter();
  center.show('Home notice intact', { kind: 'ok', ttlMs: Infinity, scope: 'home' });

  let resolveSlowCli;
  const t = fakeTerm(100, 24, true);
  const sample = [
    { id: 'setting-a', kind: 'setting', label: 'Approval Mode', value: 'ask', onToggle: () => 'Approval mode set to auto' },
    { id: 'help', kind: 'action', label: 'Help', description: 'Open help' },
  ];

  // 1. Toggle a setting -> notice appears inside Settings, never touches Home
  let p = palette.openPalette({
    commands: sample,
    title: 'Settings',
    allowCli: true,
    createNoticeScope: (name, opts) => center.createScope(name, opts),
    onRunCli: ({ commandLine }) => {
      if (commandLine.includes('fail')) return { ok: false, error: 'Command failed badly', lines: ['Command failed badly'] };
      if (commandLine.includes('slow')) return new Promise((r) => { resolveSlowCli = r; });
      return { ok: true, summary: 'Status checked', lines: ['Status checked'] };
    },
    input: t.input,
    output: t.output,
    color: false,
  });
  await tick();
  t.input.write('\r'); // toggle Approval Mode
  await tick();
  assert.match(t.text(), /Approval mode set to auto/);
  assert.equal(center.get().text, 'Home notice intact');

  // 2. Open Commands -> run succeeding command -> notice shown in Commands -> Esc exits Commands (clears Commands scope)
  t.input.write('/');
  await tick();
  for (const ch of 'status') t.input.write(ch);
  await tick();
  t.input.write('\r');
  await tick();
  assert.match(t.text(), /Status checked/);
  assert.equal(center.get().text, 'Home notice intact');

  // Run failing command -> error notice shown in Commands
  t.input.write('\x15'); // Ctrl+U
  for (const ch of 'list') t.input.write(ch);
  await tick();
  t.input.write('\r');
  await tick();

  // Esc out of Commands, then Esc out of Settings
  t.input.write('\x1b');
  await tick(70);
  assert.doesNotMatch(t.text(), /Status checked/, 'Commands notification dismissed when leaving Commands');
  t.input.write('\x1b');
  await tick(70);
  assert.equal(await p, null);

  // Home retains ONLY its own notification; zero Settings/Commands timers remain
  assert.equal(center.get().text, 'Home notice intact');
  assert.equal(center.scopeCount, 0);
  assert.equal(center.hasScopeTimer(), false);

  // 3. Reopening Settings does NOT resurrect previous Settings/Commands notifications
  p = palette.openPalette({
    commands: sample,
    title: 'Settings',
    allowCli: true,
    createNoticeScope: (name, opts) => center.createScope(name, opts),
    onRunCli: () => new Promise((r) => { resolveSlowCli = r; }),
    input: t.input,
    output: t.output,
    color: false,
  });
  await tick();
  assert.doesNotMatch(t.text(), /Approval mode set to auto/);
  assert.doesNotMatch(t.text(), /Status checked/);

  // 4. Delayed async CLI result resolving while open, then Esc -> zero stale writes after Settings closes
  t.input.write('/');
  await tick();
  for (const ch of 'status') t.input.write(ch);
  await tick();
  t.input.write('\r');
  await tick();
  resolveSlowCli({ ok: true, summary: 'Done while open', lines: ['Done while open'] });
  await tick();
  t.input.write('\x1b');
  await tick(70);
  t.input.write('\x1b');
  await tick(70);
  assert.equal(await p, null);
  const writesAfterClose = t.writes();
  await tick(60);
  assert.equal(t.writes(), writesAfterClose, 'No stale timer or callback writes after Settings closes');
  assert.equal(center.get().text, 'Home notice intact');
  center.close();
});

test('Settings mouse hit testing: clicks and wheel inside Details, borders, gap, or Controls never move Settings selection', async () => {
  const t = fakeTerm(100, 24, true);
  const items = [
    { id: 'item0', label: 'Add Folders', description: 'First item description' },
    { id: 'item1', label: 'Projects', description: 'Second item description' },
    { id: 'item2', label: 'Connect an App', description: 'Third item description' },
    { id: 'item3', label: 'Help', description: 'Fourth item description' },
  ];
  const p = palette.openPalette({
    commands: items,
    title: 'Settings',
    input: t.input,
    output: t.output,
    color: false,
  });
  await tick();

  // Compute exact production regions for verification
  const mainWidth = Math.max(27, ...items.map((c) => frame.cellWidth(c.label) + 5));
  const m = frame.computeDashboardMetrics({ mainWidth, hasSide: true, rows: 24, cols: 100, fullscreen: true });
  assert.equal(m.split, true);
  const detailsCol = m.regions.sideTopContent.left + 2;
  const gapCol = m.mainW + 1;
  const borderCol = 1;
  const validCol = m.regions.mainContent.left + 2;
  const row0 = m.mainContentStartRow;
  const row1 = m.mainContentStartRow + 1;
  const row2 = m.mainContentStartRow + 2;
  const emptyRow = m.mainContentStartRow + 10;

  // Click inside Details on row2 -> MUST NOT move cursor from item0
  t.input.write(`\x1b[<0;${detailsCol};${row2}M`);
  await tick();
  assert.match(t.text(), /First item description/, 'Clicking Details must not change Settings cursor');

  // Wheel down inside Details -> MUST NOT scroll Settings list
  t.input.write(`\x1b[<65;${detailsCol};${row1}M`);
  await tick();
  assert.match(t.text(), /First item description/, 'Scrolling inside Details must not move Settings cursor');

  // Click on left border, inter-panel gap, empty row below items, and Controls row -> all no-ops
  t.input.write(`\x1b[<0;${borderCol};${row2}M`);
  t.input.write(`\x1b[<0;${gapCol};${row2}M`);
  t.input.write(`\x1b[<0;${validCol};${emptyRow}M`);
  t.input.write(`\x1b[<0;${validCol};${m.regions.controls.top}M`);
  await tick();
  assert.match(t.text(), /First item description/);

  // Right-click on valid item2 row -> MUST NOT select or activate
  t.input.write(`\x1b[<2;${validCol};${row2}M`);
  await tick();
  assert.match(t.text(), /First item description/);

  // Left-click inside Settings mainContent on row2 -> selects item2 (Connect an App)
  t.input.write(`\x1b[<0;${validCol};${row2}M`);
  await tick();
  assert.match(t.text(), /Third item description/);

  // Wheel up inside Settings mainContent -> moves to item1 (Projects)
  t.input.write(`\x1b[<64;${validCol};${row1}M`);
  await tick();
  assert.match(t.text(), /Second item description/);

  // Resize terminal -> hit rectangles recompute cleanly
  t.output.columns = 120;
  t.output.rows = 20;
  t.output.emit('tether-resize');
  await tick();
  const m2 = frame.computeDashboardMetrics({ mainWidth, hasSide: true, rows: 20, cols: 120, fullscreen: true });
  t.input.write(`\x1b[<0;${m2.regions.sideTopContent.left + 4};${m2.mainContentStartRow + 3}M`);
  await tick();
  assert.match(t.text(), /Second item description/, 'Post-resize Details click stays ignored');

  t.input.write('\r');
  const chosen = await p;
  assert.equal(chosen && chosen.id, 'item1');
});

test('Projects split panel mouse hit testing ignores clicks in Details and borders', async () => {
  const t = fakeTerm(100, 20, true);
  const io = createTerminalIO({ input: t.input, output: t.output, color: false });
  const projects = [
    { name: 'alpha', path: '/tmp/alpha', inactive: false, readOnly: false },
    { name: 'beta', path: '/tmp/beta', inactive: true, readOnly: true },
    { name: 'gamma', path: '/tmp/gamma', inactive: true, readOnly: true },
  ];
  const p = chooseProject({ io, projects });
  await tick();
  // Click inside Details (col 70, row 4 -> beta's row index) must not move cursor off alpha
  t.input.write('\x1b[<0;70;4M');
  await tick();
  assert.match(t.text(), /\/tmp\/alpha/);
  // Click inside Projects content on row 3 (beta) moves cursor to beta
  t.input.write('\x1b[<0;8;3M');
  await tick();
  assert.match(t.text(), /\/tmp\/beta/);
  t.input.write('\r');
  const picked = await p;
  assert.equal(picked && picked.name, 'beta');
  io.close();
});
