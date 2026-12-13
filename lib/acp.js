'use strict';
// Agent Client Protocol (ACP v1) stdio server for T3 Code and any ACP-compatible client.
//
// Strict Google Terms compliance:
// - Tether does NOT relay IDE chat prompts into Gemini web (`gemini.google.com`) or automate Gemini web turns,
//   because sustained message relaying through a consumer web chat cannot be established as compliant.
// - Out of the box, `tether acp` provides a 100% local Tether session control plane over authenticated loopback
//   (127.0.0.1, never tunneled): `/status`, `/reports [id]`, `/pause`, `/resume`, and `/session [id]`.
// - For direct IDE conversation & multi-agent orchestration inside T3 Code, use T3 Code's officially supported
//   native providers (e.g. Antigravity, OpenCode, Codex, Claude Code) paired with Tether's local MCP Gateway
//   (`tether mcp-stdio`). For Gemini web (Neon) delegating to T3 Code agents, connect T3 Code's official OAuth
//   MCP server in Gemini Connected Apps alongside Tether.
// - Future officially supported transports can plug into `createAcpServer({ backend })` via
//   `{ name, models?, modes?, discover, resolve, request, runTurn? }`.
const crypto = require('crypto');
const path = require('path');
const { STATE_DIR } = require('./config');
const hubLib = require('./hub');
const supervisorLib = require('./supervisor');
const { stripControl } = require('./termsafe');

const VERSION = require('../package.json').version;
const ACP_PROTOCOL_VERSION = 1;
const DISABLED_ERR_CODE = -32001;
const DISABLED_ERR_MSG = 'T3 Code compatibility is disabled in Tether settings. Enable it via Command Palette -> Settings or `tether t3code enable`.';

const AVAILABLE_MODELS = [
  {
    modelId: 'tether-local',
    name: 'Tether Session Control (Local)',
    description: 'Local Tether session inspection, reports, and pause/resume over 127.0.0.1 (no LLM relay).',
  },
];

const AVAILABLE_MODES = [
  {
    id: 'control',
    name: 'Local Control',
    description: 'Inspect local Tether sessions, read reports, and toggle supervisor pause/resume.',
  },
];

const AVAILABLE_COMMANDS = [
  { name: 'status', description: 'Show the linked Tether session, active project, pause state, and pending questions.' },
  { name: 'reports', description: 'List recent reports filed on the linked Tether session, or print one by id.', input: { hint: '[r1]' } },
  { name: 'pause', description: 'Pause tool execution on the linked Tether session.', input: { hint: '[reason]' } },
  { name: 'resume', description: 'Clear supervisor pause on the linked Tether session.' },
  { name: 'session', description: 'Show or switch the linked Tether session id.', input: { hint: '[session-id]' } },
];

const NO_LLM_BACKEND_MSG = [
  'Tether ACP runs in local session-control mode and does not relay T3 Code chat prompts into Gemini web (strict Google Terms compliance).',
  '',
  'Officially supported workflows (no Gemini CLI required):',
  '1. Direct IDE chat & orchestration inside T3 Code: use T3 Code\'s native providers (Antigravity, OpenCode, Codex, Claude Code) with Tether registered in T3 Code MCP Gateway (`tether mcp-stdio`).',
  '2. Neon (Gemini web) orchestrating T3 Code agents: connect T3 Code\'s OAuth MCP server (`Use T3 Code in another app (MCP)`) in Gemini Connected Apps alongside Tether.',
  '',
  'Available local Tether commands here: `/status`, `/reports [id]`, `/pause [reason]`, `/resume`, `/session [id]`.',
].join('\n');

/** Extracts plain text + embedded resource context from an ACP `prompt` ContentBlock array. */
function extractPromptText(promptBlocks) {
  if (typeof promptBlocks === 'string') return promptBlocks.trim();
  if (!Array.isArray(promptBlocks)) return '';
  const parts = [];
  for (const b of promptBlocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') {
      parts.push(b.text);
    } else if (b.type === 'resource' && b.resource && typeof b.resource.text === 'string') {
      const uri = b.resource.uri ? ` (${b.resource.uri})` : '';
      parts.push(`[resource${uri}]\n${b.resource.text}`);
    } else if (b.type === 'resource_link' && b.uri) {
      parts.push(`[link: ${b.name || b.uri} (${b.uri})]`);
    }
  }
  return parts.join('\n\n').trim();
}

/** Maps a Tether MCP tool name to an ACP ToolKind. */
function toolKindOf(name) {
  const n = String(name || '').toLowerCase();
  if (/^(read_|list_|git_status|git_diff|git_log|git_branches|supervisor_inbox|load_skill)/.test(n)) return 'read';
  if (/^search/.test(n)) return 'search';
  if (/^(edit_|write_|delete_)/.test(n)) return 'edit';
  if (/^(run_|git_commit|git_push|git_merge|git_create|git_switch)/.test(n)) return 'execute';
  return 'other';
}

/** Lists live Tether sessions (hub sessions + standalone supervisor.json fallback). */
async function discoverSessions(stateDir = STATE_DIR) {
  const out = [];
  const seen = new Set();
  try {
    const probed = await hubLib.probeHub(path.join(stateDir, 'hub.json'));
    const list = (probed && probed.health && Array.isArray(probed.health.sessions)) ? probed.health.sessions : [];
    for (const s of list) {
      const desc = s.supervisorFile ? supervisorLib.readDescriptor(s.supervisorFile) : null;
      if (!desc) continue;
      seen.add(s.id);
      out.push({
        sessionId: s.id,
        project: s.project || null,
        folder: s.folder || null,
        cwd: s.cwd || '',
        descriptor: desc,
      });
    }
  } catch {}
  const def = supervisorLib.readDescriptor(path.join(stateDir, 'supervisor.json'));
  if (def && (!def.pid || hubLib.isPidAlive(def.pid))) {
    const id = def.sessionId || 'main';
    if (!seen.has(id)) {
      out.push({
        sessionId: id,
        project: def.active || null,
        folder: null,
        cwd: '',
        descriptor: def,
      });
    }
  }
  return out;
}

/** Resolves the best matching running Tether supervisor descriptor by explicit session ref or cwd. */
async function resolveTarget({ stateDir = STATE_DIR, sessionRef = null, cwd = null } = {}) {
  const list = await discoverSessions(stateDir);
  if (sessionRef) {
    const low = String(sessionRef).toLowerCase();
    const hit = list.find((s) => s.sessionId === sessionRef)
      || list.find((s) => s.sessionId.toLowerCase() === low || (s.project && s.project.toLowerCase() === low));
    if (hit) return hit;
    const direct = supervisorLib.readDescriptor(path.join(stateDir, `supervisor-${hubLib.sanitizeSessionId(sessionRef)}.json`));
    if (direct) return { sessionId: sessionRef, project: direct.active || null, cwd: '', descriptor: direct };
    return null;
  }
  if (cwd && list.length > 0) {
    const norm = path.resolve(cwd).toLowerCase();
    const exact = list.find((s) => s.cwd && path.resolve(s.cwd).toLowerCase() === norm);
    if (exact) return exact;
    const nested = list.find((s) => s.cwd && norm.startsWith(path.resolve(s.cwd).toLowerCase() + path.sep));
    if (nested) return nested;
  }
  if (list.length >= 1) return list[0];
  return null;
}

/**
 * Default local-only Tether backend: inspects sessions, reads reports, and toggles local pause/resume
 * over authenticated 127.0.0.1 loopback. Never sends chat prompts to Gemini web.
 */
function createLocalTetherBackend({
  stateDir = STATE_DIR,
  resolve = resolveTarget,
  discover = discoverSessions,
  request = supervisorLib.requestSupervisor,
} = {}) {
  return {
    name: 'tether-local',
    models: AVAILABLE_MODELS,
    modes: AVAILABLE_MODES,
    discover: () => discover(stateDir),
    resolve: ({ sessionRef, cwd }) => resolve({ stateDir, sessionRef, cwd }),
    request: (descriptor, opts) => request(descriptor, opts),
    runTurn: null,
  };
}

/**
 * Creates an ACP v1 JSON-RPC 2.0 server over NDJSON streams (`input`/`output`).
 * Pass a compliant `backend` adapter with `runTurn` to attach an official model transport (e.g. Gemini API / CLI).
 */
function createAcpServer({
  input = process.stdin,
  output = process.stdout,
  stateDir = STATE_DIR,
  defaultSession = null,
  isEnabled = () => true,
  backend = null,
  resolve = resolveTarget,
  discover = discoverSessions,
  request = supervisorLib.requestSupervisor,
} = {}) {
  const transport = backend || createLocalTetherBackend({ stateDir, resolve, discover, request });
  const models = Array.isArray(transport.models) && transport.models.length ? transport.models : AVAILABLE_MODELS;
  const modes = Array.isArray(transport.modes) && transport.modes.length ? transport.modes : AVAILABLE_MODES;
  const sessions = new Map();
  let closed = false;

  const send = (msg) => {
    if (closed) return;
    output.write(`${JSON.stringify(msg)}\n`);
  };
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
  const failRpc = (id, code, message, data) => {
    const err = { code, message };
    if (data !== undefined) err.data = data;
    send({ jsonrpc: '2.0', id, error: err });
  };
  const notifyUpdate = (sessionId, update) => send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update },
  });
  const sendText = (sessionId, text) => notifyUpdate(sessionId, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: String(text) },
  });
  const sendThought = (sessionId, text) => notifyUpdate(sessionId, {
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: String(text) },
  });
  const sendToolCall = (sessionId, { id, name, target = '', status = 'completed', kind = null } = {}) => {
    const toolCallId = String(id || `tether_${crypto.randomBytes(4).toString('hex')}`);
    const title = target ? `${stripControl(name)} ${stripControl(target)}` : stripControl(name || 'tool');
    notifyUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId,
      title,
      kind: kind || toolKindOf(name),
      status,
    });
    return toolCallId;
  };

  function formatStatusText(s, targetId) {
    const lines = [
      `Tether session: ${targetId || s.sessionId || 'main'} (active project: ${s.active || 'none'})`,
      `Pause: ${s.pause && s.pause.paused ? s.pause.state : 'running'}`,
      `Unread queue: ${s.unread || 0}  |  Open questions: ${(s.openQuestions || []).length}`,
    ];
    for (const q of s.openQuestions || []) {
      lines.push(`  - ${stripControl(q.id)}: ${stripControl(q.question)}`);
    }
    return lines.join('\n');
  }

  async function handleSlashCommand(sess, text) {
    const m = /^\/([a-z]+)(?:\s+([\s\S]*))?$/i.exec(text);
    if (!m) return false;
    const cmd = m[1].toLowerCase();
    const arg = (m[2] || '').trim();

    if (cmd === 'session') {
      if (!arg) {
        const list = await transport.discover();
        const current = sess.targetRef || defaultSession || '(auto by cwd)';
        const avail = list.length ? list.map((x) => `${x.sessionId}${x.project ? ` (${x.project})` : ''}`).join(', ') : 'none';
        sendText(sess.id, `Linked Tether session: ${current}\nOpen sessions: ${avail}`);
        return true;
      }
      sess.targetRef = arg;
      sendText(sess.id, `Linked Tether session set to "${arg}".`);
      return true;
    }

    if (!['status', 'pause', 'resume', 'reports'].includes(cmd)) return false;

    const target = await transport.resolve({ sessionRef: sess.targetRef || defaultSession, cwd: sess.cwd });
    if (!target) {
      sendText(sess.id, 'No running Tether session found. Start `tether` in your project folder first.');
      return true;
    }

    try {
      if (cmd === 'status') {
        const r = await transport.request(target.descriptor, { method: 'GET', path: '/status' });
        sendText(sess.id, r.status === 200 && r.json ? formatStatusText(r.json, target.sessionId) : `Supervisor status failed (${r.status}).`);
        return true;
      }
      if (cmd === 'pause') {
        const r = await transport.request(target.descriptor, { method: 'POST', path: '/pause', body: { reason: arg } });
        sendText(sess.id, r.status === 200 && r.json ? `Paused (${r.json.pause.state})${arg ? `: ${arg}` : ''}.` : `Pause failed (${r.status}).`);
        return true;
      }
      if (cmd === 'resume') {
        const r = await transport.request(target.descriptor, { method: 'POST', path: '/resume', body: {} });
        if (r.status === 200 && r.json) {
          sendText(sess.id, r.json.pause.paused ? 'Supervisor pause cleared, still paused by owner.' : 'Resumed.');
        } else {
          sendText(sess.id, `Resume failed (${r.status}).`);
        }
        return true;
      }
      if (cmd === 'reports') {
        if (arg && /^r\d+$/i.test(arg)) {
          const r = await transport.request(target.descriptor, { method: 'GET', path: `/reports/${arg.toLowerCase()}` });
          if (r.status === 200 && r.json) sendText(sess.id, `${r.json.id} (reply_to=${r.json.replyTo || '-'})\n\n${r.json.text}`);
          else sendText(sess.id, `Report ${arg} not found.`);
          return true;
        }
        const r = await transport.request(target.descriptor, { method: 'GET', path: '/reports' });
        if (r.status === 200 && r.json && Array.isArray(r.json.reports)) {
          if (!r.json.reports.length) { sendText(sess.id, 'No reports filed yet.'); return true; }
          const lines = r.json.reports.slice(-15).map((x) => `${x.id}  reply_to=${x.replyTo || '-'}  ${x.size} chars  ${stripControl(x.first)}`);
          sendText(sess.id, lines.join('\n'));
        } else {
          sendText(sess.id, `Could not read reports (${r.status}).`);
        }
        return true;
      }
    } catch (e) {
      sendText(sess.id, `Cannot reach Tether supervisor on 127.0.0.1:${target.descriptor.port} (${e.code || e.message}). Restart tether and retry.`);
      return true;
    }
    return false;
  }

  async function runPromptTurn(sess, promptText) {
    if (sess.activeTurn) sess.activeTurn.abort();

    const handled = await handleSlashCommand(sess, promptText);
    if (handled) return { stopReason: 'end_turn' };

    if (typeof transport.runTurn !== 'function') {
      sendText(sess.id, NO_LLM_BACKEND_MSG);
      return { stopReason: 'end_turn' };
    }

    const ac = new AbortController();
    sess.activeTurn = ac;
    try {
      const res = await transport.runTurn({
        session: sess,
        text: promptText,
        signal: ac.signal,
        sendText: (t) => { if (!ac.signal.aborted) sendText(sess.id, t); },
        sendThought: (t) => { if (!ac.signal.aborted) sendThought(sess.id, t); },
        sendToolCall: (info) => (ac.signal.aborted ? null : sendToolCall(sess.id, info)),
      });
      if (ac.signal.aborted) return { stopReason: 'cancelled' };
      return { stopReason: (res && res.stopReason) || 'end_turn' };
    } catch (e) {
      if (ac.signal.aborted) return { stopReason: 'cancelled' };
      sendText(sess.id, `Backend error: ${e && e.message ? e.message : String(e)}`);
      return { stopReason: 'end_turn' };
    } finally {
      if (sess.activeTurn === ac) sess.activeTurn = null;
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
    const isReq = typeof msg.method === 'string' && 'id' in msg && msg.id !== null;
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

    if (!isReq) {
      if (msg.method === 'session/cancel' && params.sessionId) {
        const sess = sessions.get(params.sessionId);
        if (sess && sess.activeTurn) {
          sess.activeTurn.abort();
          sendThought(sess.id, 'Turn cancelled.');
        }
      }
      return;
    }

    if (!isEnabled()) {
      failRpc(msg.id, DISABLED_ERR_CODE, DISABLED_ERR_MSG);
      close();
      return;
    }

    try {
      switch (msg.method) {
        case 'initialize': {
          return reply(msg.id, {
            protocolVersion: ACP_PROTOCOL_VERSION,
            agentCapabilities: {
              loadSession: false,
              promptCapabilities: { image: false, audio: false, embeddedContext: true },
              sessionCapabilities: { list: {} },
            },
            agentInfo: {
              name: 'tether-acp',
              title: 'Tether (Local Control)',
              version: VERSION,
            },
            authMethods: [],
          });
        }
        case 'authenticate':
          return reply(msg.id, {});
        case 'session/list': {
          const live = await transport.discover();
          return reply(msg.id, {
            sessions: live.map((s) => ({
              sessionId: s.sessionId,
              cwd: s.cwd || process.cwd(),
              title: s.project ? `Tether · ${s.project}` : `Tether · ${s.sessionId}`,
            })),
          });
        }
        case 'session/new': {
          const id = `tether_${crypto.randomBytes(6).toString('hex')}`;
          const sess = {
            id,
            cwd: typeof params.cwd === 'string' ? params.cwd : process.cwd(),
            modelId: models[0].modelId,
            modeId: modes[0].id,
            targetRef: defaultSession || null,
            activeTurn: null,
          };
          sessions.set(id, sess);
          reply(msg.id, {
            sessionId: id,
            models: { availableModels: models, currentModelId: sess.modelId },
            modes: { availableModes: modes, currentModeId: sess.modeId },
          });
          notifyUpdate(id, {
            sessionUpdate: 'available_commands_update',
            availableCommands: AVAILABLE_COMMANDS,
          });
          return;
        }
        case 'session/set_mode': {
          const sess = sessions.get(params.sessionId);
          if (!sess) return failRpc(msg.id, -32602, `Unknown sessionId: ${params.sessionId}`);
          if (modes.some((m) => m.id === params.modeId)) sess.modeId = params.modeId;
          notifyUpdate(sess.id, { sessionUpdate: 'current_mode_update', currentModeId: sess.modeId });
          return reply(msg.id, {});
        }
        case 'session/set_model':
        case 'session/unstable_set_model': {
          const sess = sessions.get(params.sessionId);
          if (!sess) return failRpc(msg.id, -32602, `Unknown sessionId: ${params.sessionId}`);
          if (models.some((m) => m.modelId === params.modelId)) sess.modelId = params.modelId;
          return reply(msg.id, {});
        }
        case 'session/set_config_option': {
          const sess = sessions.get(params.sessionId);
          if (!sess) return failRpc(msg.id, -32602, `Unknown sessionId: ${params.sessionId}`);
          return reply(msg.id, { configOptions: [] });
        }
        case 'session/prompt': {
          const sess = sessions.get(params.sessionId);
          if (!sess) return failRpc(msg.id, -32602, `Unknown sessionId: ${params.sessionId}`);
          const text = extractPromptText(params.prompt);
          if (!text) return reply(msg.id, { stopReason: 'end_turn' });
          const result = await runPromptTurn(sess, text);
          return reply(msg.id, result);
        }
        case 'ping':
          return reply(msg.id, {});
        default:
          return failRpc(msg.id, -32601, `Method not found: ${msg.method}`);
      }
    } catch (e) {
      return failRpc(msg.id, -32603, e && e.message ? e.message : 'Internal error');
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
      let parsed;
      try { parsed = JSON.parse(line); } catch {
        failRpc(null, -32700, 'Parse error');
        continue;
      }
      Promise.resolve(handleMessage(parsed)).catch((e) => {
        if (parsed && 'id' in parsed && parsed.id !== null) failRpc(parsed.id, -32603, e.message || 'Internal error');
      });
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
    for (const sess of sessions.values()) {
      if (sess.activeTurn) sess.activeTurn.abort();
    }
    sessions.clear();
  }

  return { start, close, handleMessage };
}

module.exports = {
  createAcpServer,
  createLocalTetherBackend,
  extractPromptText,
  toolKindOf,
  discoverSessions,
  resolveTarget,
  ACP_PROTOCOL_VERSION,
  AVAILABLE_MODELS,
  AVAILABLE_MODES,
  AVAILABLE_COMMANDS,
  NO_LLM_BACKEND_MSG,
  DISABLED_ERR_CODE,
  DISABLED_ERR_MSG,
};
