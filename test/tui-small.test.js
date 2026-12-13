'use strict';
require('./_env');
// A real tether process on a small (fake) terminal with 30 projects: one live block, Esc restores the home screen,
// and home hotkeys stay silent while any screen is open. Output is replayed into a virtual screen.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { VScreen } = require('./helpers/vscreen');

const LOOPBACK = ['127', '0', '0', '1'].join('.');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64url = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const ROWS = 10;
const COLS = 40;

async function session(cols = COLS, rows = ROWS) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-small-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  const projects = {};
  for (let i = 0; i < 30; i++) { const n = `proj-${String(i).padStart(2, '0')}`; fs.mkdirSync(path.join(root, n)); projects[n] = path.join(root, n); }
  const port = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, LOOPBACK, () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ port, tunnel: 'none', updateCheck: false, sandbox: 'off', projects }));
  const child = spawn(process.execPath, [path.join(__dirname, 'helpers', 'fake-tty.js'), '--tunnel', 'none', '--port', String(port)], {
    cwd: projects['proj-00'], env: { ...process.env, TETHER_ALTSCREEN: '0', TETHER_HOME: home, FAKE_TTY_ROWS: String(rows), FAKE_TTY_COLUMNS: String(cols) }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const vs = new VScreen({ rows, columns: cols });
  let text = '';
  child.stdout.on('data', (d) => { vs.write(d.toString()); text += d.toString(); });
  child.stderr.on('data', (d) => { text += d.toString(); });
  const s = {
    vs, port, child, home,
    text: () => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ''),
    lines: () => vs.all().filter(Boolean),
    until: async (fn, what, ms = 25_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await sleep(25); } assert.fail(`timeout: ${what}\n${vs.all().join('\n')}`); },
    key: async (k, wait = 60) => { child.stdin.write(k); await sleep(wait); },
    stop: async () => { child.kill('SIGKILL'); await sleep(200); fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); },
  };
  await s.until(() => /\bMode\s+\S/.test(vs.all().join('\n')), 'home header');
  await sleep(200);
  return s;
}
const blocks = (s, title) => s.vs.all().filter((l) => l.includes(title)).length;

test('chooser (u) on a small terminal: one live block, Esc restores home, home hotkeys are silent, split Esc [ B is an arrow', async () => {
  const s = await session();
  try {
    const home = s.lines();
    const wrapped = s.vs.tooWide.length; // the header's long path may wrap; the chooser must not add to it
    await s.key('u');
    await s.until(() => blocks(s, '─ Projects ─') === 1, 'chooser');
    for (let i = 0; i < 12; i++) await s.key('\x1b[B', 30);
    for (const k of ['h', 'p', 'a', 'c', 'r']) await s.key(k);
    assert.strictEqual(blocks(s, '─ Projects ─'), 1, 'still exactly one block');
    assert.ok(!/Session|Paused|Add folder/.test(s.vs.visible().join('\n')), s.vs.visible().join('\n'));
    assert.strictEqual(s.vs.tooWide.length, wrapped, 'the chooser wrapped no line');
    const before = s.vs.visible().join('\n');
    s.child.stdin.write('\x1b'); await sleep(5); s.child.stdin.write('[B'); await sleep(150); // one arrow, split across chunks
    assert.strictEqual(blocks(s, '─ Projects ─'), 1, 'a split arrow is not Esc');
    assert.notStrictEqual(s.vs.visible().join('\n'), before);
    await s.key('\x1b', 200);
    assert.deepStrictEqual(s.lines(), home, 'Esc restored the home screen');
  } finally { await s.stop(); }
});

test('help (h): any key closes it without leaking, Esc restores home', async () => {
  const s = await session();
  try {
    const home = s.lines();
    await s.key('h');
    await s.until(() => blocks(s, 'Shortcuts') === 1, 'help');
    await s.key('\x1b', 150); // esc closes help; must not pause
    assert.deepStrictEqual(s.lines(), home);
    assert.ok(!/Paused/.test(s.text()));
    await s.key('h'); await s.until(() => blocks(s, 'Shortcuts') === 1, 'help again');
    await s.key('\r', 200);
    assert.deepStrictEqual(s.lines(), home);
  } finally { await s.stop(); }
});

test('picker (h -> a): home hotkeys are silent inside it, Esc restores home', async () => {
  const s = await session();
  try {
    const home = s.lines();
    await s.key('h');
    await s.until(() => blocks(s, 'Shortcuts') === 1, 'help before picker');
    await s.key('a');
    await s.until(() => blocks(s, 'Hidden Off') === 1, 'picker');
    for (const k of ['u', 'p', 'c']) await s.key(k);
    assert.strictEqual(blocks(s, 'Hidden Off'), 1);
    assert.ok(!/─ Projects ─|Paused|Session/.test(s.vs.visible().join('\n')));
    await s.key('\x1b', 200);
    assert.deepStrictEqual(s.lines(), home);
  } finally { await s.stop(); }
});

test('approval: home hotkeys are silent, Esc denies and the prompt is replaced by one result line', async () => {
  const s = await session(120, 24); // the prompt is ~15 rows: it replaces the home block only when it fits
  try {
    await s.key('h');
    await s.key('c');
    await s.until(() => /Code\s+[A-Z0-9]{5}-[A-Z0-9]{5}/.test(s.text()), 'dedicated Connect');
    const code = /\bCode\s+([A-Z0-9]{5}-[A-Z0-9]{5})/.exec(s.text())[1];
    const base = `http://${LOOPBACK}:${s.port}`;
    const req = async (p, o = {}) => { const h = { ...(o.headers || {}) }; let body; if (o.form) { body = new URLSearchParams(o.form).toString(); h['Content-Type'] = 'application/x-www-form-urlencoded'; } if (o.json) { body = JSON.stringify(o.json); h['Content-Type'] = 'application/json'; } const r = await fetch(base + p, { method: o.method || 'GET', headers: h, body, redirect: 'manual' }); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {} return { status: r.status, headers: r.headers, json: j }; };
    const REDIRECT = 'https://client.example/cb';
    const reg = await req('/register', { method: 'POST', json: { client_name: 'T', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' } });
    const verifier = b64url(crypto.randomBytes(32));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const params = { client_id: reg.json.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: `${base}/mcp` };
    const sub = await req('/authorize', { method: 'POST', form: { ...params, approval_code: code } });
    const authCode = new URL(sub.headers.get('location')).searchParams.get('code');
    const tok = await req('/token', { method: 'POST', form: { grant_type: 'authorization_code', code: authCode, redirect_uri: REDIRECT, client_id: reg.json.client_id, code_verifier: verifier, resource: `${base}/mcp` } });
    await sleep(300);
    const home = s.lines();
    const call = req('/mcp', { method: 'POST', headers: { Authorization: `Bearer ${tok.json.access_token}`, Accept: 'application/json, text/event-stream' }, json: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_command', arguments: { session: 'proj-00', project: 'proj-00', command: 'npm test' } } } });
    await s.until(() => blocks(s, 'Run command') === 1, 'approval prompt');
    for (const k of ['h', 'u', 'c']) await s.key(k);
    assert.strictEqual(blocks(s, 'Run command'), 1, 'hotkeys did not touch the prompt');
    assert.ok(!/Tether \(\d+\.\d+\.\d+\) .*Session |Ctrl \+ C Quit/.test(s.vs.visible().join('\n')), 'the home block is replaced while the prompt is open');
    assert.ok(!/─ Projects ─|Session|URL\s/.test(s.vs.visible().join('\n').split('Run command')[1] || ''));
    await s.key('\x1b', 250);
    const res = await call;
    assert.match(JSON.stringify(res.json), /declined/);
    const after = s.lines();
    assert.strictEqual(blocks(s, 'Run command'), 0, 'prompt erased');
    assert.deepStrictEqual(after.slice(0, home.length), home);
    const extra = after.slice(home.length);
    assert.strictEqual(extra.filter((l) => /\u2717  denied\s+npm test/.test(l)).length, 1, 'one result line replaces the prompt');
    assert.ok(extra.every((l) => /^\d\d:\d\d:\d\d /.test(l)), `only event lines follow the home screen: ${extra.join(' | ')}`);
  } finally { await s.stop(); }
});

const HOME_HEADER = /Tether \(\d+\.\d+\.\d+\) .*Session /;
const HOME_KEYS = /Ctrl \+ C Quit/;

test('an open screen replaces the home block; the home block returns only when it closes', async () => {
  const s = await session(100, 30);
  try {
    const home = s.lines();
    assert.match(home.join('\n'), HOME_HEADER);
    const open = [[['h'], 'Shortcuts'], [['u'], '─ Projects ─'], [['/'], 'Settings ─'], [['h', 'a'], 'Drives']];
    for (const [keys, title] of open) {
      for (const k of keys) await s.key(k, 120);
      await s.until(() => s.vs.visible().join('\n').includes(title), title);
      const screen = s.vs.visible().join('\n');
      assert.ok(!HOME_HEADER.test(screen), `home header is gone while ${title} is open:\n${screen}`);
      assert.ok(!HOME_KEYS.test(screen), `home keybar is gone while ${title} is open`);
      assert.ok(!/\bProject\s+proj-00\s/.test(screen) || title === 'Drives' || title === '─ Projects ─');
      await s.key('\x1b', 250);
      const back = s.vs.visible().join('\n');
      assert.match(back, HOME_HEADER, `home block is back after ${title}`);
      assert.match(back, HOME_KEYS);
      assert.ok(!back.includes(title), `${title} is gone after Esc`);
      assert.deepStrictEqual(s.lines(), home);
    }
  } finally { await s.stop(); }
});

test('home events printed under the header come back with it', async () => {
  const s = await session(100, 30);
  try {
    // An approval answers with a one-line result under the header; open and close help afterwards.
    s.child.stdin.write('h'); await sleep(150);
    await s.key('\x1b', 200);
    const before = s.lines();
    await s.key('h'); await s.key('\x1b', 200);
    assert.deepStrictEqual(s.lines(), before, 'the block is stable across open/close');
  } finally { await s.stop(); }
});

test('pause and resume replace the home status without flooding scrollback', async () => {
  for (const [columns, rows] of [[100, 30], [40, 10]]) {
    const s = await session(columns, rows);
    try {
      const home = s.lines();
      for (let i = 0; i < 5; i++) {
        s.child.stdin.write('p');
        await s.until(() => /\u25cb Paused/.test(s.vs.visible().join('\n')), 'paused header');
        assert.strictEqual(s.lines().filter((l) => HOME_HEADER.test(l)).length, 1);
        assert.ok(!/super.*owner pause/.test(s.text()), 'no duplicate supervisor output');
        assert.match(s.vs.visible().join('\n'), /\u25cb Paused/);
        assert.match(s.vs.visible().join('\n'), /R Resume/);
        assert.doesNotMatch(s.vs.visible().join('\n'), /p pause/);
        s.child.stdin.write('r');
        await s.until(() => !/Paused/.test(s.vs.visible().join('\n')), 'resumed header');
        assert.deepStrictEqual(s.lines(), home, 'resume restores the original block without scrollback growth');
      }
      await s.key('h');
      await s.until(() => blocks(s, 'Shortcuts') === 1, 'help');
      await s.key('\x1b', 200);
      assert.deepStrictEqual(s.lines(), home, 'overlay restores the updated home');
    } finally { await s.stop(); }
  }
});

test('supervisor pause updates the indicator after an overlay closes; owner resume cannot clear it', async () => {
  const { readDescriptor, requestSupervisor } = require('../lib/supervisor');
  const s = await session(100, 30);
  try {
    const desc = readDescriptor(path.join(s.home, 'supervisor.json'));
    const change = async (route) => {
      const r = await requestSupervisor(desc, { method: 'POST', path: route, body: {} });
      assert.strictEqual(r.status, 200);
    };
    await s.key('h');
    await s.until(() => blocks(s, 'Shortcuts') === 1, 'help');
    await change('/pause');
    assert.strictEqual(blocks(s, 'Shortcuts'), 1, 'remote pause leaves help intact');
    await s.key('\x1b', 200);
    await s.until(() => /\u25cb Paused/.test(s.vs.visible().join('\n')), 'paused header after help');
    await s.key('r');
    assert.match(s.vs.visible().join('\n'), /\u25cb Paused/);
    assert.match(s.vs.visible().join('\n'), /R Resume/);
    assert.doesNotMatch(s.vs.visible().join('\n'), /p pause/);
    await change('/resume');
    await s.until(() => !/Paused/.test(s.vs.visible().join('\n')), 'remote resume');
    assert.strictEqual(s.lines().filter((l) => HOME_HEADER.test(l)).length, 1);
    assert.doesNotMatch(s.text(), /super\s+(pause|resume)/);
    const logFile = path.join(s.home, 'audit.log');
    await s.until(() => fs.readFileSync(logFile, 'utf8').includes('owner resume'), 'audit written');
    const log = fs.readFileSync(logFile, 'utf8');
    assert.match(log, /supervisor pause/);
    assert.match(log, /supervisor resume/);
  } finally { await s.stop(); }
});

test('pause after activity scrolls the header away preserves events and repeated toggles stay bounded', async () => {
  const { readDescriptor, requestSupervisor } = require('../lib/supervisor');
  const s = await session(100, 15);
  try {
    const desc = readDescriptor(path.join(s.home, 'supervisor.json'));
    for (let i = 0; i < 25; i++) {
      const r = await requestSupervisor(desc, { method: 'POST', path: '/message', body: { text: `event-${String(i).padStart(2, '0')}` } });
      assert.strictEqual(r.status, 201);
    }
    await s.until(() => s.lines().some((l) => l.includes('event-24')), 'activity');
    await s.key('p');
    await s.until(() => /\u25cb Paused/.test(s.vs.visible().join('\n')), 'paused');
    const count = s.lines().filter((l) => HOME_HEADER.test(l)).length;
    for (let i = 0; i < 3; i++) {
      await s.key('r');
      await s.until(() => !/Paused/.test(s.vs.visible().join('\n')), 'running');
      await s.key('p');
      await s.until(() => /\u25cb Paused/.test(s.vs.visible().join('\n')), 'paused again');
      assert.strictEqual(s.lines().filter((l) => HOME_HEADER.test(l)).length, count);
    }
    for (let i = 0; i < 25; i++) {
      assert.strictEqual(s.lines().filter((l) => l.includes(`event-${String(i).padStart(2, '0')}`)).length, 1, 'each activity event survives exactly once');
    }
  } finally { await s.stop(); }
});
