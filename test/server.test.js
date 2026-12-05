'use strict';
require('./_env');
// End to end over real HTTP: discovery, registration, approval-code gate, PKCE token exchange, refresh rotation,
// and MCP calls in both protocol eras.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createServer } = require('../lib/server');
const { loadSettings } = require('../lib/config');

const CODE = 'ABCDE-FGHJK';
const REDIRECT = 'https://client.example/callback';
const b64url = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function start(opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-srv-'));
  fs.writeFileSync(path.join(root, 'hello.txt'), 'hello world\n');
  const cfgFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-cfg-')), 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ projects: { demo: root } }));
  const config = loadSettings(['--config', cfgFile, '--tunnel', 'none']);
  let base;
  let code = CODE;
  const { server, oauth } = createServer({ config, stateFile: null, onActive: opts.onActive, requestLog: opts.requestLog, onCall: opts.onCall, approvalCode: () => code, getBase: () => base, onApproved: () => { code = 'ZZZZZ-ZZZZZ'; }, fetchClientMetadata: opts.fetchClientMetadata });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  config.port = server.address().port;
  base = `http://127.0.0.1:${config.port}`;
  return { base, server, oauth, close: () => new Promise((r) => server.close(r)) };
}

async function http(base, p, { method = 'GET', headers = {}, body, form, json } = {}) {
  const h = { ...headers };
  let payload = body;
  if (form) { payload = new URLSearchParams(form).toString(); h['Content-Type'] = 'application/x-www-form-urlencoded'; }
  if (json !== undefined) { payload = JSON.stringify(json); h['Content-Type'] = 'application/json'; }
  const res = await fetch(base + p, { method, headers: h, body: payload, redirect: 'manual' });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json: parsed };
}

async function connect(base, { approval = CODE } = {}) {
  const reg = await http(base, '/register', { method: 'POST', json: { client_name: 'Test', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' } });
  assert.strictEqual(reg.status, 201);
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const params = { client_id: reg.json.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 's1', resource: `${base}/mcp` };
  const pageRes = await http(base, '/authorize?' + new URLSearchParams(params));
  assert.strictEqual(pageRes.status, 200);
  assert.match(pageRes.text, /approval code/);
  const submit = await http(base, '/authorize', { method: 'POST', form: { ...params, approval_code: approval } });
  return { reg: reg.json, verifier, params, submit };
}

async function tokens(base, opts = {}) {
  const { reg, verifier, submit } = await connect(base, opts);
  assert.strictEqual(submit.status, 302);
  const loc = new URL(submit.headers.get('location'));
  assert.strictEqual(loc.searchParams.get('state'), 's1');
  assert.strictEqual(loc.searchParams.get('iss'), base);
  const tok = await http(base, '/token', { method: 'POST', form: { grant_type: 'authorization_code', code: loc.searchParams.get('code'), redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: verifier, resource: `${base}/mcp` } });
  assert.strictEqual(tok.status, 200, tok.text);
  return { ...tok.json, clientId: reg.client_id, code: loc.searchParams.get('code'), verifier };
}

const rpc = (base, token, msg, headers = {}) => http(base, '/mcp', { method: 'POST', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream', ...headers }, json: msg });

test('discovery documents point at this server', async () => {
  const s = await start();
  try {
    const prm = await http(s.base, '/.well-known/oauth-protected-resource');
    assert.deepStrictEqual(prm.json.authorization_servers, [s.base]);
    assert.strictEqual(prm.json.resource, `${s.base}/mcp`);
    const as = await http(s.base, '/.well-known/oauth-authorization-server');
    assert.strictEqual(as.json.issuer, s.base);
    assert.deepStrictEqual(as.json.code_challenge_methods_supported, ['S256']);
    assert.strictEqual(as.json.authorization_response_iss_parameter_supported, true);
  } finally { await s.close(); }
});

test('the MCP endpoint demands a token and says where to get one', async () => {
  const s = await start();
  try {
    const r = await rpc(s.base, 'x'.repeat(40), { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.strictEqual(r.status, 401);
    assert.match(r.headers.get('www-authenticate'), /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource"/);
  } finally { await s.close(); }
});

test('a wrong approval code issues nothing, and five wrong codes lock approval', async () => {
  const s = await start();
  try {
    for (let i = 0; i < 5; i++) {
      const { submit } = await connect(s.base, { approval: 'WRONG-CODE1' });
      assert.strictEqual(submit.status, 200);
      assert.match(submit.text, /not right/);
    }
    const { submit } = await connect(s.base);
    assert.strictEqual(submit.status, 200);
    assert.match(submit.text, /locked/);
  } finally { await s.close(); }
});

test('full flow: code exchange, single-use code, PKCE, refresh rotation, code rotation', async () => {
  const s = await start();
  try {
    const t = await tokens(s.base);
    // The authorization code cannot be replayed.
    const replay = await http(s.base, '/token', { method: 'POST', form: { grant_type: 'authorization_code', code: t.code, redirect_uri: REDIRECT, client_id: t.clientId, code_verifier: t.verifier } });
    assert.strictEqual(replay.status, 400);
    // Refresh tokens rotate: the old one stops working.
    const r1 = await http(s.base, '/token', { method: 'POST', form: { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: t.clientId } });
    assert.strictEqual(r1.status, 200);
    const r2 = await http(s.base, '/token', { method: 'POST', form: { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: t.clientId } });
    assert.strictEqual(r2.status, 400);
    // The approval code is single-use: the same code no longer approves.
    const again = await connect(s.base);
    assert.strictEqual(again.submit.status, 200);
  } finally { await s.close(); }
});

test('PKCE is enforced', async () => {
  const s = await start();
  try {
    const { reg, submit } = await connect(s.base);
    const code = new URL(submit.headers.get('location')).searchParams.get('code');
    const bad = await http(s.base, '/token', { method: 'POST', form: { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: b64url(crypto.randomBytes(32)) } });
    assert.strictEqual(bad.status, 400);
    assert.match(bad.text, /PKCE/);
  } finally { await s.close(); }
});

test('registration rejects non-https redirects; authorize rejects mismatched redirect and missing PKCE', async () => {
  const s = await start();
  try {
    assert.strictEqual((await http(s.base, '/register', { method: 'POST', json: { redirect_uris: ['http://evil.example/cb'] } })).status, 400);
    const reg = await http(s.base, '/register', { method: 'POST', json: { redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' } });
    const q = (extra) => '/authorize?' + new URLSearchParams({ client_id: reg.json.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', ...extra });
    assert.strictEqual((await http(s.base, q({ redirect_uri: 'https://evil.example/cb' }))).status, 400);
    assert.strictEqual((await http(s.base, q({ code_challenge_method: 'plain' }))).status, 400);
    assert.strictEqual((await http(s.base, q({ resource: 'https://other.example/mcp' }))).status, 400);
  } finally { await s.close(); }
});

test('legacy clients: initialize, notification, tools/list, tools/call', async () => {
  const s = await start();
  try {
    const { access_token: at } = await tokens(s.base);
    const init = await rpc(s.base, at, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    assert.strictEqual(init.json.result.protocolVersion, '2025-06-18');
    assert.ok(init.json.result.capabilities.tools);
    assert.strictEqual(init.json.result.serverInfo.title, require('os').hostname()); // loopback base → computer name
    assert.strictEqual((await rpc(s.base, at, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    const list = await rpc(s.base, at, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'MCP-Protocol-Version': '2025-06-18' });
    const names = list.json.result.tools.map((t) => t.name);
    assert.ok(names.includes('read_file') && names.includes('edit_file') && names.includes('list_projects'));
    assert.ok(names.includes('run_task') && names.includes('list_tasks'));
    const call = await rpc(s.base, at, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'hello.txt' } } });
    assert.match(call.json.result.content[0].text, /hello world/);
    assert.strictEqual(call.json.result.isError, false);
    const unknownVersion = await rpc(s.base, at, { jsonrpc: '2.0', id: 4, method: 'tools/list' }, { 'MCP-Protocol-Version': '1999-01-01' });
    assert.strictEqual(unknownVersion.status, 400);
  } finally { await s.close(); }
});

test('2026-07-28 clients: server/discover and _meta validation', async () => {
  const s = await start();
  try {
    const { access_token: at } = await tokens(s.base);
    const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
    const h = { 'MCP-Protocol-Version': '2026-07-28' };
    const d = await rpc(s.base, at, { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: meta } }, h);
    assert.strictEqual(d.json.result.resultType, 'complete');
    assert.ok(d.json.result.supportedVersions.includes('2026-07-28'));
    assert.ok(typeof d.json.result.ttlMs === 'number' && d.json.result.cacheScope);
    const list = await rpc(s.base, at, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: meta } }, h);
    assert.strictEqual(list.json.result.resultType, 'complete');
    const mismatch = await rpc(s.base, at, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: { _meta: meta } }, { 'MCP-Protocol-Version': '2025-06-18' });
    assert.strictEqual(mismatch.status, 400);
    assert.strictEqual(mismatch.json.error.code, -32020);
    const unsupported = await rpc(s.base, at, { jsonrpc: '2.0', id: 4, method: 'tools/list', params: { _meta: { ...meta, 'io.modelcontextprotocol/protocolVersion': '2030-01-01' } } });
    assert.strictEqual(unsupported.status, 400);
    assert.strictEqual(unsupported.json.error.code, -32022);
    const missingCaps = await rpc(s.base, at, { jsonrpc: '2.0', id: 5, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } }, h);
    assert.strictEqual(missingCaps.json.error.code, -32602);
    const nope = await rpc(s.base, at, { jsonrpc: '2.0', id: 6, method: 'nope', params: { _meta: meta } }, h);
    assert.strictEqual(nope.status, 404);
  } finally { await s.close(); }
});

test('foreign Host headers and browser origins are refused; GET is 405', async () => {
  const s = await start();
  try {
    const { access_token: at } = await tokens(s.base);
    const status = await new Promise((resolve, reject) => {
      require('http').get(`${s.base}/.well-known/oauth-authorization-server`, { headers: { Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
    });
    assert.strictEqual(status, 421);
    const origin = await rpc(s.base, at, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Origin: 'https://evil.example' });
    assert.strictEqual(origin.status, 403);
    const get = await http(s.base, '/mcp', { headers: { Authorization: `Bearer ${at}` } });
    assert.strictEqual(get.status, 405);
  } finally { await s.close(); }
});

test('apps identified by a client metadata document (CIMD) can connect without registering', async () => {
  const CID = 'https://gemini.example/oauth/client.json';
  const s = await start({ fetchClientMetadata: async (url) => ({ client_id: url, client_name: 'Gemini', redirect_uris: [REDIRECT] }) });
  try {
    const as = await http(s.base, '/.well-known/oauth-authorization-server');
    assert.strictEqual(as.json.client_id_metadata_document_supported, true);
    const verifier = b64url(crypto.randomBytes(32));
    const params = { client_id: CID, redirect_uri: REDIRECT, response_type: 'code', code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', state: 'c' };
    const pageRes = await http(s.base, '/authorize?' + new URLSearchParams(params));
    assert.match(pageRes.text, /Gemini/);
    assert.match(pageRes.text, /return to <b>client\.example<\/b>/);
    const submit = await http(s.base, '/authorize', { method: 'POST', form: { ...params, approval_code: CODE } });
    assert.strictEqual(submit.status, 302);
    const code = new URL(submit.headers.get('location')).searchParams.get('code');
    const tok = await http(s.base, '/token', { method: 'POST', form: { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: CID, code_verifier: verifier } });
    assert.strictEqual(tok.status, 200, tok.text);
    const list = await rpc(s.base, tok.json.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.ok(list.json.result.tools.length > 5);
    const bad = await http(s.base, '/authorize?' + new URLSearchParams({ ...params, redirect_uri: 'https://evil.example/cb' }));
    assert.strictEqual(bad.status, 400);
  } finally { await s.close(); }
});

test('the approval page lets the browser follow the redirect back to the app', async () => {
  const s = await start();
  try {
    const reg = await http(s.base, '/register', { method: 'POST', json: { redirect_uris: ['https://oauth-redirect.googleusercontent.com/r/gemini'], token_endpoint_auth_method: 'none' } });
    const q = { client_id: reg.json.client_id, redirect_uri: 'https://oauth-redirect.googleusercontent.com/r/gemini', response_type: 'code', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' };
    const page = await http(s.base, '/authorize?' + new URLSearchParams(q));
    // form-action would be checked against every hop of the app's redirect chain and block the return (seen in Chromium).
    for (const res of [page, await http(s.base, '/authorize', { method: 'POST', form: { ...q, approval_code: 'WRONG-CODE1' } })]) {
      const csp = res.headers.get('content-security-policy');
      assert.doesNotMatch(csp, /form-action/);
      assert.match(csp, /default-src 'none'/);
      assert.match(csp, /frame-ancestors 'none'/);
    }
    const wrong = await http(s.base, '/authorize', { method: 'POST', form: { ...q, approval_code: 'WRONG-CODE2' } });
    assert.match(wrong.text, /Each code works once/);
  } finally { await s.close(); }
});

test('connections are tracked: approval, refresh keeps the approval time, first use is announced', async () => {
  const active = [];
  const s = await start({ onActive: (n) => active.push(n) });
  try {
    assert.deepStrictEqual(s.oauth.connections(), []);
    const t = await tokens(s.base);
    const [c1] = s.oauth.connections();
    assert.strictEqual(c1.name, 'Test');
    assert.ok(c1.since > 0 && c1.used >= c1.since);
    const r = await http(s.base, '/token', { method: 'POST', form: { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: t.clientId } });
    assert.strictEqual(r.status, 200, r.text);
    const now = s.oauth.connections();
    assert.strictEqual(now.length, 1);
    assert.strictEqual(now[0].since, c1.since);
    for (let i = 0; i < 2; i++) await rpc(s.base, r.json.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'MCP-Protocol-Version': '2025-06-18' });
    assert.deepStrictEqual(active, ['Test']);
  } finally { await s.close(); }
});

test('re-adding the same app drops the old registration and its sign-in', async () => {
  const s = await start();
  try {
    const first = await tokens(s.base);
    const second = await tokens(s.base, { approval: 'ZZZZZ-ZZZZZ' }); // same name and redirect URIs, as when Gemini re-adds the app
    assert.notStrictEqual(first.clientId, second.clientId);
    assert.strictEqual(s.oauth.connections().length, 1);
    assert.strictEqual(s.oauth.clientCount(), 1);
    const old = await http(s.base, '/token', { method: 'POST', form: { grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: first.clientId } });
    assert.notStrictEqual(old.status, 200);
    assert.strictEqual((await rpc(s.base, first.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'MCP-Protocol-Version': '2025-06-18' })).status, 401);
    assert.strictEqual((await rpc(s.base, second.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'MCP-Protocol-Version': '2025-06-18' })).status, 200);
  } finally { await s.close(); }
});

test('RFC 7009 revocation signs the app out and is advertised', async () => {
  const out = [];
  const s = await start();
  try {
    const meta = await http(s.base, '/.well-known/oauth-authorization-server');
    assert.strictEqual(meta.json.revocation_endpoint, `${s.base}/revoke`);
    const t = await tokens(s.base);
    const r = await http(s.base, '/revoke', { method: 'POST', form: { token: t.refresh_token, token_type_hint: 'refresh_token', client_id: t.clientId } });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(s.oauth.connections(), []);
    assert.strictEqual((await rpc(s.base, t.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'MCP-Protocol-Version': '2025-06-18' })).status, 401);
    // Unknown tokens still get 200 (RFC 7009 §2.2); wrong client gets 401.
    assert.strictEqual((await http(s.base, '/revoke', { method: 'POST', form: { token: 'nope', client_id: t.clientId } })).status, 200);
    assert.strictEqual((await http(s.base, '/revoke', { method: 'POST', form: { token: 'nope', client_id: 'bogus' } })).status, 401);
  } finally { await s.close(); }
});

test('request log: one metadata line per request, never tokens or bodies', async () => {
  const logFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-rl-')), 'requests.log');
  const calls = [];
  const s = await start({ requestLog: logFile, onCall: (c) => calls.push(c) });
  try {
    const t = await tokens(s.base);
    await rpc(s.base, t.access_token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_file', arguments: { project: 'demo', path: 'hello.txt' } } }, { 'MCP-Protocol-Version': '2025-06-18' });
    await http(s.base, '/mcp', { method: 'POST', json: {} }); // 401
    assert.deepStrictEqual(calls.map((c) => [c.name, c.project, c.target, c.error]), [['read_file', 'demo', 'hello.txt', '']]);
    const text = fs.readFileSync(logFile, 'utf8');
    const lines = text.trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(lines.some((l) => l.rpc === 'tools/call read_file' && l.s === 200 && l.outcome === 'sent'));
    assert.ok(lines.some((l) => l.p === '/mcp' && l.s === 401));
    assert.ok(!text.includes(t.access_token) && !text.includes(t.refresh_token) && !text.includes('hello world'));
  } finally { await s.close(); }
});

test('401 for a presented token carries error="invalid_token" (RFC 6750), so clients refresh', async () => {
  const s = await start();
  try {
    const bad = await rpc(s.base, 'x'.repeat(43), { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'MCP-Protocol-Version': '2025-06-18' });
    assert.strictEqual(bad.status, 401);
    assert.match(bad.headers.get('www-authenticate'), /error="invalid_token"/);
    const none = await http(s.base, '/mcp', { method: 'POST', json: {} });
    assert.doesNotMatch(none.headers.get('www-authenticate'), /error=/);
  } finally { await s.close(); }
});
