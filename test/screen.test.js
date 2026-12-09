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
  hasSupervisor: true, interactive: true,
};

test('running header: aligned rows, status, keybar with p pause', () => {
  const text = screen.renderHeader(base, t).join('\n');
  assert.match(text, /tether 0\.14\.0  session: tether/);
  assert.match(text, /\n {2}project {3}tether {2}D:\\code\\tether {2}\(\+23 read-only\)/);
  assert.match(text, /\n {2}mode {6}auto \u00b7 sandbox on/);
  assert.match(text, /\n {2}\u25cf ready/);
  assert.match(text, /h help {2}\u00b7 {2}p pause {2}\u00b7 {2}a add folder {2}\u00b7 {2}u switch project {2}\u00b7 {2}ctrl\+c quit/);
  assert.doesNotMatch(text, /127\.0\.0\.1|pid|config\.json|audit/, 'plumbing lives in help, not the header');
  assert.doesNotMatch(text, /r resume/);
});

test('paused header: status is "paused" and the keybar offers resume', () => {
  const text = screen.renderHeader({ ...base, paused: true }, t).join('\n');
  assert.match(text, /ctrl\+c quit\n\n  \u23f8 paused$/);
  assert.match(text, /\u23f8 paused/);
  assert.match(text, /r resume/);
  assert.doesNotMatch(text, /p pause/);
});

test('not-connected header shows url, code, project, mode and the short keybar', () => {
  const text = screen.renderHeader({ ...base, connected: false }, t).join('\n');
  assert.match(text, /url {7}https:\/\/tether\.example\.com\/mcp/);
  assert.match(text, /code {6}ABCDE-FGHIJ/);
  assert.match(text, /h help {2}\u00b7 {2}a add folder {2}\u00b7 {2}ctrl\+c quit/);
  assert.doesNotMatch(text, /status/);
});

test('pausing before any app is connected still shows status and the resume key', () => {
  const text = screen.renderHeader({ ...base, connected: false, paused: true }, t).join('\n');
  assert.match(text, /\u23f8 paused/);
  assert.match(text, /r resume/);
});

test('without a terminal the header offers only keys that work', () => {
  const text = screen.renderHeader({ ...base, interactive: false }, t).join('\n');
  assert.doesNotMatch(text, /add folder|switch project/);
});

test('help overlay lists keys and session details', () => {
  const text = screen.renderHelp({ sessionId: 'tether', hub: '127.0.0.1:8787  pid 42', supervisor: '127.0.0.1:9001', configFile: '/h/config.json', auditFile: '/h/audit.log' }, t).join('\n');
  for (const re of [/Keys/, /\n {2}h {3,}help/, /\n {2}c {3,}connect URL & code/, /\n {2}ctrl\+c {3,}quit/, /Session/, /hub {9}127\.0\.0\.1:8787 {2}pid 42/, /supervisor {2}127\.0\.0\.1:9001/, /config {6}\/h\/config\.json/, /audit {7}\/h\/audit\.log/]) assert.match(text, re);
});

test('connect submenu styles its code like the header and stays plain without colour', () => {
  const model = { url: 'https://tether.example.com/mcp', dedicatedUrl: 'https://tether.example.com/s/tether/mcp', code: 'ABCDE-FGHIJ' };
  const plainText = screen.renderConnect(model, t).join('\n');
  assert.match(plainText, /\n {2}url\s+https:\/\/tether\.example\.com\/mcp/);
  assert.match(plainText, /\n {2}dedicated\s+https:\/\/tether\.example\.com\/s\/tether\/mcp/);
  assert.match(plainText, /\n {2}code\s+ABCDE-FGHIJ/);
  assert.doesNotMatch(plainText, /\x1b/);

  const on = createTheme(true);
  const codeLine = screen.renderConnect(model, on).find((line) => plain(line).includes('ABCDE-FGHIJ'));
  assert.ok(codeLine.includes(on.bold(on.cyan(model.code))), 'the code row is bold cyan');
});

test('connect submenu shows the quick-tunnel hint and revoke only when they apply, and no empty dedicated row', () => {
  const base = { url: 'https://x.example.com/mcp', dedicatedUrl: '', code: 'C' };
  const plainOf = (m) => screen.renderConnect(m, t).join('\n');
  const first = plainOf({ ...base, tunnel: 'cloudflare', known: [] });
  assert.doesNotMatch(first, /tether revoke/, 'revoke is only shown once an app is known');
  assert.doesNotMatch(first, /temporary/);
  assert.doesNotMatch(first, /\n {2}dedicated/);
  const quick = plainOf({ ...base, tunnel: 'quick', known: [{}] });
  assert.match(quick, /tunnel\s+temporary · permanent: tether setup/);
  assert.match(quick, /revoke\s+tether revoke/);
});

test('mode text comes from the active project policy and shows only non-default overrides', () => {
  const ask = resolvePolicy({ mode: 'ask' }, { commit: 'auto' });
  assert.strictEqual(modeSummary(ask, 'ask', { sandboxActive: true, sandboxSupported: true }), 'ask (commit:auto) \u00b7 sandbox on');
  assert.strictEqual(modeSummary(resolvePolicy({ mode: 'auto' }), 'auto', { sandboxActive: true, sandboxSupported: true }), 'auto \u00b7 sandbox on');
  // Legacy approveTasks=true (the default) must not leak into an auto-mode screen.
  const auto = { name: 'p', policy: resolvePolicy({ mode: 'auto', approveTasks: true }) };
  assert.strictEqual(screen.modeValue(auto, { mode: 'auto', sandboxActive: true, sandboxSupported: true }), 'auto \u00b7 sandbox on');
  const perProject = { name: 'p', policy: resolvePolicy({ mode: 'ask' }, { task: 'auto' }) };
  assert.strictEqual(screen.modeValue(perProject, { mode: 'ask', sandboxActive: false, sandboxSupported: true }), 'ask (task:auto) \u00b7 sandbox off');
});

test('approval prompt: same choices as before, on the shared grid', () => {
  const o = { project: 'tether', command: 'npm test', cwd: 'D:\\code\\tether', exact: 'npm test', allowPrefix: 'npm *' };
  const lines = screen.renderApproval(o, { theme: t }).join('\n');
  assert.match(lines, /Approve command\n {2}project {3}tether\n {2}command {3}npm test\n {2}cwd {7}D:\\code\\tether/);
  assert.match(lines, /y run once {2}\u00b7 {2}a always allow "npm test" {2}\u00b7 {2}p allow "npm \*" {2}\u00b7 {2}n deny/);
  assert.doesNotMatch(screen.renderApproval({ ...o, allowPrefix: null }, { theme: t }).join('\n'), /\bp allow/);
  const evil = screen.renderApproval({ ...o, command: 'a\x1b[2Jb' }, { theme: t, clean: (x) => String(x).replace(/[\u0000-\u001f]/g, '?') }).join('\n');
  assert.ok(!evil.includes('\x1b'));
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

test('hotkeys dispatch as a pure function: h opens help, bare c does nothing, ctrl+c quits', () => {
  const st = { asking: false, hasSupervisor: true, interactive: true };
  const k = (str, extra = {}, s = st) => screen.hotkeyAction({ str, ...extra }, s);
  assert.deepStrictEqual(k('h'), { action: 'help' });
  assert.deepStrictEqual(k('H'), { action: 'help' });
  assert.strictEqual(k('c'), null);
  assert.deepStrictEqual(k('p'), { action: 'pause', reason: '' });
  assert.deepStrictEqual(k('r'), { action: 'resume' });
  assert.deepStrictEqual(k('a'), { action: 'add' });
  assert.deepStrictEqual(k('u'), { action: 'switch' });
  assert.deepStrictEqual(k('c', { ctrl: true, name: 'c' }), { action: 'quit' });
  assert.strictEqual(k('x'), null);
  assert.strictEqual(k('h', { meta: true }), null);
  assert.strictEqual(k('p', {}, { ...st, hasSupervisor: false }), null);
  assert.strictEqual(k('a', {}, { ...st, interactive: false }), null);
  assert.strictEqual(k('h', {}, { ...st, asking: true }), null, 'no hotkeys while an approval is pending');
  assert.deepStrictEqual(k('', { ctrl: true, name: 'c' }, { ...st, asking: true }), { action: 'quit' }, 'ctrl+c always quits');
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

test('event lines dim clocks/durations and use accent colours when colour is on', () => {
  const at = new Date(2026, 11, 9, 2, 18, 11).getTime();
  const on = createTheme(true);
  const f = (e) => screen.formatEvent(e, { theme: on, strip: String, now: at });
  const clock = '\x1b[2m02:18:11\x1b[0m';
  assert.strictEqual(
    f({ name: 'read_file', target: 'lib/hub.js', ms: 18, at }),
    `  ${clock}  \x1b[2m\u203a\x1b[0m  \x1b[36mread_file\x1b[0m  lib/hub.js\x1b[2m  18ms\x1b[0m`,
  );
  assert.strictEqual(
    f({ type: 'summary', lastAt: at, text: 'read_file x3', open: false }),
    `  ${clock}  \x1b[2m\u203a\x1b[0m  \x1b[36mread_file x3\x1b[0m`,
  );
  assert.strictEqual(
    f({ kind: 'log', logKind: 'auth', name: 'app approved', detail: 'device code' }),
    `  ${clock}  \x1b[36m\u2713\x1b[0m  \x1b[36mauth  app approved\x1b[0m\x1b[2m  device code\x1b[0m`,
  );
  assert.match(f({ name: 'edit_file', target: 'a.js', ms: 2, at }), /\x1b\[32medit_file\x1b\[0m/);
  assert.match(f({ name: 'write_file', target: 'a.js', ms: 2, at }), /\x1b\[32mwrite_file\x1b\[0m/);
  assert.match(f({ kind: 'log', logKind: 'git', name: 'commit abc', detail: '2 files' }), /\x1b\[32mgit {2}commit abc\x1b\[0m/);
  assert.match(f({ kind: 'log', logKind: 'task', name: 'npm test', detail: 'passed' }), /\x1b\[32mtask {2}npm test\x1b\[0m/);
  assert.match(f({ kind: 'log', logKind: 'super', name: 'pause owner pause' }), /\x1b\[35msuper {2}pause owner pause\x1b\[0m/);
  assert.match(f({ kind: 'log', logKind: 'blocked', name: 'curl x', detail: 'not allowed' }), /\x1b\[33mblocked {2}curl x {2}not allowed\x1b\[0m/);
  assert.match(f({ kind: 'log', logKind: 'config', name: 'reloaded' }), /\x1b\[2mconfig {2}reloaded\x1b\[0m/);
  assert.match(f({ name: 'run_command', error: 'boom', at }), /\x1b\[33mrun_command\x1b\[0m.*\x1b\[33mfailed: boom\x1b\[0m/);
});

test('event lines share one layout: HH:MM:SS, one glyph, no dim middle dot', () => {
  const at = new Date(2026, 11, 9, 2, 18, 11).getTime();
  const strip = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  const f = (e) => plain(screen.formatEvent(e, { theme: t, strip, now: at }));
  assert.strictEqual(f({ name: 'edit_file', target: 'lib/hub.js', ms: 18, at }), '  02:18:11  \u203a  edit_file  lib/hub.js  18ms');
  assert.strictEqual(f({ type: 'summary', lastAt: at, text: 'read_file x3', open: false }), '  02:18:11  \u203a  read_file x3');
  assert.match(f({ kind: 'log', logKind: 'git', name: 'commit 0bda4bc', detail: '2 files' }), /^ {2}02:18:11 {2}\u2713 {2}git {2}commit 0bda4bc {2}2 files$/);
  assert.match(f({ kind: 'log', logKind: 'blocked', name: 'curl x', detail: 'not allowed' }), /^ {2}02:18:11 {2}\u2715 {2}blocked {2}curl x {2}not allowed$/);
  assert.match(f({ name: 'run_command', error: 'boom', at }), /^ {2}02:18:11 {2}\u2715 {2}run_command {2}failed: boom$/);
  assert.ok(!f({ name: 'x\x1b[2Jy', at, ms: 1 }).includes('\x1b'), 'model text is stripped');
  for (const l of [f({ name: 'a', at, ms: 1 }), f({ kind: 'log', logKind: 'auth', name: 'x' })]) assert.match(l, /^ {2}\d\d:\d\d:\d\d {2}\S {2}/);
});
