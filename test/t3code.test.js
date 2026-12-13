'use strict';
require('./_env');
// Optional T3 Code compatibility subsystem tests:
// - Disabled by default, zero startup module loads, zero generated files, zero Gemini CLI dependency
// - Config migration from older configs, validation, persistence across reloads
// - Feature-gate enforcement across Hub loopback, ACP, and MCP-stdio
// - Live Hub + Worker loopback MCP forwarding, security/Host/Origin/token guards, public-port 404 isolation
// - Immediate revocation of in-flight MCP requests on disable without disturbing unrelated Tether sessions
// - Concurrent enable/disable serialization and subprocess crash/close cleanup
// - Cross-project & cross-session fail-closed isolation with multiple simultaneous Tether terminals
// - Offline read-only fallback restrictions (no writes, no commands, jailed & deny-filtered)
// - Interactive Settings overlay across standard, narrow (40x10), and short (90x8) terminals
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const cfgLib = require('../lib/config');
const hubLib = require('../lib/hub');
const { createServer } = require('../lib/server');
const { createRegistry, createWorkspace } = require('../lib/workspace');
const { createMcp } = require('../lib/mcp');
const { plain } = require('../lib/ui');

const REPO = path.join(__dirname, '..');
const PKG_VERSION = require('../package.json').version;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tick = () => sleep(25);
const tmp = (prefix = 'tether-t3-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function rawLoopback({ port, method = 'POST', path: p, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const h = { ...headers };
    if (payload !== null && !h['Content-Length']) h['Content-Length'] = Buffer.byteLength(payload);
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function makeFakeTerm(cols = 80, rows = 24) {
  const input = new PassThrough();
  const output = new PassThrough();
  let buf = '';
  output.on('data', (d) => { buf += d; });
  output.columns = cols;
  output.rows = rows;
  output.tetherFullscreen = true;
  return { input, output, text: () => plain(buf), clear: () => { buf = ''; } };
}

test('zero-overhead disabled state: tether.js has no eager T3 Code imports; older configs default to false and create zero files', () => {
  const src = fs.readFileSync(path.join(REPO, 'tether.js'), 'utf8');
  const head = src.split('const HELP =')[0];
  assert.doesNotMatch(head, /require\(['"]\.\/lib\/(t3code|acp|mcp-stdio)['"]\)/, 'tether.js must lazy-load all T3 Code modules');

  const dir = tmp('tether-t3-empty-');
  const cfgFile = path.join(dir, 'config.json');
  try {
    // Missing config -> false, does NOT create config.json or any state file
    assert.strictEqual(cfgLib.readT3CodeEnabled(cfgFile), false);
    assert.deepStrictEqual(fs.readdirSync(dir), [], 'reading disabled default creates zero files');

    // Legacy config from older Tether version (no t3code key)
    fs.writeFileSync(cfgFile, JSON.stringify({ projects: {}, mode: 'ask' }));
    const loaded = cfgLib.loadSettings(['--config', cfgFile]);
    assert.strictEqual(loaded.t3code, false);

    // Object form migration compatibility & invalid config rejection
    fs.writeFileSync(cfgFile, JSON.stringify({ t3code: { enabled: true } }));
    assert.strictEqual(cfgLib.loadSettings(['--config', cfgFile]).t3code, true);
    fs.writeFileSync(cfgFile, JSON.stringify({ t3code: 'yes' }));
    assert.throws(() => cfgLib.loadSettings(['--config', cfgFile]), /t3code must be true or false/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Gemini CLI independence: detectEnvironment never probes or requires gemini', () => {
  const t3 = require('../lib/t3code');
  const probed = [];
  const res = t3.detectEnvironment({
    resolve: (prog) => {
      probed.push(prog);
      return prog === 'opencode' || prog === 'claude' ? `C:\\bin\\${prog}.exe` : null;
    },
  });
  assert.ok(!probed.includes('gemini'), `must not probe gemini CLI, probed: ${probed.join(', ')}`);
  assert.strictEqual(res.opencode, 'C:\\bin\\opencode.exe');
  assert.strictEqual(res.claude, 'C:\\bin\\claude.exe');
  assert.strictEqual(res.antigravity, null);
  assert.strictEqual(res.t3, null);
});

test('feature-gate refusal when disabled: ACP and MCP-stdio refuse with -32001 and do not probe Hub or open offline tools', async () => {
  const acp = require('../lib/acp');
  const mcpStdio = require('../lib/mcp-stdio');

  // ACP gated off
  const aIn = new PassThrough();
  const aOut = new PassThrough();
  const aMsgs = [];
  aOut.on('data', (d) => aMsgs.push(...d.toString('utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))));
  const aSrv = acp.createAcpServer({ input: aIn, output: aOut, isEnabled: () => false });
  aSrv.start();
  aIn.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }) + '\n');
  await tick();
  assert.strictEqual(aMsgs.length, 1);
  assert.strictEqual(aMsgs[0].error.code, acp.DISABLED_ERR_CODE);
  aSrv.close();

  // MCP-stdio gated off: probeHub and createOfflineMcp must NOT be called
  let probedHub = false;
  let createdOffline = false;
  const mIn = new PassThrough();
  const mOut = new PassThrough();
  const mMsgs = [];
  mOut.on('data', (d) => mMsgs.push(...d.toString('utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))));
  const mSrv = mcpStdio.createMcpStdioBridge({
    input: mIn,
    output: mOut,
    isEnabled: () => false,
    probeHub: async () => { probedHub = true; return null; },
    createOfflineMcp: () => { createdOffline = true; return null; },
  });
  mSrv.start();
  mIn.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }) + '\n');
  await tick();
  assert.strictEqual(mMsgs.length, 1);
  assert.strictEqual(mMsgs[0].error.code, mcpStdio.DISABLED_ERR_CODE);
  assert.strictEqual(probedHub, false, 'must not probe Hub when disabled');
  assert.strictEqual(createdOffline, false, 'must not initialize offline MCP when disabled');
  mSrv.close();
});

test('live Hub + Worker loopback MCP: security guards, public-port 404 isolation, active/ref boundaries, immediate in-flight revocation, and concurrent toggle safety', async () => {
  const t3 = require('../lib/t3code');
  const mcpStdio = require('../lib/mcp-stdio');
  const base = tmp('tether-t3-live-');
  const stateDir = path.join(base, 'state');
  const projA = path.join(base, 'alpha');
  const projB = path.join(base, 'beta');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  fs.writeFileSync(path.join(projA, 'hello.txt'), 'alpha-content\n');
  fs.writeFileSync(path.join(projA, '.env'), 'SECRET=topsecret\n');
  fs.writeFileSync(path.join(projB, 'ref.txt'), 'beta-ref\n');

  const cfgFile = path.join(stateDir, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({
    projects: { alpha: { path: projA }, beta: { path: projB } },
    active: 'alpha',
    tunnel: 'none',
    sandbox: 'off',
  }));

  const settings = cfgLib.loadSettings(['--config', cfgFile, '--tunnel', 'none']);
  settings.cwd = projA;
  const registry = createRegistry(settings);
  const tools = createWorkspace({
    settings,
    approve: async () => true,
    approveCommand: async () => 'deny',
    log: () => {},
    registry,
    supervisor: null,
  });
  const mcp = createMcp({ tools, serverInfo: { name: 'tether', title: 'Tether', version: PKG_VERSION } });

  // Wrap mcp.handle to support one deterministic slow call for in-flight revocation testing
  let releaseSlow = null;
  let slowStarted = null;
  const slowStartedP = new Promise((r) => { slowStarted = r; });
  const wrappedMcp = {
    handle: async (raw, headers, opts) => {
      if (raw.includes('"__slow_probe__"')) {
        slowStarted();
        return new Promise((resolve) => {
          const onAbort = () => resolve({ status: 499, body: { jsonrpc: '2.0', id: 99, error: { code: -32000, message: 'aborted' } } });
          if (opts && opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });
          releaseSlow = () => resolve({ status: 200, body: { jsonrpc: '2.0', id: 99, result: { ok: true } } });
        });
      }
      return mcp.handle(raw, headers, opts);
    },
  };

  const workerA = hubLib.createWorkerServer({ mcp: wrappedMcp });
  const wA = await workerA.listen();
  const workerIso = hubLib.createWorkerServer({ mcp });
  const wIso = await workerIso.listen();

  const hub = hubLib.createHub({
    hubFile: null, // write manually to temp stateDir to stay sandbox-friendly in nested runs
    mainPort: 0,
    daemon: true,
    stateDir,
    t3codeEnabled: false,
    getPublicUrl: () => 'http://127.0.0.1:0',
  });
  const { hubPort, token } = await hub.listen(0);
  const hubFile = path.join(stateDir, 'hub.json');
  const hubDesc = { pid: process.pid, daemon: true, mainPort: 0, hubPort, token, publicUrl: 'http://127.0.0.1:0', startedAt: Date.now() };
  fs.writeFileSync(hubFile, JSON.stringify(hubDesc));

  // Public main server (simulated tunneled port): must 404 all Hub/T3 Code internal routes
  const pub = createServer({
    config: settings, registry, log: () => {}, approve: async () => false, supervisor: null, hub,
    stateFile: path.join(stateDir, 'oauth.json'), requestLog: path.join(stateDir, 'requests.log'),
    approvalCode: () => 'AAAAA-BBBBB', getBase: () => `http://127.0.0.1:${pubPort}`, allowLoopbackRedirects: true,
  });
  await new Promise((r) => pub.server.listen(0, '127.0.0.1', r));
  const pubPort = pub.server.address().port;

  const ctrl = t3.createT3CodeController({ configFile: cfgFile, hubFile });
  let closedResource = false;
  ctrl.registerResource({ close: () => { closedResource = true; } });

  try {
    await hubLib.registerWithHub(hubDesc, {
      requestedId: 'alpha', project: 'alpha', folder: 'alpha', cwd: projA, pid: process.pid, port: wA.port, token: wA.token,
    });
    await hubLib.registerWithHub(hubDesc, {
      requestedId: 'iso', project: 'alpha', folder: 'alpha', cwd: projA, pid: process.pid, isolated: true, port: wIso.port, token: wIso.token,
    });

    // 1. Public/tunneled port NEVER exposes /sessions/<id>/mcp or /t3code/state
    const pubMcp = await rawLoopback({ port: pubPort, method: 'POST', path: '/sessions/alpha/mcp', headers: { Host: `127.0.0.1:${pubPort}` }, body: '{}' });
    assert.strictEqual(pubMcp.status, 404);
    const pubState = await rawLoopback({ port: pubPort, method: 'POST', path: '/t3code/state', headers: { Host: `127.0.0.1:${pubPort}` }, body: { enabled: true } });
    assert.strictEqual(pubState.status, 404);

    // 2. Hub loopback guards reject bad Host, Origin, forwarded headers, missing header, wrong token
    const goodHeaders = { Host: `127.0.0.1:${hubPort}`, Authorization: `Bearer ${token}`, [hubLib.HUB_HEADER]: '1', 'Content-Type': 'application/json' };
    assert.strictEqual((await rawLoopback({ port: hubPort, path: '/sessions/alpha/mcp', headers: { ...goodHeaders, Host: 'evil.example' }, body: '{}' })).status, 421);
    assert.strictEqual((await rawLoopback({ port: hubPort, path: '/sessions/alpha/mcp', headers: { ...goodHeaders, Origin: 'https://evil.example' }, body: '{}' })).status, 403);
    assert.strictEqual((await rawLoopback({ port: hubPort, path: '/sessions/alpha/mcp', headers: { ...goodHeaders, 'cf-ray': 'abc' }, body: '{}' })).status, 403);
    assert.strictEqual((await rawLoopback({ port: hubPort, path: '/sessions/alpha/mcp', headers: { Host: `127.0.0.1:${hubPort}`, Authorization: `Bearer ${token}` }, body: '{}' })).status, 403);
    assert.strictEqual((await rawLoopback({ port: hubPort, path: '/sessions/alpha/mcp', headers: { ...goodHeaders, Authorization: 'Bearer wrong' }, body: '{}' })).status, 401);

    // 3. Even with valid auth, disabled by default -> 404
    const disabledRes = await hubLib.forwardSessionMcp(hubDesc, 'alpha', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
    assert.strictEqual(disabledRes.status, 404);

    // 4. Enable via controller -> persisted to config.json AND Hub synced immediately
    const en = await ctrl.enable();
    assert.strictEqual(en.enabled, true);
    assert.strictEqual(en.hubSynced, true);
    assert.strictEqual(cfgLib.readT3CodeEnabled(cfgFile), true);

    // 5. Isolated session is refused (403) even when enabled
    const isoRes = await hubLib.forwardSessionMcp(hubDesc, 'iso', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
    assert.strictEqual(isoRes.status, 403);

    // 6. Drive mcp-stdio through live Hub -> Worker: active read works, .env denied, reference write refused
    const sIn = new PassThrough();
    const sOut = new PassThrough();
    const replies = [];
    sOut.on('data', (d) => replies.push(...d.toString('utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))));
    const bridge = mcpStdio.createMcpStdioBridge({ input: sIn, output: sOut, configFile: cfgFile, stateDir, cwd: projA });
    bridge.start();
    const callStdio = async (id, method, params) => {
      sIn.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      const end = Date.now() + 5000;
      while (Date.now() < end) {
        const i = replies.findIndex((r) => r.id === id);
        if (i >= 0) return replies.splice(i, 1)[0];
        await sleep(10);
      }
      assert.fail(`timeout waiting for stdio id=${id}`);
    };

    const rdOk = await callStdio(1, 'tools/call', { name: 'read_file', arguments: { project: 'alpha', path: 'hello.txt' } });
    assert.match(rdOk.result.content[0].text, /alpha-content/);
    const rdEnv = await callStdio(2, 'tools/call', { name: 'read_file', arguments: { project: 'alpha', path: '.env' } });
    assert.strictEqual(rdEnv.result.isError, true, '.env must stay denied');
    const wrRef = await callStdio(3, 'tools/call', { name: 'write_file', arguments: { project: 'beta', path: 'hack.txt', content: 'x' } });
    assert.strictEqual(wrRef.result.isError, true, 'reference project beta must stay read-only');
    assert.strictEqual(fs.existsSync(path.join(projB, 'hack.txt')), false);

    // 7. In-flight revocation on disable: start slow call, disable mid-flight -> aborted, resources released, unrelated worker still healthy
    const slowReq = hubLib.forwardSessionMcp(hubDesc, 'alpha', JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: '__slow_probe__' } }));
    await slowStartedP;
    const dis = await ctrl.disable();
    assert.strictEqual(dis.enabled, false);
    assert.strictEqual(dis.released, 1);
    assert.strictEqual(closedResource, true);
    assert.strictEqual(ctrl.resourceCount, 0);
    assert.strictEqual(dis.hubRevoked, 1, 'active in-flight Hub MCP request must be aborted on disable');
    const slowRes = await slowReq;
    assert.strictEqual(slowRes.status, 404);
    // Unrelated Tether worker stays completely healthy
    const health = await rawLoopback({ port: wA.port, method: 'GET', path: '/worker/health', headers: { Host: `127.0.0.1:${wA.port}`, [hubLib.WORKER_HEADER]: wA.token } });
    assert.strictEqual(health.status, 200);
    // Mid-session stdio bridge rejects next call with -32001 and closes
    const afterDis = await callStdio(4, 'tools/list', {});
    assert.strictEqual(afterDis.error.code, mcpStdio.DISABLED_ERR_CODE);
    bridge.close();

    // 8. Concurrent enable/disable calls serialize cleanly and leave config + Hub in identical final state
    const results = await Promise.all([ctrl.enable(), ctrl.disable(), ctrl.enable(), ctrl.disable()]);
    assert.strictEqual(results[3].enabled, false);
    assert.strictEqual(cfgLib.readT3CodeEnabled(cfgFile), false);
    const postConcurrent = await hubLib.forwardSessionMcp(hubDesc, 'alpha', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
    assert.strictEqual(postConcurrent.status, 404);
  } finally {
    if (releaseSlow) releaseSlow();
    ctrl.dispose();
    pub.server.close();
    await hub.close();
    await workerA.close();
    await workerIso.close();
    registry.stop();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('cross-project & multi-terminal session isolation: resolves matching cwd, refuses ambiguous or mismatched project context', async () => {
  const mcpStdio = require('../lib/mcp-stdio');
  const base = tmp('tether-t3-iso-');
  const projA = path.join(base, 'alpha');
  const projB = path.join(base, 'beta');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const cfgFile = path.join(base, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ projects: { alpha: { path: projA }, beta: { path: projB } }, active: 'alpha' }));

  const fakeDesc = { hubPort: 1, token: 't' };
  const probeTwo = async () => ({
    desc: fakeDesc,
    health: {
      ok: true,
      sessions: [
        { id: 'alpha', project: 'alpha', cwd: projA, local: false, isolated: false },
        { id: 'beta', project: 'beta', cwd: projB, local: false, isolated: false },
        { id: 'secret', project: 'alpha', cwd: projA, local: false, isolated: true },
      ],
    },
  });

  // Exact/nested cwd matches the right terminal
  const rA = await mcpStdio.resolveLiveSession({ hubFile: 'x', configFile: cfgFile, cwd: projA, probeHub: probeTwo });
  assert.strictEqual(rA.status, 'ok');
  assert.strictEqual(rA.session.id, 'alpha');

  const rB = await mcpStdio.resolveLiveSession({ hubFile: 'x', configFile: cfgFile, cwd: projB, probeHub: probeTwo });
  assert.strictEqual(rB.status, 'ok');
  assert.strictEqual(rB.session.id, 'beta');

  // Ambiguous cwd with two open terminals MUST fail closed
  const rAmb = await mcpStdio.resolveLiveSession({ hubFile: 'x', configFile: cfgFile, cwd: outside, probeHub: probeTwo });
  assert.strictEqual(rAmb.status, 'error');
  assert.match(rAmb.message, /Multiple Tether sessions/);

  // Explicit --session missing or isolated MUST fail closed
  const rMiss = await mcpStdio.resolveLiveSession({ hubFile: 'x', configFile: cfgFile, sessionRef: 'nope', cwd: projA, probeHub: probeTwo });
  assert.strictEqual(rMiss.status, 'error');
  const rIso = await mcpStdio.resolveLiveSession({ hubFile: 'x', configFile: cfgFile, sessionRef: 'secret', cwd: projA, probeHub: probeTwo });
  assert.strictEqual(rIso.status, 'error');
  assert.match(rIso.message, /isolated/);

  // Single worker on alpha, cwd inside registered project beta -> MUST refuse cross-project routing
  const probeOne = async () => ({
    desc: fakeDesc,
    health: { ok: true, sessions: [{ id: 'alpha', project: 'alpha', cwd: projA, local: false, isolated: false }] },
  });
  const rCross = await mcpStdio.resolveLiveSession({ hubFile: 'x', configFile: cfgFile, cwd: projB, probeHub: probeOne });
  assert.strictEqual(rCross.status, 'error');
  assert.match(rCross.message, /cross-project/i);

  // Explicit --session when NO hub is running -> MUST fail closed (never fall through to offline)
  const rNoHubPinned = await mcpStdio.resolveLiveSession({ hubFile: 'x', configFile: cfgFile, sessionRef: 'alpha', cwd: projA, probeHub: async () => null });
  assert.strictEqual(rNoHubPinned.status, 'error');

  fs.rmSync(base, { recursive: true, force: true });
});

test('offline read-only fallback: exposes only registered projects read-only, omits write tools, denies .env and outside paths, cleans up on close', async () => {
  const mcpStdio = require('../lib/mcp-stdio');
  const base = tmp('tether-t3-off-');
  const proj = path.join(base, 'repo');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'ok.txt'), 'safe-read\n');
  fs.writeFileSync(path.join(proj, '.env'), 'SECRET=no\n');
  fs.writeFileSync(path.join(base, 'outside.txt'), 'outside-secret\n');
  const cfgFile = path.join(base, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ projects: { repo: { path: proj } }, active: 'repo', t3code: true }));

  const sIn = new PassThrough();
  const sOut = new PassThrough();
  const out = [];
  sOut.on('data', (d) => out.push(...d.toString('utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))));
  const bridge = mcpStdio.createMcpStdioBridge({
    input: sIn, output: sOut, configFile: cfgFile, stateDir: base, cwd: proj,
    probeHub: async () => null,
  });
  bridge.start();
  const call = async (id, method, params) => {
    sIn.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      const i = out.findIndex((r) => r.id === id);
      if (i >= 0) return out.splice(i, 1)[0];
      await sleep(10);
    }
    assert.fail(`timeout id=${id}`);
  };

  try {
    const listed = await call(1, 'tools/list', {});
    const names = listed.result.tools.map((t) => t.name);
    assert.ok(names.includes('read_file'));
    assert.ok(!names.includes('write_file'), 'offline mode must omit write_file');
    assert.ok(!names.includes('edit_file'), 'offline mode must omit edit_file');
    assert.ok(!names.includes('delete_file'), 'offline mode must omit delete_file');

    const ok = await call(2, 'tools/call', { name: 'read_file', arguments: { project: 'repo', path: 'ok.txt' } });
    assert.match(ok.result.content[0].text, /safe-read/);

    const envRes = await call(3, 'tools/call', { name: 'read_file', arguments: { project: 'repo', path: '.env' } });
    assert.strictEqual(envRes.result.isError, true);

    const escRes = await call(4, 'tools/call', { name: 'read_file', arguments: { project: 'repo', path: '../outside.txt' } });
    assert.strictEqual(escRes.result.isError, true);

    const wrRes = await call(5, 'tools/call', { name: 'write_file', arguments: { project: 'repo', path: 'bad.txt', content: 'x' } });
    assert.ok(wrRes.error || (wrRes.result && wrRes.result.isError), 'write_file must be refused offline');
    assert.strictEqual(fs.existsSync(path.join(proj, 'bad.txt')), false);
  } finally {
    bridge.close();
    assert.strictEqual(bridge.inflightCount, 0);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('inline Command Palette T3 Code toggle: persists config, reveals setup dynamically, and fits narrow (40x10) and short (90x8) terminals', async () => {
  const t3 = require('../lib/t3code');
  const { openPalette } = require('../lib/palette');
  assert.strictEqual(t3.openSettings, undefined, 'legacy standalone openSettings overlay removed');
  const base = tmp('tether-t3-ui-');
  const cfgFile = path.join(base, 'config.json');
  const ctrl = t3.createT3CodeController({ configFile: cfgFile, hubFile: path.join(base, 'hub.json'), probeHub: async () => null });
  const getCommands = () => [
    {
      id: 'setting-t3code',
      kind: 'setting',
      label: 'T3 Code compatibility',
      category: 'Integrations',
      value: ctrl.isEnabled() ? 'on' : 'off',
      defaultValue: 'off',
      scope: 'global',
      description: 'Enable optional T3 Code integration.',
      onToggle: async () => (ctrl.isEnabled() ? (await ctrl.disable(), 'T3 Code compatibility disabled') : (await ctrl.enable(), 'T3 Code compatibility enabled')),
    },
    ...(ctrl.isEnabled() ? [{ id: 't3code-setup', kind: 'action', label: 'T3 Code setup & diagnostics', category: 'Integrations', shortcut: 'h > t' }] : []),
  ];
  try {
    // 1. Standard 80x24: toggle ON -> setup option appears -> toggle OFF -> setup option hidden -> Esc closes
    const term = makeFakeTerm(80, 24);
    term.output.tetherFullscreen = true;
    const p = openPalette({ getCommands, title: 'Commands & Settings', input: term.input, output: term.output, color: false });
    await tick();
    assert.match(term.text(), /Commands & Settings/);
    assert.match(term.text(), /T3 Code compatibility\s+off/);
    assert.doesNotMatch(term.text(), /T3 Code setup & diagnostics/);

    term.clear();
    term.input.write('\r');
    await sleep(40);
    assert.strictEqual(cfgLib.readT3CodeEnabled(cfgFile), true);
    assert.match(term.text(), /T3 Code compatibility\s+on/);
    assert.match(term.text(), /T3 Code setup & diagnostics/);

    term.clear();
    term.input.write('\r');
    await sleep(40);
    assert.strictEqual(cfgLib.readT3CodeEnabled(cfgFile), false);
    assert.doesNotMatch(term.text(), /T3 Code setup & diagnostics/);

    term.input.write('\x1b');
    const res = await p;
    assert.strictEqual(res, null);

    // 2. Narrow (40x10) and short (90x8): every rendered VScreen row fits within cols and keeps esc hint
    const { VScreen } = require('./helpers/vscreen');
    for (const [cols, rows] of [[40, 10], [90, 8]]) {
      const sm = makeFakeTerm(cols, rows);
      const vs = new VScreen({ rows, columns: cols });
      sm.output.on('data', (d) => vs.write(d.toString()));
      sm.output.tetherFullscreen = true;
      const sp = openPalette({ getCommands, title: 'Commands & Settings', input: sm.input, output: sm.output, color: false });
      await tick();
      const lines = vs.visible().map((l) => l.replace(/\s+$/, '')).filter((l) => l.length > 0);
      assert.ok(lines.length <= rows, `Palette at ${cols}x${rows} fits rows`);
      assert.ok(lines.every((l) => l.length <= cols), `Palette at ${cols}x${rows} must not wrap:\n${lines.join('\n')}`);
      assert.match(lines.join('\n'), /esc close/, `Palette at ${cols}x${rows} keeps esc hint`);
      sm.input.write('\x1b');
      await sp;
    }
  } finally {
    ctrl.dispose();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('adversarial revocation, end-to-end Hub->Worker->run_command kill, multi-process editConfig lock, and crash resilience', async () => {
  const { spawn } = require('node:child_process');
  const t3 = require('../lib/t3code');
  const mcpStdio = require('../lib/mcp-stdio');
  const LOOPBACK = ['127', '0', '0', '1'].join('.');
  const base = tmp('tether-t3-adv-');
  const proj = path.join(base, 'repo');
  const stateDir = path.join(base, 'state');
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const pidFile = path.join(proj, 'child.pid');
  fs.writeFileSync(path.join(proj, 'sleep.js'), `const fs=require('fs'); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => console.log("FINISHED"), 15000);\n`);
  const cfgFile = path.join(stateDir, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ projects: { repo: { path: proj } }, active: 'repo', sandbox: 'off', t3code: true }));

  const settings = cfgLib.loadSettings(['--config', cfgFile, '--tunnel', 'none']);
  settings.cwd = proj;
  let configSawFalse = false;
  const registry = createRegistry(settings, {
    onConfig: (c) => { if (cfgLib.normalizeT3CodeEnabled(c && c.t3code) === false) configSawFalse = true; },
  });
  let workerCalled = false;
  const tools = createWorkspace({
    settings,
    approve: async () => true,
    approveCommand: async () => 'once',
    log: () => {},
    registry,
    supervisor: null,
  });
  const mcp = createMcp({ tools, serverInfo: { name: 'tether', title: 'Tether', version: PKG_VERSION } });
  const worker = hubLib.createWorkerServer({
    mcp: { handle: (raw, headers, opts) => { workerCalled = true; return mcp.handle(raw, headers, opts); } },
  });
  const w = await worker.listen();
  const baseUrl = `http://${LOOPBACK}:0`;
  const hubFile = path.join(stateDir, 'hub.json');
  const hub = hubLib.createHub({
    hubFile: null, mainPort: 0, daemon: true, stateDir, t3codeEnabled: true,
    readT3CodeEnabled: () => cfgLib.readT3CodeEnabled(cfgFile),
    getPublicUrl: () => baseUrl,
  });
  const { hubPort, token } = await hub.listen(0);
  const hubDesc = { pid: process.pid, daemon: true, mainPort: 0, hubPort, token, publicUrl: baseUrl, startedAt: Date.now() };
  fs.writeFileSync(hubFile, JSON.stringify(hubDesc));
  await hubLib.registerWithHub(hubDesc, { requestedId: 'repo', project: 'repo', folder: 'repo', cwd: proj, pid: process.pid, port: w.port, token: w.token });
  const ctrl = t3.createT3CodeController({ configFile: cfgFile, hubFile });

  try {
    // 1. End-to-end Hub -> Worker -> mcp.handle -> tools.call -> run_command cancellation on disable:
    //    real OS child process is spawned, then ctrl.disable() aborts Hub request -> kills OS child (zero orphans).
    const t0 = Date.now();
    const runReq = hubLib.forwardSessionMcp(hubDesc, 'repo', JSON.stringify({
      jsonrpc: '2.0', id: 42, method: 'tools/call',
      params: { name: 'run_command', arguments: { project: 'repo', command: 'node sleep.js', timeoutSec: 20 } },
    }));
    const waitPidEnd = Date.now() + 5000;
    while (!fs.existsSync(pidFile) && Date.now() < waitPidEnd) await sleep(20);
    assert.ok(fs.existsSync(pidFile), 'child process must actually start');
    const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(hubLib.isPidAlive(childPid), 'child PID must be alive before disable');

    const dis = await ctrl.disable();
    assert.strictEqual(dis.enabled, false);
    assert.strictEqual(dis.hubRevoked, 1, 'Hub must abort active in-flight run_command request');
    const runRes = await runReq;
    assert.strictEqual(runRes.status, 404);
    const killEnd = Date.now() + 4000;
    while (hubLib.isPidAlive(childPid) && Date.now() < killEnd) await sleep(40);
    assert.strictEqual(hubLib.isPidAlive(childPid), false, `in-flight child PID ${childPid} must be terminated without orphans`);
    assert.ok(Date.now() - t0 < 6000, 'end-to-end cancellation completed promptly');
    // Unrelated worker still healthy
    const health = await rawLoopback({ port: w.port, method: 'GET', path: '/worker/health', headers: { Host: `${LOOPBACK}:${w.port}`, [hubLib.WORKER_HEADER]: w.token } });
    assert.strictEqual(health.status, 200);

    // 2. Authoritative Hub sync: a stale/out-of-order `enabled: true` POST cannot invert `config.json === false`
    const staleSync = await hubLib.syncT3CodeOnHub(hubDesc, true);
    assert.strictEqual(staleSync.enabled, false, 'authoritative on-disk false beats stale true sync');

    // 3. Re-enable and verify mid-body disable race -> MUST 404 & never call worker
    await ctrl.enable();
    workerCalled = false;
    const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
    const raceRes = await new Promise((resolve, reject) => {
      const req = http.request({
        host: LOOPBACK, port: hubPort, method: 'POST', path: '/sessions/repo/mcp',
        headers: { Host: `${LOOPBACK}:${hubPort}`, Authorization: `Bearer ${token}`, [hubLib.HUB_HEADER]: '1', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      req.write(payload.slice(0, 10));
      setTimeout(async () => {
        await ctrl.disable();
        req.end(payload.slice(10));
      }, 30);
    });
    assert.strictEqual(raceRes.status, 404, 'mid-body disable must reject with 404');
    assert.strictEqual(workerCalled, false, 'worker must never be invoked after mid-body disable');

    // 4. Multi-process concurrent editConfig: 4 parallel OS processes update distinct keys -> zero lost updates, zero leftover locks
    const workerScript = path.join(base, 'edit-worker.js');
    fs.writeFileSync(workerScript, `
      const cfg = require(${JSON.stringify(path.join(REPO, 'lib', 'config.js'))});
      const file = process.argv[2];
      const key = process.argv[3];
      cfg.editConfig(file, (c) => { c.concurrent = { ...(c.concurrent || {}), [key]: process.pid }; });
    `);
    const procs = ['w1', 'w2', 'w3', 'w4'].map((k) => new Promise((resolve, reject) => {
      const ch = spawn(process.execPath, [workerScript, cfgFile, k], { stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      ch.stderr.on('data', (d) => { err += d; });
      ch.on('error', reject);
      ch.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`worker ${k} exited ${code}: ${err}`))));
    }));
    await Promise.all(procs);
    const merged = cfgLib.readConfigFile(cfgFile);
    assert.deepStrictEqual(Object.keys(merged.concurrent || {}).sort(), ['w1', 'w2', 'w3', 'w4'], 'concurrent multi-process editConfig must not lose any update');
    assert.strictEqual(fs.existsSync(`${cfgFile}.lock`), false, 'config lockfile must be cleaned up');

    // 5. Stale hub.json pointing to dead port -> probeHub returns null cleanly; mcp-stdio aborts & cleans up on stdin EOF
    const staleDir = path.join(base, 'stale');
    fs.mkdirSync(staleDir, { recursive: true });
    fs.writeFileSync(path.join(staleDir, 'hub.json'), JSON.stringify({ pid: 999999, hubPort: 1, token: 'stale' }));
    assert.strictEqual(await hubLib.probeHub(path.join(staleDir, 'hub.json')), null);

    const eofIn = new PassThrough();
    const eofOut = new PassThrough();
    let forwardAborted = false;
    const eofBridge = mcpStdio.createMcpStdioBridge({
      input: eofIn, output: eofOut, configFile: cfgFile, stateDir, cwd: proj,
      isEnabled: () => true,
      probeHub: async () => ({ desc: hubDesc, health: { ok: true, sessions: [{ id: 'repo', project: 'repo', cwd: proj, local: false, isolated: false }] } }),
      forward: (_d, _id, _b, { signal }) => new Promise((_res, rej) => {
        signal.addEventListener('abort', () => { forwardAborted = true; rej(new Error('aborted')); }, { once: true });
      }),
    });
    eofBridge.start();
    eofIn.write(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' }) + '\n');
    await tick();
    assert.strictEqual(eofBridge.inflightCount, 1);
    eofIn.end();
    await tick();
    assert.strictEqual(forwardAborted, true, 'stdin EOF/disconnect must abort in-flight forwards');
    assert.strictEqual(eofBridge.inflightCount, 0);

    // 6. External config.json edit triggers registry onConfig callback cleanly
    cfgLib.setT3CodeEnabled(cfgFile, true);
    registry.watch();
    cfgLib.setT3CodeEnabled(cfgFile, false);
    const deadline = Date.now() + 2500;
    while (!configSawFalse && Date.now() < deadline) await sleep(100);
    assert.strictEqual(configSawFalse, true, 'external config.json write must notify onConfig watcher');
  } finally {
    ctrl.dispose();
    await hub.close();
    await worker.close();
    registry.stop();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
