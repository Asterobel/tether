#!/usr/bin/env node
'use strict';
/**
 * Reproducible performance & resource benchmark for Tether.
 * Measures 5 iterations of rendering, differential redraw, CPU/memory, idle handles,
 * notification lifecycle, session activity tracking, OAuth disk-write throttling,
 * loopback MCP HTTP throughput/latency, and resident memory.
 *
 * Usage:
 *   node scripts/bench-tui.js                     # 5-iteration benchmark on current working tree
 *   node scripts/bench-tui.js --compare-head      # Host terminal: 5-iteration alternating HEAD vs dirty working tree
 *   node scripts/bench-tui.js --compare v0.20.0   # Host terminal: 5-iteration alternating <ref> vs working tree
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { performance } = require('perf_hooks');
const { PassThrough } = require('stream');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');

function median(arr) {
  const s = arr.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

const assert = require('node:assert/strict');

function httpPostJson(port, urlPath, headers, body) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: urlPath,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length, ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function runSingleIteration(repoDir) {
  const req = (rel) => require(path.join(repoDir, rel));

  // 1. In-process fresh module load (NOT cold-process startup; clearly labeled)
  const targetMods = ['lib/ui.js', 'lib/banner.js', 'lib/fullscreen.js', 'lib/screen.js', 'lib/listview.js', 'lib/palette.js'];
  if (fs.existsSync(path.join(repoDir, 'lib/frame.js'))) targetMods.push('lib/frame.js', 'lib/notify.js', 'lib/session-state.js');
  const tLoad0 = performance.now();
  for (const rel of targetMods) req(rel);
  const moduleLoadMs = performance.now() - tLoad0;

  const ui = req('lib/ui.js');
  const screen = req('lib/screen.js');
  const listview = req('lib/listview.js');
  const serverLib = req('lib/server.js');
  const hasNewModules = fs.existsSync(path.join(repoDir, 'lib/session-state.js'));
  const notifyLib = hasNewModules ? req('lib/notify.js') : null;
  const sessionLib = hasNewModules ? req('lib/session-state.js') : null;

  const theme = ui.createTheme(true);
  const model = {
    version: req('package.json').version,
    sessionId: 'tether',
    project: { name: 'tether', path: 'D:\\code\\tether', readOnly: false },
    others: 22,
    modeText: 'auto \u00b7 sandbox on',
    paused: false,
    connected: true,
    phase: 'ready',
    activeCount: 0,
    lastActive: 'Now',
    connections: [{ name: 'Google', since: 1000, used: 2000 }],
    tunnel: 'cloudflare',
    hasSupervisor: true,
    skillsCount: 2,
    interactive: true,
    url: 'https://tether.example.test/mcp',
    code: 'ABCDE-FGHIJ',
  };
  const events = Array.from({ length: 12 }, (_, i) => `22:01:${String(10 + i).padStart(2, '0')}  \u2713 read_file  lib/file${i}.js  ${i + 2}ms`);

  const renderHome = (evList, cols = 120, rows = 18) => {
    if (hasNewModules) {
      return screen.layoutHome({ model, events: evList, notification: null, rows, cols, theme });
    }
    const { top, hint } = screen.renderHeaderParts({ ...model, cols }, theme);
    return screen.layoutHome({ top, footer: [hint], events: evList, rows, cols });
  };

  // 2. Rendering latency, output volume, CPU & memory (500 renders at 120x18)
  const memBefore = process.memoryUsage().heapUsed;
  const cpuBefore = process.cpuUsage();
  const tRen0 = performance.now();
  let lastFrame = [];
  for (let i = 0; i < 500; i++) lastFrame = renderHome(events, 120, 18);
  const render500Ms = performance.now() - tRen0;
  const cpuDelta = process.cpuUsage(cpuBefore);
  const memDeltaKb = (process.memoryUsage().heapUsed - memBefore) / 1024;
  const frameBytes = Buffer.byteLength(lastFrame.join('\n'), 'utf8');

  // 3. Differential redraw efficiency (fullscreen Home: full frame vs 1-line update vs identical no-op)
  const out = new PassThrough();
  out.columns = 120;
  out.rows = 18;
  out.tetherFullscreen = true;
  let writtenBytes = 0;
  out.on('data', (chunk) => { writtenBytes += chunk.length; });
  out.isTTY = true;
  const fullscreen = req('lib/fullscreen.js').createFullscreen({
    input: { isTTY: true }, output: out, env: { FORCE_COLOR: '1' }, cons: { error: console.error },
  });
  assert(fullscreen.enter());

  writtenBytes = 0;
  fullscreen.paint(lastFrame);
  const fullRedrawBytes = writtenBytes;

  const nextEvents = [...events.slice(0, -1), '22:01:25  \u2713 edit_file  lib/screen.js  9ms'];
  const nextFrame = renderHome(nextEvents, 120, 18);
  assert.equal(nextFrame.filter((line, i) => line !== lastFrame[i]).length, 1);
  assert(lastFrame.join('').includes('read_file') && fullRedrawBytes > 0);
  writtenBytes = 0;
  const tDiff0 = performance.now();
  fullscreen.paint(nextFrame);
  const diffRedrawMs = performance.now() - tDiff0;
  const diffRedrawBytes = writtenBytes;

  writtenBytes = 0;
  fullscreen.paint(nextFrame);
  const noopRedrawBytes = writtenBytes;
  assert(diffRedrawBytes > 0 && noopRedrawBytes === 0);
  fullscreen.leave();

  // Measure the independent overlay writer with the same pair of frames.
  out.tetherFullscreen = true;
  const block = listview.createBlock(out);
  writtenBytes = 0;
  block.draw(lastFrame);
  const blockFullBytes = writtenBytes;
  writtenBytes = 0;
  block.draw(nextFrame);
  const blockDiffBytes = writtenBytes;
  writtenBytes = 0;
  block.draw(nextFrame);
  const blockNoopBytes = writtenBytes;
  assert(blockFullBytes && blockDiffBytes);

  // 4. Notification lifecycle & idle handles/timers
  let notifCycleMs = null;
  const handles = process._getActiveHandles().length;
  const timers = () => process.getActiveResourcesInfo().filter(x => x === 'Timeout').length;
  const before = timers();
  if (notifyLib) {
    const n = notifyLib.createNotifier({ onChange: () => {} });
    const tN0 = performance.now();
    for (let i = 0; i < 500; i++) {
      n.show('Approval mode set to auto', { kind: 'ok' });
      n.show('Approval mode set to auto', { kind: 'ok' }); // coalesce
      assert.equal(n.get().count, 2);
      assert(n.dismiss());
    }
    notifCycleMs = performance.now() - tN0;
    n.close();
    assert(!n.hasTimer);
  }

  // 5. Real-time session activity tracking overhead (1000 tool call lifecycles)
  let sessionTrackMs = null;
  if (sessionLib) {
    const ss = sessionLib.createSessionState({ onChange: () => {}, initialConnected: true });
    const tS0 = performance.now();
    for (let i = 0; i < 1000; i++) {
      const id = ss.startCall('read_file', { background: false });
      assert.equal(ss.snapshot().phase, 'working');
      ss.finishCall(id);
    }
    sessionTrackMs = performance.now() - tS0;
    assert.equal(ss.snapshot().phase, 'ready');
    ss.close();
    assert(!ss.hasTimer);
  }

  const idleHandleDelta = process._getActiveHandles().length - handles;
  const idleTimerDelta = timers() - before;
  const home = path.dirname(process.env.TETHER_HOME);
  const file = path.join(home, 'oauth.json');
  const cfg = path.join(home, 'config.json');
  const demo = path.join(home, 'demo');
  fs.mkdirSync(demo);
  fs.writeFileSync(cfg, JSON.stringify({ projects: { demo } }));
  const config = req('lib/config.js').loadSettings(['--config', cfg, '--tunnel', 'none']);
  let base, mcpLatencyMs, oauthWrites = null;
  const approvalCode = () => 'ABCDE-FGHJK';
  const { server, oauth } = serverLib.createServer({ config, stateFile: file, approvalCode, getBase: () => base });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  try {
    config.port = server.address().port;
    base = 'http://127.0.0.1:' + config.port;
    oauth.useIssuer(base);
    const redirect_uri = 'https://example.test/cb';
    const [status, { client_id }] = oauth.register({ client_name: 'Bench', redirect_uris: [redirect_uri], token_endpoint_auth_method: 'none' });
    assert.equal(status, 201);
    const code_verifier = 'v'.repeat(48);
    const code_challenge = crypto.createHash('sha256').update(code_verifier).digest('base64url');
    const params = { client_id, redirect_uri, resource: base + '/mcp' };
    const auth = await oauth.authorizeSubmit({ ...params, response_type: 'code', state: 's1',
      code_challenge, code_challenge_method: 'S256', approval_code: approvalCode() }, base);
    const code = new URL(auth.redirect).searchParams.get('code');
    const [issued, token] = await oauth.token({ ...params, grant_type: 'authorization_code', code, code_verifier }, undefined, base);
    assert.equal(issued, 200);
    const headers = { Authorization: 'Bearer ' + token.access_token, Accept: 'application/json, text/event-stream' };
    const start = performance.now();
    for (let id = 1; id <= 50; id++) {
      const res = await httpPostJson(config.port, '/mcp', headers, { jsonrpc: '2.0', id,
        method: 'tools/call', params: { name: 'list_projects', arguments: {} } });
      assert.equal(res.status, 200);
      const reply = JSON.parse(res.body);
      assert.equal(reply.id, id);
      assert(!reply.error && !reply.result.isError && reply.result.content[0].text.includes('demo'));
    }
    mcpLatencyMs = (performance.now() - start) / 50;
    if (hasNewModules) {
      oauth.flush();
      let time = Date.now();
      const store = req('lib/oauth.js').createOAuth({ stateFile: file, approvalCode, now: () => time });
      store.useIssuer(base);
      const write = fs.writeFileSync;
      oauthWrites = 0;
      try {
        fs.writeFileSync = function (p, ...args) {
          if (String(p).startsWith(file)) oauthWrites++;
          return write(p, ...args);
        };
        for (let i = 0; i < 200; i++) {
          time += 1000;
          assert(store.touch(client_id));
        }
        store.flush();
        assert.equal(Object.values(JSON.parse(fs.readFileSync(file)).refresh)[0].used, time);
        assert(oauthWrites > 0 && oauthWrites <= 5);
      } finally { fs.writeFileSync = write; }
    }
  } finally { await new Promise(resolve => server.close(resolve)); }

  // Quiet worker after the loopback test. This is not an idle Hub measurement.
  const idleStart = process.cpuUsage();
  await new Promise(resolve => setTimeout(resolve, 500));
  const idle = process.cpuUsage(idleStart);

  const rssBytes = process.memoryUsage().rss;
  // Keep the cold single transition above independent from the warmed loops.
  const extra = {};
  const exercise = (key, left, right, iterations = 2000) => {
    painter.paint(left);
    for (let i = 0; i < 100; i++) painter.paint(i % 2 ? left : right);
    writtenBytes = 0;
    const start = performance.now();
    for (let i = 0; i < iterations; i++) painter.paint(i % 2 ? left : right);
    extra[key + 'Us'] = (performance.now() - start) * 1000 / iterations;
    extra[key + 'Bytes'] = writtenBytes / iterations;
  };
  const painter = req('lib/fullscreen.js').createFullscreen({
    input: { isTTY: true }, output: out, env: { FORCE_COLOR: '1' }, cons: { error: console.error },
  });
  assert(painter.enter());
  try {
    exercise('warm', lastFrame, nextFrame);
    exercise('noop', nextFrame, nextFrame);
    exercise('multi', lastFrame, renderHome(events.map(x => x.replace('read_file', 'edit_file'))));
    for (const [key, x, y] of [['ascii', 'a', 'b'], ['unicode', '界', '文'], ['styled', '\x1b[32ma\x1b[0m', '\x1b[31mb\x1b[0m']]) {
      const variant = text => lastFrame.map((line, i) => i === 7 ? ' '.repeat(25) + text + ' '.repeat(40) + 'Last Active  Now' : line);
      exercise(key, variant(x), variant(y));
    }
    assert.strictEqual(extra.noopBytes, 0);
  } finally { painter.leave(); }

  const folder = fs.mkdtempSync(path.join(home, 'browser-'));
  for (let i = 0; i < 40; i++) fs.mkdirSync(path.join(folder, 'folder-' + i));
  const picker = req('lib/picker.js');
  let handle;
  const browse = (picker.chooseFolders || picker.chooseFolder)({
    startDir: folder, listDrives: () => [], validate: () => '',
    io: { theme, output: out, setHandler(fn) { handle = fn; return () => {}; } },
  });
  const startBrowser = performance.now();
  for (let i = 0; i < 200; i++) handle('', { name: i % 2 ? 'up' : 'down' });
  extra.browserUs = (performance.now() - startBrowser) * 5;
  handle('', { name: 'escape' });
  await browse;
  return {
    ...extra,
    moduleLoadMs,
    renderPerFrameMs: render500Ms / 500,
    frameBytes,
    fullRedrawBytes,
    diffRedrawBytes,
    diffRedrawMs,
    noopRedrawBytes, blockFullBytes, blockDiffBytes, blockNoopBytes,
    cpuMsPer500: (cpuDelta.user + cpuDelta.system) / 1000,
    memDeltaKb,
    idleHandleDelta, idleTimerDelta,
    notifCycleMs,
    sessionTrackMs,
    oauthWrites,
    mcpLatencyMs,
    mcpThroughputRps: 1000 / mcpLatencyMs,
    idleCpuMs: (idle.user + idle.system) / 1000,
    rssBytes,
  };
}

async function main() {
  if (process.argv[2] === '--worker') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-worker-'));
    process.env.TETHER_HOME = path.join(dir, 'home');
    try { console.log(JSON.stringify(await runSingleIteration(process.argv[3]))); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-bench-'));
  const head = path.join(tmp, 'head');
  const cmpIdx = process.argv.indexOf('--compare');
  const compareRef = cmpIdx >= 0 ? process.argv[cmpIdx + 1] : (process.argv.includes('--compare-head') ? 'HEAD' : null);
  if (cmpIdx >= 0 && (!compareRef || compareRef.startsWith('-'))) {
    throw new Error('--compare requires a git revision (for example: --compare v0.20.0)');
  }
  const compare = !!compareRef;
  let baseSha = null;
  let candidateSha = null;
  let dirty = false;
  try {
    candidateSha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
    dirty = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).trim().length > 0;
    if (compare) {
      baseSha = execFileSync('git', ['rev-parse', '--short', compareRef], { cwd: ROOT, encoding: 'utf8' }).trim();
      if (baseSha === candidateSha && !dirty) {
        throw new Error(`Refusing identical comparison: base ${compareRef} (${baseSha}) equals clean HEAD (${candidateSha}). Pass --compare <earlier-ref>.`);
      }
      fs.mkdirSync(head);
      const archive = path.join(tmp, 'base.tar');
      execFileSync('git', ['archive', '-o', archive, compareRef], { cwd: ROOT });
      execFileSync('tar', ['-xf', archive, '-C', head]);
    }
    const runs = { candidate: [] };
    if (compare) runs.base = [];
    const order = [];
    for (let i = 0; i < 5; i++) {
      for (const side of (i % 2 ? Object.keys(runs) : Object.keys(runs).reverse())) {
        order.push(side);
        const cwd = side === 'base' ? head : ROOT;
        const env = { ...process.env, TETHER_HOME: path.join(fs.mkdtempSync(path.join(tmp, 'run-')), 'home') };
        const run = args => execFileSync(process.execPath, args, { cwd, env, encoding: 'utf8', timeout: 60000 });
        const row = JSON.parse(run([__filename, '--worker', cwd]));
        const start = performance.now();
        const output = run(['tether.js', '--help']);
        row.helpMs = performance.now() - start;
        assert.match(output, /tether \(?\d+\.\d+\.\d+/i);
        assert(output.includes('tether setup'));
        runs[side].push(row);
      }
    }
    const summary = {};
    for (const key of Object.keys(runs.candidate[0])) {
      summary[key] = {};
      for (const [side, rows] of Object.entries(runs)) {
        const values = rows.map(r => r[key]);
        if (values[0] !== null) summary[key][side] = [Math.min(...values), median(values), Math.max(...values)];
      }
    }
    console.log(JSON.stringify({
      node: process.version,
      comparison: compare ? { baseRef: compareRef, baseSha, candidateSha, dirty } : { candidateSha, dirty },
      order,
      runs,
      summary,
    }, null, 2));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

main().catch(e => { console.error(e); process.exitCode = 1; });
