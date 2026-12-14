'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const screen = require('../lib/screen');
const { createTheme, plain } = require('../lib/ui');
const { resolvePolicy, modeSummary } = require('../lib/policy');

const t = createTheme(false);
const base = {
  version: '0.14.0', sessionId: 'tether', project: { name: 'tether', path: 'D:\\code\\tether', readOnly: false }, others: 23,
  modeText: 'auto \u00b7 sandbox on', paused: false, connected: true, url: 'https://tether.example.com/mcp', code: 'ABCDE-FGHIJ',
  hasSupervisor: true, interactive: true, cols: 80,
};
const RULE80 = '\u2500'.repeat(79);

test('running header: title, aligned rows, full-width rule, status; the hint line is separate', () => {
  const { top, hint } = screen.renderHeaderParts(base, t);
  assert.strictEqual(top[0], 'Tether (0.14.0)  Session tether', 'no blank row above the title');
  assert.strictEqual(top[1], 'Project  tether  D:\\code\\tether  +23 Read-Only');
  assert.strictEqual(top[2], 'Mode     auto \u00b7 sandbox on');
  assert.strictEqual(top[3], '', 'one blank line above the rule');
  assert.strictEqual(top[4], RULE80, 'a dim hairline rule across the width');
  assert.strictEqual(top[5], '\u25cf Ready', 'no blank line under the rule: its cell is the gap');
  assert.strictEqual(hint, '/ Settings   U Projects   P Pause   H Help   Ctrl + C Quit');
  assert.ok(hint.length <= 80, 'the whole hint line fits an 80-column window');
  assert.doesNotMatch(top.join('\n'), /127\.0\.0\.1|pid|config\.json|audit/, 'plumbing lives in help, not the header');
  assert.doesNotMatch(hint, /Resume/);
});

test('inline header (piped or plain): blank, top block, blank, hint', () => {
  const lines = screen.renderHeader(base, t);
  assert.strictEqual(lines[0], '');
  assert.strictEqual(lines[1], 'Tether (0.14.0)  Session tether');
  assert.strictEqual(lines[lines.length - 2], '');
  assert.match(lines[lines.length - 1], /^\/ Settings/);
});

test('paused header: the word "paused", no emoji-width glyph, and the hint offers resume', () => {
  const { top, hint } = screen.renderHeaderParts({ ...base, paused: true }, t);
  assert.strictEqual(top[top.length - 1], '\u25cb Paused');
  assert.match(hint, /R Resume/);
  assert.doesNotMatch(hint, /P Pause/);
  assert.ok(![...top.join('')].includes('\u23f8'), 'the pause emoji glyph is gone');
  assert.strictEqual(screen.renderHeaderParts({ ...base, paused: true, pausedNote: 'lunch' }, t).top.pop(), '\u25cb Paused \u00b7 lunch');
});

test('not-connected header hides URL and code, retains project, mode and the short hint line', () => {
  const { top, hint } = screen.renderHeaderParts({ ...base, connected: false }, t);
  const text = top.join('\n');
  assert.doesNotMatch(text, /https:|ABCDE-FGHIJ/);
  assert.match(text, /Project.*tether/);
  assert.strictEqual(hint, '/ Settings   U Projects   P Pause   H Help   Ctrl + C Quit');
  assert.doesNotMatch(text, /ready/);
});

test('pausing before any app is connected still shows status and the resume key', () => {
  const { top, hint } = screen.renderHeaderParts({ ...base, connected: false, paused: true }, t);
  assert.match(top[top.length - 1], /Paused/);
  assert.match(hint, /R Resume/);
});

test('without a terminal the header offers only keys that work', () => {
  const { hint } = screen.renderHeaderParts({ ...base, interactive: false }, t);
  assert.doesNotMatch(hint, /add folder|switch project/);
});

test('the hint line drops hints from the right on a narrow terminal but keeps / commands and ctrl+c', () => {
  const { hint } = screen.renderHeaderParts({ ...base, cols: 40 }, t);
  assert.ok(hint.length <= 40, hint);
  assert.match(hint, /\/ Settings/);
  assert.match(hint, /Ctrl \+ C Quit$/);
});

test('help lists keys and session details under a section rule, ending with the hint', () => {
  const lines = screen.renderHelp({ sessionId: 'tether', hub: '127.0.0.1:8787  pid 42', supervisor: '127.0.0.1:9001', configFile: '/h/config.json', auditFile: '/h/audit.log', cols: 80 }, t);
  const text = lines.join('\n');
  assert.match(lines[0], /^Help \u2500+$/);
  assert.strictEqual(lines[1], 'Shortcuts');
  for (const re of [/^Shortcuts$/m, /^ {2}\/ {10,}Settings$/m, /^ {2}H {5,}Help$/m, /^ {2}C {5,}Connect an App$/m, /^ {2}Ctrl \+ C {3,}Quit$/m, /^Diagnostics$/m, /Hub {9,}127\.0\.0\.1:8787 {2}pid 42/, /Supervisor {2,}127\.0\.0\.1:9001/, /Config {6,}\/h\/config\.json/, /Audit {7,}\/h\/audit\.log/]) assert.match(text, re);
  assert.strictEqual(lines[lines.length - 1], 'Esc Close   / Settings   A Add Folders   C Connect');
  assert.strictEqual(lines[lines.length - 2], '');
  assert.doesNotMatch(text, /T3 Code/, 'Help never renders removed T3 Code entries');
});

test('connect: the address and code in a quote gutter, Esc Back, r hidden when it cannot work', () => {
  const model = { url: 'https://tether.example.com/mcp', dedicatedUrl: 'https://tether.example.com/s/tether/mcp', code: 'ABCDE-FGHIJ', cols: 80, canRotate: true };
  const lines = screen.renderConnect(model, t);
  const text = lines.join('\n');
  assert.match(lines[0], /^Connect \u2500+$/);
  assert.notStrictEqual(lines[1], '', 'no blank line under the section rule');
  assert.match(text, /^ {2}\u2502 https:\/\/tether\.example\.com\/mcp$/m);
  assert.match(text, /^ {2}\u2502 Dedicated {2}https:\/\/tether\.example\.com\/s\/tether\/mcp$/m);
  assert.match(text, /^ {2}\u2502 Code {3}ABCDE-FGHIJ$/m);
  assert.match(text, /^Waiting for it to connect\u2026$/m);
  assert.doesNotMatch(text, /\x1b/);
  assert.strictEqual(lines[lines.length - 1], 'R New Code   Esc Back');
  assert.strictEqual(screen.renderConnect({ ...model, canRotate: false }, t).pop(), 'Esc Back');
  assert.match(screen.renderConnect({ ...model, connected: true }, t).join('\n'), /^\u2713 connected$/m);

  const on = createTheme(true);
  const codeLine = screen.renderConnect(model, on).find((line) => plain(line).includes('ABCDE-FGHIJ'));
  assert.ok(codeLine.includes(on.bold(on.accent(model.code))), 'the code is bold accent');
});

test('connect shows the quick-tunnel hint and revoke only when they apply, and no empty dedicated row', () => {
  const base = { url: 'https://x.example.com/mcp', dedicatedUrl: '', code: 'C', cols: 80 };
  const plainOf = (m) => screen.renderConnect(m, t).join('\n');
  const first = plainOf({ ...base, tunnel: 'cloudflare', known: [] });
  assert.doesNotMatch(first, /tether revoke/, 'revoke is only shown once an app is known');
  assert.doesNotMatch(first, /temporary/);
  assert.doesNotMatch(first, /Dedicated/);
  const quick = plainOf({ ...base, tunnel: 'quick', known: [{}] });
  assert.match(quick, /temporary .* tether setup/);
  assert.match(quick, /tether revoke/);
});

test('mode text comes from the active project policy and shows only non-default overrides', () => {
  const ask = resolvePolicy({ mode: 'ask' }, { commit: 'auto' });
  assert.strictEqual(modeSummary(ask, 'ask', { sandboxActive: true, sandboxSupported: true }), 'ask (commit:auto) \u00b7 sandbox on');
  assert.strictEqual(modeSummary(resolvePolicy({ mode: 'auto' }), 'auto', { sandboxActive: true, sandboxSupported: true }), 'auto \u00b7 sandbox on');
  // Legacy approveTasks=true (the default) must not leak into an auto-mode screen.
  const auto = { name: 'p', policy: resolvePolicy({ mode: 'auto', approveTasks: true }) };
  assert.strictEqual(screen.modeValue(auto, { mode: 'auto', sandboxActive: true, sandboxSupported: true }), 'Auto \u00b7 Sandbox On');
  const perProject = { name: 'p', policy: resolvePolicy({ mode: 'ask' }, { task: 'auto' }) };
  assert.strictEqual(screen.modeValue(perProject, { mode: 'ask', sandboxActive: false, sandboxSupported: true }), 'Ask (task:auto) \u00b7 Sandbox Off');
});

test('approval prompt: section rule, what and where, the command in a gutter, the same choices as before, No by default', () => {
  const o = { project: 'tether', command: 'npm test', cwd: 'D:\\code\\tether', exact: 'npm test', allowPrefix: 'npm *' };
  const lines = screen.renderApproval(o, { theme: t, cols: 80 });
  const text = lines.join('\n');
  assert.match(lines[0], /^Run command \[tether\] \u2500+$/);
  assert.strictEqual(lines[1], 'Asks to run a shell command in D:\\code\\tether');
  assert.strictEqual(lines[2], '\u254c'.repeat(79));
  assert.match(text, /^ {2}\u2502 npm test$/m);
  assert.match(text, /^Allow this\?$/m);
  assert.match(text, /^Y {2}Yes, run once$/m);
  assert.match(text, /^A {2}Yes, and always allow "npm test"$/m);
  assert.match(text, /^P {2}Yes, and always allow "npm \*"$/m);
  assert.match(text, /^N {2}No \(Default\)$/m, 'Enter and Esc deny, so No is the default');
  assert.strictEqual(lines[lines.length - 1], 'Esc Decline');
  assert.doesNotMatch(screen.renderApproval({ ...o, allowPrefix: null }, { theme: t }).join('\n'), /^P /m);
  const evil = screen.renderApproval({ ...o, command: 'a\x1b[2Jb' }, { theme: t, clean: (x) => String(x).replace(/[\u0000-\u001f]/g, '?') }).join('\n');
  assert.ok(!evil.includes('\x1b'));
  const text2 = screen.renderApprovalText('Commit 2 files', { theme: t, cols: 80 }).join('\n');
  assert.match(text2, /^ {2}\u2502 Commit 2 files$/m);
  assert.match(text2, /^N {2}No \(Default\)$/m);
});

test('approval answers: only y/a/p/n answer; Enter and Esc deny; stray keys never approve', () => {
  const cmd = { allowPrefix: 'npm *' };
  const key = (str, name) => screen.approvalAnswer({ str, name }, cmd);
  assert.strictEqual(key('y'), 'once');
  assert.strictEqual(key('a'), 'exact');
  assert.strictEqual(key('p'), 'prefix');
  assert.strictEqual(key('n'), 'deny');
  assert.strictEqual(key('', 'return'), 'deny');
  assert.strictEqual(key('', 'escape'), 'deny');
  assert.strictEqual(key('x'), null, 'a stray key neither approves nor denies');
  assert.strictEqual(screen.approvalAnswer({ str: 'p' }, { allowPrefix: null }), null, 'p is not offered without a prefix rule');
  assert.strictEqual(screen.approvalAnswer({ str: 'y' }, null), true);
  assert.strictEqual(screen.approvalAnswer({ str: 'n' }, null), false);
  // Line mode (piped stdin) keeps the old rule: anything else denies.
  const line = (l, c = cmd) => screen.approvalAnswer({ line: l }, c);
  assert.strictEqual(line('y'), 'once');
  assert.strictEqual(line(' A '), 'exact');
  assert.strictEqual(line('p'), 'prefix');
  assert.strictEqual(line('p', { allowPrefix: null }), 'deny');
  assert.strictEqual(line(''), 'deny');
  assert.strictEqual(line('yes please'), 'deny');
  assert.strictEqual(line('y', null), true);
  assert.strictEqual(line('x', null), false);
});

test('hotkeys dispatch as a pure function: / opens palette, h opens help, bare a/c do nothing, esc dismisses notification only when active, paste/mouse ignored, ctrl+c quits', () => {
  const st = { asking: false, hasSupervisor: true, interactive: true, hasNotification: false };
  const k = (str, extra = {}, s = st) => screen.hotkeyAction({ str, ...extra }, s);
  assert.deepStrictEqual(k('/'), { action: 'palette' });
  assert.deepStrictEqual(k('h'), { action: 'help' });
  assert.deepStrictEqual(k('H'), { action: 'help' });
  assert.strictEqual(k('c'), null);
  assert.strictEqual(k('a'), null, 'bare a on home does nothing');
  assert.strictEqual(k(':'), null, 'obsolete colon alias removed');
  assert.strictEqual(k('', { ctrl: true, name: 'p' }), null, 'obsolete Ctrl+P alias removed');
  assert.strictEqual(k('', { ctrl: true, name: 'k' }), null);
  assert.strictEqual(k('/', {}, { ...st, interactive: false }), null);
  assert.strictEqual(k(':', {}, { ...st, interactive: false }), null);
  assert.strictEqual(k('', { name: 'escape' }), null, 'Esc on Home does nothing when no notification is active');
  assert.deepStrictEqual(k('', { name: 'escape' }, { ...st, hasNotification: true }), { action: 'dismiss' });
  assert.strictEqual(k('', { name: 'escape' }, { ...st, hasNotification: true, asking: true }), null, 'Esc never dismisses over an approval prompt');
  assert.strictEqual(k('h', { pasted: true }), null, 'pasted keys never fire hotkeys');
  assert.strictEqual(k('add', { name: 'paste', pasted: true }), null);
  assert.strictEqual(k('', { name: 'mouse', action: 'down', button: 2 }), null);
  assert.deepStrictEqual(k('p'), { action: 'pause', reason: '' });
  assert.deepStrictEqual(k('r'), { action: 'resume' });
  assert.deepStrictEqual(k('u'), { action: 'switch' });
  assert.deepStrictEqual(k('k'), { action: 'skills' });
  assert.deepStrictEqual(k('K'), { action: 'skills' });
  assert.strictEqual(k('k', {}, { ...st, interactive: false }), null, 'K needs the interactive screen');
  assert.strictEqual(k('k', {}, { ...st, asking: true }), null);
  assert.deepStrictEqual(k('c', { ctrl: true, name: 'c' }), { action: 'quit' });
  assert.strictEqual(k('x'), null);
  assert.strictEqual(k('h', { meta: true }), null);
  assert.strictEqual(k('p', {}, { ...st, hasSupervisor: false }), null);
  assert.strictEqual(k('u', {}, { ...st, interactive: false }), null);
  assert.strictEqual(k('h', {}, { ...st, asking: true }), null, 'no hotkeys while an approval is pending');
  assert.deepStrictEqual(k('', { ctrl: true, name: 'c' }, { ...st, asking: true }), { action: 'quit' }, 'ctrl+c always quits');
});

test('authenticated activity updates Activity without touching an unchanged Last Active cell', () => {
  const { paintFrame } = require('../lib/fullscreen');
  const { createSessionState } = require('../lib/session-state');
  let now = 100001, bytes = '', timer;
  const output = { rows: 24, isTTY: true, write(chunk) { bytes += chunk; } };
  const events = [];
  const draw = snap => paintFrame(output, screen.layoutHome({
    model: { ...base, ...snap }, cols: 120, rows: 24, events, theme: createTheme(true),
  }));
  const state = createSessionState({ now: () => now, initialConnected: true,
    setTimer(fn) { timer = fn; return 1; }, clearTimer() { timer = null; }, onChange: draw });
  state.touchActivity({ clientName: 'Gemini' });
  const row = output.tetherFrame.findIndex(line => plain(line).includes('Last Active'));
  const boundary = plain(output.tetherFrame[row]).indexOf('Last Active') - 2;
  assert.ok(boundary > 0);
  assert.match(plain(output.tetherFrame[row]), /Last Active +Now/);
  assert.match(plain(output.tetherFrame.join('\n')), /No activity yet\. Send a message to get started\./);
  bytes = '';
  for (let i = 0; i < 3; i++) {
    now += 12000;
    state.touchActivity({ clientName: 'Gemini' });
    events.push('12:00:0' + i + '  ✓  Read README.md');
    draw(state.snapshot());
    assert.ok(bytes.includes('Read README.md'));
    assert.doesNotMatch(bytes, /Last Active|Now/);
    for (const [, r, c, text] of bytes.matchAll(/\x1b\[(\d+);(\d+)H((?:(?!\x1b\[\d+;\d+H).)*)/g)) {
      if (+r === row + 1) assert.ok(+c + plain(text).length <= boundary);
    }
    bytes = '';
    assert.strictEqual(draw(state.snapshot()), 0);
  }
  now += 60000;
  timer();
  assert.match(plain(output.tetherFrame[row]), /1m Ago/);
  state.touchActivity({ clientName: 'Gemini' });
  assert.match(plain(output.tetherFrame[row]), /Last Active +Now/);
  state.close();
});

test('line mode (piped stdin): h is help, bare c does nothing, pause keeps its reason', () => {
  const st = { hasSupervisor: true, interactive: false };
  const l = (line) => screen.hotkeyAction({ line }, st);
  assert.deepStrictEqual(l('h'), { action: 'help' });
  assert.strictEqual(l('c'), null);
  assert.strictEqual(l('connect'), null);
  assert.deepStrictEqual(l('pause lunch break'), { action: 'pause', reason: 'lunch break' });
  assert.deepStrictEqual(l('resume'), { action: 'resume' });
  assert.strictEqual(l('a'), null);
});

test('event lines: dim clock, a coloured glyph for the state (green done, red failed, yellow blocked), plain names', () => {
  const at = new Date(2026, 11, 9, 2, 18, 11).getTime();
  const on = createTheme(true);
  const f = (e) => screen.formatEvent(e, { theme: on, strip: String, now: at });
  const clock = '\x1b[2m02:18:11\x1b[0m';
  assert.strictEqual(
    f({ name: 'read_file', target: 'lib/hub.js', ms: 18, at }),
    `${clock}  \x1b[32m\u2713\x1b[0m  read_file  lib/hub.js\x1b[2m  18ms\x1b[0m`,
  );
  assert.strictEqual(
    f({ type: 'summary', lastAt: at, text: 'read_file \u00d73', open: false }),
    `${clock}  \x1b[32m\u2713\x1b[0m  read_file \u00d73`,
  );
  assert.strictEqual(
    f({ kind: 'log', logKind: 'auth', name: 'app approved', detail: 'device code' }),
    `${clock}  \x1b[32m\u2713\x1b[0m  auth  app approved\x1b[2m  device code\x1b[0m`,
  );
  assert.match(f({ kind: 'log', logKind: 'super', name: 'pause owner pause' }), /\x1b\[36m\u25cf\x1b\[0m  super {2}pause owner pause/);
  assert.match(f({ kind: 'log', logKind: 'blocked', name: 'curl x', detail: 'not allowed' }), /\x1b\[33m\u2717\x1b\[0m  \x1b\[33mblocked {2}curl x {2}not allowed\x1b\[0m/);
  assert.match(f({ kind: 'log', logKind: 'config', name: 'reloaded' }), /\x1b\[2m\u25cb\x1b\[0m  \x1b\[2mconfig {2}reloaded\x1b\[0m/);
  assert.match(f({ name: 'run_command', error: 'boom', at }), /\x1b\[31m\u2717\x1b\[0m  run_command.*\x1b\[31mfailed: boom\x1b\[0m/);
});

test('event lines share one layout: HH:MM:SS, two spaces, one glyph, two spaces, text; flush left', () => {
  const at = new Date(2026, 11, 9, 2, 18, 11).getTime();
  const strip = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  const f = (e) => plain(screen.formatEvent(e, { theme: t, strip, now: at }));
  assert.strictEqual(f({ name: 'edit_file', target: 'lib/hub.js', ms: 18, at }), '02:18:11  \u2713  edit_file  lib/hub.js  18ms');
  assert.strictEqual(f({ type: 'summary', lastAt: at, text: 'read_file \u00d73', open: false }), '02:18:11  \u2713  read_file \u00d73');
  assert.strictEqual(f({ kind: 'log', logKind: 'git', name: 'commit 0bda4bc', detail: '2 files' }), '02:18:11  \u2713  git  commit 0bda4bc  2 files');
  assert.strictEqual(f({ kind: 'log', logKind: 'blocked', name: 'curl x', detail: 'not allowed' }), '02:18:11  \u2717  blocked  curl x  not allowed');
  assert.strictEqual(f({ name: 'run_command', error: 'boom', at }), '02:18:11  \u2717  run_command  failed: boom');
  assert.ok(!f({ name: 'x\x1b[2Jy', at, ms: 1 }).includes('\x1b'), 'model text is stripped');
  for (const l of [f({ name: 'a', at, ms: 1 }), f({ kind: 'log', logKind: 'auth', name: 'x' })]) assert.match(l, /^\d\d:\d\d:\d\d {2}\S /);
});

test('home layout: independently enclosed Header, Activity, and Controls panels that stay within rows and cols', () => {
  const { top, hint } = screen.renderHeaderParts(base, t);
  const ev = ['14:44:51  \u2713  Google approved', '14:48:43  \u2713  read_file  .java-version  6ms'];
  const lines = screen.layoutHome({ top, footer: [hint], events: ev, rows: 24, cols: 90, theme: t });
  assert.strictEqual(lines.length, 24);
  assert.ok(lines[0].startsWith('\u256d') && lines[0].endsWith('\u256e'), 'Header panel has rounded top border');
  assert.ok(lines.some((l) => l.includes('Activity') && !l.includes('Activity (')), 'Activity panel omits event count');
  assert.ok(lines.some((l) => l.includes(ev[0])) && lines.some((l) => l.includes(ev[1])));
  assert.ok(lines[lines.length - 2].includes(hint), 'Controls panel contains hint line');
  assert.ok(lines[lines.length - 1].startsWith('\u2570') && lines[lines.length - 1].endsWith('\u256f'));

  const none = screen.layoutHome({ top, footer: [hint], events: [], rows: 24, cols: 90, theme: t });
  assert.ok(none.some((l) => l.includes('No activity yet. Send a message to get started.')));

  const many = screen.layoutHome({ top, footer: [hint], events: Array.from({ length: 99 }, (_, i) => `e${i}`), rows: 12, cols: 90, theme: t });
  assert.strictEqual(many.length, 12);
  assert.ok(many.some((l) => l.includes('e98')), 'latest events stay visible when feed overflows');
  assert.ok(many[many.length - 1].includes(hint) || many[many.length - 2].includes(hint), 'Controls remain anchored intact at bottom');
});

test('colored VScreen capture preserves semantic SGR colors and 135x18 cell width without cursor overlap', async () => {
  const { PassThrough } = require('node:stream');
  const { createBlock } = require('../lib/listview');
  const { createTheme } = require('../lib/ui');
  const { cellWidth } = require('../lib/frame');
  const { VScreen } = require('./helpers/vscreen');
  const cTheme = createTheme(true);
  const cols = 135;
  const rows = 18;
  const out = new PassThrough();
  out.columns = cols;
  out.rows = rows;
  out.tetherFullscreen = true;
  const vsColor = new VScreen({ rows, columns: cols });
  const sgrAt = Array.from({ length: rows }, () => new Map());
  let activeSgr = '';
  out.on('data', (d) => {
    const chunk = d.toString();
    const tokenRe = /\x1b\[[0-9;]*m|\x1b\[(?:\?[0-9;]*[a-zA-Z]|[0-9;]*[ -/]*[@-~])|\r|\n|\x08/g;
    let last = 0;
    let match;
    const pushPlain = (txt) => {
      if (!txt) return;
      const startCol = vsColor.c;
      for (let k = 0; k < txt.length; k++) {
        if (activeSgr && sgrAt[vsColor.r]) sgrAt[vsColor.r].set(startCol + k, activeSgr);
      }
      vsColor.write(txt);
    };
    while ((match = tokenRe.exec(chunk)) !== null) {
      pushPlain(chunk.slice(last, match.index));
      const tok = match[0];
      if (/^\x1b\[[0-9;]*m$/.test(tok)) activeSgr = (tok === '\x1b[0m' || tok === '\x1b[m') ? '' : tok;
      else if (tok === '\r' || tok === '\n' || tok === '\b' || tok.startsWith('\x1b[')) vsColor.write(tok);
      last = match.index + tok.length;
    }
    pushPlain(chunk.slice(last));
  });
  const block = createBlock(out);
  const lines = screen.layoutHome({
    model: { ...base, connected: true, phase: 'ready', lastActive: 'just now' },
    events: ['22:01:12  \u2713  read_file  lib/frame.js  4ms'],
    notification: null,
    rows,
    cols,
    theme: cTheme,
  });
  block.draw(lines);
  block.draw(lines);
  const coloredLines = vsColor.visible().map((rowText, rIdx) => {
    const colMap = sgrAt[rIdx] || new Map();
    let outRow = '';
    let cur = '';
    for (let c = 0; c < rowText.length; c++) {
      const st = colMap.get(c) || '';
      if (st !== cur) {
        if (cur) outRow += '\x1b[0m';
        if (st) outRow += st;
        cur = st;
      }
      outRow += rowText[c];
    }
    if (cur) outRow += '\x1b[0m';
    return outRow.replace(/\s+$/, '');
  });
  assert.ok(coloredLines.length <= rows);
  for (const l of coloredLines) assert.ok(cellWidth(l) <= cols, `width <= ${cols}: ${cellWidth(l)}`);
  assert.ok(coloredLines.some((l) => l.includes('\x1b[32m')), 'preserves green semantic SGR styling');
});

test('security-sensitive approval prompts never silently hide decisions or rejection across constrained sizes', () => {
  const hdr = { ...base, phase: 'awaiting_approval', currentTool: 'run_command' };
  for (const [cols, rows] of [[40, 10], [90, 8], [80, 24], [120, 18]]) {
    const cmdLines = screen.renderApproval(
      { project: 'tether', command: 'npm test', cwd: 'D:\\code\\tether', exact: 'npm test', allowPrefix: 'npm *' },
      { theme: t, cols, rows, fullscreen: true, headerModel: hdr },
    );
    const cmdText = cmdLines.map((l) => plain(l)).join('\n');
    assert.strictEqual(cmdLines.length, rows, `approval height matches ${cols}x${rows}`);
    assert.ok(cmdText.includes('npm test'), `command visible at ${cols}x${rows}`);
    assert.match(cmdText, /\bN\b|N\/Esc/, `rejection option visible at ${cols}x${rows}:\n${cmdText}`);
    assert.match(cmdText, /\bY\b|Y\/A/, `approve-once option visible at ${cols}x${rows}`);
    assert.match(cmdText, /\bA\b|Y\/A/, `always-allow option visible at ${cols}x${rows}`);
    assert.match(cmdText, /\bP\b|Y\/A\/P/, `prefix-allow option visible at ${cols}x${rows}`);

    const txtLines = screen.renderApprovalText('Push branch main to origin', { theme: t, cols, rows, fullscreen: true, headerModel: hdr });
    const txtText = txtLines.map((l) => plain(l)).join('\n');
    assert.strictEqual(txtLines.length, rows, `text approval height matches ${cols}x${rows}`);
    assert.ok(txtText.includes('Push branch'), `action text visible at ${cols}x${rows}`);
    assert.match(txtText, /\bN\b|N\/Esc/, `rejection option visible on text approval at ${cols}x${rows}`);
  }
});

test('Status panel Skills row: on keeps the count text, off shows the kept selection dimmed', () => {
  const t = createTheme(false);
  const rowOf = (m) => screen.buildConnectionsPanel({ skillsCount: 3, ...m }, 40, t).lines.map(plain).find((l) => /Skills/.test(l)) || '';
  assert.match(rowOf({ skillsOn: true }), /3 Enabled/);
  assert.match(rowOf({}), /3 Enabled/, 'unset means on');
  const off = rowOf({ skillsOn: false });
  assert.match(off, /Off \(3 selected\)/);
  assert.doesNotMatch(off, /Enabled/);
});
