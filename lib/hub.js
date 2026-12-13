'use strict';
// Multi-session hub + worker routing on localhost without extra subdomains or extra tunnels.
//
// The first `tether` terminal owns the public tunnel and port 8787 (the hub), plus a loopback-only control server
// whose port and random token live in `~/.tether/hub.json` (never exposed through the tunnel).
// Additional `tether` terminals attach as worker sessions over loopback: each keeps its own active project, terminal
// activity stream, approval prompts, pause state, and supervisor listener. The hub routes both:
//   - dedicated path-scoped URLs on the same domain: `/s/<session>/mcp`, each with its own OAuth token bound to the
//     session's id and a per-registration nonce.
// Shared `/mcp` is served only by the hub terminal itself, under its own settings (project, read-only, deny rules,
// pause, approvals). It never forwards to a worker: a worker is reachable only through its own `/s/<id>/mcp`.
const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { writePrivateJson } = require('./supervisor');
const { stripControl } = require('./termsafe');
const { isBackgroundSupervisorWait } = require('./session-state');

const HUB_HEADER = 'x-tether-hub';
const WORKER_HEADER = 'x-tether-worker-token';
const LOCAL_MCP_LABEL = 'Local MCP';
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/;
const FORBIDDEN_FORWARD_HEADERS = new Set(['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip']);
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_HUB_WATCHERS = 16;

const newNonce = () => crypto.randomBytes(16).toString('hex');

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return !!(e && e.code === 'EPERM'); }
}

/** Atomic lock for spawning the hub daemon so two terminals opened together do not spawn two daemons. */
function acquireHubLock(lockFile, staleMs = 30_000) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }) + '\n'); }
      finally { fs.closeSync(fd); }
      return true;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') return false;
      try {
        const d = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        const dead = !d || !isPidAlive(d.pid) || (typeof d.at === 'number' && Date.now() - d.at > staleMs);
        if (dead) { fs.rmSync(lockFile, { force: true }); continue; }
      } catch {
        try { fs.rmSync(lockFile, { force: true }); } catch {}
        continue;
      }
      return false;
    }
  }
  return false;
}

function releaseHubLock(lockFile) {
  try {
    const d = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (d && d.pid === process.pid) fs.rmSync(lockFile, { force: true });
  } catch {}
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a), 'utf8');
  const y = Buffer.from(String(b), 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Request body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sanitizeSessionId(raw, fallback = 'session') {
  const s = String(raw || '').replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^[-_.]+|-+$/g, '').slice(0, 40);
  return SESSION_ID_RE.test(s) ? s : fallback;
}

function readHubDescriptor(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; }
  try {
    const d = JSON.parse(raw);
    if (!d || typeof d.hubPort !== 'number' || typeof d.token !== 'string' || !d.token) return null;
    return d;
  } catch { return null; }
}

function loopbackRequest({ port, method = 'GET', path: reqPath, headers = {}, body = null, timeoutMs = 15_000, signal }) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const h = { Host: `127.0.0.1:${port}`, ...headers };
    if (payload !== null) {
      if (!h['Content-Type']) h['Content-Type'] = 'application/json';
      h['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers: h, timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('Loopback request timed out')); });
    req.on('error', reject);
    if (signal) {
      const onAbort = () => req.destroy(new Error('Request canceled'));
      if (signal.aborted) onAbort(); else { signal.addEventListener('abort', onAbort, { once: true }); req.on('close', () => signal.removeEventListener('abort', onAbort)); }
    }
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/**
 * Creates the Hub session registry and its loopback-only control listener.
 * options: { hubFile, mainPort, daemon?, stateDir?, graceMs?, startupGraceMs?, sweepMs?, onEmpty?,
 *            getPublicUrl() -> string, getReady?() -> bool, getApprovalCode?() -> string, getConnections?() -> array,
 *            localSession?: { id, project, cwd, readOnly?, isolated?, supervisorFile }, onChange? }
 */
function createHub(options = {}) {
  const {
    hubFile = null,
    mainPort = 0,
    daemon = false,
    stateDir = null,
    graceMs = 5000,
    startupGraceMs = 20_000,
    sweepMs = 2000,
    onEmpty = null,
    getPublicUrl = () => '',
    getReady = () => true,
    getApprovalCode = () => null,
    getConnections = () => [],
    onRotateCode = null,
    t3codeEnabled: initialT3CodeEnabled = false,
    readT3CodeEnabled = null,
    onChange = () => {},
  } = options;
  const token = crypto.randomBytes(32).toString('hex');
  const sessions = new Map(); // id -> { id, nonce, project, cwd, pid, local, readOnly, isolated, port, token, supervisorFile, registeredAt }
  const watchers = new Set(); // active GET /events responses
  const activeT3CodeReqs = new Set(); // in-flight AbortControllers for optional T3 Code loopback MCP calls
  let t3codeEnabled = !!initialT3CodeEnabled;

  function setT3CodeEnabled(next) {
    const want = !!next;
    let revoked = 0;
    t3codeEnabled = want;
    if (!want && activeT3CodeReqs.size) {
      revoked = activeT3CodeReqs.size;
      for (const ac of [...activeT3CodeReqs]) { try { ac.abort(); } catch {} }
      activeT3CodeReqs.clear();
    }
    return { enabled: t3codeEnabled, revoked };
  }
  let server = null;
  let hubPort = null;
  let hadSession = false;
  let emptyTimer = null;
  let startupTimer = null;
  let sweepTimer = null;
  let emptyTriggered = false;

  if (options.localSession) {
    const ls = options.localSession;
    const id = sanitizeSessionId(ls.id || ls.project || 'main', 'main');
    sessions.set(id, {
      id,
      nonce: newNonce(),
      project: ls.project || null,
      folder: typeof ls.folder === 'string' && ls.folder ? ls.folder.slice(0, 120) : (ls.cwd ? path.basename(ls.cwd) : ''),
      cwd: ls.cwd || '',
      pid: process.pid,
      local: true,
      readOnly: !!ls.readOnly,
      isolated: !!ls.isolated,
      port: null,
      token: null,
      supervisorFile: ls.supervisorFile || null,
      registeredAt: Date.now(),
    });
    hadSession = true;
  }

  function emitEvent(ev) {
    if (!watchers.size) return;
    const line = JSON.stringify(ev) + '\n';
    for (const res of [...watchers]) {
      if (res.writableEnded || res.destroyed) { watchers.delete(res); continue; }
      try {
        if (!res.write(line)) { watchers.delete(res); res.destroy(); } // drop slow readers
      } catch {
        watchers.delete(res);
        try { res.destroy(); } catch {}
      }
    }
  }

  function clearTimers() {
    if (emptyTimer) { clearTimeout(emptyTimer); emptyTimer = null; }
    if (startupTimer) { clearTimeout(startupTimer); startupTimer = null; }
  }

  function triggerEmpty() {
    if (emptyTriggered || typeof onEmpty !== 'function') return;
    emptyTriggered = true;
    clearTimers();
    onEmpty();
  }

  function maybeScheduleEmpty() {
    if (!daemon || typeof onEmpty !== 'function' || emptyTriggered) return;
    if (sessions.size > 0) { clearTimers(); return; }
    if (hadSession && !emptyTimer) {
      emptyTimer = setTimeout(() => {
        emptyTimer = null;
        if (sessions.size === 0) triggerEmpty();
      }, Math.max(0, graceMs));
      emptyTimer.unref();
    }
  }

  function pruneDead() {
    let removed = false;
    for (const [id, s] of [...sessions]) {
      if (s.local) continue;
      if (s.pid > 0 && !isPidAlive(s.pid)) {
        sessions.delete(id);
        removed = true;
      }
    }
    if (removed) {
      const snap = formatList();
      onChange(snap);
      emitEvent({ type: 'sessions', sessions: snap });
      maybeScheduleEmpty();
    }
  }

  function formatList() {
    const base = getPublicUrl();
    return [...sessions.values()].map((s) => ({
      id: s.id,
      project: s.project,
      folder: s.folder || (s.cwd ? path.basename(s.cwd) : ''),
      cwd: s.cwd,
      pid: s.pid,
      local: !!s.local,
      readOnly: !!s.readOnly,
      isolated: !!s.isolated,
      supervisorFile: s.supervisorFile || null,
      url: base ? `${base}/s/${s.id}/mcp` : null,
      registeredAt: s.registeredAt,
    }));
  }

  function setLocalProject(project) {
    for (const s of sessions.values()) {
      if (s.local) {
        s.project = project || null;
        const snap = formatList();
        onChange(snap);
        emitEvent({ type: 'sessions', sessions: snap });
        return s;
      }
    }
    return null;
  }

  function allocateId(requested) {
    pruneDead();
    const base = sanitizeSessionId(requested, 'session');
    let id = base;
    for (let i = 2; sessions.has(id); i++) id = `${base.slice(0, 42)}-${i}`;
    return id;
  }

  function listSessions() {
    pruneDead();
    return formatList();
  }

  /** Live sessions reachable through shared /mcp (non-isolated). */
  function routableSessions() {
    pruneDead();
    return [...sessions.values()].filter((s) => !s.isolated);
  }

  /** Exact session id only: no case folding and no project-name fallback (a URL or session handle must name one session unambiguously). */
  function resolveSession(ref) {
    if (typeof ref !== 'string' || !ref) return null;
    const s = sessions.get(ref);
    if (!s) return null;
    if (!s.local && s.pid > 0 && !isPidAlive(s.pid)) {
      removeSession(ref);
      return null;
    }
    return s;
  }

  /** What the OAuth layer may know about a live session (never the worker token or port). */
  function sessionInfo(id) {
    const s = resolveSession(id);
    return s ? { id: s.id, project: s.project, nonce: s.nonce } : null;
  }

  function activeProjects() {
    pruneDead();
    return new Set([...sessions.values()].map((s) => s.project).filter(Boolean).map((p) => p.toLowerCase()));
  }

  function removeSession(id) {
    const existed = sessions.delete(id);
    if (existed) {
      const snap = formatList();
      onChange(snap);
      emitEvent({ type: 'sessions', sessions: snap });
      maybeScheduleEmpty();
    }
    return existed;
  }

  /** Forwards an already OAuth-authenticated MCP POST body to a worker session over loopback. */
  async function forwardToWorker(session, rawBody, headers = {}, signal) {
    if (!session || session.local) throw new Error('Target is not a remote worker session');
    try {
      const fwdHeaders = {
        [WORKER_HEADER]: session.token,
        'Content-Type': 'application/json',
      };
      if (headers['mcp-protocol-version']) fwdHeaders['mcp-protocol-version'] = headers['mcp-protocol-version'];
      if (headers['x-tether-client-name']) {
        const cleanName = stripControl(String(headers['x-tether-client-name'])).trim().slice(0, 80);
        if (cleanName) fwdHeaders['x-tether-client-name'] = cleanName;
      }
      if (headers['x-tether-client-source'] === 'oauth' || headers['x-tether-client-source'] === 'local') {
        fwdHeaders['x-tether-client-source'] = headers['x-tether-client-source'];
      }
      const r = await loopbackRequest({
        port: session.port,
        method: 'POST',
        path: '/worker/mcp',
        headers: fwdHeaders,
        body: rawBody,
        timeoutMs: 115_000,
        signal,
      });
      if (r.status === 202) return { status: 202, body: null };
      return { status: r.status, body: r.json !== null ? r.json : { jsonrpc: '2.0', id: null, error: { code: -32603, message: r.text || 'Worker returned invalid JSON' } } };
    } catch (e) {
      // Dead worker: evict so stale sessions do not linger.
      if (e && (e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET')) removeSession(session.id);
      return {
        status: 503,
        body: { jsonrpc: '2.0', id: null, error: { code: -32000, message: `Session "${session.id}" is not reachable (${e.message}). Start tether in that project folder.` } },
      };
    }
  }

  function sendJson(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(JSON.stringify(body));
  }

  function checkLoopbackGuards(req) {
    const allowedHosts = new Set([`127.0.0.1:${hubPort}`, `localhost:${hubPort}`]);
    if (!allowedHosts.has(String(req.headers.host || '').toLowerCase())) return [421, 'unknown host'];
    if (req.headers.origin !== undefined) return [403, 'origin not allowed'];
    for (const k of Object.keys(req.headers || {})) {
      const low = k.toLowerCase();
      if (low.startsWith('cf-') || FORBIDDEN_FORWARD_HEADERS.has(low)) return [403, `forwarded header not allowed: ${low}`];
    }
    if (req.headers[HUB_HEADER] !== '1') return [403, `missing ${HUB_HEADER} header`];
    const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || ''));
    if (!m || !safeEqual(m[1], token)) return [401, 'unauthorized'];
    return null;
  }

  function healthSnapshot() {
    return {
      ok: true,
      pid: process.pid,
      daemon: !!daemon,
      mainPort,
      publicUrl: getPublicUrl(),
      ready: !!getReady(),
      approvalCode: getApprovalCode ? getApprovalCode() : null,
      connections: getConnections ? getConnections() : [],
      // What this hub can do. A worker hides the features an older hub lacks instead of failing on them.
      capabilities: typeof onRotateCode === 'function' ? ['rotate-code'] : [],
      sessions: listSessions(),
    };
  }

  async function route(req, res) {
    const bad = checkLoopbackGuards(req);
    if (bad) return sendJson(res, bad[0], { error: bad[1] });
    const url = new URL(req.url, `http://127.0.0.1:${hubPort}`);
    const p = url.pathname;

    if (req.method === 'GET' && p === '/health') {
      return sendJson(res, 200, healthSnapshot());
    }
    if (req.method === 'GET' && p === '/sessions') {
      return sendJson(res, 200, { sessions: listSessions(), publicUrl: getPublicUrl() });
    }
    if (req.method === 'GET' && p === '/events') {
      if (watchers.size >= MAX_HUB_WATCHERS) return sendJson(res, 429, { error: 'too many hub event watchers' });
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      watchers.add(res);
      res.on('close', () => watchers.delete(res));
      res.on('error', () => watchers.delete(res));
      res.write(JSON.stringify({ type: 'snapshot', ...healthSnapshot() }) + '\n');
      return;
    }
    if (req.method === 'POST' && p === '/approval-code/rotate') {
      if (typeof onRotateCode !== 'function') return sendJson(res, 404, { error: 'not found' });
      const code = onRotateCode();
      emitEvent({ type: 'code-rotated', approvalCode: code });
      return sendJson(res, 200, { ok: true, approvalCode: code });
    }
    if (req.method === 'POST' && p === '/t3code/state') {
      let body;
      try { body = JSON.parse(await readBody(req, 4096)); } catch { return sendJson(res, 400, { error: 'invalid JSON' }); }
      if (!body || typeof body.enabled !== 'boolean') return sendJson(res, 400, { error: 'enabled boolean is required' });
      // Prefer the authoritative on-disk config when wired so out-of-order concurrent process syncs cannot invert state.
      const authoritative = typeof readT3CodeEnabled === 'function' ? !!readT3CodeEnabled() : body.enabled;
      const st = setT3CodeEnabled(authoritative);
      return sendJson(res, 200, { ok: true, ...st });
    }
    const sessionMcpMatch = /^\/sessions\/([^/]+)\/mcp$/.exec(p);
    if (sessionMcpMatch && req.method === 'POST') {
      // Feature-gated in memory (zero disk I/O): 404 whenever T3 Code Compatibility is disabled.
      if (!t3codeEnabled) return sendJson(res, 404, { error: 'T3 Code compatibility is disabled' });
      const id = decodeURIComponent(sessionMcpMatch[1]);
      const rec = resolveSession(id);
      if (!rec || rec.local) return sendJson(res, 404, { error: 'session not found' });
      if (rec.isolated) return sendJson(res, 403, { error: `session "${rec.id}" is isolated` });
      let raw;
      try { raw = await readBody(req, MAX_BODY_BYTES); } catch (e) { return sendJson(res, e.status || 400, { error: e.message }); }
      // Re-check after awaiting the request body so a concurrent disable cannot slip through.
      if (!t3codeEnabled) return sendJson(res, 404, { error: 'T3 Code compatibility is disabled' });
      const ac = new AbortController();
      activeT3CodeReqs.add(ac);
      res.on('close', () => { if (!res.writableFinished) ac.abort(); });
      try {
        // Assign trusted transport attribution here; never trust caller-supplied x-tether-client-name headers.
        const localHeaders = {
          'x-tether-client-name': LOCAL_MCP_LABEL,
          'x-tether-client-source': 'local',
        };
        if (req.headers['mcp-protocol-version']) localHeaders['mcp-protocol-version'] = req.headers['mcp-protocol-version'];
        const out = await forwardToWorker(rec, raw, localHeaders, ac.signal);
        if (ac.signal.aborted && !t3codeEnabled) return sendJson(res, 404, { error: 'T3 Code compatibility disabled' });
        if (out.body === null) { res.writeHead(202); return res.end(); }
        return sendJson(res, out.status, out.body);
      } finally {
        activeT3CodeReqs.delete(ac);
      }
    }
    if (req.method === 'POST' && p === '/sessions') {
      let body;
      try { body = JSON.parse(await readBody(req, 32 * 1024)); } catch { return sendJson(res, 400, { error: 'invalid JSON' }); }
      if (!body || typeof body !== 'object') return sendJson(res, 400, { error: 'body must be an object' });
      const workerPort = Number(body.port);
      if (!Number.isInteger(workerPort) || workerPort < 1 || workerPort > 65535) return sendJson(res, 400, { error: 'invalid worker port' });
      if (typeof body.token !== 'string' || body.token.length < 16) return sendJson(res, 400, { error: 'invalid worker token' });
      const id = allocateId(body.requestedId || body.project || 'session');
      const rec = {
        id,
        nonce: newNonce(), // tokens issued for this registration only; a later registration under the same id gets a new one
        project: typeof body.project === 'string' && body.project ? body.project : null,
        folder: typeof body.folder === 'string' && body.folder ? body.folder.slice(0, 120) : (typeof body.cwd === 'string' && body.cwd ? path.basename(body.cwd) : ''),
        cwd: typeof body.cwd === 'string' ? body.cwd : '',
        pid: Number(body.pid) || 0,
        local: false,
        readOnly: !!body.readOnly,
        isolated: !!body.isolated,
        port: workerPort,
        token: body.token,
        supervisorFile: typeof body.supervisorFile === 'string' ? body.supervisorFile : null,
        registeredAt: Date.now(),
      };
      sessions.set(id, rec);
      hadSession = true;
      clearTimers();
      const snap = formatList();
      onChange(snap);
      emitEvent({ type: 'sessions', sessions: snap });
      const base = getPublicUrl();
      return sendJson(res, 201, {
        id,
        publicUrl: base,
        sessionUrl: base ? `${base}/s/${id}/mcp` : null,
        mainPort,
        ready: !!getReady(),
        approvalCode: getApprovalCode ? getApprovalCode() : null,
        connections: getConnections ? getConnections() : [],
        sessions: snap,
      });
    }
    const patchMatch = /^\/sessions\/([^/]+)$/.exec(p);
    if (patchMatch && req.method === 'PATCH') {
      const id = decodeURIComponent(patchMatch[1]);
      const rec = sessions.get(id);
      if (!rec || rec.local) return sendJson(res, 404, { error: 'session not found' });
      let body;
      try { body = JSON.parse(await readBody(req, 16 * 1024)); } catch { return sendJson(res, 400, { error: 'invalid JSON' }); }
      if (body && typeof body.project === 'string') rec.project = body.project || null;
      if (body && typeof body.readOnly === 'boolean') rec.readOnly = body.readOnly;
      if (body && typeof body.supervisorFile === 'string') rec.supervisorFile = body.supervisorFile || null;
      const snap = formatList();
      onChange(snap);
      emitEvent({ type: 'sessions', sessions: snap });
      return sendJson(res, 200, { ok: true, id: rec.id, project: rec.project });
    }
    if (patchMatch && req.method === 'DELETE') {
      const id = decodeURIComponent(patchMatch[1]);
      const rec = sessions.get(id);
      if (!rec || rec.local) return sendJson(res, 404, { error: 'session not found' });
      removeSession(id);
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 404, { error: 'not found' });
  }

  function writeDescriptor() {
    if (!hubFile || !hubPort) return;
    if (stateDir && !fs.existsSync(stateDir)) return;
    writePrivateJson(hubFile, {
      pid: process.pid,
      daemon: !!daemon,
      mainPort,
      hubPort,
      token,
      publicUrl: getPublicUrl(),
      startedAt: Date.now(),
    });
  }

  async function listen(bindPort = 0) {
    if (server) return { hubPort, token };
    server = http.createServer((req, res) => {
      route(req, res).catch(() => { if (!res.headersSent) sendJson(res, 500, { error: 'internal error' }); else res.destroy(); });
    });
    server.headersTimeout = 15_000;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(bindPort, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
    });
    hubPort = server.address().port;
    writeDescriptor();
    if (daemon && typeof onEmpty === 'function') {
      if (sessions.size === 0) {
        startupTimer = setTimeout(() => {
          startupTimer = null;
          if (sessions.size === 0) triggerEmpty();
        }, Math.max(1000, startupGraceMs));
        startupTimer.unref();
      }
      sweepTimer = setInterval(() => {
        if (stateDir && !fs.existsSync(stateDir)) { triggerEmpty(); return; }
        pruneDead();
      }, Math.max(100, sweepMs));
      sweepTimer.unref();
    }
    return { hubPort, token };
  }

  async function close() {
    clearTimers();
    if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
    for (const ac of [...activeT3CodeReqs]) { try { ac.abort(); } catch {} }
    activeT3CodeReqs.clear();
    for (const res of [...watchers]) { try { res.end(); } catch {} }
    watchers.clear();
    if (hubFile) {
      try {
        const cur = JSON.parse(fs.readFileSync(hubFile, 'utf8'));
        if (cur && cur.pid === process.pid && cur.hubPort === hubPort) fs.rmSync(hubFile, { force: true });
      } catch {}
    }
    if (server) {
      const s = server;
      server = null;
      await new Promise((r) => s.close(r));
    }
  }

  return {
    listen,
    close,
    writeDescriptor,
    emitEvent,
    get hubPort() { return hubPort; },
    get token() { return token; },
    get isDaemon() { return !!daemon; },
    setLocalProject,
    setT3CodeEnabled,
    listSessions,
    routableSessions,
    resolveSession,
    sessionInfo,
    activeProjects,
    removeSession,
    forwardToWorker,
  };
}

/** Loopback-only worker server that executes MCP requests forwarded by the Hub. */
function createWorkerServer({ mcp, onCallStart, onCall, admissionGate = null }) {
  const token = crypto.randomBytes(32).toString('hex');
  let server = null;
  let port = null;

  async function route(req, res) {
    const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    if (!allowedHosts.has(String(req.headers.host || '').toLowerCase())) {
      res.writeHead(421, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'unknown host' }));
    }
    if (req.headers.origin !== undefined || !safeEqual(req.headers[WORKER_HEADER] || '', token)) {
      res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'unauthorized' }));
    }
    if (req.method === 'GET' && req.url === '/worker/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true, pid: process.pid }));
    }
    if (req.method === 'POST' && req.url === '/worker/mcp') {
      const releaseGate = admissionGate ? admissionGate.tryEnter() : null;
      if (admissionGate && !releaseGate) {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ error: 'Tether session is updating; retry shortly' }));
      }
      try {
        let raw;
        try { raw = await readBody(req, MAX_BODY_BYTES); } catch (e) {
          res.writeHead(e.status || 400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: e.message }));
        }
        const started = Date.now();
        const ac = new AbortController();
        res.on('close', () => { if (!res.writableFinished) ac.abort(); });
        let msg = null;
        try { msg = JSON.parse(raw); } catch {}
        const isToolCall = !!(msg && msg.method === 'tools/call');
        const name = isToolCall ? String((msg.params && msg.params.name) || '?').slice(0, 60) : '';
        const args = (isToolCall && msg.params && msg.params.arguments) || {};
        const project = typeof args.project === 'string' ? args.project : '';
        const clientName = typeof req.headers['x-tether-client-name'] === 'string'
          ? stripControl(req.headers['x-tether-client-name']).trim().slice(0, 80)
          : '';
        const clientSource = req.headers['x-tether-client-source'] === 'oauth' || req.headers['x-tether-client-source'] === 'local'
          ? req.headers['x-tether-client-source']
          : '';
        const background = isToolCall && isBackgroundSupervisorWait(name, args);
        let callId = null;
        if (isToolCall && onCallStart) {
          try { callId = onCallStart({ name, project, clientName, clientSource, background }); } catch {}
        }
        let out = null;
        try {
          out = await mcp.handle(raw, req.headers, { signal: ac.signal });
        } finally {
          if (isToolCall && onCall) {
            try {
              const r = out && out.body && out.body.result;
              const err = !out ? 'aborted' : (out.body && (out.body.error || (r && r.isError && r.content && r.content[0] && r.content[0].text)));
              onCall({
                callId,
                name,
                project,
                target: typeof args.path === 'string' ? args.path : typeof args.name === 'string' ? args.name : typeof args.query === 'string' ? `"${args.query.slice(0, 40)}"` : '',
                clientName,
                clientSource,
                ms: Date.now() - started,
                error: err ? String(typeof err === 'string' ? err : err.message || '').split('\n')[0].slice(0, 120) : '',
              });
            } catch {}
          }
        }
        if (out.body === null) { res.writeHead(202); return res.end(); }
        res.writeHead(out.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify(out.body));
      } finally {
        if (releaseGate) releaseGate();
      }
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'not found' }));
  }

  async function listen() {
    if (server) return { port, token };
    server = http.createServer((req, res) => {
      route(req, res).catch(() => { if (!res.headersSent) { res.writeHead(500); res.end(); } else res.destroy(); });
    });
    server.headersTimeout = 30_000;
    server.requestTimeout = 120_000;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
    });
    port = server.address().port;
    return { port, token };
  }

  async function close() {
    if (!server) return;
    const s = server;
    server = null;
    await new Promise((r) => s.close(r));
  }

  return { listen, close, get port() { return port; }, get token() { return token; } };
}

/** Checks if a live hub is running for `hubFile`. Returns `{ desc, health }` or `null`. */
async function probeHub(hubFile) {
  const desc = readHubDescriptor(hubFile);
  if (!desc) return null;
  try {
    const r = await loopbackRequest({
      port: desc.hubPort,
      method: 'GET',
      path: '/health',
      headers: { Authorization: `Bearer ${desc.token}`, [HUB_HEADER]: '1' },
      timeoutMs: 1500,
    });
    if (r.status === 200 && r.json && r.json.ok) return { desc, health: r.json };
  } catch {}
  return null;
}

async function registerWithHub(desc, payload) {
  const r = await loopbackRequest({
    port: desc.hubPort,
    method: 'POST',
    path: '/sessions',
    headers: { Authorization: `Bearer ${desc.token}`, [HUB_HEADER]: '1' },
    body: payload,
    timeoutMs: 5000,
  });
  if (r.status !== 201 || !r.json || !r.json.id) throw new Error(`Hub rejected session registration (${r.status}): ${r.text}`);
  return r.json;
}

async function updateHubSession(desc, id, payload) {
  try {
    await loopbackRequest({
      port: desc.hubPort,
      method: 'PATCH',
      path: `/sessions/${encodeURIComponent(id)}`,
      headers: { Authorization: `Bearer ${desc.token}`, [HUB_HEADER]: '1' },
      body: payload,
      timeoutMs: 3000,
    });
  } catch {}
}

/** Asks the hub daemon for a fresh approval code (the old one stops working at once). Resolves with the new code. */
async function rotateApprovalCode(desc) {
  const r = await loopbackRequest({
    port: desc.hubPort,
    method: 'POST',
    path: '/approval-code/rotate',
    headers: { Authorization: `Bearer ${desc.token}`, [HUB_HEADER]: '1' },
    body: {},
    timeoutMs: 3000,
  });
  if (r.status !== 200 || !r.json || !r.json.approvalCode) throw new Error(`Hub refused the new code (${r.status})`);
  return r.json.approvalCode;
}

async function unregisterFromHub(desc, id) {
  try {
    await loopbackRequest({
      port: desc.hubPort,
      method: 'DELETE',
      path: `/sessions/${encodeURIComponent(id)}`,
      headers: { Authorization: `Bearer ${desc.token}`, [HUB_HEADER]: '1' },
      timeoutMs: 2000,
    });
  } catch {}
}

/** Forwards a local stdio MCP request through the loopback Hub to a live worker session (only when T3 Code compatibility is enabled). */
async function forwardSessionMcp(desc, id, rawBody, { protocolVersion = null, signal = null } = {}) {
  const headers = { Authorization: `Bearer ${desc.token}`, [HUB_HEADER]: '1', 'Content-Type': 'application/json' };
  if (protocolVersion) headers['mcp-protocol-version'] = protocolVersion;
  return loopbackRequest({
    port: desc.hubPort,
    method: 'POST',
    path: `/sessions/${encodeURIComponent(id)}/mcp`,
    headers,
    body: rawBody,
    timeoutMs: 115_000,
    signal,
  });
}

/** Updates the Hub's in-memory T3 Code gate and immediately aborts in-flight requests when disabling. */
async function syncT3CodeOnHub(desc, enabled) {
  try {
    const r = await loopbackRequest({
      port: desc.hubPort,
      method: 'POST',
      path: '/t3code/state',
      headers: { Authorization: `Bearer ${desc.token}`, [HUB_HEADER]: '1' },
      body: { enabled: !!enabled },
      timeoutMs: 2000,
    });
    return r.status === 200 && r.json ? r.json : { ok: false, enabled: !!enabled, revoked: 0 };
  } catch {
    return { ok: false, enabled: !!enabled, revoked: 0 };
  }
}

/** Subscribes to the Hub daemon's loopback NDJSON event stream (`GET /events`). Returns `{ close() }`. */
function subscribeHubEvents(desc, { onEvent = () => {}, onEnd = () => {}, onError = () => {} } = {}) {
  let closed = false;
  let buf = '';
  const req = http.request({
    host: '127.0.0.1',
    port: desc.hubPort,
    method: 'GET',
    path: '/events',
    headers: {
      Host: `127.0.0.1:${desc.hubPort}`,
      Authorization: `Bearer ${desc.token}`,
      [HUB_HEADER]: '1',
    },
  }, (res) => {
    if (res.statusCode !== 200) {
      res.resume();
      if (!closed) { closed = true; onEnd(new Error(`Hub events returned ${res.statusCode}`)); }
      return;
    }
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try { onEvent(JSON.parse(line)); } catch {}
      }
    });
    res.on('end', () => { if (!closed) { closed = true; onEnd(); } });
    res.on('error', (e) => { if (!closed) { closed = true; onError(e); onEnd(e); } });
  });
  req.on('error', (e) => { if (!closed) { closed = true; onError(e); onEnd(e); } });
  req.end();
  return {
    close() {
      closed = true;
      try { req.destroy(); } catch {}
    },
  };
}

module.exports = {
  createHub,
  createWorkerServer,
  probeHub,
  registerWithHub,
  updateHubSession,
  unregisterFromHub,
  forwardSessionMcp,
  syncT3CodeOnHub,
  rotateApprovalCode,
  subscribeHubEvents,
  readHubDescriptor,
  acquireHubLock,
  releaseHubLock,
  isPidAlive,
  sanitizeSessionId,
  SESSION_ID_RE,
  HUB_HEADER,
  WORKER_HEADER,
};
