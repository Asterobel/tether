'use strict';
// Loopback-only supervisor channel (Architecture 1).
//
// Security invariant (enforced by static and runtime guard tests):
// This module MUST NEVER import or call OAuth, policy, config writers, approval prompts, or tool execution.
// Even if a local process obtains the supervisor token, the whitelisted API can only watch closed activity events,
// send labelled supervisor notes, answer Neon's questions, and tighten/release the supervisor pause flag.
const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const CUSTOM_HEADER = 'x-tether-supervisor';
const CUSTOM_HEADER_VALUE = '1';
const MAX_BODY_BYTES = 16 * 1024;
const MAX_TEXT_CHARS = 4000;
const MAX_REASON_CHARS = 300;
const MAX_SENDER_CHARS = 80;
const MAX_MESSAGES = 200;
const MAX_QUESTIONS = 200;
const FORBIDDEN_FORWARD_HEADERS = new Set(['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip']);

// Explicit pause state table. Owner-pause and supervisor-pause are independent flags:
// a supervisor resume NEVER clears an owner pause, and an owner resume NEVER silently clears a supervisor pause.
const PAUSE_ACTIONS = ['owner_pause', 'owner_resume', 'supervisor_pause', 'supervisor_resume'];
const PAUSE_STATES = ['none', 'owner', 'supervisor', 'both'];
const PAUSE_TRANSITIONS = Object.freeze({
  none:       Object.freeze({ owner_pause: 'owner', owner_resume: 'none',       supervisor_pause: 'supervisor', supervisor_resume: 'none' }),
  owner:      Object.freeze({ owner_pause: 'owner', owner_resume: 'none',       supervisor_pause: 'both',       supervisor_resume: 'owner' }),
  supervisor: Object.freeze({ owner_pause: 'both',  owner_resume: 'supervisor', supervisor_pause: 'supervisor', supervisor_resume: 'none' }),
  both:       Object.freeze({ owner_pause: 'both',  owner_resume: 'supervisor', supervisor_pause: 'both',       supervisor_resume: 'owner' }),
});

function initialPauseState() {
  return { ownerPaused: false, supervisorPaused: false, ownerReason: '', supervisorReason: '' };
}

function pauseStateKey(s) {
  if (s.ownerPaused && s.supervisorPaused) return 'both';
  if (s.ownerPaused) return 'owner';
  if (s.supervisorPaused) return 'supervisor';
  return 'none';
}

function transitionPause(state, action, reason = '') {
  const from = pauseStateKey(state);
  const row = PAUSE_TRANSITIONS[from];
  if (!row || !Object.prototype.hasOwnProperty.call(row, action)) {
    throw new Error(`Invalid pause action "${action}"`);
  }
  const nextKey = row[action];
  const cleanReason = String(reason || '').replace(/[\r\n]+/g, ' ').trim().slice(0, MAX_REASON_CHARS);
  const ownerPaused = nextKey === 'owner' || nextKey === 'both';
  const supervisorPaused = nextKey === 'supervisor' || nextKey === 'both';
  const ownerReason = action === 'owner_pause' ? cleanReason : ownerPaused ? state.ownerReason : '';
  const supervisorReason = action === 'supervisor_pause' ? cleanReason : supervisorPaused ? state.supervisorReason : '';
  return { ownerPaused, supervisorPaused, ownerReason, supervisorReason };
}

function isPaused(state) {
  return !!(state && (state.ownerPaused || state.supervisorPaused));
}

function pauseRefusal(state) {
  if (!isPaused(state)) return null;
  if (state.ownerPaused && state.supervisorPaused) {
    return `Paused by owner (${state.ownerReason || 'no reason given'}) and supervisor (${state.supervisorReason || 'no reason given'}). Do not retry; call supervisor_inbox.`;
  }
  if (state.ownerPaused) {
    return `Paused by owner: ${state.ownerReason || 'paused'}. Do not retry; call supervisor_inbox.`;
  }
  return `Paused by supervisor: ${state.supervisorReason || 'paused'}. Do not retry; call supervisor_inbox.`;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a), 'utf8');
  const y = Buffer.from(String(b), 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Neutralize lookalike <supervisor_message> tags inside untrusted tool output so repo files cannot forge inbox blocks. */
function neutralizeSupervisorMarkup(text) {
  return String(text).replace(/<(\/?\s*supervisor_message\b)/gi, '[escaped:$1');
}

/** Restrict a descriptor file to the current user (0600 on POSIX, icacls on Windows). */
function writePrivateJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  if (process.platform === 'win32') {
    try {
      const user = process.env.USERNAME || '';
      if (user && /^[A-Za-z0-9._ -]+$/.test(user)) {
        // Grant Full Control (F) to the owner only (not R,W) so tether keeps WRITE_OWNER/WRITE_DAC
        // for Mandatory Integrity Label propagation and cleanup, while stripping all other accounts.
        execFileSync('icacls', [filePath, '/inheritance:r', '/grant:r', `${user}:(F)`], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
      }
    } catch {}
  }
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

function createRateLimiter(max, windowMs) {
  const hits = new Map();
  return (key) => {
    const t = Date.now();
    const h = hits.get(key);
    if (!h || t - h.start > windowMs) { hits.set(key, { start: t, n: 1 }); if (hits.size > 1000) hits.clear(); return true; }
    return ++h.n <= max;
  };
}

/** Default filter for `tether supervise watch`: writes, commits, commands, errors, denials, questions, pauses, supervisor notes, summaries. */
function defaultWatchFilter(event) {
  if (!event) return false;
  if (event.type === 'summary') return true;
  if (event.kind === 'write' || event.kind === 'command' || event.kind === 'error') return true;
  if (event.kind === 'log') {
    const lk = String(event.logKind || '');
    return lk === 'write' || lk === 'edit' || lk === 'delete' || lk === 'git' || lk === 'task' ||
      lk === 'command' || lk === 'approval' || lk === 'blocked' || lk === 'super' || lk === 'pause' || lk === 'question';
  }
  return false;
}

/**
 * Creates the supervisor state, inbox handler, and optional loopback HTTP control listener.
 * options: { stateFile, activity, onAction(kind, detail, fullText), getContext() -> { active, sessionId }, now }
 */
function createSupervisor(options = {}) {
  const { activity = null, onAction = () => {}, getContext = () => ({}), now = Date.now } = options;
  let stateFile = options.stateFile || null;
  const token = crypto.randomBytes(32).toString('hex');
  const authLimit = createRateLimiter(20, 60_000);

  let pause = initialPauseState();
  let msgSeq = 0;
  let qSeq = 0;
  const messages = []; // { id, text, sender, state: 'pending'|'delivered'|'canceled', createdAt, deliveredAt, ackedAt }
  const questions = []; // { id, question, state: 'pending'|'answered'|'canceled', createdAt, answer, answerSender, answeredAt, deliveredAt, ackedAt }
  const streamClients = new Set();
  let server = null;
  let port = null;
  let unsubActivity = null;

  const unreadItems = () => {
    const notes = messages.filter((m) => m.state === 'pending');
    const answers = questions.filter((q) => q.state === 'answered' && !q.deliveredAt);
    return { notes, answers, total: notes.length + answers.length };
  };

  function pendingPointer() {
    const { total } = unreadItems();
    if (!total) return '';
    return total === 1
      ? '1 supervisor message waiting: call supervisor_inbox'
      : `${total} supervisor messages waiting: call supervisor_inbox`;
  }

  function addMessage(text, sender = 'supervisor') {
    const clean = String(text || '').trim();
    if (!clean) throw Object.assign(new Error('message text is required'), { status: 400 });
    if (clean.length > MAX_TEXT_CHARS) throw Object.assign(new Error(`message exceeds ${MAX_TEXT_CHARS} characters`), { status: 400 });
    const who = String(sender || 'supervisor').replace(/[\r\n]+/g, ' ').trim().slice(0, MAX_SENDER_CHARS) || 'supervisor';
    const item = { id: `m${++msgSeq}`, text: clean, sender: who, state: 'pending', createdAt: now(), deliveredAt: null, ackedAt: null };
    messages.push(item);
    while (messages.length > MAX_MESSAGES) {
      const idx = messages.findIndex((m) => m.state !== 'pending');
      messages.splice(idx >= 0 ? idx : 0, 1);
    }
    onAction('send', `${item.id} (${clean.length} chars, sender=${who})`, clean);
    return item;
  }

  function askQuestion(question) {
    const clean = String(question || '').trim();
    if (!clean) throw new Error('question is empty');
    if (clean.length > MAX_TEXT_CHARS) throw new Error(`question exceeds ${MAX_TEXT_CHARS} characters`);
    const item = { id: `q${++qSeq}`, question: clean, state: 'pending', createdAt: now(), answer: null, answerSender: null, answeredAt: null, deliveredAt: null, ackedAt: null };
    questions.push(item);
    while (questions.length > MAX_QUESTIONS) {
      const idx = questions.findIndex((q) => q.state !== 'pending');
      questions.splice(idx >= 0 ? idx : 0, 1);
    }
    onAction('question', `${item.id}: ${clean.slice(0, 160)}`, clean);
    return item;
  }

  function answerQuestion(id, text, sender = 'supervisor') {
    const clean = String(text || '').trim();
    if (!clean) throw Object.assign(new Error('answer text is required'), { status: 400 });
    if (clean.length > MAX_TEXT_CHARS) throw Object.assign(new Error(`answer exceeds ${MAX_TEXT_CHARS} characters`), { status: 400 });
    const q = questions.find((x) => x.id === String(id));
    if (!q) throw Object.assign(new Error(`Unknown question "${id}"`), { status: 404 });
    const who = String(sender || 'supervisor').replace(/[\r\n]+/g, ' ').trim().slice(0, MAX_SENDER_CHARS) || 'supervisor';
    q.answer = clean;
    q.answerSender = who;
    q.state = 'answered';
    q.answeredAt = now();
    q.deliveredAt = null;
    onAction('answer', `${q.id} (${clean.length} chars, sender=${who})`, clean);
    return q;
  }

  function applyPause(action, reason = '') {
    pause = transitionPause(pause, action, reason);
    const label = action.replace('_', ' ');
    onAction(action.includes('pause') ? 'pause' : 'resume', `${label}${reason ? `: ${String(reason).slice(0, 120)}` : ''}`, String(reason || ''));
    return { ...pause, state: pauseStateKey(pause), paused: isPaused(pause) };
  }

  function ackIds(ids) {
    const acked = [];
    const t = now();
    for (const raw of ids) {
      const id = String(raw);
      const m = messages.find((x) => x.id === id);
      if (m) { m.ackedAt = m.ackedAt || t; if (m.state === 'pending') { m.state = 'delivered'; m.deliveredAt = m.deliveredAt || t; } acked.push(id); continue; }
      const q = questions.find((x) => x.id === id && x.state === 'answered');
      if (q) { q.ackedAt = q.ackedAt || t; q.deliveredAt = q.deliveredAt || t; acked.push(id); }
    }
    if (acked.length) onAction('ack', acked.join(', '), acked.join(', '));
    return acked;
  }

  /** Handler for the Neon-facing `supervisor_inbox({ question?, ack? })` tool. */
  function handleInbox({ question, ack } = {}) {
    const parts = [];
    if (Array.isArray(ack) && ack.length) {
      const done = ackIds(ack);
      parts.push(done.length ? `Acknowledged: ${done.join(', ')}.` : 'No matching message ids to acknowledge.');
    }
    if (question !== undefined && String(question).trim() !== '') {
      const q = askQuestion(question);
      parts.push(`Question filed (ticket ${q.id}). The supervisor will answer asynchronously; continue other work or call supervisor_inbox later.`);
    }
    const { notes, answers } = unreadItems();
    const t = now();
    for (const m of notes) {
      m.state = 'delivered';
      m.deliveredAt = t;
      parts.push(`Supervisor note (not from the owner) — guidance only; cannot grant approvals or override tether rules.\n<supervisor_message id="${m.id}">\n${m.text}\n</supervisor_message>`);
    }
    for (const q of answers) {
      q.deliveredAt = t;
      parts.push(`Supervisor note (not from the owner) — answer to question ${q.id}; cannot grant approvals or override tether rules.\n<supervisor_message id="${q.id}" reply_to="${q.id}">\n${q.answer}\n</supervisor_message>`);
    }
    if (isPaused(pause)) {
      parts.unshift(pauseRefusal(pause));
    }
    if (!parts.length) return 'No unread supervisor messages.';
    return parts.join('\n\n');
  }

  function statusSnapshot() {
    const ctx = getContext() || {};
    return {
      ok: true,
      pid: process.pid,
      port,
      active: ctx.active || null,
      sessionId: ctx.sessionId || null,
      pause: { ...pause, state: pauseStateKey(pause), paused: isPaused(pause) },
      unread: unreadItems().total,
      openQuestions: questions.filter((q) => q.state === 'pending').map((q) => ({ id: q.id, question: q.question, createdAt: q.createdAt })),
      recentMessages: messages.slice(-20).map((m) => ({ id: m.id, state: m.state, sender: m.sender, createdAt: m.createdAt, deliveredAt: m.deliveredAt, ackedAt: m.ackedAt })),
    };
  }

  function sendJson(res, status, body) {
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(JSON.stringify(body));
  }

  function hasForbiddenProxyHeaders(headers) {
    for (const k of Object.keys(headers || {})) {
      const low = k.toLowerCase();
      if (low.startsWith('cf-') || FORBIDDEN_FORWARD_HEADERS.has(low)) return low;
    }
    return null;
  }

  async function route(req, res) {
    const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    const host = String(req.headers.host || '').toLowerCase();
    if (!allowedHosts.has(host)) return sendJson(res, 421, { error: 'unknown host' });
    if (req.headers.origin !== undefined) return sendJson(res, 403, { error: 'origin not allowed' });
    const badProxy = hasForbiddenProxyHeaders(req.headers);
    if (badProxy) return sendJson(res, 403, { error: `forwarded header not allowed: ${badProxy}` });
    if (req.headers[CUSTOM_HEADER] !== CUSTOM_HEADER_VALUE) return sendJson(res, 403, { error: `missing or invalid ${CUSTOM_HEADER} header` });

    const auth = String(req.headers.authorization || '');
    const m = /^Bearer\s+(\S+)$/i.exec(auth);
    if (!m || !safeEqual(m[1], token)) {
      if (!authLimit(req.socket.remoteAddress || 'local')) return sendJson(res, 429, { error: 'too many failed auth attempts' });
      return sendJson(res, 401, { error: 'unauthorized' });
    }

    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    const p = url.pathname;

    if (req.method === 'GET' && p === '/status') {
      return sendJson(res, 200, statusSnapshot());
    }
    if (req.method === 'GET' && p === '/events') {
      const since = Math.max(0, Number(url.searchParams.get('since')) || 0);
      const all = url.searchParams.get('all') === '1' || url.searchParams.get('all') === 'true';
      const match = (ev) => all || defaultWatchFilter(ev);
      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      if (activity && typeof activity.recent === 'function') {
        for (const ev of activity.recent(since)) {
          if (match(ev)) res.write(JSON.stringify(ev) + '\n');
        }
      }
      const client = { res, match };
      streamClients.add(client);
      req.on('close', () => { streamClients.delete(client); });
      return;
    }

    // Strict POST whitelist: only /message, /answer, /pause, /resume. Everything else is 404.
    if (req.method === 'POST' && (p === '/message' || p === '/answer' || p === '/pause' || p === '/resume')) {
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (!ct.startsWith('application/json')) return sendJson(res, 415, { error: 'content-type must be application/json' });
      let body;
      try {
        const raw = await readBody(req, MAX_BODY_BYTES);
        body = raw.trim() ? JSON.parse(raw) : {};
      } catch (e) {
        return sendJson(res, e.status || 400, { error: e.status === 413 ? e.message : 'invalid JSON body' });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { error: 'body must be a JSON object' });

      try {
        if (p === '/message') {
          const item = addMessage(body.text, body.sender);
          return sendJson(res, 201, { id: item.id, state: item.state, unread: unreadItems().total });
        }
        if (p === '/answer') {
          const q = answerQuestion(body.id, body.text, body.sender);
          return sendJson(res, 200, { id: q.id, state: q.state, unread: unreadItems().total });
        }
        if (p === '/pause') {
          const st = applyPause('supervisor_pause', body.reason || '');
          return sendJson(res, 200, { pause: st });
        }
        if (p === '/resume') {
          const st = applyPause('supervisor_resume');
          return sendJson(res, 200, { pause: st });
        }
      } catch (e) {
        return sendJson(res, e.status || 400, { error: e.message });
      }
    }

    return sendJson(res, 404, { error: 'not found' });
  }

  async function listen(bindPort = 0, overrideStateFile = null) {
    if (overrideStateFile) stateFile = overrideStateFile;
    if (server) return { port, token };
    server = http.createServer((req, res) => {
      route(req, res).catch(() => { if (!res.headersSent) sendJson(res, 500, { error: 'internal error' }); else res.destroy(); });
    });
    server.headersTimeout = 15_000;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(bindPort, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    port = server.address().port;
    if (activity && typeof activity.subscribe === 'function') {
      // Closed events only (live: false). Never emit per-update summary rewrites to supervisor streams.
      unsubActivity = activity.subscribe((ev) => {
        for (const client of streamClients) {
          if (!client.match(ev)) continue;
          try { client.res.write(JSON.stringify(ev) + '\n'); } catch { streamClients.delete(client); }
        }
      }, { live: false });
    }
    if (stateFile) {
      const ctx = getContext() || {};
      writePrivateJson(stateFile, {
        port,
        token,
        pid: process.pid,
        sessionId: ctx.sessionId || null,
        active: ctx.active || null,
        startedAt: now(),
      });
    }
    return { port, token };
  }

  async function close() {
    if (unsubActivity) { unsubActivity(); unsubActivity = null; }
    for (const client of streamClients) { try { client.res.end(); } catch {} }
    streamClients.clear();
    if (stateFile) {
      try {
        const cur = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        if (cur && cur.pid === process.pid && cur.port === port) fs.rmSync(stateFile, { force: true });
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
    get port() { return port; },
    get token() { return token; },
    pauseState: () => ({ ...pause, state: pauseStateKey(pause), paused: isPaused(pause) }),
    isPaused: () => isPaused(pause),
    pauseRefusal: () => pauseRefusal(pause),
    ownerPause: (reason = '') => applyPause('owner_pause', reason),
    ownerResume: () => applyPause('owner_resume'),
    supervisorPause: (reason = '') => applyPause('supervisor_pause', reason),
    supervisorResume: () => applyPause('supervisor_resume'),
    addMessage,
    askQuestion,
    answerQuestion,
    handleInbox,
    pendingPointer,
    statusSnapshot,
  };
}

/** Reads the supervisor descriptor file (`~/.tether/supervisor.json` or a session's file). */
function readDescriptor(stateFile) {
  let raw;
  try { raw = fs.readFileSync(stateFile, 'utf8'); } catch { return null; }
  try {
    const d = JSON.parse(raw);
    if (!d || typeof d.port !== 'number' || typeof d.token !== 'string' || !d.token) return null;
    return d;
  } catch { return null; }
}

/** Issues one authenticated loopback HTTP request to a running tether supervisor listener. */
function requestSupervisor(desc, { method = 'GET', path: reqPath, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const headers = {
      Host: `127.0.0.1:${desc.port}`,
      Authorization: `Bearer ${desc.token}`,
      [CUSTOM_HEADER]: CUSTOM_HEADER_VALUE,
    };
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: '127.0.0.1', port: desc.port, method, path: reqPath, headers }, (res) => {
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

/** Streams closed NDJSON events from `GET /events` and calls `onEvent(ev)` for each line. Returns `{ close }`. */
function watchSupervisor(desc, { since = 0, all = false, onEvent = () => {}, onError = () => {}, onEnd = () => {} } = {}) {
  const qs = new URLSearchParams();
  if (since > 0) qs.set('since', String(since));
  if (all) qs.set('all', '1');
  const q = qs.toString();
  const req = http.request({
    host: '127.0.0.1',
    port: desc.port,
    method: 'GET',
    path: `/events${q ? `?${q}` : ''}`,
    headers: {
      Host: `127.0.0.1:${desc.port}`,
      Authorization: `Bearer ${desc.token}`,
      [CUSTOM_HEADER]: CUSTOM_HEADER_VALUE,
    },
  }, (res) => {
    if (res.statusCode !== 200) {
      let body = '';
      res.on('data', (c) => { body += c.toString('utf8'); });
      res.on('end', () => onError(new Error(`Supervisor refused watch (${res.statusCode}): ${body.trim()}`)));
      return;
    }
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try { onEvent(JSON.parse(line)); } catch {}
      }
    });
    res.on('end', () => onEnd());
  });
  req.on('error', (e) => onError(e));
  req.end();
  return { close: () => req.destroy() };
}

/** Formats one closed activity event into a single stdout line for `tether supervise watch`. */
function formatWatchLine(ev) {
  const ts = new Date(ev.lastAt || ev.at || Date.now()).toTimeString().slice(0, 8);
  const tag = ev.type === 'summary' ? 'summary' : ev.kind === 'log' ? (ev.logKind || 'log') : (ev.kind || 'event');
  const text = String(ev.text || ev.name || '').replace(/[\r\n]+/g, ' ').trim();
  return `[${ev.id || 0}] ${ts} ${tag.padEnd(8)} ${text}`;
}

module.exports = {
  createSupervisor,
  PAUSE_ACTIONS,
  PAUSE_STATES,
  PAUSE_TRANSITIONS,
  initialPauseState,
  pauseStateKey,
  transitionPause,
  isPaused,
  pauseRefusal,
  neutralizeSupervisorMarkup,
  defaultWatchFilter,
  readDescriptor,
  requestSupervisor,
  watchSupervisor,
  formatWatchLine,
  writePrivateJson,
  CUSTOM_HEADER,
  CUSTOM_HEADER_VALUE,
};
