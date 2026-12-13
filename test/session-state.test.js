'use strict';
require('./_env');
// Real-time session activity state, background supervisor classification, OAuth touch/throttle/flush,
// provider-independent non-spoofable attribution, race-free update admission gate, and end-to-end HTTP->render flow.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  createSessionState,
  createAdmissionGate,
  isBackgroundSupervisorWait,
  compactAgo,
  nextRelativeTickMs,
} = require('../lib/session-state');
const { createOAuth } = require('../lib/oauth');
const { createServer } = require('../lib/server');
const hubLib = require('../lib/hub');
const { createRegistry, createWorkspace } = require('../lib/workspace');
const { createMcp } = require('../lib/mcp');
const { loadSettings } = require('../lib/config');
const screen = require('../lib/screen');
const { createTheme } = require('../lib/ui');

const LOOPBACK = ['127', '0', '0', '1'].join('.');
const HTTP_PREFIX = ['http', '://'].join('');
const HTTPS_PREFIX = ['https', '://'].join('');
const TEST_HOST = ['tether', 'local', 'test'].join('.');
const CB_HOST = ['client', 'local', 'test'].join('.');
const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

function httpReq(port, method, urlPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: LOOPBACK, port, method, path: urlPath, headers }, (res) => {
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

async function mintOAuthToken(oauth, base, resource, clientName = 'Gemini') {
  const cbUrl = `${HTTPS_PREFIX}${CB_HOST}/cb`;
  const [rStat, reg] = oauth.register({ client_name: clientName, redirect_uris: [cbUrl], token_endpoint_auth_method: 'none' });
  assert.strictEqual(rStat, 201);
  const verifier = 'v'.repeat(48);
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const authRes = await oauth.authorizeSubmit({
    client_id: reg.client_id,
    redirect_uri: cbUrl,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource,
    approval_code: 'AAAAA-BBBBB',
  }, base);
  assert.ok(authRes && authRes.redirect, `authorizeSubmit failed: ${JSON.stringify(authRes)}`);
  const code = new URL(authRes.redirect).searchParams.get('code');
  const [tStat, tok] = await oauth.token({
    grant_type: 'authorization_code',
    client_id: reg.client_id,
    redirect_uri: cbUrl,
    code,
    code_verifier: verifier,
    resource,
  }, '', base);
  assert.strictEqual(tStat, 200);
  return { clientId: reg.client_id, accessToken: tok.access_token, refreshToken: tok.refresh_token };
}

test('isBackgroundSupervisorWait: only pure positive wait_s without actionable payload counts as background', () => {
  assert.strictEqual(isBackgroundSupervisorWait('supervisor_inbox', { wait_s: 45 }), true);
  assert.strictEqual(isBackgroundSupervisorWait('supervisor_inbox', { wait_s: '30', ack: [] }), true);
  assert.strictEqual(isBackgroundSupervisorWait('supervisor_inbox', { wait_s: 45, report: 'done' }), false);
  assert.strictEqual(isBackgroundSupervisorWait('supervisor_inbox', { wait_s: 45, question: 'next?' }), false);
  assert.strictEqual(isBackgroundSupervisorWait('supervisor_inbox', { wait_s: 45, ack: ['m1'] }), false);
  assert.strictEqual(isBackgroundSupervisorWait('supervisor_inbox', { wait_s: 45, ack: 'm1' }), false);
  assert.strictEqual(isBackgroundSupervisorWait('supervisor_inbox', { wait_s: 0 }), false);
  assert.strictEqual(isBackgroundSupervisorWait('supervisor_inbox', { wait_s: -5 }), false);
  assert.strictEqual(isBackgroundSupervisorWait('supervisor_inbox', { wait_s: 'abc' }), false);
  assert.strictEqual(isBackgroundSupervisorWait('supervisor_inbox', {}), false);
  assert.strictEqual(isBackgroundSupervisorWait('supervisor_inbox', null), false);
  assert.strictEqual(isBackgroundSupervisorWait('supervisor_inbox', ['wait_s']), false);
  assert.strictEqual(isBackgroundSupervisorWait('read_file', { wait_s: 45 }), false);
});

test('createSessionState: live working, concurrent calls, awaiting_approval, paused, adaptive relative-time ticks, and clean close', () => {
  let fakeNow = 1_000_000;
  const timers = new Map();
  let tid = 1;
  const snapshots = [];
  const st = createSessionState({
    now: () => fakeNow,
    setTimer: (fn, ms) => {
      const id = tid++;
      const h = { id, fn, ms, unrefd: false, unref() { this.unrefd = true; } };
      timers.set(id, h);
      return h;
    },
    clearTimer: (h) => { if (h) timers.delete(h.id); },
    onChange: (snap) => snapshots.push(snap),
  });

  assert.strictEqual(st.snapshot().phase, 'disconnected');
  assert.strictEqual(st.hasTimer, false);

  const c1 = st.startCall({ name: 'read_file', project: 'tether', clientName: 'Gemini\x1b[31m' });
  let snap = st.snapshot();
  assert.strictEqual(snap.phase, 'working');
  assert.strictEqual(snap.activeCount, 1);
  assert.strictEqual(snap.currentTool, 'read_file');
  assert.strictEqual(snap.connections[0].name, 'Gemini', 'control characters stripped from client name');
  assert.strictEqual(st.hasTimer, false);

  fakeNow += 200;
  const c2 = st.startCall({ name: 'search', project: 'tether', clientName: 'Gemini' });
  snap = st.snapshot();
  assert.strictEqual(snap.phase, 'working');
  assert.strictEqual(snap.activeCount, 2);
  assert.strictEqual(snap.currentTool, 'search');

  fakeNow += 300;
  st.finishCall(c1, { name: 'read_file', clientName: 'Gemini' });
  assert.strictEqual(st.snapshot().phase, 'working');
  assert.strictEqual(st.snapshot().activeCount, 1);

  st.setAwaitingApproval({ tool: 'run_command', command: 'npm test' });
  assert.strictEqual(st.snapshot().phase, 'awaiting_approval');
  st.setAwaitingApproval(null);
  assert.strictEqual(st.snapshot().phase, 'working');

  fakeNow += 500;
  st.finishCall(c2, { name: 'search', clientName: 'Gemini' });
  snap = st.snapshot();
  assert.strictEqual(snap.phase, 'ready');
  assert.strictEqual(snap.activeCount, 0);
  assert.strictEqual(snap.lastActive, 'Now');
  assert.strictEqual(timers.size, 1);
  assert.strictEqual([...timers.values()][0].unrefd, true);
  assert.strictEqual([...timers.values()][0].ms, 60_000, 'first relative-time boundary is exactly 60,000 ms after lastActiveAt');

  // Burst of repeated qualifying activity while already displaying "Now" updates internal timestamp
  // and reschedules the 60s boundary, WITHOUT emitting redundant onChange repaints.
  const beforeBurstCount = snapshots.length;
  for (let i = 1; i <= 5; i++) {
    fakeNow += 5_000;
    st.touchActivity({ clientName: 'Gemini' });
  }
  assert.strictEqual(snapshots.length, beforeBurstCount, 'repeated activity while already "Now" must not trigger redundant onChange repaints');
  assert.strictEqual(st.snapshot().lastActiveAt, fakeNow, 'internal lastActiveAt remains exact');
  assert.strictEqual(st.snapshot().lastActive, 'Now');
  assert.strictEqual(timers.size, 1, 'at most one adaptive timer exists');

  const firstTimer = [...timers.values()][0];
  assert.strictEqual(firstTimer.ms, 60_000);
  fakeNow += firstTimer.ms;
  timers.clear();
  firstTimer.fn();
  assert.strictEqual(st.snapshot().lastActive, '1m Ago');
  assert.strictEqual(timers.size, 1, 'next 60s boundary timer scheduled');

  const secondTimer = [...timers.values()][0];
  assert.strictEqual(secondTimer.ms, 60_000);
  fakeNow += secondTimer.ms;
  timers.clear();
  secondTimer.fn();
  assert.strictEqual(st.snapshot().lastActive, '2m Ago');

  // New qualifying activity returns 2m Ago -> Now and triggers a single visible update
  const beforeReturn = snapshots.length;
  fakeNow += 1_000;
  st.touchActivity({ clientName: 'Gemini' });
  assert.strictEqual(st.snapshot().lastActive, 'Now');
  assert.strictEqual(snapshots.length, beforeReturn + 1, 'transition from 2m Ago back to Now emits one update');

  const prevLast = st.snapshot().lastActiveAt;
  fakeNow += 120_000;
  const bg = st.startCall({ name: 'supervisor_inbox', clientName: 'Gemini', background: true });
  assert.strictEqual(st.snapshot().phase, 'ready');
  assert.strictEqual(st.snapshot().activeCount, 0);
  st.finishCall(bg, { name: 'supervisor_inbox', clientName: 'Gemini', idle: true });
  assert.strictEqual(st.snapshot().lastActiveAt, prevLast);

  st.setPause({ paused: true, ownerReason: 'reviewing' });
  assert.strictEqual(st.snapshot().phase, 'paused');
  assert.strictEqual(st.snapshot().pausedNote, 'reviewing');
  st.setPause({ paused: false });
  assert.strictEqual(st.snapshot().phase, 'ready');

  st.close();
  assert.strictEqual(timers.size, 0);
  assert.strictEqual(st.startCall({ name: 'read_file' }), 0);
  assert.strictEqual(st.snapshot().activeCount, 0);
});

test('createAdmissionGate: authoritative race-free barrier without Supervisor; failed update restores exact state', () => {
  const gate = createAdmissionGate();
  assert.strictEqual(gate.closed, false);
  assert.strictEqual(gate.inflight, 0);

  const rel1 = gate.tryEnter();
  assert.strictEqual(typeof rel1, 'function');
  assert.strictEqual(gate.inflight, 1);
  assert.strictEqual(gate.beginExclusive().ok, false);
  assert.strictEqual(gate.closed, false, 'failed exclusive attempt leaves admission open');

  rel1();
  rel1();
  assert.strictEqual(gate.inflight, 0);

  assert.strictEqual(gate.beginExclusive({ isBusy: () => true }).ok, false);
  assert.strictEqual(gate.closed, false);

  const lock = gate.beginExclusive({ isBusy: () => false });
  assert.strictEqual(lock.ok, true);
  assert.strictEqual(gate.closed, true);
  assert.strictEqual(gate.tryEnter(), null, 'no request can enter while exclusive lock is held');
  assert.strictEqual(gate.beginExclusive().ok, false, 'double exclusive lock refused');

  lock.restore();
  lock.restore();
  assert.strictEqual(gate.closed, false);
  const rel2 = gate.tryEnter();
  assert.strictEqual(typeof rel2, 'function');
  rel2();
  assert.strictEqual(gate.inflight, 0);
});

test('oauth.touch & flush: throttles disk writes, never extends expiry or resurrects revoked tokens, flushes on shutdown', async () => {
  const base = tmp('tether-oauth-touch-');
  const stateFile = path.join(base, 'oauth.json');
  let fakeNow = 10_000_000;
  try {
    const oauth = createOAuth({ stateFile, approvalCode: 'AAAAA-BBBBB', now: () => fakeNow });
    const issuer = `${HTTPS_PREFIX}${TEST_HOST}`;
    oauth.useIssuer(issuer);
    const tok = await mintOAuthToken(oauth, issuer, `${issuer}/mcp`, 'Gemini');

    const initialDisk = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const refEntry0 = Object.values(initialDisk.refresh)[0];
    const origExp = refEntry0.exp;

    fakeNow += 5000;
    assert.strictEqual(oauth.touch(tok.clientId), true);
    assert.strictEqual(oauth.connections()[0].used, fakeNow);
    const diskAfter5s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.strictEqual(Object.values(diskAfter5s.refresh)[0].used, refEntry0.used, 'disk write throttled within 60s');

    fakeNow += 61_000;
    assert.strictEqual(oauth.touch(tok.clientId), true);
    const diskAfter66s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const refEntry1 = Object.values(diskAfter66s.refresh)[0];
    assert.strictEqual(refEntry1.used, fakeNow);
    assert.strictEqual(refEntry1.exp, origExp, 'touch() must NEVER extend token expiry');

    fakeNow += 10_000;
    assert.strictEqual(oauth.touch(tok.clientId), true);
    assert.strictEqual(oauth.flush(), true);
    assert.strictEqual(oauth.flush(), false, 'second flush is a no-op when clean');
    const diskAfterFlush = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.strictEqual(Object.values(diskAfterFlush.refresh)[0].used, fakeNow);

    const [revStat] = await oauth.revoke({ token: tok.refreshToken, client_id: tok.clientId }, '');
    assert.strictEqual(revStat, 200);
    fakeNow += 1000;
    assert.strictEqual(oauth.touch(tok.clientId), false, 'revoked token cannot be touched or resurrected');
    assert.strictEqual(oauth.connections().length, 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('end-to-end standalone server + Hub/Worker: non-spoofable attribution, admission gate 503, and live Home render', async () => {
  const base = tmp('tether-e2e-act-');
  const repo = path.join(base, 'demo');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'hello.txt'), 'world\n');
  const cfgFile = path.join(base, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ projects: { demo: repo }, active: 'demo', activity: false, supervisor: false }));

  const settings = loadSettings(['--config', cfgFile, '--tunnel', 'none']);
  const registry = createRegistry(settings);
  const gate = createAdmissionGate();
  const state = createSessionState();
  const seenCalls = [];

  let port = 0;
  const { server, oauth } = createServer({
    config: settings,
    registry,
    log: () => {},
    approve: async () => false,
    supervisor: null,
    hub: null,
    admissionGate: gate,
    stateFile: path.join(base, 'oauth.json'),
    approvalCode: () => 'AAAAA-BBBBB',
    getBase: () => `${HTTP_PREFIX}${LOOPBACK}:${port}`,
    allowLoopbackRedirects: true,
    onCallStart: (info) => {
      seenCalls.push({ kind: 'start', ...info });
      return state.startCall(info);
    },
    onCall: (info) => {
      seenCalls.push({ kind: 'end', ...info });
      state.finishCall(info.callId, info);
    },
  });

  let hub = null;
  let worker = null;
  try {
    await new Promise((r) => server.listen(0, LOOPBACK, r));
    port = server.address().port;
    const issuer = `${HTTP_PREFIX}${LOOPBACK}:${port}`;
    oauth.useIssuer(issuer);
    const tok = await mintOAuthToken(oauth, issuer, `${issuer}/mcp`, 'VerifiedApp');

    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_projects', arguments: {} } });
    const res1 = await httpReq(port, 'POST', '/mcp', {
      Authorization: `Bearer ${tok.accessToken}`,
      'Content-Type': 'application/json',
      'x-tether-client-name': 'SpoofedEvil',
      'x-tether-client-source': 'local',
    }, body);
    assert.strictEqual(res1.status, 200);
    assert.strictEqual(seenCalls[0].clientName, 'VerifiedApp');
    assert.strictEqual(seenCalls[0].clientSource, 'oauth');
    assert.strictEqual(state.snapshot().phase, 'ready');
    assert.strictEqual(state.snapshot().lastActive, 'Now');
    assert.strictEqual(state.snapshot().connections[0].name, 'VerifiedApp');

    const rendered = screen.layoutHome({
      model: {
        version: '0.18.0', sessionId: 'demo', project: { name: 'demo', path: repo, readOnly: false }, others: 0,
        modeText: 'ask', paused: false, connected: true, phase: state.snapshot().phase,
        lastActive: state.snapshot().lastActive, connections: state.snapshot().connections,
        hasSupervisor: false, interactive: true,
      },
      events: [],
      rows: 18,
      cols: 120,
      theme: createTheme(false),
    }).join('\n');
    assert.match(rendered, /Session\s+● Ready/);
    assert.match(rendered, /Last Active\s+Now/);
    assert.match(rendered, /Google\s+Connected/);

    const lock = gate.beginExclusive();
    assert.strictEqual(lock.ok, true);
    const resLocked = await httpReq(port, 'POST', '/mcp', {
      Authorization: `Bearer ${tok.accessToken}`,
      'Content-Type': 'application/json',
    }, body);
    assert.strictEqual(resLocked.status, 503);
    lock.restore();

    const workerGate = createAdmissionGate();
    const workerEvents = [];
    const tools = createWorkspace({ settings, approve: async () => false, log: () => {}, registry, supervisor: null });
    const mcp = createMcp({ tools, serverInfo: { name: 'tether', title: 'tether', version: '0.18.0' }, supervisor: null });
    worker = hubLib.createWorkerServer({
      mcp,
      admissionGate: workerGate,
      onCallStart: (info) => { workerEvents.push({ kind: 'start', ...info }); return 1; },
      onCall: (info) => { workerEvents.push({ kind: 'end', ...info }); },
    });
    const wInfo = await worker.listen();
    hub = hubLib.createHub({
      hubFile: null,
      mainPort: port,
      getPublicUrl: () => issuer,
      getReady: () => true,
    });
    const hInfo = await hub.listen(0);
    const desc = { hubPort: hInfo.hubPort, token: hInfo.token };
    const reg = await hubLib.registerWithHub(desc, { requestedId: 'demo', project: 'demo', cwd: repo, pid: process.pid, port: wInfo.port, token: wInfo.token });

    // Removed T3 Code loopback routes must return 404.
    const removedState = await httpReq(hInfo.hubPort, 'POST', '/t3code/state', {
      Authorization: `Bearer ${hInfo.token}`,
      'x-tether-hub': '1',
      'Content-Type': 'application/json',
    }, JSON.stringify({ enabled: true }));
    assert.strictEqual(removedState.status, 404);
    const removedMcp = await httpReq(hInfo.hubPort, 'POST', `/sessions/${reg.id}/mcp`, {
      Authorization: `Bearer ${hInfo.token}`,
      'x-tether-hub': '1',
      'Content-Type': 'application/json',
    }, body);
    assert.strictEqual(removedMcp.status, 404);

    // Worker admission gate still enforces exclusive update lock on direct /worker/mcp calls.
    const wLock = workerGate.beginExclusive();
    const blockedRes = await httpReq(wInfo.port, 'POST', '/worker/mcp', {
      'x-tether-worker-token': wInfo.token,
      'Content-Type': 'application/json',
    }, body);
    assert.strictEqual(blockedRes.status, 503);
    wLock.restore();

    const okWorkerRes = await httpReq(wInfo.port, 'POST', '/worker/mcp', {
      'x-tether-worker-token': wInfo.token,
      'x-tether-client-name': 'VerifiedApp',
      'x-tether-client-source': 'oauth',
      'Content-Type': 'application/json',
    }, body);
    assert.strictEqual(okWorkerRes.status, 200);
    assert.strictEqual(workerEvents[0].clientName, 'VerifiedApp');
    assert.strictEqual(workerEvents[0].clientSource, 'oauth');

    const beforeLen = workerEvents.length;
    const healthRes = await httpReq(wInfo.port, 'GET', '/worker/health', { 'x-tether-worker-token': wInfo.token });
    assert.strictEqual(healthRes.status, 200);
    assert.strictEqual(workerEvents.length, beforeLen);
  } finally {
    state.close();
    if (hub) await hub.close();
    if (worker) await worker.close();
    await new Promise((r) => server.close(r));
    registry.stop();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('admission matches a bounded reader/exclusive model including stale releases', () => {
  const actions = ['enter', 'finish', 'lock', 'busy', 'restore'];
  // At depth six we cover two live calls, retries and reuse after restoration.
  for (let trace = 0; trace < actions.length ** 6; trace++) {
    const gate = createAdmissionGate();
    const live = new Set();
    let lock, release, restore;
    for (let i = 0; i < 6; i++) {
      const action = actions[Math.floor(trace / actions.length ** i) % actions.length];
      if (action === 'enter') {
        const done = gate.tryEnter();
        assert.equal(!!done, !lock);
        if (done) live.add(done);
      } else if (action === 'finish') {
        release?.();
        release = live.values().next().value;
        release?.();
        live.delete(release);
      } else if (action === 'restore') {
        restore?.();
        restore = lock;
        restore?.();
        lock = null;
      } else {
        const result = gate.beginExclusive({ isBusy: () => action === 'busy' });
        assert.equal(result.ok, !lock && !live.size && action === 'lock');
        if (result.ok) lock = result.restore;
      }
      assert.equal(gate.closed, !!lock);
      assert.equal(gate.inflight, live.size);
    }
  }
});

test('compactAgo and nextRelativeTickMs boundaries are exact, monotonic, and positive', () => {
  const t0 = 1_000_000;
  assert.strictEqual(compactAgo(t0, t0), 'Now');
  assert.strictEqual(compactAgo(t0, t0 + 59_999), 'Now');
  assert.strictEqual(compactAgo(t0, t0 + 60_000), '1m Ago');
  assert.strictEqual(compactAgo(t0, t0 + 119_999), '1m Ago');
  assert.strictEqual(compactAgo(t0, t0 + 120_000), '2m Ago');
  assert.strictEqual(compactAgo(t0, t0 + 3_700_000), '1h Ago');
  assert.strictEqual(compactAgo(t0, t0 + 3 * 86_400_000), '3d Ago');
  assert.strictEqual(nextRelativeTickMs(t0, t0), 60_000);
  assert.strictEqual(nextRelativeTickMs(t0, t0 + 25_000), 35_000);
  assert.strictEqual(nextRelativeTickMs(t0, t0 + 60_000), 60_000);
  assert.strictEqual(nextRelativeTickMs(t0, t0 + 95_000), 25_000);
  assert.strictEqual(nextRelativeTickMs(0, t0), 0);
});
