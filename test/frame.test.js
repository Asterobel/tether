'use strict';
require('./_env');
// Deterministic rounded-panel layout geometry, spacing, border alignment, ASCII fallback,
// dynamic Notification subdivision & full-height Connections restoration, Controls priority, and Notifier lifecycle.
const test = require('node:test');
const assert = require('node:assert');
const frame = require('../lib/frame');
const screen = require('../lib/screen');
const { createNotifier } = require('../lib/notify');
const { createTheme, makeGlyphs, plain } = require('../lib/ui');

const t = createTheme(false);
const colorTheme = createTheme(true);
const EXAMPLE_HOST = ['tether', 'example', 'test'].join('.');
const EXAMPLE_URL = ['https', '://', EXAMPLE_HOST, '/mcp'].join('');

const MODEL = {
  version: '0.20.0',
  sessionId: 'tether',
  project: { name: 'tether', path: 'D:\\computer-science\\tether', readOnly: false },
  others: 23,
  modeText: 'Auto · Sandbox On',
  paused: false,
  connected: true,
  phase: 'ready',
  lastActive: 'Now',
  connections: [{ name: 'Google', since: 1000, used: 2000 }],
  tunnel: 'cloudflare',
  hasSupervisor: true,
  skillsCount: 1,
  interactive: true,
  url: EXAMPLE_URL,
  code: 'ABCDE-FGHIJ',
};

const SIZES = [
  [30, 7],
  [40, 10],
  [60, 24],
  [80, 24],
  [90, 8],
  [120, 18],
  [135, 18],
  [160, 40],
];

test('renderPanel: exact deterministic outer width, height, rounded corners, embedded title, and 1-cell interior padding', () => {
  const lines = frame.renderPanel({
    title: 'Activity',
    meta: '(4)',
    rightTitle: 'live',
    lines: ['first row', 'second row with some text that is intentionally very long and must clip cleanly'],
    width: 44,
    height: 6,
    theme: t,
  });
  assert.strictEqual(lines.length, 6);
  for (const l of lines) {
    assert.strictEqual(frame.cellWidth(l), 44, `exact width 44: ${l}`);
  }
  assert.ok(lines[0].startsWith('╭─ Activity (4) '), `embedded title in top border: ${lines[0]}`);
  assert.ok(lines[0].endsWith(' live ─╮'), `rightTitle in top border: ${lines[0]}`);
  assert.strictEqual(lines[1], '│ first row                                │');
  assert.ok(lines[2].startsWith('│ second row ') && lines[2].endsWith('… │'));
  assert.strictEqual(lines[3], '│                                          │');
  assert.strictEqual(lines[4], '│                                          │');
  assert.strictEqual(lines[5], `╰${'─'.repeat(42)}╯`);
});

test('operation progress lasts until completion without polling or idle timers', () => {
  let timer;
  const n = createNotifier({ setTimer(fn, delay) { timer = { fn, delay }; return timer; } });
  n.show('Starting tunnel', { kind: 'info', ttlMs: Infinity });
  assert.equal(n.hasTimer, false);
  assert.equal(n.get().text, 'Starting tunnel');
  n.show('Tunnel established.', { kind: 'ok' });
  assert.equal(timer.delay, 3000);
  timer.fn();
  assert.equal(n.get(), null);
  assert.equal(n.hasTimer, false);
});

test('hstack and vstack preserve independent enclosed containers with 1-cell horizontal gap and 0 vertical gap', () => {
  const left = frame.renderPanel({ title: 'Left', lines: ['a', 'b'], width: 20, height: 5, theme: t });
  const rightTop = frame.renderPanel({ title: 'Top', lines: ['1'], width: 16, height: 3, theme: t });
  const rightBot = frame.renderPanel({ title: 'Bot', lines: ['2'], width: 16, height: 2, theme: t });
  const right = frame.vstack([rightTop, rightBot], 0);
  assert.strictEqual(right.length, 5);
  const joined = frame.hstack([left, right], 1);
  assert.strictEqual(joined.length, 5);
  for (const row of joined) {
    assert.strictEqual(frame.cellWidth(row), 20 + 1 + 16);
    assert.strictEqual(row[20], ' ', 'exactly 1-cell horizontal gutter between independent panels');
  }
  assert.strictEqual(joined[0][19], '╮');
  assert.strictEqual(joined[0][21], '╭');
  assert.strictEqual(joined[4][19], '╯');
  assert.strictEqual(joined[4][21], '╰');
  assert.strictEqual(joined[4][36], '╯');
});

test('dashboard geometry across all target terminal sizes (30x7 through 160x40): no overflow, aligned outer edges', () => {
  const events = [
    '14:44:51  ✓ read_file  lib/frame.js  4ms',
    '14:44:52  ✓ edit_file  lib/screen.js  9ms',
  ];
  for (const [cols, rows] of SIZES) {
    for (const notif of [null, { kind: 'ok', title: 'Notification', text: 'Saved setting', count: 1 }]) {
      const out = screen.layoutHome({ model: MODEL, events, notification: notif, rows, cols, theme: t });
      assert.ok(out.length <= rows, `${cols}x${rows}: height ${out.length} <= ${rows}`);
      for (const l of out) {
        assert.ok(frame.cellWidth(l) <= cols, `${cols}x${rows}: line width ${frame.cellWidth(l)} <= ${cols}: "${plain(l)}"`);
      }
      if (cols >= 40 && rows >= 10) {
        const expectedW = cols - 1;
        for (const l of out) {
          assert.strictEqual(frame.cellWidth(l), expectedW, `${cols}x${rows}: outer panel alignment ${frame.cellWidth(l)} === ${expectedW}`);
        }
      }
    }
  }
});

test('dynamic Notification: zero reserved space when null; subdivides right column without moving Header, Activity, or Controls; restores Connections to full height', () => {
  const cols = 120;
  const rows = 18;
  const events = ['14:44:51  ✓ read_file  lib/frame.js  4ms'];

  const before = screen.layoutHome({ model: MODEL, events, notification: null, rows, cols, theme: t });
  const mBefore = frame.computeDashboardMetrics({ headerModel: MODEL, hasSide: true, notification: null, rows, cols, theme: t, fullscreen: true });
  assert.strictEqual(mBefore.split, true);
  assert.strictEqual(mBefore.notifPlacement, 'none');
  assert.strictEqual(mBefore.notifH, 0);
  assert.strictEqual(mBefore.sideTopH, mBefore.bodyH, 'Connections occupies full right-column height when no notification');
  assert.ok(!before.some((l) => l.includes('Notification')), 'no empty Notification box when inactive');
  assert.ok(before.some((l) => plain(l).includes('Status')), 'Status panel rendered on right column');
  assert.ok(!before.some((l) => plain(l).includes('Connections')), 'Connections renamed to Status');

  const notif = { kind: 'ok', title: 'Notification', text: 'Switched active project to tether', count: 1 };
  const during = screen.layoutHome({ model: MODEL, events, notification: notif, rows, cols, theme: t });
  const mDuring = frame.computeDashboardMetrics({ headerModel: MODEL, hasSide: true, notification: notif, rows, cols, theme: t, fullscreen: true });
  assert.strictEqual(mDuring.notifPlacement, 'side');
  assert.ok(mDuring.notifH >= 3);
  assert.strictEqual(mDuring.sideTopH + mDuring.notifH, mDuring.bodyH, 'Connections + Notification === bodyH');
  assert.strictEqual(mDuring.headLines.length, mBefore.headLines.length, 'Header height unchanged');
  assert.strictEqual(mDuring.mainW, mBefore.mainW, 'Activity width unchanged');
  assert.strictEqual(mDuring.mainPanelH, mBefore.mainPanelH, 'Activity height unchanged');
  assert.strictEqual(mDuring.controlsH, mBefore.controlsH, 'Controls height unchanged');
  assert.deepStrictEqual(during.slice(0, mBefore.headLines.length), before.slice(0, mBefore.headLines.length), 'Header rows byte-identical');
  for (let r = mBefore.headLines.length; r < mBefore.headLines.length + mBefore.bodyH; r++) {
    assert.strictEqual(
      during[r].slice(0, mBefore.mainW),
      before[r].slice(0, mBefore.mainW),
      `Activity row ${r} unaffected by notification`,
    );
  }
  assert.ok(during.some((l) => l.includes('╭─ Notification ')), 'Notification panel rendered independently');

  const after = screen.layoutHome({ model: MODEL, events, notification: null, rows, cols, theme: t });
  assert.deepStrictEqual(after, before, 'dismissal restores identical full-height Connections layout');
});

test('Home Controls ordering and priority dropping: / Settings -> u Projects -> p Pause (or r Resume) -> h Help -> ctrl+c Quit', () => {
  const running = screen.homeControlsFor({ paused: false, hasSupervisor: true, interactive: true, hasNotification: false });
  assert.deepStrictEqual(running.map(([k, l]) => `${k} ${l}`), [
    '/ Settings',
    'u Projects',
    'p Pause',
    'h Help',
    'ctrl+c Quit',
  ]);

  const paused = screen.homeControlsFor({ paused: true, hasSupervisor: true, interactive: true, hasNotification: false });
  assert.deepStrictEqual(paused.map(([k, l]) => `${k} ${l}`), [
    '/ Settings',
    'u Projects',
    'r Resume',
    'h Help',
    'ctrl+c Quit',
  ]);

  const narrowRunning = plain(frame.controlBar(running, { width: 45, theme: colorTheme }));
  assert.ok(narrowRunning.includes('/ Settings'), `keeps / Settings: ${narrowRunning}`);
  assert.ok(narrowRunning.includes('Ctrl + C Quit'), `keeps Ctrl + C Quit: ${narrowRunning}`);
  assert.ok(narrowRunning.includes('U Projects'), `keeps U Projects over H/P: ${narrowRunning}`);
  assert.ok(!narrowRunning.includes('H Help'), `drops H Help first: ${narrowRunning}`);
  assert.ok(!narrowRunning.includes('P Pause'), `drops P Pause before U Projects: ${narrowRunning}`);

  const narrowPaused = plain(frame.controlBar(paused, { width: 42, theme: colorTheme }));
  assert.ok(narrowPaused.includes('R Resume'), `paused state pins R Resume even on tight width: ${narrowPaused}`);
  assert.ok(narrowPaused.includes('/ Settings'));
  assert.ok(narrowPaused.includes('Ctrl + C Quit'));

  const styled = frame.controlBar(running, { width: 100, theme: colorTheme });
  assert.ok(styled.includes('\x1b[36m/\x1b[0m Settings'));
  assert.ok(styled.includes('\x1b[36mU\x1b[0m Projects'));
  assert.ok(styled.includes('\x1b[36mCtrl + C\x1b[0m Quit'));
});

test('createNotifier: coalesces identical consecutive messages, auto-expires with single unref timer, dismisses cleanly with zero idle timers', () => {
  let fakeNow = 10_000;
  const timers = new Map();
  let nextId = 1;
  const changes = [];
  const n = createNotifier({
    now: () => fakeNow,
    setTimer: (fn, ms) => {
      const id = nextId++;
      const handle = { id, fn, ms, unrefCalled: false, unref() { this.unrefCalled = true; } };
      timers.set(id, handle);
      return handle;
    },
    clearTimer: (h) => { if (h) timers.delete(h.id); },
    onChange: (snap) => changes.push(snap),
  });

  assert.strictEqual(n.active, false);
  assert.strictEqual(n.hasTimer, false);

  n.show('Saved', { kind: 'ok' });
  assert.strictEqual(n.active, true);
  assert.strictEqual(n.hasTimer, true);
  assert.strictEqual(timers.size, 1);
  assert.strictEqual([...timers.values()][0].unrefCalled, true);
  assert.strictEqual(n.get().count, 1);

  fakeNow += 500;
  n.show('Saved', { kind: 'ok' });
  assert.strictEqual(timers.size, 1, 'still only 1 timer after coalescing');
  assert.strictEqual(n.get().count, 2);

  const onlyTimer = [...timers.values()][0];
  timers.clear();
  onlyTimer.fn();
  assert.strictEqual(n.active, false);
  assert.strictEqual(n.hasTimer, false);
  assert.strictEqual(n.get(), null);

  n.show('Warning', { kind: 'warn' });
  assert.strictEqual(n.active, true);
  assert.strictEqual(n.dismiss(), true);
  assert.strictEqual(n.active, false);
  assert.strictEqual(timers.size, 0);
  assert.strictEqual(n.dismiss(), false);

  n.show('Before close');
  n.close();
  assert.strictEqual(timers.size, 0);
  assert.strictEqual(n.show('After close'), null);
});

test('ASCII fallback tokens are all single-cell printable ASCII', () => {
  const ascii = makeGlyphs(true);
  for (const [k, v] of Object.entries(ascii)) {
    assert.ok(/^[\x20-\x7e]+$/.test(v), `ASCII fallback for ${k} must be printable ASCII: ${JSON.stringify(v)}`);
    if (['tl', 'tr', 'bl', 'br', 'hline', 'gutter', 'jT', 'jB', 'jL', 'jR', 'jX'].includes(k)) {
      assert.strictEqual(v.length, 1, `border glyph ${k} must be 1 cell wide`);
    }
  }
});

test('renderHeaderPanel styles Tether bold and version meta dim in normal, compact, and borderless modes', () => {
  const m = { ...MODEL, version: '0.19.1' };
  for (const opts of [{ width: 80, theme: colorTheme }, { width: 80, theme: colorTheme, compact: true }, { width: 80, theme: colorTheme, borderless: true }]) {
    const topLine = frame.renderHeaderPanel(m, opts)[0];
    assert.ok(topLine.includes(colorTheme.bold('Tether')), 'Tether label is bold');
    assert.ok(topLine.includes(colorTheme.dim('(0.19.1)')), 'version meta is dim gray');
    assert.ok(!topLine.includes(colorTheme.bold('Tether (0.19.1)')), 'version is not bolded inside title');
  }
});

test('shared fullscreen geometry: Home, Settings, Projects, File Browser, Help, Connect, Setup, and Skills occupy identical outer dimensions across all 9 target sizes', async () => {
  const { buildFixtures, createRenderers } = require('../scripts/preview-tui');
  const fx = buildFixtures();
  const renderers = createRenderers(fx);
  const allSizes = [
    [30, 7], [40, 10], [60, 24], [80, 24], [90, 8],
    [120, 18], [135, 18], [160, 40], [200, 48],
  ];
  const primaryScreens = ['home', 'palette', 'projects', 'picker', 'help', 'connect', 'setup-review', 'skills'];
  for (const [cols, rows] of allSizes) {
    const expectedW = frame.outerWidth(cols);
    for (const name of primaryScreens) {
      const lines = await renderers[name](cols, rows, t, false);
      assert.strictEqual(lines.length, rows, `${name} at ${cols}x${rows}: height ${lines.length} === ${rows}`);
      for (let i = 0; i < lines.length; i++) {
        const w = frame.cellWidth(lines[i]);
        assert.ok(w <= cols, `${name} at ${cols}x${rows} row ${i}: width ${w} <= ${cols}`);
        if (rows >= 10 && i < lines.length - 1) {
          assert.strictEqual(w, expectedW, `${name} at ${cols}x${rows} row ${i}: outer width ${w} === ${expectedW}`);
        }
      }
      // Controls stay anchored at the bottom of the viewport.
      const bottomBand = plain(lines.slice(-3).join('\n'));
      assert.ok(
        /Controls|Esc|Quit|Navigate|Select|Back|Close|Enter/.test(bottomBand),
        `${name} at ${cols}x${rows}: controls anchored at bottom`,
      );
    }
  }
});

test('Settings Commands reserves rows from main body without moving Controls, and preserves selection/scroll across resize', async () => {
  const { PassThrough } = require('node:stream');
  const palette = require('../lib/palette');
  const { VScreen } = require('./helpers/vscreen');
  const cmds = Array.from({ length: 20 }, (_, i) => ({
    id: `item-${i}`, kind: 'action', label: `Option ${String(i + 1).padStart(2, '0')}`,
    category: 'Settings', description: `Description for option ${i + 1}.`,
  }));
  const input = new PassThrough();
  const output = new PassThrough();
  output.columns = 120;
  output.rows = 24;
  output.tetherFullscreen = true;
  let vs = new VScreen({ rows: 24, columns: 120 });
  output.on('data', (d) => vs.write(d.toString()));

  const p = palette.openPalette({ commands: cmds, title: 'Settings', input, output, color: false });
  await new Promise((r) => setTimeout(r, 25));

  const baseFrame = vs.visible();
  assert.strictEqual(baseFrame.length, 24);
  const ctrlRowBefore = baseFrame.findIndex((l) => l.includes('╭─ Controls'));
  assert.strictEqual(ctrlRowBefore, 21, 'Controls starts at row 21 of 24');
  const expectedW = frame.outerWidth(120);
  assert.strictEqual(frame.cellWidth(baseFrame[0].trimEnd()), expectedW);
  assert.strictEqual(frame.cellWidth(baseFrame[23].trimEnd()), expectedW);

  // Move selection down to item 12 so scrolling activates on smaller height.
  for (let i = 0; i < 12; i++) input.write('\x1b[B');
  await new Promise((r) => setTimeout(r, 25));

  // Open Commands: Controls MUST stay at row 21 while Commands appears right above it (rows 18..20).
  input.write('/');
  await new Promise((r) => setTimeout(r, 25));
  const cmdFrame = vs.visible();
  assert.strictEqual(cmdFrame.findIndex((l) => l.includes('╭─ Controls')), 21, 'Controls stays anchored at row 21 with Commands open');
  assert.strictEqual(cmdFrame.findIndex((l) => l.includes('╭─ Commands')), 18, 'Commands sits directly above Controls');

  // Close Commands with Esc: Controls stays at row 21 and full body height is restored.
  input.write('\x1b');
  await new Promise((r) => setTimeout(r, 70));
  const afterClose = vs.visible();
  assert.strictEqual(afterClose.findIndex((l) => l.includes('╭─ Controls')), 21, 'Controls stays anchored at row 21 after Commands closes');
  assert.strictEqual(afterClose.findIndex((l) => l.includes('╭─ Commands')), -1);

  // Resize taller (160x40): expands to 40 rows, preserves selected Option 13.
  output.columns = 160;
  output.rows = 40;
  output.tetherFrame = [];
  vs = new VScreen({ rows: 40, columns: 160 });
  output.emit('tether-resize');
  await new Promise((r) => setTimeout(r, 25));
  const tallFrame = vs.visible();
  assert.strictEqual(tallFrame.findIndex((l) => l.includes('╭─ Controls')), 37, 'Controls re-anchors to bottom of 40-row viewport');
  assert.strictEqual(frame.cellWidth(tallFrame[0].trimEnd()), frame.outerWidth(160));
  assert.match(tallFrame.join('\n'), /Description for option 13\./, 'Selection preserved across resize');

  // Resize shorter (80x12): bounded scrolling keeps Option 13 selected and visible.
  output.columns = 80;
  output.rows = 12;
  output.tetherFrame = [];
  vs = new VScreen({ rows: 12, columns: 80 });
  output.emit('tether-resize');
  await new Promise((r) => setTimeout(r, 25));
  const shortFrame = vs.visible();
  assert.strictEqual(shortFrame.findIndex((l) => l.includes('╭─ Controls')), 9, 'Controls anchored at bottom of 12-row viewport');
  assert.match(shortFrame.join('\n'), /Option 13/, 'Highlighted entry remains visible on shrink');
  assert.match(shortFrame.join('\n'), /Description for option 13\./, 'Details stay synced on shrink');

  input.write('\x1b');
  await new Promise((r) => setTimeout(r, 70));
  assert.strictEqual(await p, null);
});

test('compact confirmation dialogs stay content-sized while primary Setup screens expand to full viewport', () => {
  const { choiceFrame } = require('../lib/prompt');
  const confirmLines = choiceFrame({
    title: 'Disable Windows Sandbox?',
    items: [{ label: 'Cancel' }, { label: 'Disable Sandbox' }],
    index: 0, rows: 40, cols: 160, theme: t, confirmation: true,
  });
  const setupLines = choiceFrame({
    title: 'Review Setup',
    items: [{ label: 'Folders' }, { label: 'Finish Setup' }],
    index: 0, rows: 40, cols: 160, theme: t, setup: true,
  });
  assert.ok(confirmLines.length <= 12, `compact confirmation stays content-sized (${confirmLines.length} rows)`);
  assert.strictEqual(setupLines.length, 40, 'primary Setup screen expands to fill 40-row viewport');
});
