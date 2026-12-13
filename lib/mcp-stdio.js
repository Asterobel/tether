'use strict';
// Local stdio MCP bridge (`tether mcp-stdio`) for T3 Code's MCP Gateway (Settings -> Tools).
// Strictly gated behind `config.t3code === true` (disabled by default).
//
// Security & execution boundaries:
// - When a live Tether terminal is running with Hub enabled, forwards MCP JSON-RPC requests over authenticated
//   127.0.0.1 loopback (`POST /sessions/<id>/mcp`) into that terminal's worker so every tool call appears in
//   Tether's live TUI feed and obeys active-vs-reference read-only rules, approvals, pause, and the Windows sandbox.
// - Never silently crosses project or session boundaries: an explicit `--session` fails closed when missing or
//   isolated; multiple open sessions require a `cwd` match or `--session`; a `cwd` inside a different registered
//   project never routes into another project's live worker.
// - When NO live Tether hub is running (and no explicit `--session` was pinned), fails closed to safe local
//   READ-ONLY Tether tools over registered projects only (writes and non-read-only commands are refused).
// - When T3 Code compatibility is disabled mid-session, immediately rejects requests (-32001), aborts in-flight
//   forwards, and closes.
const path = require('path');
const {
  STATE_DIR, DEFAULT_CONFIG_FILE, loadSettings, readConfigFile, resolveProjects, readT3CodeEnabled,
} = require('./config');
const hubLib = require('./hub');
const { createRegistry, createWorkspace } = require('./workspace');
const { createMcp } = require('./mcp');
const VERSION = require('../package.json').version;

const DISABLED_ERR_CODE = -32001;
const SESSION_ERR_CODE = -32002;
const DISABLED_ERR_MSG = 'T3 Code compatibility is disabled in Tether settings. Enable it in Command Palette -> Settings or run `tether t3code enable`.';

const normPath = (p) => (process.platform === 'win32' || process.platform === 'darwin'
  ? path.resolve(p).toLowerCase()
  : path.resolve(p));

const withinDir = (child, parent) => {
  const rel = path.relative(normPath(parent), normPath(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/** Returns the deepest registered project containing `cwd`, or null. Never throws. */
function registeredProjectForCwd(configFile, cwd) {
  if (!cwd) return null;
  try {
    const fileCfg = readConfigFile(configFile);
    const settings = loadSettings(['--config', configFile]);
    const { projects } = resolveProjects(fileCfg, settings);
    let best = null;
    for (const p of projects) {
      if (withinDir(cwd, p.path) && (!best || p.path.length > best.path.length)) best = p;
    }
    return best;
  } catch {
    return null;
  }
}

/**
 * Resolves the target live Hub worker session strictly without cross-project leakage.
 * Returns:
 * - `{ status: 'ok', desc, session }`
 * - `{ status: 'no-hub' }` (only when no Hub is running and no `--session` was pinned)
 * - `{ status: 'error', message }` (fail-closed refusal)
 */
async function resolveLiveSession({
  hubFile,
  configFile = DEFAULT_CONFIG_FILE,
  sessionRef = null,
  cwd = process.cwd(),
  probeHub = hubLib.probeHub,
} = {}) {
  const probed = await probeHub(hubFile);
  if (!probed) {
    if (sessionRef) return { status: 'error', message: `Tether session "${sessionRef}" is not running (no live Tether hub found).` };
    return { status: 'no-hub' };
  }
  const all = probed.health && Array.isArray(probed.health.sessions) ? probed.health.sessions : [];
  const remotes = all.filter((s) => s && !s.local);

  if (sessionRef) {
    const low = String(sessionRef).toLowerCase();
    const hit = remotes.find((s) => s.id === sessionRef)
      || remotes.find((s) => s.id.toLowerCase() === low || (s.project && s.project.toLowerCase() === low));
    if (!hit) return { status: 'error', message: `Tether session "${sessionRef}" is not running. Open sessions: ${remotes.map((s) => s.id).join(', ') || 'none'}.` };
    if (hit.isolated) return { status: 'error', message: `Tether session "${hit.id}" is isolated and cannot be accessed through mcp-stdio.` };
    return { status: 'ok', desc: probed.desc, session: hit };
  }

  const workers = remotes.filter((s) => !s.isolated);
  if (!workers.length) return { status: 'no-hub' };

  if (cwd) {
    let best = null;
    for (const s of workers) {
      if (s.cwd && withinDir(cwd, s.cwd)) {
        if (!best || s.cwd.length > best.cwd.length) best = s;
      }
    }
    if (best) return { status: 'ok', desc: probed.desc, session: best };
  }

  if (workers.length === 1) {
    const only = workers[0];
    const cwdProj = registeredProjectForCwd(configFile, cwd);
    if (cwdProj && only.project && cwdProj.name.toLowerCase() !== only.project.toLowerCase()) {
      return {
        status: 'error',
        message: `Refusing cross-project routing: cwd belongs to "${cwdProj.name}", but the only open Tether session "${only.id}" is active on "${only.project}". Start tether in "${cwdProj.name}" or pass --session ${only.id}.`,
      };
    }
    return { status: 'ok', desc: probed.desc, session: only };
  }

  return {
    status: 'error',
    message: `Multiple Tether sessions are open (${workers.map((s) => s.id).join(', ')}) and none matches cwd. Pass --session <id> or start from the project folder.`,
  };
}

/**
 * Creates a stdio MCP JSON-RPC 2.0 bridge gated by `isEnabled()`.
 * Injectable `probeHub`, `forward`, and `createOfflineMcp` allow deterministic unit & integration tests.
 */
function createMcpStdioBridge({
  input = process.stdin,
  output = process.stdout,
  configFile = DEFAULT_CONFIG_FILE,
  stateDir = STATE_DIR,
  sessionRef = null,
  cwd = process.cwd(),
  isEnabled = () => readT3CodeEnabled(configFile),
  probeHub = hubLib.probeHub,
  forward = hubLib.forwardSessionMcp,
  createOfflineMcp = null,
} = {}) {
  const hubFile = path.join(stateDir, 'hub.json');
  const inflight = new Set();
  let closed = false;
  let offlineMcp = null;
  let offlineRegistry = null;

  const send = (obj) => {
    if (closed || obj === null || obj === undefined) return;
    output.write(`${JSON.stringify(obj)}\n`);
  };

  function getOfflineMcp() {
    if (offlineMcp) return offlineMcp;
    if (typeof createOfflineMcp === 'function') {
      offlineMcp = createOfflineMcp();
      return offlineMcp;
    }
    const settings = loadSettings(['--config', configFile, '--read-only']);
    settings.cwd = cwd;
    settings.readOnly = true; // Fail closed: offline stdio mode never writes or runs non-read-only commands.
    offlineRegistry = createRegistry(settings);
    const tools = createWorkspace({
      settings,
      approve: async () => false,
      approveCommand: async () => 'deny',
      log: () => {},
      registry: offlineRegistry,
      supervisor: null,
    });
    offlineMcp = createMcp({
      tools,
      serverInfo: { name: 'tether-local-ro', title: 'Tether (Read-Only Offline)', version: VERSION },
      supervisor: null,
    });
    return offlineMcp;
  }

  async function handleRawLine(line) {
    let parsed;
    try { parsed = JSON.parse(line); } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const isReq = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.method === 'string' && 'id' in parsed && parsed.id !== null;
    if (!isEnabled()) {
      if (isReq) send({ jsonrpc: '2.0', id: parsed.id, error: { code: DISABLED_ERR_CODE, message: DISABLED_ERR_MSG } });
      close();
      return;
    }

    const resolved = await resolveLiveSession({ hubFile, configFile, sessionRef, cwd, probeHub }).catch((e) => ({
      status: 'error',
      message: e && e.message ? e.message : 'Failed to probe Tether hub',
    }));

    if (resolved.status === 'error') {
      if (isReq) send({ jsonrpc: '2.0', id: parsed.id, error: { code: SESSION_ERR_CODE, message: resolved.message } });
      return;
    }

    if (resolved.status === 'ok') {
      const ac = new AbortController();
      inflight.add(ac);
      try {
        const res = await forward(resolved.desc, resolved.session.id, line, { signal: ac.signal });
        if (closed) return;
        if (res.status === 202) return;
        if (res.status === 404 && res.json && /disabled/i.test(String(res.json.error || ''))) {
          if (isReq) send({ jsonrpc: '2.0', id: parsed.id, error: { code: DISABLED_ERR_CODE, message: DISABLED_ERR_MSG } });
          close();
          return;
        }
        if (res.status >= 400 && (!res.json || !('jsonrpc' in res.json))) {
          const msg = (res.json && res.json.error) || res.text || `Hub returned HTTP ${res.status}`;
          if (isReq) send({ jsonrpc: '2.0', id: parsed.id, error: { code: SESSION_ERR_CODE, message: msg } });
          return;
        }
        if (res.json !== null) send(res.json);
        else if (isReq) send({ jsonrpc: '2.0', id: parsed.id, error: { code: -32603, message: 'Invalid response from Tether hub' } });
      } catch (e) {
        if (!closed && isReq) {
          send({ jsonrpc: '2.0', id: parsed.id, error: { code: SESSION_ERR_CODE, message: `Tether hub request failed: ${e && e.message ? e.message : String(e)}` } });
        }
      } finally {
        inflight.delete(ac);
      }
      return;
    }

    // No live Tether Hub and no explicit --session: fail closed to safe local READ-ONLY MCP over registered projects only.
    try {
      const mcp = getOfflineMcp();
      const out = await mcp.handle(line, {});
      if (out && out.body !== null) send(out.body);
    } catch (e) {
      if (isReq) send({ jsonrpc: '2.0', id: parsed.id, error: { code: -32603, message: e && e.message ? e.message : 'Internal error' } });
    }
  }

  let buf = '';
  const onData = (chunk) => {
    buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      Promise.resolve(handleRawLine(line)).catch(() => {});
    }
  };
  const onEnd = () => { close(); };

  function start() {
    input.on('data', onData);
    input.on('end', onEnd);
    input.resume();
  }

  function close() {
    if (closed) return;
    closed = true;
    input.off('data', onData);
    input.off('end', onEnd);
    for (const ac of [...inflight]) { try { ac.abort(); } catch {} }
    inflight.clear();
    if (offlineRegistry) { try { offlineRegistry.stop(); } catch {} offlineRegistry = null; }
    offlineMcp = null;
  }

  return { start, close, handleRawLine, get inflightCount() { return inflight.size; } };
}

module.exports = {
  createMcpStdioBridge,
  resolveLiveSession,
  DISABLED_ERR_CODE,
  SESSION_ERR_CODE,
  DISABLED_ERR_MSG,
};
