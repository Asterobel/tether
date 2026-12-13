'use strict';
require('./_env');
// The alternate-screen session: one owner (lib/fullscreen.js), enter and leave exactly once on every exit path,
// chooser spacing, event lines that never wrap, and the Connect screen's new-code key (standalone and hub).
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { spawn } = require('node:child_process');
const { createFullscreen, shouldUse, ENTER, LEAVE } = require('../lib/fullscreen');
const { createTerminalIO } = require('../lib/prompt');
const screen = require('../lib/screen');
const { plain } = require('../lib/ui');
const { probeHub } = require('../lib/hub');
const { VScreen } = require('./helpers/vscreen');

const LOOPBACK = ['127', '0', '0', '1'].join('.');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tick = () => new Promise((r) => setImmediate(r));
const count = (s, sub) => s.split(sub).length - 1;

// ---- unit: the session object on a fake terminal -------------------------------------------------------------

function fakeEnv({ tty = true, env = {} } = {}) {
  const output = new EventEmitter();
  let written = '';
  output.write = (t) => { written += t; return true; };
  output.isTTY = tty; output.rows = 24; output.columns = 80;
  const input = new EventEmitter();
  input.isTTY = tty;
  input.raw = null;
  input.setRawMode = (v) => { input.raw = v; };
  const proc = new EventEmitter();
  proc.exitCode = null;
  proc.exit = (c) => { proc.exitCode = c; };
  const errors = [];
  const cons = { error: (...a) => errors.push(a.join(' ')) };
  return { output, input, proc, cons, errors, env: { TERM: 'xterm-256color', ...env }, out: () => written };
}
const make = (f, extra = {}) => createFullscreen({ input: f.input, output: f.output, env: f.env, proc: f.proc, cons: f.cons, ...extra });

test('enter and leave are each written exactly once; leave restores cursor and raw mode', () => {
  const f = fakeEnv();
  const fsx = make(f);
  assert.strictEqual(fsx.enter(), true);
  assert.strictEqual(fsx.enter(), false, 'second enter does nothing');
  assert.ok(fsx.active());
  fsx.leave(); fsx.leave();
  f.proc.emit('exit', 0); // the registered exit hook is gone: nothing more is written
  assert.strictEqual(count(f.out(), '\x1b[?1049h'), 1);
  assert.strictEqual(count(f.out(), '\x1b[?1049l'), 1);
  assert.ok(f.out().endsWith(LEAVE) && f.out().startsWith(ENTER));
  assert.ok(f.out().includes('\x1b[?25l') && f.out().endsWith('\x1b[?25h\x1b[?1049l'), 'cursor hidden inside, shown on leave');
  assert.strictEqual(f.input.raw, false);
  assert.ok(!fsx.active());
});

test('quit by signal path: the exit hook leaves once', () => {
  const f = fakeEnv();
  make(f).enter();
  f.proc.emit('exit', 0);
  f.proc.emit('exit', 0);
  assert.strictEqual(count(f.out(), '\x1b[?1049l'), 1);
});

test('a thrown error leaves the alternate screen first, then prints the error on the original screen', () => {
  const f = fakeEnv();
  make(f).enter();
  f.proc.emit('uncaughtException', new Error('boom'));
  assert.strictEqual(count(f.out(), '\x1b[?1049l'), 1);
  assert.strictEqual(f.proc.exitCode, 1);
  assert.match(f.errors.join('\n'), /boom/);
  f.proc.emit('exit', 1);
  assert.strictEqual(count(f.out(), '\x1b[?1049l'), 1, 'still once after the exit event');
});

test('an unhandled promise rejection also leaves the alternate screen before printing', () => {
  const f = fakeEnv();
  make(f).enter();
  f.proc.emit('unhandledRejection', new Error('rejected'));
  assert.strictEqual(count(f.out(), '\x1b[?1049l'), 1);
  assert.strictEqual(f.proc.exitCode, 1);
  assert.match(f.errors.join('\n'), /rejected/);
});

test('errors printed while the screen is up are shown in the session and repeated after leaving', () => {
  const f = fakeEnv();
  const shown = [];
  const fsx = make(f, { onError: (t) => shown.push(t) });
  fsx.enter();
  f.cons.error('port busy');
  assert.deepStrictEqual(f.errors, [], 'nothing reaches stderr while the alternate screen is up');
  assert.deepStrictEqual(shown, ['port busy']);
  fsx.leave();
  assert.deepStrictEqual(f.errors, ['port busy']);
});

test('piped or plain terminals never enter', () => {
  for (const [name, f] of [
    ['stdout not a TTY', fakeEnv({ tty: false })],
    ['NO_COLOR', fakeEnv({ env: { NO_COLOR: '1' } })],
    ['TERM=dumb', fakeEnv({ env: { TERM: 'dumb' } })],
    ['TETHER_ALTSCREEN=0', fakeEnv({ env: { TETHER_ALTSCREEN: '0' } })],
  ]) {
    const fsx = make(f);
    assert.strictEqual(fsx.enter(), false, name);
    fsx.leave();
    assert.strictEqual(f.out(), '', `${name}: not one byte written`);
    assert.strictEqual(shouldUse({ input: f.input, output: f.output, env: f.env }), false);
  }
});

test('resize clears and redraws at the new size; paint writes only changed rows', async () => {
  const f = fakeEnv();
  const fsx = make(f);
  fsx.enter();
  let redraws = 0;
  fsx.setRedraw(() => { redraws++; fsx.paint(['a', 'b']); });
  const before = f.out().length;
  fsx.paint(['a', 'b']);
  const first = f.out().slice(before);
  assert.match(first, /\x1b\[1;1Ha/);
  const mid = f.out().length;
  fsx.paint(['a', 'c']);
  const second = f.out().slice(mid);
  assert.ok(!second.includes('\x1b[1;1H'), 'row 1 unchanged, not rewritten');
  assert.match(second, /\x1b\[2;1Hc/);
  f.output.rows = 10;
  f.output.emit('resize'); f.output.emit('resize'); f.output.rows = 12; f.output.emit('resize'); // a drag: many events
  assert.strictEqual(redraws, 0, 'settles first');
  await sleep(80);
  assert.strictEqual(redraws, 1, 'one redraw for the whole burst, at the last size');
  fsx.leave();
  assert.match(f.out(), /\x1b\[2J\x1b\[H\x1b\[1;1Ha/, 'cleared, then every row drawn again');
});

// ---- unit: layout, no wrapped event lines ---------------------------------------------------------------------

test('home layout: top-anchored and flowing, then scrolling above a footer on the last row; never wider than the terminal', () => {
  const long = `12:00:01  \u2713 super send m1 (209 chars, sender=supervisor)  ${'Loop test 1/3: read .java-version '.repeat(8)}`;
  const longPath = `12:00:02  \u2713 read_file  C:\\very\\${'deep\\'.repeat(40)}file.txt  [proj]`;
  for (const cols of [60, 100, 140]) {
    const rows = 20;
    const top = ['', 'tether 1.0', 'mode  ask', '\u25cf ready'];
    const lines = screen.layoutHome({ top, footer: ['h for help'], events: [long, longPath, 'short'], rows, cols });
    assert.strictEqual(lines[0], 'tether 1.0', 'no blank row at the top');
    assert.deepStrictEqual(lines.slice(-2), ['', 'h for help'], 'one blank, then the hint line directly after the content');
    assert.ok(plain(lines[lines.length - 3]).includes('short'), 'the footer follows the last event at once');
    assert.ok(lines.length < rows, 'not padded down to the last row while there is room');
    for (const l of lines) assert.ok(plain(l).length <= cols - 1, `${cols}: "${plain(l)}" fits`);
    assert.ok(plain(lines[4]).endsWith('\u2026'), `${cols}: a long event ends in an ellipsis`);
    // content that fills the terminal: events scroll, the key bar sits on the last row
    const many = Array.from({ length: 100 }, (_, i) => `event ${i}`);
    const full = screen.layoutHome({ top, footer: ['h for help'], events: many, rows, cols });
    assert.strictEqual(full.length, rows);
    assert.strictEqual(full[rows - 1], 'h for help');
    assert.strictEqual(full[rows - 3], 'event 99');
    const narrower = screen.layoutHome({ top: ['t'], footer: ['k'], events: [long], rows: 5, cols: 30 });
    assert.ok(narrower.every((l, i) => plain(l).length <= (i === narrower.length - 1 ? 30 : 29)));
  }
});

// ---- chooser spacing --------------------------------------------------------------------------------------------

function term(rows, columns) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.rows = rows; output.columns = columns;
  const vs = new VScreen({ rows, columns });
  output.on('data', (d) => vs.write(d.toString()));
  return { input, output, vs };
}

test('chooser: one blank line before the key bar, none at the top, same height at top, middle and bottom', async () => {
  const names = Array.from({ length: 30 }, (_, i) => `project-${String(i).padStart(2, '0')}`);
  for (const rows of [15, 24, 40]) {
    const heights = new Set();
    for (const where of ['top', 'middle', 'bottom']) {
      const t = term(rows, 80);
      const io = createTerminalIO({ input: t.input, output: t.output, color: false, fullscreen: () => true });
      const p = io.choose('Switch project', names.map((label) => ({ label })), { cancellable: true });
      await tick();
      if (where === 'middle') for (let i = 0; i < 15; i++) { t.input.write('\x1b[B'); await tick(); }
      if (where === 'bottom') { t.input.write('\x1b[A'); await tick(); }
      const block = t.vs.visible();
      const bar = block.findIndex((l) => /to navigate · enter to select/.test(l));
      assert.ok(bar > 2, `${rows}/${where}: key bar present`);
      assert.strictEqual(block[bar - 1], '', `${rows}/${where}: exactly one blank line before the key bar`);
      assert.notStrictEqual(block[bar - 2], '', `${rows}/${where}: never two`);
      assert.ok(/^Switch project/.test(block[0]), `${rows}/${where}: no blank at the top`);
      const rule = block.findIndex((l) => /^\u2594+$/.test(l));
      assert.ok(rule > 1 && block[rule - 1] === '' && block[rule - 2] !== '', `${rows}/${where}: exactly one blank line above the rule`);
      assert.notStrictEqual(block[rule + 1], '', `${rows}/${where}: no blank line under the rule`);
      assert.ok(!block.slice(0, bar).some((l, i) => l === '' && i !== rule - 1 && i !== bar - 1), `${rows}/${where}: no other blank rows`);
      heights.add(block.length);
      assert.strictEqual(block.length, bar + 1);
      t.input.write('\x1b'); await p; io.close();
    }
    assert.strictEqual(heights.size, 1, `${rows}: the block height is the same at every scroll position (${[...heights]})`);
  }
});

// ---- the real process on a fake terminal ----------------------------------------------------------------------

async function freePort() {
  return new Promise((resolve) => { const s = net.createServer(); s.listen(0, LOOPBACK, () => { const p = s.address().port; s.close(() => resolve(p)); }); });
}
const b64url = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const REDIRECT = 'https://client.example/cb';

async function oauthApprove(base, approvalCode) {
  const post = async (p, form, json) => {
    const r = await fetch(`${base}${p}`, { method: 'POST', redirect: 'manual', headers: json ? { 'content-type': 'application/json' } : { 'content-type': 'application/x-www-form-urlencoded' }, body: json ? JSON.stringify(json) : new URLSearchParams(form).toString() });
    return r;
  };
  const reg = await (await post('/register', null, { client_name: 'Chat', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' })).json();
  const challenge = b64url(crypto.createHash('sha256').update(b64url(crypto.randomBytes(32))).digest());
  const r = await post('/authorize', { client_id: reg.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: `${base}/mcp`, approval_code: approvalCode });
  return r.status;
}

async function launch({ hub = false, rows = 24, cols = 100, env = {}, pipe = false, oldHub = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-fs-'));
  const home = path.join(root, 'home');
  const proj = path.join(root, 'proj');
  fs.mkdirSync(home); fs.mkdirSync(proj);
  const port = await freePort();
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ port, tunnel: 'none', updateCheck: false, sandbox: 'off', hub, projects: { proj } }));
  let oldDaemon = null;
  if (oldHub) {
    oldDaemon = spawn(process.execPath, [path.join(__dirname, 'helpers', 'old-hub.js'), '--config', path.join(home, 'config.json'), '--port', String(port), '--tunnel', 'none'], { cwd: os.tmpdir(), env: { ...process.env, TETHER_HOME: home, TETHER_HUB_GRACE_MS: '250', ...env }, stdio: 'ignore' });
    const end = Date.now() + 15_000;
    while (Date.now() < end && !(await probeHub(path.join(home, 'hub.json')))) await sleep(100);
  }
  const script = pipe ? path.join(__dirname, '..', 'tether.js') : path.join(__dirname, 'helpers', 'fake-tty.js');
  const child = spawn(process.execPath, [script, '--tunnel', 'none', '--port', String(port)], {
    cwd: proj, env: { ...process.env, TETHER_HOME: home, FAKE_TTY_ROWS: String(rows), FAKE_TTY_COLUMNS: String(cols), TETHER_HUB_GRACE_MS: '250', ...env }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const vs = new VScreen({ rows, columns: cols });
  vs.write('earlier shell output\r\n$ tether\r\n'); // the original screen, which must survive untouched
  const mainBefore = vs.visible().slice();
  let raw = '';
  child.stdout.on('data', (d) => { raw += d; vs.write(d.toString()); });
  child.stderr.on('data', (d) => { raw += d; });
  const exited = new Promise((r) => child.on('exit', (c, sig) => r({ code: c, sig })));
  const s = {
    vs, child, home, port, base: `http://${LOOPBACK}:${port}`, mainBefore, exited, raw: () => raw,
    screen: () => vs.visible().join('\n'),
    until: async (fn, what, ms = 25_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await sleep(40); } assert.fail(`timeout: ${what}\n${vs.visible().join('\n')}`); },
    key: async (k, wait = 120) => { child.stdin.write(k); await sleep(wait); },
    code: () => { const m = /\bcode\s+([A-Z0-9]{5}-[A-Z0-9]{5})/.exec(vs.visible().join('\n')); return m ? m[1] : null; },
    stop: async () => { try { child.kill('SIGKILL'); } catch {} if (oldDaemon) { try { oldDaemon.kill('SIGKILL'); } catch {} } await sleep(300); fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); },
  };
  return s;
}

test('real process: every screen is top-anchored, one blank before the key bar, nothing below it (heights 15, 24, 40)', async () => {
  for (const rows of [15, 24, 40]) {
    const s = await launch({ rows });
    try {
      await s.until(() => /\bmode\s+\S/.test(s.screen()), 'header');
      assert.strictEqual(s.vs.enters, 1);
      assert.ok(s.vs.alt && s.vs.cursorHidden);
      const g = () => s.vs.grid.map((l) => l.replace(/\s+$/, ''));
      const flowing = (name, barRe) => {
        const rowsNow = g();
        assert.match(rowsNow[0], /\S/, `${rows}/${name}: row 1 is content, no blank row at the top`);
        const bar = rowsNow.findIndex((l) => barRe.test(l));
        assert.ok(bar > 1, `${rows}/${name}: key bar found`);
        assert.strictEqual(rowsNow[bar - 1] === '' || /ready|paused/.test(rowsNow[bar - 1]), true, `${rows}/${name}: blank (or status) directly above the key bar`);
        assert.ok(rowsNow.slice(bar + 1).every((l) => l === ''), `${rows}/${name}: nothing below the key bar`);
        assert.ok(bar < rows - 1 || name !== 'home', `${rows}/${name}: ${bar}`);
        return bar;
      };
      const homeBar = flowing('home', /ctrl\+c to quit/);
      assert.ok(homeBar < rows - 3, `${rows}: the key bar follows the header instead of being pinned to the last row (row ${homeBar})`);
      assert.ok(g()[homeBar - 1] === '' && g()[homeBar - 2] !== '', 'exactly one blank line above the key bar');
      await s.key('h'); await s.until(() => /Session/.test(s.screen()), 'help');
      const helpBar = flowing('help', /esc to close/);
      assert.ok(g()[helpBar - 1] === '' && g()[helpBar - 2] !== '');
      await s.key('c'); await s.until(() => /Connect/.test(s.screen()), 'connect');
      const conBar = flowing('connect', /esc to go back/);
      assert.match(g()[conBar], /esc to go back · r for a new code · enter when done/, 'esc first, then r, then enter');
      assert.ok(g()[conBar - 1] === '' && g()[conBar - 2] !== '');
      await s.key('\x1b', 200); await s.key('\x1b', 200);
      await s.key('\x03', 100);
      const r = await Promise.race([s.exited, sleep(8000).then(() => null)]);
      assert.ok(r, 'exited after ctrl+c');
      assert.strictEqual(s.vs.leaves, 1);
      assert.strictEqual(count(s.raw(), '\x1b[?1049l'), 1);
      assert.ok(!s.vs.alt && !s.vs.cursorHidden);
      assert.deepStrictEqual(s.vs.visible(), s.mainBefore, 'the original screen is exactly as it was');
    } finally { await s.stop(); }
  }
});

test('real process: SIGTERM leaves once (skipped on Windows, where a signal kill is not catchable)', { skip: process.platform === 'win32' }, async () => {
  const s = await launch();
  try {
    await s.until(() => /\bmode\s+\S/.test(s.screen()), 'header');
    s.child.kill('SIGTERM');
    await Promise.race([s.exited, sleep(8000)]);
    assert.strictEqual(s.vs.leaves, 1);
    assert.deepStrictEqual(s.vs.visible(), s.mainBefore);
  } finally { await s.stop(); }
});

test('real process: piped stdout never switches screens', async () => {
  const s = await launch({ pipe: true });
  try {
    await s.until(() => /\bmode\s+\S/.test(plain(s.raw())), 'header');
    s.child.stdin.end();
    s.child.kill();
    await Promise.race([s.exited, sleep(5000)]);
    assert.ok(!/\x1b\[\?1049|\x1b\[\?25/.test(s.raw()), 'no alternate-screen or cursor sequences');
  } finally { await s.stop(); }
});

test('real process: NO_COLOR keeps the plain inline screen', async () => {
  const s = await launch({ env: { NO_COLOR: '1' } });
  try {
    await s.until(() => /\bmode\s+\S/.test(s.screen()), 'header');
    assert.strictEqual(s.vs.enters, 0);
  } finally { await s.stop(); }
});

for (const cols of [60, 100, 140]) {
  test(`real process: a long supervisor message is one row at ${cols} columns (cut with an ellipsis)`, async () => {
    const { readDescriptor, requestSupervisor } = require('../lib/supervisor');
    const s = await launch({ cols });
    try {
      await s.until(() => /\bmode\s+\S/.test(s.screen()), 'header');
      await s.until(() => fs.existsSync(path.join(s.home, 'supervisor.json')), 'supervisor descriptor');
      const desc = readDescriptor(path.join(s.home, 'supervisor.json'));
      const text = `Loop test 1/3: read .java-version ${'and a very long path C:\\a\\b\\c\\d\\e\\f '.repeat(12)}`;
      const r = await requestSupervisor(desc, { method: 'POST', path: '/message', body: { text, sender: 'supervisor' } });
      assert.strictEqual(r.status, 201);
      await s.until(() => /super\s+send/.test(s.screen()), 'event line');
      const row = s.vs.visible().find((l) => /super\s+send/.test(l));
      assert.ok(row.length <= cols - 1 && row.endsWith('\u2026'), `cut: "${row}"`);
      assert.strictEqual(s.vs.tooWide.length, 0, 'nothing wrapped');
    } finally { await s.stop(); }
  });
}

async function connectAndRotate(hub) {
  const s = await launch({ hub });
  try {
    await s.until(() => /\bmode\s+\S/.test(s.screen()), 'header');
    const oldCode = s.code();
    assert.ok(oldCode, 'the first code is on the header');
    await s.key('h'); await s.until(() => /Session/.test(s.screen()), 'help');
    await s.key('c'); await s.until(() => /Connect/.test(s.screen()), 'connect');
    assert.match(s.screen(), /r for a new code/);
    const shown = () => (/\bCode\s+([A-Z0-9]{5}-[A-Z0-9]{5})/.exec(s.screen()) || [])[1];
    assert.strictEqual(shown(), oldCode);
    const heightBefore = s.vs.visible().length;
    await s.key('r');
    await s.until(() => shown() && shown() !== oldCode, 'new code redrawn in place');
    assert.strictEqual(s.vs.visible().length, heightBefore, 'redrawn in place, same height');
    assert.strictEqual(s.vs.visible().filter((l) => /^Connect$/.test(l)).length, 1);
    const newCode = shown();
    // the old code is dead at once; the new one works
    assert.strictEqual(await oauthApprove(s.base, oldCode), 200, 'old code refused (the approval page again)');
    await s.key('\x1b', 200); await s.key('\x1b', 200);
    await s.until(() => /code refreshed/.test(s.screen()), 'activity line');
    const body = () => s.vs.visible().filter((l) => !/^code {5}/.test(l)).join('\n');
    assert.ok(!body().includes(newCode) && !body().includes(oldCode), 'no code in the activity feed');
    assert.strictEqual(s.code(), newCode, 'the header shows the new code, not the old one');
    assert.strictEqual(await oauthApprove(s.base, newCode), 302, 'new code approves');
    await s.until(() => /approved/.test(s.screen()), 'approved line');
    assert.ok(!/[A-Z0-9]{5}-[A-Z0-9]{5}/.test(s.screen()), `no approval code anywhere on screen after approving:\n${s.screen()}`);
    assert.ok(!/next code/.test(s.raw().replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')));
    const audit = fs.existsSync(path.join(s.home, 'audit.log')) ? fs.readFileSync(path.join(s.home, 'audit.log'), 'utf8') : '';
    assert.ok(!audit.includes(oldCode) && !audit.includes(newCode), 'no code in the audit file');
    // Connected now: the Connect screen drops "r new code" and ignores r
    await s.key('h'); await s.until(() => /Session/.test(s.screen()), 'help again');
    await s.key('c'); await s.until(() => /Connect/.test(s.screen()), 'connect again');
    assert.ok(!/new code/.test(s.screen()), 'no "r new code" once an app is connected');
    assert.match(s.screen(), /esc to go back · enter when done/);
    const before = (/\bCode\s+([A-Z0-9]{5}-[A-Z0-9]{5})/.exec(s.screen()) || [])[1];
    await s.key('r', 400);
    assert.strictEqual((/\bCode\s+([A-Z0-9]{5}-[A-Z0-9]{5})/.exec(s.screen()) || [])[1], before, 'r is ignored');
    await s.key('\x1b', 200); await s.key('\x1b', 200);
    assert.strictEqual(count(s.screen(), 'code refreshed'), 1, 'r did not refresh again');
    if (hub) {
      const h = await probeHub(path.join(s.home, 'hub.json'));
      if (h) assert.notStrictEqual(h.health.approvalCode, newCode, 'approving rotated it again in the hub');
    }
  } finally { await s.stop(); }
}
test('Connect screen: r rotates the code in place, old code dies at once, nothing prints it (standalone)', () => connectAndRotate(false));
test('Connect screen: r rotates the code in place, old code dies at once, nothing prints it (hub worker)', () => connectAndRotate(true));

test('an older hub: the user is told once, "r new code" is hidden, r does nothing and prints no error', async () => {
  const s = await launch({ hub: true, oldHub: true });
  try {
    await s.until(() => /\bmode\s+\S/.test(s.screen()), 'header');
    assert.strictEqual(count(s.screen(), 'older tether'), 1, 'told once');
    await s.key('h'); await s.until(() => /Session/.test(s.screen()), 'help');
    await s.key('c'); await s.until(() => /Connect/.test(s.screen()), 'connect');
    assert.ok(!/new code/.test(s.screen()));
    const code = (/\bCode\s+([A-Z0-9]{5}-[A-Z0-9]{5})/.exec(s.screen()) || [])[1];
    for (let i = 0; i < 5; i++) await s.key('r', 30);
    await sleep(300);
    assert.strictEqual((/\bCode\s+([A-Z0-9]{5}-[A-Z0-9]{5})/.exec(s.screen()) || [])[1], code);
    await s.key('\x1b', 200); await s.key('\x1b', 200);
    assert.ok(!/not refreshed|refused/.test(s.screen()), 'no error line');
    assert.strictEqual(count(s.screen(), 'older tether'), 1);
  } finally { await s.stop(); }
});

test('identical consecutive event lines collapse into one line with a count', async () => {
  const s = await launch();
  try {
    await s.until(() => /\bmode\s+\S/.test(s.screen()), 'header');
    const reg = await (await fetch(`${s.base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Chat', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }) })).json();
    const challenge = b64url(crypto.createHash('sha256').update('x').digest());
    for (let i = 0; i < 4; i++) {
      await fetch(`${s.base}/authorize`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: reg.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: `${s.base}/mcp`, approval_code: 'WRONG-CODE0' }).toString() });
      await sleep(1100); // different clock second each time: still the same line
    }
    await s.until(() => /wrong approval code entered.*\u00d74/.test(s.screen()), 'collapsed with a count');
    assert.strictEqual(s.vs.visible().filter((l) => /wrong approval code/.test(l)).length, 1, 'one line, not four');
  } finally { await s.stop(); }
});

test('key repeat on r makes one request while one is in flight', async () => {
  const countFile = path.join(os.tmpdir(), `tether-rot-${process.pid}-${Date.now()}.txt`);
  const s = await launch({ hub: true, oldHub: true, env: { HUB_COUNT_FILE: countFile } });
  try {
    await s.until(() => /\bmode\s+\S/.test(s.screen()), 'header');
    await s.key('h'); await s.until(() => /Session/.test(s.screen()), 'help');
    await s.key('c'); await s.until(() => /Connect/.test(s.screen()), 'connect');
    assert.match(s.screen(), /r for a new code/);
    await s.key('rrrrrrrr', 600); // eight keys in one chunk, like a held key
    const n = fs.existsSync(countFile) ? fs.readFileSync(countFile, 'utf8').split('\n').filter(Boolean).length : 0;
    assert.strictEqual(n, 1, `one rotation request, not eight (${n})`);
  } finally { await s.stop(); try { fs.rmSync(countFile, { force: true }); } catch {} }
});

// ---- resize: every screen follows the window ---------------------------------------------------------------------

async function resizeTo(s, c, r) {
  s.vs.resize(r, c);
  s.child.stdin.write(`\x1b]resize;${c};${r}\x07`);
  await sleep(180);
}
const SIZES = [[100, 24], [40, 10], [160, 50], [60, 15], [45, 12], [120, 30], [25, 6], [90, 8], [40, 40], [100, 24]];

function checkLayout(s, name, { list = false } = {}) {
  const [c, r] = [s.vs.columns, s.vs.rows];
  const rows = s.vs.grid.map((l) => l.replace(/\s+$/, ''));
  const where = `${name} at ${c}x${r}`;
  assert.ok(rows.every((l) => l.length <= c), `${where}: no line wider than the window\n${rows.join('\n')}`);
  assert.strictEqual(s.vs.tooWide.length, 0, `${where}: nothing wrapped`);
  const filled = rows.map((l, i) => [l, i]).filter(([l]) => l !== '');
  if (c < 30 || r < 7) {
    assert.strictEqual(filled.length, 1, `${where}: one line only\n${rows.join('\n')}`);
    assert.match(filled[0][0], /make the window larger|make the window|larger/i, where);
    assert.ok(Math.abs(filled[0][1] - Math.floor((r - 1) / 2)) <= 1, `${where}: centred vertically`);
    return;
  }
  assert.ok(rows[0] !== '', `${where}: starts on row 1\n${rows.join('\n')}`);
  const last = filled[filled.length - 1][1];
  assert.match(rows[last], /esc|ctrl\+c/, `${where}: the hint line is last and keeps the way out\n${rows.join('\n')}`);
  assert.strictEqual(rows[last - 1], '', `${where}: one blank line before the hint line`);
  assert.notStrictEqual(rows[last - 2], '', `${where}: never two`);
  if (list) assert.ok(rows.some((l) => /^\u276f /.test(l)), `${where}: the selection is visible\n${rows.join('\n')}`);
}

test('resize: home and every overlay re-lay out at each size, shrinking and growing (40x10 up to 160x50, and too small)', async () => {
  const s = await launch({ rows: 24, cols: 100 });
  try {
    await s.until(() => /\bmode\s+\S/.test(s.screen()), 'header');
    const screens = [
      ['home', [], /ctrl\+c to quit/, false],
      ['chooser', ['u'], /Switch project/, true],
      ['palette', [':'], /Commands/, true],
      ['help', ['h'], /Session|Keys/, false],
      ['connect', ['h', 'c'], /Connect/, false],
      ['picker', ['h', 'a'], /Add folder/, true],
    ];
    for (const [name, keys, appears, list] of screens) {
      for (const k of keys) await s.key(k, 250);
      await s.until(() => appears.test(s.screen()), `${name} open`);
      for (const [c, r] of SIZES) {
        await resizeTo(s, c, r);
        checkLayout(s, name, { list: list && c >= 30 && r >= 7 });
      }
      // back to a comfortable size: the screen still works and closes cleanly
      await resizeTo(s, 100, 24);
      if (name !== 'home') {
        await s.key('\x1b', 200);
        if (name === 'connect') await s.key('\x1b', 200);
      }
      await s.until(() => /ctrl\+c/.test(s.screen()), `${name} closed, home back`);
      checkLayout(s, `after ${name}`);
    }
  } finally { await s.stop(); }
});
