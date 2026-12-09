'use strict';
require('./_env');
// Real-path end-to-end test: spawns `node tether.js` with a throwaway TETHER_HOME, `tunnel: none`, and cwd inside the
// active project, completes OAuth over real HTTP, and exercises /mcp (write active, refuse reference, load_skill).
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const b64url = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
}

async function req(base, p, { method = 'GET', headers = {}, form, json } = {}) {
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

test('real path: node tether.js over HTTP /mcp writes active project, refuses reference, and loads enabled skill', async (t) => {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-e2e-'));
  const tetherHome = path.join(baseTmp, 'home');
  const actDir = path.join(baseTmp, 'proj-act');
  const refDir = path.join(baseTmp, 'proj-ref');
  const skillDir = path.join(baseTmp, 'skills', 'demo');
  fs.mkdirSync(tetherHome, { recursive: true });
  fs.mkdirSync(actDir, { recursive: true });
  fs.mkdirSync(refDir, { recursive: true });
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo\ndescription: E2E smoke skill\n---\nSmoke skill body.\n');
  const port = await freePort();
  fs.writeFileSync(path.join(tetherHome, 'config.json'), JSON.stringify({
    port,
    tunnel: 'none',
    updateCheck: false,
    projects: { act: actDir, ref: refDir },
    skills: ['demo'],
    skillSources: [path.join(baseTmp, 'skills')],
  }, null, 2));

  const tetherScript = path.resolve(__dirname, '..', 'tether.js');
  const child = spawn(process.execPath, [tetherScript, '--tunnel', 'none', '--port', String(port)], {
    cwd: actDir,
    env: { ...process.env, TETHER_HOME: tetherHome },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

  try {
    const deadline = Date.now() + 10_000;
    let codeMatch = null;
    while (Date.now() < deadline) {
      const clean = plain(stdout);
      codeMatch = /\bcode\s+([A-Z0-9-]+)/.exec(clean);
      if (codeMatch && /\bmode\s+\S/.test(clean)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(codeMatch, `Failed to get approval code.\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
    const approvalCode = codeMatch[1];
    const bannerClean = plain(stdout);
    const activeLine = bannerClean.split(/\r?\n/).find((l) => /^\s*project\s/.test(l)) || '';
    assert.match(activeLine, /project\s+act\s/, `Header missing the active project:\n${bannerClean}`);
    t.diagnostic(`BANNER: ${activeLine.trim()}`);

    const base = `http://127.0.0.1:${port}`;
    const REDIRECT = 'https://client.example/cb';
    const reg = await req(base, '/register', { method: 'POST', json: { client_name: 'E2E', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' } });
    assert.strictEqual(reg.status, 201, reg.text);
    const verifier = b64url(crypto.randomBytes(32));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const params = { client_id: reg.json.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'e2e', resource: `${base}/mcp` };
    const sub = await req(base, '/authorize', { method: 'POST', form: { ...params, approval_code: approvalCode } });
    assert.strictEqual(sub.status, 302, sub.text);
    const authCode = new URL(sub.headers.get('location')).searchParams.get('code');
    const tok = await req(base, '/token', { method: 'POST', form: { grant_type: 'authorization_code', code: authCode, redirect_uri: REDIRECT, client_id: reg.json.client_id, code_verifier: verifier, resource: `${base}/mcp` } });
    assert.strictEqual(tok.status, 200, tok.text);
    const bearer = tok.json.access_token;

    const mcpCall = (id, method, p) => req(base, '/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/json, text/event-stream' },
      json: { jsonrpc: '2.0', id, method, params: p },
    });

    const init = await mcpCall(1, 'initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'e2e' }, capabilities: {} });
    assert.strictEqual(init.status, 200);
    assert.match(init.json.result.instructions, /active project is "act"/);
    assert.match(init.json.result.instructions, /- demo: E2E smoke skill/);
    t.diagnostic(`INITIALIZE: version=${init.json.result.serverInfo.version}`);

    const sessRes = await mcpCall(10, 'tools/call', { name: 'list_sessions', arguments: {} });
    assert.strictEqual(sessRes.status, 200);
    assert.strictEqual(sessRes.json.result.isError, false);
    assert.match(sessRes.json.result.content[0].text, /- act — active project: act, folder: proj-act/);

    const missingSess = await mcpCall(11, 'tools/call', { name: 'write_file', arguments: { project: 'act', path: 'nope.txt', content: 'x' } });
    assert.strictEqual(missingSess.status, 200);
    assert.strictEqual(missingSess.json.result.isError, true);
    assert.match(missingSess.json.result.content[0].text, /Missing required "session" argument/);
    assert.ok(!fs.existsSync(path.join(actDir, 'nope.txt')));

    const wAct = await mcpCall(2, 'tools/call', { name: 'write_file', arguments: { session: 'act', project: 'act', path: 'hello.txt', content: 'phase1-ok\n' } });
    assert.strictEqual(wAct.status, 200);
    assert.strictEqual(wAct.json.result.isError, false);
    assert.strictEqual(fs.readFileSync(path.join(actDir, 'hello.txt'), 'utf8'), 'phase1-ok\n');
    t.diagnostic(`WRITE_ACTIVE: ${wAct.json.result.content[0].text}`);

    const wRef = await mcpCall(3, 'tools/call', { name: 'write_file', arguments: { session: 'act', project: 'ref', path: 'blocked.txt', content: 'nope\n' } });
    assert.strictEqual(wRef.status, 200);
    assert.strictEqual(wRef.json.result.isError, true);
    assert.match(wRef.json.result.content[0].text, /tether use ref/);
    assert.ok(!fs.existsSync(path.join(refDir, 'blocked.txt')));
    t.diagnostic(`WRITE_REF_REFUSED: ${wRef.json.result.content[0].text}`);

    const sk = await mcpCall(4, 'tools/call', { name: 'load_skill', arguments: { session: 'act', name: 'demo' } });
    assert.strictEqual(sk.status, 200);
    assert.strictEqual(sk.json.result.isError, false);
    assert.match(sk.json.result.content[0].text, /Smoke skill body\./);
    t.diagnostic(`LOAD_SKILL: ${sk.json.result.content[0].text.split('\n')[0]}`);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 600));
    if (!child.killed) child.kill('SIGKILL');
    fs.rmSync(baseTmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
