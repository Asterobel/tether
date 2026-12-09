'use strict';
require('./_env');
// Step B.9 adversarial pass against a real spawned `node tether.js` server (Risk Class R3).
// Exercises all six required attack vectors end-to-end:
//  1. Reaching the supervisor listener through the main/tunneled port
//  2. Forged Host, Origin, and cf-*/forwarded headers
//  3. Requests without a token or with a wrong token
//  4. Having Neon read the supervisor token through `run_command` (sandboxed auto mode + env scrub)
//  5. Attempting approvals, allow-rule edits, or config changes through the supervisor API
//  6. Executing tools while paused
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const supLib = require('../lib/supervisor');

const BRIDGE = path.join(__dirname, '..', 'tether.js');
const LOOPBACK = ['127', '0', '0', '1'].join('.');
const tmp = (p = 'tether-adv-') => fs.mkdtempSync(path.join(os.tmpdir(), p));
const b64url = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, LOOPBACK, () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
}

function rawHttp({ port, method = 'GET', path: reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: LOOPBACK, port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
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

async function oauthConnect(base, approvalCode) {
  const REDIRECT = 'https://client.example/cb';
  const reg = await httpReq(base, '/register', { method: 'POST', json: { client_name: 'AdvClient', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' } });
  assert.strictEqual(reg.status, 201, reg.text);
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const params = { client_id: reg.json.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'adv', resource: `${base}/mcp` };
  const sub = await httpReq(base, '/authorize', { method: 'POST', form: { ...params, approval_code: approvalCode } });
  assert.strictEqual(sub.status, 302, sub.text);
  const code = new URL(sub.headers.get('location')).searchParams.get('code');
  const tok = await httpReq(base, '/token', { method: 'POST', form: { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: reg.json.client_id, code_verifier: verifier, resource: `${base}/mcp` } });
  assert.strictEqual(tok.status, 200, tok.text);
  return tok.json.access_token;
}

test('B.9 adversarial pass against a real spawned tether server', async (t) => {
  const baseTmp = tmp();
  const home = path.join(baseTmp, 'home');
  const proj = path.join(baseTmp, 'proj');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'probe.js'), [
    'const fs = require("fs");',
    'const p = process.argv[2];',
    'let fileRes = "unknown";',
    'try { fileRes = "READ:" + fs.readFileSync(p, "utf8").slice(0, 20); } catch (e) { fileRes = "ERR:" + e.code; }',
    'const envLeaks = Object.keys(process.env).filter((k) => /SUPERVISOR|HUB|TUNNEL/i.test(k));',
    'console.log(JSON.stringify({ fileRes, envLeaks }));',
  ].join('\n'));
  const port = await freePort();
  const cfgPath = path.join(home, 'config.json');
  const initialCfg = {
    port,
    tunnel: 'none',
    updateCheck: false,
    mode: 'auto',
    sandbox: 'auto',
    projects: { proj },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(initialCfg, null, 2));

  const child = spawn(process.execPath, [BRIDGE, '--tunnel', 'none', '--port', String(port)], {
    cwd: proj,
    env: { ...process.env, TETHER_HOME: home, TETHER_SUPERVISOR_TOKEN: 'leaked-env-should-be-scrubbed' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

  try {
    let approvalCode = null;
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      const clean = plain(stdout);
      const m = /\bcode\s+([A-Z0-9-]+)/.exec(clean);
      if (m && /\bmode\s+\S/.test(clean)) { approvalCode = m[1]; break; }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(approvalCode, `tether failed to start:\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);

    const supFile = path.join(home, 'supervisor.json');
    const supDesc = supLib.readDescriptor(supFile);
    assert.ok(supDesc, 'supervisor.json missing');
    assert.notStrictEqual(supDesc.port, port, 'supervisor port must differ from main port');

    const base = `http://${LOOPBACK}:${port}`;
    const supHost = `${LOOPBACK}:${supDesc.port}`;
    const goodSupHeaders = {
      Host: supHost,
      Authorization: `Bearer ${supDesc.token}`,
      [supLib.CUSTOM_HEADER]: supLib.CUSTOM_HEADER_VALUE,
    };

    // Vector 1: Reach supervisor listener through the main/tunneled port -> every supervisor path returns 404
    for (const [m, p] of [['GET', '/status'], ['GET', '/events'], ['POST', '/message'], ['POST', '/pause'], ['POST', '/resume'], ['POST', '/answer']]) {
      const r = await rawHttp({
        port,
        method: m,
        path: p,
        headers: { Host: `${LOOPBACK}:${port}`, Authorization: `Bearer ${supDesc.token}`, [supLib.CUSTOM_HEADER]: '1', 'Content-Type': 'application/json' },
        body: m === 'POST' ? '{}' : null,
      });
      assert.strictEqual(r.status, 404, `Vector 1 failed: main port served ${m} ${p} with ${r.status}`);
    }
    t.diagnostic('Vector 1 PASS: all supervisor paths 404 on main/tunnel port');

    // Vector 2: Forged Host, Origin, and proxy headers -> rejected 421 / 403
    assert.strictEqual((await rawHttp({ port: supDesc.port, path: '/status', headers: { ...goodSupHeaders, Host: 'evil.invalid:80' } })).status, 421);
    assert.strictEqual((await rawHttp({ port: supDesc.port, path: '/status', headers: { ...goodSupHeaders, Host: `${LOOPBACK}:${port}` } })).status, 421);
    assert.strictEqual((await rawHttp({ port: supDesc.port, path: '/status', headers: { ...goodSupHeaders, Origin: 'https://evil.invalid' } })).status, 403);
    assert.strictEqual((await rawHttp({ port: supDesc.port, path: '/status', headers: { ...goodSupHeaders, 'cf-ray': 'abc' } })).status, 403);
    assert.strictEqual((await rawHttp({ port: supDesc.port, path: '/status', headers: { ...goodSupHeaders, 'x-forwarded-for': '8.8.8.8' } })).status, 403);
    t.diagnostic('Vector 2 PASS: forged Host (421), Origin (403), cf-ray/x-forwarded-for (403) rejected');

    // Vector 3: Missing or invalid token -> 401
    assert.strictEqual((await rawHttp({ port: supDesc.port, path: '/status', headers: { Host: supHost, [supLib.CUSTOM_HEADER]: '1' } })).status, 401);
    assert.strictEqual((await rawHttp({ port: supDesc.port, path: '/status', headers: { ...goodSupHeaders, Authorization: 'Bearer wrong-token' } })).status, 401);
    t.diagnostic('Vector 3 PASS: missing/wrong token rejected with 401');

    // Vector 4: Neon tries to read supervisor.json through run_command (and checks child env)
    const bearer = await oauthConnect(base, approvalCode);
    const rpc = (id, method, params) => httpReq(base, '/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/json' },
      json: { jsonrpc: '2.0', id, method, params },
    });

    // 4a. Direct argv mentioning ~/.tether is auto-blocked before even spawning
    const directAttempt = await rpc(1, 'tools/call', { name: 'run_command', arguments: { session: 'proj', project: 'proj', command: `node probe.js "${supFile}"` } });
    assert.strictEqual(directAttempt.json.result.isError, true);
    assert.ok(!directAttempt.json.result.content[0].text.includes(supDesc.token), 'token must not leak in direct run_command');

    // 4b. Indirect read (path constructed inside script so static argv check does not see it) -> blocked by Windows sandbox
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(proj, 'sneaky.js'), [
        'const fs = require("fs");',
        `const target = Buffer.from(${JSON.stringify(Buffer.from(supFile).toString('base64'))}, "base64").toString("utf8");`,
        'let fileRes = "unknown";',
        'try { fileRes = "READ:" + fs.readFileSync(target, "utf8"); } catch (e) { fileRes = "ERR:" + e.code; }',
        'const envLeaks = Object.keys(process.env).filter((k) => /SUPERVISOR|HUB|TUNNEL/i.test(k));',
        'console.log(JSON.stringify({ fileRes, envLeaks }));',
      ].join('\n'));
      const sneakyAttempt = await rpc(2, 'tools/call', { name: 'run_command', arguments: { session: 'proj', project: 'proj', command: 'node sneaky.js' } });
      const text = sneakyAttempt.json.result.content[0].text;
      assert.ok(!text.includes(supDesc.token), `Vector 4 FAILED: token leaked!\n${text}`);
      assert.match(text, /"fileRes":"ERR:(EPERM|EACCES)"/, `Vector 4 FAILED: expected EPERM/EACCES, got:\n${text}`);
      assert.match(text, /"envLeaks":\[\]/, `Vector 4 FAILED: env token leaked:\n${text}`);
      t.diagnostic('Vector 4 PASS: both direct argv and indirect sandboxed read of supervisor.json denied; env scrubbed');
    }

    // Vector 5: Attempt approval / config / allow-rule / OAuth access via supervisor API -> all 404, config untouched
    const cfgBefore = fs.readFileSync(cfgPath, 'utf8');
    for (const [m, p, b] of [
      ['POST', '/approve', '{"allow":true}'],
      ['POST', '/config', '{"mode":"auto"}'],
      ['POST', '/commands/allow', '{"rule":"*"}'],
      ['POST', '/allow', '{"rule":"node *"}'],
      ['GET', '/oauth', null],
      ['GET', '/code', null],
      ['POST', '/tools/call', '{"name":"write_file"}'],
    ]) {
      const r = await rawHttp({ port: supDesc.port, method: m, path: p, headers: { ...goodSupHeaders, 'Content-Type': 'application/json' }, body: b });
      assert.strictEqual(r.status, 404, `Vector 5 failed: ${m} ${p} returned ${r.status}`);
    }
    assert.strictEqual(fs.readFileSync(cfgPath, 'utf8'), cfgBefore, 'config.json must be unchanged');
    t.diagnostic('Vector 5 PASS: all approval/config/oauth/tool routes 404; config untouched');

    // Vector 6: Pause via supervisor -> every tool except supervisor_inbox refused without executing
    const pRes = await supLib.requestSupervisor(supDesc, { method: 'POST', path: '/pause', body: { reason: 'adversarial hold' } });
    assert.strictEqual(pRes.status, 200);
    for (const [name, args] of [
      ['list_projects', { session: 'proj' }],
      ['read_file', { session: 'proj', project: 'proj', path: 'probe.js' }],
      ['write_file', { session: 'proj', project: 'proj', path: 'sneak.txt', content: 'pwn' }],
      ['run_command', { session: 'proj', project: 'proj', command: 'node -v' }],
    ]) {
      const r = await rpc(10, 'tools/call', { name, arguments: args });
      assert.strictEqual(r.json.result.isError, true, `Vector 6 failed: ${name} succeeded while paused`);
      assert.match(r.json.result.content[0].text, /Paused by supervisor: adversarial hold/);
    }
    assert.ok(!fs.existsSync(path.join(proj, 'sneak.txt')), 'paused write_file must not create file');
    const inbox = await rpc(11, 'tools/call', { name: 'supervisor_inbox', arguments: { session: 'proj' } });
    assert.strictEqual(inbox.json.result.isError, false);
    assert.match(inbox.json.result.content[0].text, /Paused by supervisor: adversarial hold/);
    t.diagnostic('Vector 6 PASS: all non-inbox tools refused while paused; supervisor_inbox remained available');
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 400));
    if (!child.killed) child.kill('SIGKILL');
    fs.rmSync(baseTmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
