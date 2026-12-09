'use strict';
require('./_env');
// Multi-session Hub + Worker routing (zero extra subdomains) and LRU + bottom-active `tether list` ordering.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { orderProjectsForList } = require('../lib/config');
const { probeHub } = require('../lib/hub');

const BRIDGE = path.join(__dirname, '..', 'tether.js');
const LOOPBACK = ['127', '0', '0', '1'].join('.');
const tmp = (p = 'tether-hub-') => fs.mkdtempSync(path.join(os.tmpdir(), p));
const b64url = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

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

async function oauthConnect(base, approvalCode, resourcePath = '/mcp') {
  const REDIRECT = 'https://client.example/cb';
  const reg = await httpReq(base, '/register', { method: 'POST', json: { client_name: `Chat-${resourcePath}`, redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' } });
  assert.strictEqual(reg.status, 201, reg.text);
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const params = { client_id: reg.json.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: `${base}${resourcePath}` };
  const sub = await httpReq(base, '/authorize', { method: 'POST', form: { ...params, approval_code: approvalCode } });
  assert.strictEqual(sub.status, 302, sub.text);
  const code = new URL(sub.headers.get('location')).searchParams.get('code');
  const tok = await httpReq(base, '/token', { method: 'POST', form: { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: reg.json.client_id, code_verifier: verifier, resource: `${base}${resourcePath}` } });
  assert.strictEqual(tok.status, 200, tok.text);
  return tok.json.access_token;
}

test('orderProjectsForList puts oldest/unused inactive projects first, recently used closest to bottom, and active sessions at the bottom', () => {
  const projects = ['zebra', 'alpha', 'middle', 'recent', 'active-a', 'active-b'].map((name) => ({ name }));
  const usage = { recent: 5000, middle: 2000, 'active-a': 1000, 'active-b': 6000 };
  const ordered = orderProjectsForList(projects, { active: 'active-a', liveProjects: new Set(['active-b']), usage });
  assert.deepStrictEqual(ordered.inactive.map((p) => p.name), ['alpha', 'zebra', 'middle', 'recent']);
  assert.deepStrictEqual(ordered.active.map((p) => p.name), ['active-a', 'active-b']);
});

test('multi-session Hub + Worker routing: two terminals share one port/domain with path-scoped /s/<id>/mcp and project-aware /mcp', async () => {
  const baseTmp = tmp();
  const home = path.join(baseTmp, 'home');
  const alpha = path.join(baseTmp, 'alpha');
  const beta = path.join(baseTmp, 'beta');
  const gamma = path.join(baseTmp, 'gamma');
  for (const d of [home, alpha, beta, gamma]) fs.mkdirSync(d, { recursive: true });
  const port = await freePort();
  const base = `http://${LOOPBACK}:${port}`;
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    port, tunnel: 'none', updateCheck: false, hub: true, projects: { alpha, beta, gamma },
  }));
  fs.writeFileSync(path.join(home, 'usage.json'), JSON.stringify({ gamma: Date.now() - 60_000 }));

  const cli = (cwd, ...args) => {
    try { return { code: 0, out: execFileSync(process.execPath, [BRIDGE, ...args], { cwd, env: { ...process.env, TETHER_HOME: home }, encoding: 'utf8' }) }; }
    catch (e) { return { code: e.status, out: `${e.stdout}${e.stderr}` }; }
  };

  const hubProc = spawn(process.execPath, [BRIDGE, '--tunnel', 'none', '--port', String(port)], {
    cwd: alpha, env: { ...process.env, TETHER_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let hubOut = '';
  hubProc.stdout.on('data', (d) => { hubOut += d.toString('utf8'); });

  let workerProc = null;
  let workerOut = '';
  try {
    let code1 = null;
    const dl1 = Date.now() + 10_000;
    while (Date.now() < dl1) {
      const clean = plain(hubOut);
      const m = /\bcode\s+([A-Z0-9-]+)/.exec(clean);
      if (m && /\bmode\s+\S/.test(clean)) { code1 = m[1]; break; }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(code1, `Hub failed to start:\n${hubOut}`);

    // Start second tether terminal in `beta` on the SAME port/TETHER_HOME — must attach as worker instead of EADDRINUSE
    workerProc = spawn(process.execPath, [BRIDGE, '--tunnel', 'none', '--port', String(port)], {
      cwd: beta, env: { ...process.env, TETHER_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    workerProc.stdout.on('data', (d) => { workerOut += d.toString('utf8'); });
    workerProc.stderr.on('data', (d) => { workerOut += d.toString('utf8'); });

    const dl2 = Date.now() + 10_000;
    while (Date.now() < dl2) {
      if (/\bmode\s+\S/.test(plain(workerOut))) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.match(plain(workerOut), /session: beta/, `Worker did not attach:\n${workerOut}`);
    assert.ok(plain(workerOut).includes(`${base}/s/beta/mcp`), `Worker banner missing session URL:\n${workerOut}`);

    // `tether sessions` lists both sessions with project and folder
    const sessOut = plain(cli(baseTmp, 'sessions').out);
    assert.match(sessOut, /alpha\s+project=alpha\s+folder=alpha/);
    assert.match(sessOut, /beta\s+project=beta\s+folder=beta/);

    // `tether list` puts inactive (gamma) above `--- active ---` and both live sessions (alpha, beta) at the bottom
    const listOut = plain(cli(alpha, 'list').out);
    const gammaIdx = listOut.indexOf('gamma');
    const sepIdx = listOut.indexOf('--- active ---');
    const alphaIdx = listOut.indexOf('alpha');
    const betaIdx = listOut.indexOf('beta');
    assert.ok(gammaIdx >= 0 && sepIdx > gammaIdx, `gamma should be above active section:\n${listOut}`);
    assert.ok(alphaIdx > sepIdx && betaIdx > sepIdx, `both active sessions should be at the bottom:\n${listOut}`);
    assert.match(listOut, /open sessions:/);

    // Protected-resource metadata for /s/beta/mcp uses the same domain & OAuth issuer
    const prm = await httpReq(base, '/.well-known/oauth-protected-resource/s/beta/mcp');
    assert.strictEqual(prm.status, 200);
    assert.strictEqual(prm.json.resource, `${base}/s/beta/mcp`);
    assert.deepStrictEqual(prm.json.authorization_servers, [base]);

    // Connect Chat 1 on shared /mcp
    const tokShared = await oauthConnect(base, code1, '/mcp');
    // Read rotated approval code from Terminal 1 stdout for Chat 2 on /s/beta/mcp
    let code2 = null;
    const dlCode2 = Date.now() + 5000;
    while (Date.now() < dlCode2) {
      const h = await probeHub(path.join(home, 'hub.json'));
      if (h && h.health.approvalCode && h.health.approvalCode !== code1) { code2 = h.health.approvalCode; break; }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(code2, 'the hub did not rotate the code');
    assert.ok(!plain(hubOut).includes(code2), 'the rotated code is never printed');
    const tokBeta = await oauthConnect(base, code2, '/s/beta/mcp');

    // RFC 8707 resource binding: token for /mcp must be rejected on /s/beta/mcp and vice versa
    const wrong1 = await httpReq(base, '/s/beta/mcp', {
      method: 'POST', headers: { Authorization: `Bearer ${tokShared}` },
      json: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    assert.strictEqual(wrong1.status, 401);
    const wrong2 = await httpReq(base, '/mcp', {
      method: 'POST', headers: { Authorization: `Bearer ${tokBeta}` },
      json: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    assert.strictEqual(wrong2.status, 401);

    // Single-app /mcp: list_sessions shows both session handles with active project + folder
    const lsShared = await httpReq(base, '/mcp', {
      method: 'POST', headers: { Authorization: `Bearer ${tokShared}` },
      json: { jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'list_sessions', arguments: {} } },
    });
    assert.strictEqual(lsShared.json.result.isError, false);
    assert.match(lsShared.json.result.content[0].text, /- alpha — active project: alpha, folder: alpha/);
    assert.match(lsShared.json.result.content[0].text, /- beta — active project: beta, folder: beta/);

    // tools/list on /mcp marks "session" as required on tools other than list_sessions
    const toolsList = await httpReq(base, '/mcp', {
      method: 'POST', headers: { Authorization: `Bearer ${tokShared}` },
      json: { jsonrpc: '2.0', id: 21, method: 'tools/list', params: {} },
    });
    const wfTool = toolsList.json.result.tools.find((t) => t.name === 'write_file');
    const lsTool = toolsList.json.result.tools.find((t) => t.name === 'list_sessions');
    assert.ok(wfTool && Array.isArray(wfTool.inputSchema.required) && wfTool.inputSchema.required.includes('session'));
    assert.ok(lsTool && !(lsTool.inputSchema.required || []).includes('session'));

    // Chat 2 on /s/beta/mcp sees beta as active and can write beta + use beta's own supervisor
    const initBeta = await httpReq(base, '/s/beta/mcp', {
      method: 'POST', headers: { Authorization: `Bearer ${tokBeta}` },
      json: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', clientInfo: { name: 'chat2' }, capabilities: {} } },
    });
    assert.match(initBeta.json.result.instructions, /active project is "beta"/);

    // Send a supervisor message specifically to --session beta
    assert.match(cli(baseTmp, 'supervise', 'send', 'Hello beta session', '--session', 'beta').out, /Queued m1/);
    // Reach beta's supervisor through single-app /mcp using session: 'beta'
    const inboxBetaShared = await httpReq(base, '/mcp', {
      method: 'POST', headers: { Authorization: `Bearer ${tokShared}` },
      json: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'supervisor_inbox', arguments: { session: 'beta' } } },
    });
    assert.match(inboxBetaShared.json.result.content[0].text, /Hello beta session/);

    // Alpha's supervisor did NOT receive beta's message
    const inboxAlpha = await httpReq(base, '/mcp', {
      method: 'POST', headers: { Authorization: `Bearer ${tokShared}` },
      json: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'supervisor_inbox', arguments: { session: 'alpha' } } },
    });
    assert.match(inboxAlpha.json.result.content[0].text, /No unread supervisor messages/);

    // Single-app /mcp refuses calls without "session", routes session: 'alpha' to alpha and session: 'beta' to beta
    const noSess = await httpReq(base, '/mcp', {
      method: 'POST', headers: { Authorization: `Bearer ${tokShared}` },
      json: { jsonrpc: '2.0', id: 39, method: 'tools/call', params: { name: 'write_file', arguments: { project: 'alpha', path: 'nosess.txt', content: 'x' } } },
    });
    assert.strictEqual(noSess.json.result.isError, true);
    assert.match(noSess.json.result.content[0].text, /Missing required "session" argument/);
    assert.ok(!fs.existsSync(path.join(alpha, 'nosess.txt')));

    const wAlpha = await httpReq(base, '/mcp', {
      method: 'POST', headers: { Authorization: `Bearer ${tokShared}` },
      json: { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'write_file', arguments: { session: 'alpha', project: 'alpha', path: 'a.txt', content: 'from-alpha\n' } } },
    });
    assert.strictEqual(wAlpha.json.result.isError, false);
    assert.strictEqual(fs.readFileSync(path.join(alpha, 'a.txt'), 'utf8'), 'from-alpha\n');

    // Cross-project write through session: 'alpha' into beta is still refused (beta is read-only in alpha's terminal)
    const wBetaViaAlpha = await httpReq(base, '/mcp', {
      method: 'POST', headers: { Authorization: `Bearer ${tokShared}` },
      json: { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'write_file', arguments: { session: 'alpha', project: 'beta', path: 'b-bad.txt', content: 'nope' } } },
    });
    assert.strictEqual(wBetaViaAlpha.json.result.isError, true);
    assert.ok(!fs.existsSync(path.join(beta, 'b-bad.txt')));

    // Same single /mcp app with session: 'beta' writes beta cleanly
    const wBetaShared = await httpReq(base, '/mcp', {
      method: 'POST', headers: { Authorization: `Bearer ${tokShared}` },
      json: { jsonrpc: '2.0', id: 51, method: 'tools/call', params: { name: 'write_file', arguments: { session: 'beta', project: 'beta', path: 'b.txt', content: 'from-beta\n' } } },
    });
    assert.strictEqual(wBetaShared.json.result.isError, false);
    assert.strictEqual(fs.readFileSync(path.join(beta, 'b.txt'), 'utf8'), 'from-beta\n');

    const wGamma = await httpReq(base, '/mcp', {
      method: 'POST', headers: { Authorization: `Bearer ${tokShared}` },
      json: { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'write_file', arguments: { session: 'alpha', project: 'gamma', path: 'g.txt', content: 'nope\n' } } },
    });
    assert.strictEqual(wGamma.json.result.isError, true);
    assert.ok(!fs.existsSync(path.join(gamma, 'g.txt')));

    // Failover: close Terminal 1 (alpha) — detached hub daemon stays up on the same PID and Terminal 2 (beta) keeps serving!
    const hubDescBefore = JSON.parse(fs.readFileSync(path.join(home, 'hub.json'), 'utf8'));
    assert.strictEqual(hubDescBefore.daemon, true);
    hubProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 700));
    const hubDescAfter = JSON.parse(fs.readFileSync(path.join(home, 'hub.json'), 'utf8'));
    assert.strictEqual(hubDescAfter.pid, hubDescBefore.pid, 'hub daemon PID must survive closing Terminal 1');

    const wBetaAfterT1 = await httpReq(base, '/mcp', {
      method: 'POST', headers: { Authorization: `Bearer ${tokShared}` },
      json: { jsonrpc: '2.0', id: 61, method: 'tools/call', params: { name: 'write_file', arguments: { session: 'beta', project: 'beta', path: 'after-t1.txt', content: 'still-up\n' } } },
    });
    assert.strictEqual(wBetaAfterT1.json.result.isError, false);
    assert.strictEqual(fs.readFileSync(path.join(beta, 'after-t1.txt'), 'utf8'), 'still-up\n');

    // `tether supervise status` without --session auto-resolves to the sole remaining session (beta)
    assert.match(cli(baseTmp, 'supervise', 'status').out, /session=beta/);

    // Stop Terminal 2 (beta, the last worker) -> daemon auto-exits and removes hub.json
    workerProc.kill('SIGTERM');
    const dlExit = Date.now() + 5000;
    while (Date.now() < dlExit && fs.existsSync(path.join(home, 'hub.json'))) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(!fs.existsSync(path.join(home, 'hub.json')), 'hub daemon must auto-exit and remove hub.json after the last worker closes');
  } finally {
    if (workerProc && !workerProc.killed) workerProc.kill('SIGKILL');
    if (!hubProc.killed) hubProc.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 500));
    fs.rmSync(baseTmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
