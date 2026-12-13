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
