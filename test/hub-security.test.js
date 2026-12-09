'use strict';
require('./_env');
// Review fixes H1 (no project-based forwarding), H2 (session tokens bound to a live registration), H3 (hub is opt-in)
// and P1 (batches get the same checks as single calls), all against real spawned tether terminals.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHub, probeHub } = require('../lib/hub');
const supLib = require('../lib/supervisor');

const BRIDGE = path.join(__dirname, '..', 'tether.js');
const LOOPBACK = ['127', '0', '0', '1'].join('.');
const b64url = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, LOOPBACK, () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
}

async function httpReq(base, p, { method = 'GET', headers = {}, form, json } = {}) {
  const h = { ...headers };
  let body;
  if (form) { body = new URLSearchParams(form).toString(); h['Content-Type'] = 'application/x-www-form-urlencoded'; }
  if (json !== undefined) { body = JSON.stringify(json); h['Content-Type'] = 'application/json'; }
  const res = await fetch(base + p, { method, headers: h, body, redirect: 'manual' });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json: parsed };
}

const REDIRECT = 'https://client.example/cb';
async function authParams(base, resourcePath, name = 'Chat') {
  const reg = await httpReq(base, '/register', { method: 'POST', json: { client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' } });
  assert.strictEqual(reg.status, 201, reg.text);
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, params: { client_id: reg.json.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: `${base}${resourcePath}` } };
}
async function oauthConnect(base, approvalCode, resourcePath = '/mcp') {
  const { verifier, params } = await authParams(base, resourcePath);
  const sub = await httpReq(base, '/authorize', { method: 'POST', form: { ...params, approval_code: approvalCode } });
  assert.strictEqual(sub.status, 302, sub.text);
  const code = new URL(sub.headers.get('location')).searchParams.get('code');
  const tok = await httpReq(base, '/token', { method: 'POST', form: { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: params.client_id, code_verifier: verifier, resource: `${base}${resourcePath}` } });
  assert.strictEqual(tok.status, 200, tok.text);
  return tok.json.access_token;
}

class Term {
  constructor(home, cwd, args) {
    this.out = '';
    this.proc = spawn(process.execPath, [BRIDGE, '--tunnel', 'none', ...args], { cwd, env: { ...process.env, TETHER_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdout.on('data', (d) => { this.out += d.toString('utf8'); });
    this.proc.stderr.on('data', (d) => { this.out += d.toString('utf8'); });
    this.exited = new Promise((r) => this.proc.on('exit', (code) => r(code)));
  }
  async until(re, ms = 15_000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { const m = re.exec(plain(this.out)); if (m) return m; await sleep(100); }
    throw new Error(`timeout waiting for ${re}:\n${this.out}`);
  }
  async stop() { try { this.proc.kill('SIGTERM'); } catch {} await sleep(500); try { this.proc.kill('SIGKILL'); } catch {} }
}

const rpc = (base, p, tok, id, method, params) => httpReq(base, p, { method: 'POST', headers: { Authorization: `Bearer ${tok}` }, json: { jsonrpc: '2.0', id, method, params } });
const call = (base, p, tok, id, name, args) => rpc(base, p, tok, id, 'tools/call', { name, arguments: args });
// The rotated approval code, read from the hub's own health endpoint: the terminal never prints it.
const nextCode = async (home, previous) => {
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    const h = await probeHub(path.join(home, 'hub.json'));
    if (h && h.health.approvalCode && h.health.approvalCode !== previous) return h.health.approvalCode;
    await sleep(100);
  }
  throw new Error('no rotated code');
};

test('H2: resolveSession matches the exact id only and every registration gets its own nonce', () => {
  const hub = createHub({ localSession: { id: 'alpha', project: 'alpha-proj', cwd: '/x' }, getPublicUrl: () => 'http://127.0.0.1:1' });
  assert.ok(hub.resolveSession('alpha'));
  assert.strictEqual(hub.resolveSession('ALPHA'), null, 'no case-insensitive fallback');
  assert.strictEqual(hub.resolveSession('alpha-proj'), null, 'no project-name fallback');
  assert.strictEqual(hub.resolveSession(''), null);
  assert.strictEqual(hub.resolveSession(undefined), null);
  assert.strictEqual(hub.resolveByProject, undefined, 'project-based routing is gone');
  const info = hub.sessionInfo('alpha');
  assert.match(info.nonce, /^[0-9a-f]{32}$/);
  assert.deepStrictEqual(Object.keys(info).sort(), ['id', 'nonce', 'project']);
});

test('H1/H2/P1: real hub + worker (hub terminal is --project alpha --read-only)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-hsec-'));
  const home = path.join(root, 'home');
  const alpha = path.join(root, 'alpha');
  const beta = path.join(root, 'beta');
  for (const d of [home, alpha, beta]) fs.mkdirSync(d, { recursive: true });
  const port = await freePort();
  const base = `http://${LOOPBACK}:${port}`;
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ port, tunnel: 'none', updateCheck: false, hub: true, sandbox: 'off', mode: 'auto', projects: { alpha, beta } }));
  const terms = [];
  try {
    const hub = new Term(home, alpha, ['--port', String(port), '--project', 'alpha', '--read-only']); terms.push(hub);
    const code1 = (await hub.until(/\bcode\s+([A-Z0-9-]+)/))[1];
    await hub.until(/\bmode\s+\S/);
    let worker = new Term(home, beta, ['--port', String(port)]); terms.push(worker);
    await worker.until(/session: beta/);
    assert.ok(fs.existsSync(path.join(home, 'hub.json')));

    // H2: authorize refuses a session that is not registered, on the page and on the submit.
    const ghost = await authParams(base, '/s/ghost/mcp');
    const page = await httpReq(base, '/authorize?' + new URLSearchParams(ghost.params));
    assert.strictEqual(page.status, 400);
    assert.match(page.text, /No open tether session/);
    const ghostPost = await httpReq(base, '/authorize', { method: 'POST', form: { ...ghost.params, approval_code: code1 } });
    assert.strictEqual(ghostPost.status, 400, 'a ghost session must not be approvable even with the right code');
    assert.strictEqual(ghostPost.headers.get('location'), null);
    const wrongCase = await authParams(base, '/s/BETA/mcp');
    assert.strictEqual((await httpReq(base, '/authorize?' + new URLSearchParams(wrongCase.params))).status, 400, 'ids match exactly');

    // The approval page names the session and its project.
    const ok = await authParams(base, '/s/beta/mcp');
    const okPage = await httpReq(base, '/authorize?' + new URLSearchParams(ok.params));
    assert.strictEqual(okPage.status, 200);
    assert.match(okPage.text, /session <b>beta<\/b> \(project: <b>beta<\/b>\)/);

    const tokShared = await oauthConnect(base, code1, '/mcp');
    const code2 = await nextCode(home, code1);
    const tokBeta = await oauthConnect(base, code2, '/s/beta/mcp');

    // H1 / SEP-2567: shared /mcp requires explicit exact `session` on every tool call (except list_sessions).
    // Terminal 1 (alpha) is --read-only, so session: 'alpha' refuses writes to both alpha and beta; omitting session also fails closed.
    for (const [id, args] of [
      [1, { project: 'beta', path: 'pwn.txt', content: 'x' }],
      [2, { session: 'alpha', project: 'alpha', path: 'pwn.txt', content: 'x' }],
      [21, { session: 'alpha', project: 'beta', path: 'pwn.txt', content: 'x' }],
      [22, { session: 'BETA', project: 'beta', path: 'pwn.txt', content: 'x' }],
    ]) {
      const r = await call(base, '/mcp', tokShared, id, 'write_file', args);
      assert.strictEqual(r.json.result.isError, true, `shared /mcp wrote unexpectedly (${JSON.stringify(args)}): ${r.text}`);
    }
    assert.ok(!fs.existsSync(path.join(beta, 'pwn.txt')) && !fs.existsSync(path.join(alpha, 'pwn.txt')));

    // Dedicated /s/beta/mcp refuses cross-session args.session
    const cross = await call(base, '/s/beta/mcp', tokBeta, 23, 'read_file', { session: 'alpha', project: 'beta', path: 'own.txt' });
    assert.strictEqual(cross.json.result.isError, true);
    assert.match(cross.json.result.content[0].text, /pinned to session "beta"/);

    // An --isolated worker cannot be reached via shared /mcp at all (only its dedicated /s/<id>/mcp URL)
    const iso = new Term(home, beta, ['--port', String(port), '--session', 'iso', '--isolated']); terms.push(iso);
    await iso.until(/session: iso/);
    const isoBlocked = await call(base, '/mcp', tokShared, 24, 'list_projects', { session: 'iso' });
    assert.strictEqual(isoBlocked.json.result.isError, true);
    assert.match(isoBlocked.json.result.content[0].text, /isolated/);
    await iso.stop();

    // The same write on beta's own session URL is the worker's decision (its own settings: writable).
    const own = await call(base, '/s/beta/mcp', tokBeta, 3, 'write_file', { project: 'beta', path: 'own.txt', content: 'ok' });
    assert.strictEqual(own.json.result.isError, false, own.text);
    assert.strictEqual(fs.readFileSync(path.join(beta, 'own.txt'), 'utf8'), 'ok');

    // P1: a batch gets exactly the single-call checks (missing session, read-only refusal and, when paused, the pause refusal).
    const batch = await httpReq(base, '/mcp', { method: 'POST', headers: { Authorization: `Bearer ${tokShared}` }, json: [
      { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'write_file', arguments: { project: 'beta', path: 'b1.txt', content: 'x' } } },
      { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'write_file', arguments: { session: 'alpha', project: 'alpha', path: 'b2.txt', content: 'x' } } },
    ] });
    assert.ok(Array.isArray(batch.json) && batch.json.length === 2, batch.text);
    for (const r of batch.json) assert.strictEqual(r.result.isError, true, `batch item ran: ${JSON.stringify(r)}`);
    const sup = supLib.readDescriptor(path.join(home, 'supervisor.json'));
    assert.ok(sup, 'supervisor.json');
    assert.strictEqual((await supLib.requestSupervisor(sup, { method: 'POST', path: '/pause', body: { reason: 'batch check' } })).status, 200);
    const pausedBatch = await httpReq(base, '/mcp', { method: 'POST', headers: { Authorization: `Bearer ${tokShared}` }, json: [
      { jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'list_projects', arguments: { session: 'alpha' } } },
      { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'read_file', arguments: { session: 'alpha', project: 'alpha', path: 'x' } } },
      { jsonrpc: '2.0', id: 22, method: 'tools/call', params: { name: 'supervisor_inbox', arguments: { session: 'alpha' } } },
    ] });
    assert.match(pausedBatch.json[0].result.content[0].text, /Paused by supervisor: batch check/);
    assert.match(pausedBatch.json[1].result.content[0].text, /Paused by supervisor: batch check/);
    assert.strictEqual(pausedBatch.json[2].result.isError, false, 'supervisor_inbox stays callable while paused');
    await supLib.requestSupervisor(sup, { method: 'POST', path: '/resume' });

    // H2: a new registration under the same name does not inherit the old registration's token.
    worker.proc.kill('SIGTERM');
    await worker.exited;
    const gone = await rpc(base, '/s/beta/mcp', tokBeta, 30, 'ping');
    assert.match(gone.json.error.message, /(No open tether session "beta"|Session "beta" is not reachable)/); // a killed worker is evicted on first contact
    const ghostAgain = await authParams(base, '/s/beta/mcp');
    assert.strictEqual((await httpReq(base, '/authorize?' + new URLSearchParams(ghostAgain.params))).status, 400, 'authorize refuses a session that has closed');
    worker = new Term(home, beta, ['--port', String(port)]); terms.push(worker);
    await worker.until(/session: beta/);
    assert.ok(plain(worker.out).includes(`${base}/s/beta/mcp`), 'same id is reused');
    const stale = await rpc(base, '/s/beta/mcp', tokBeta, 31, 'ping');
    assert.strictEqual(stale.status, 401, 'the old token must not work against the new registration');
    const code3 = await nextCode(home, code2);
    const tokBeta2 = await oauthConnect(base, code3, '/s/beta/mcp');
    assert.strictEqual((await rpc(base, '/s/beta/mcp', tokBeta2, 32, 'ping')).status, 200);
  } finally {
    for (const t of terms) await t.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('H3: the default config has the hub on', () => {
  const { loadSettings } = require('../lib/config');
  const cfg = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tether-hdef-')), 'config.json');
  try {
    fs.writeFileSync(cfg, JSON.stringify({ projects: {} }));
    assert.strictEqual(loadSettings(['--config', cfg, '--tunnel', 'none']).hub, true);
    fs.writeFileSync(cfg, JSON.stringify({ projects: {}, hub: false }));
    assert.strictEqual(loadSettings(['--config', cfg, '--tunnel', 'none']).hub, false);
  } finally { fs.rmSync(path.dirname(cfg), { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test('H3: with "hub": false there is no hub listener or hub.json, and a second terminal is refused as before 0.12', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-hoff-'));
  const home = path.join(root, 'home');
  const alpha = path.join(root, 'alpha');
  const beta = path.join(root, 'beta');
  for (const d of [home, alpha, beta]) fs.mkdirSync(d, { recursive: true });
  const port = await freePort();
  const base = `http://${LOOPBACK}:${port}`;
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ port, tunnel: 'none', updateCheck: false, hub: false, sandbox: 'off', projects: { alpha, beta } }));
  const terms = [];
  try {
    const first = new Term(home, alpha, ['--port', String(port)]); terms.push(first);
    const code1 = (await first.until(/\bcode\s+([A-Z0-9-]+)/))[1];
    await first.until(/\bmode\s+\S/);
    assert.ok(!fs.existsSync(path.join(home, 'hub.json')), 'hub.json must not exist with the hub off');
    // Not even the local session URL exists.
    const sess = await authParams(base, '/s/alpha/mcp');
    assert.strictEqual((await httpReq(base, '/authorize?' + new URLSearchParams(sess.params))).status, 400);
    const tok = await oauthConnect(base, code1, '/mcp');
    assert.strictEqual((await call(base, '/mcp', tok, 1, 'list_projects', {})).json.result.isError, false);
    // A second terminal does not attach: it fails on the busy port.
    const second = new Term(home, beta, ['--port', String(port)]); terms.push(second);
    const code = await Promise.race([second.exited, sleep(10_000).then(() => 'timeout')]);
    assert.notStrictEqual(code, 'timeout', `second terminal kept running:\n${second.out}`);
    assert.match(plain(second.out), /Port \d+ is busy/);
    assert.doesNotMatch(plain(second.out), /session:/);
    assert.ok(!fs.existsSync(path.join(home, 'hub.json')));
    assert.deepStrictEqual(fs.readdirSync(home).filter((n) => /^supervisor-.+\.json$/.test(n)), []);
  } finally {
    for (const t of terms) await t.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
