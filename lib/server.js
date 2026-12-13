'use strict';
const fs = require('fs');
// HTTP front: OAuth endpoints, protected-resource metadata and the MCP endpoint. Listens on 127.0.0.1 only; the
// tunnel (or a test) is the only way in.
const http = require('http');
const os = require('os');
const { createWorkspace, createRegistry } = require('./workspace');
const { slug } = require('./config');
const { createOAuth } = require('./oauth');
const { createMcp, ALL_VERSIONS, META_VERSION, META_SERVER } = require('./mcp');
const { stripControl } = require('./termsafe');
const { isBackgroundSupervisorWait } = require('./session-state');

const VERSION = require('../package.json').version;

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

/** Simple fixed-window rate limiter per key. */
function limiter(max, windowMs) {
  const hits = new Map();
  return (key) => {
    const t = Date.now();
    const h = hits.get(key);
    if (!h || t - h.start > windowMs) { hits.set(key, { start: t, n: 1 }); if (hits.size > 10_000) hits.clear(); return true; }
    return ++h.n <= max;
  };
}

/**
 * options: { config (settings), registry?, approvalCode (string|fn), approve(text)->Promise<bool>, approveCommand?(text, { allowPrefix, exact, command, project, cwd })->Promise<'once'|'exact'|'prefix'|'deny'>,
 *            log(kind, what, detail), stateFile, getBase()->string, onApproved(clientName), fetchClientMetadata? }
 */
const TUNNEL_HOSTS = /\.(trycloudflare\.com|ts\.net|ngrok-free\.app|ngrok-free\.dev|ngrok\.app|ngrok\.io|ngrok\.dev)$/i;

/** Default display name: the registrable part of a custom domain (gemini.example.com → example), else the computer name. */
function defaultAppName(base) {
  try {
    const host = new URL(base).hostname;
    const labels = host.split('.');
    if (!TUNNEL_HOSTS.test(host) && labels.length >= 2 && !/^[\d.]+$/.test(host) && !host.includes(':') && host !== 'localhost') {
      // example.co.uk style: take the label before a short second-level suffix
      const i = labels.length >= 3 && labels[labels.length - 2].length <= 3 && labels[labels.length - 1].length === 2 ? labels.length - 3 : labels.length - 2;
      return labels[i];
    }
  } catch {}
  return os.hostname();
}

function createServer(options) {
  const { config, log = () => {}, approve = async () => false, approveCommand, supervisor = null, hub = null, onUsage = null, usage = null } = options;
  const registry = options.registry || createRegistry(config);
  const tools = createWorkspace({
    settings: config, approve, approveCommand, log, registry, supervisor, usage,
    extraActiveProjects: hub ? () => hub.activeProjects() : null,
    getSessions: hub ? () => hub.listSessions() : null,
    requireSession: !!hub,
  });
  const oauth = createOAuth({ stateFile: options.stateFile, approvalCode: options.approvalCode, allowLoopbackRedirects: !!options.allowLoopbackRedirects, fetchClientMetadata: options.fetchClientMetadata, appName: () => appName(), sessionInfo: (id) => (hub ? hub.sessionInfo(id) : null) });
  // The name Gemini shows for the app. Not tied to one model: the owner's domain (gemini.example.com → example),
  // else the computer's name, unless the owner set appName.
  const appName = () => config.appName || defaultAppName(base());
  const serverInfo = { get name() { return slug(appName()).toLowerCase(); }, get title() { return appName(); }, version: VERSION };
  const mcp = createMcp({ tools, serverInfo, supervisor, usage });
  const registerLimit = limiter(10, 60_000);
  const tokenLimit = limiter(60, 60_000);
  const authorizeLimit = limiter(30, 60_000);

  const base = () => options.getBase();
  const seen = new Set(); // apps that used the bridge since it started
  const greeted = new Set(); // apps whose handshake was logged this run
  const allowedHosts = () => {
    const hosts = new Set([`127.0.0.1:${config.port}`, `localhost:${config.port}`]);
    try { hosts.add(new URL(base()).host); } catch {}
    return hosts;
  };

  function send(res, status, body, headers = {}) {
    const json = typeof body !== 'string';
    res.writeHead(status, {
      'Content-Type': json ? 'application/json' : 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      ...(json ? {} : { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'" }),
      ...headers,
    });
    res.end(json ? JSON.stringify(body) : body);
  }
  // RFC 6750 §3: a presented-but-invalid token gets error="invalid_token", the signal for clients to refresh.
  const unauthorized = (res, presented, metaSuffix = '') => send(res, 401, { error: 'invalid_token' }, {
    'WWW-Authenticate': `Bearer resource_metadata="${base()}/.well-known/oauth-protected-resource${metaSuffix}", scope="mcp"${presented ? ', error="invalid_token", error_description="The access token expired or was revoked"' : ''}`,
  });
  const parseForm = (raw) => Object.fromEntries(new URLSearchParams(raw));
  const SESSION_PRM = /^\/\.well-known\/oauth-protected-resource(\/s\/[A-Za-z0-9][A-Za-z0-9_.-]{0,47}\/mcp)$/;
  const SESSION_MCP = /^\/s\/([A-Za-z0-9][A-Za-z0-9_.-]{0,47})\/mcp$/;

  async function route(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const client = req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '?';
    // DNS-rebinding guard: only our own public host or loopback.
    if (!allowedHosts().has(String(req.headers.host || '').toLowerCase())) return send(res, 421, { error: 'unknown host' });
    oauth.useIssuer(base());

    if (req.method === 'GET' && (p === '/.well-known/oauth-protected-resource' || p === '/.well-known/oauth-protected-resource/mcp')) {
      return send(res, 200, oauth.resourceMetadata(base(), '/mcp'), { 'Access-Control-Allow-Origin': '*' });
    }
    const prmSession = req.method === 'GET' && SESSION_PRM.exec(p);
    if (prmSession) {
      return send(res, 200, oauth.resourceMetadata(base(), prmSession[1]), { 'Access-Control-Allow-Origin': '*' });
    }
    if (req.method === 'GET' && (p === '/.well-known/oauth-authorization-server' || p === '/.well-known/openid-configuration')) {
      return send(res, 200, oauth.metadata(base()), { 'Access-Control-Allow-Origin': '*' });
    }
    if (p === '/register' && req.method === 'POST') {
      if (!registerLimit(client)) return send(res, 429, { error: 'slow_down' });
      let body;
      try { body = JSON.parse(await readBody(req, 64 * 1024)); } catch (e) { return send(res, e.status || 400, { error: 'invalid_client_metadata' }); }
      const [status, out] = oauth.register(body);
      if (status === 201) log('auth', `client registered: ${out.client_name}`, '');
      return send(res, status, out);
    }
    // No form-action directive on the approval page: browsers check it against every redirect that follows the form
    // post, and the app's redirect page (e.g. Google's oauth-redirect) redirects on to further origins, so any
    // allow-list blocks the return silently (verified in Chromium). The page has no injectable content: values are
    // escaped and default-src 'none' forbids scripts.
    const pageCsp = () => ({ 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'" });
    if (p === '/authorize' && req.method === 'GET') {
      const params = Object.fromEntries(url.searchParams);
      const [status, html] = await oauth.authorizePage(params, base());
      return send(res, status, html, pageCsp(params.redirect_uri));
    }
    if (p === '/authorize' && req.method === 'POST') {
      if (!authorizeLimit(client)) return send(res, 429, { error: 'slow_down' });
      const form = parseForm(await readBody(req, 64 * 1024));
      const result = await oauth.authorizeSubmit(form, base());
      if (result.redirect) {
        log('auth', `connection approved: ${result.clientName}`, '');
        if (options.onApproved) options.onApproved(result.clientName);
        res.writeHead(302, { Location: result.redirect, 'Cache-Control': 'no-store' });
        return res.end();
      }
      if (result[0] === 200) log('auth', 'wrong approval code entered', client);
      return send(res, result[0], result[1], pageCsp(form.redirect_uri));
    }
    if (p === '/token' && req.method === 'POST') {
      if (!tokenLimit(client)) return send(res, 429, { error: 'slow_down' });
      const form = parseForm(await readBody(req, 64 * 1024));
      const [status, out] = await oauth.token(form, req.headers.authorization, base());
      return send(res, status, out, { Pragma: 'no-cache' });
    }
    if (p === '/revoke' && req.method === 'POST') {
      if (!tokenLimit(client)) return send(res, 429, { error: 'slow_down' });
      const form = parseForm(await readBody(req, 64 * 1024));
      const [status, out, signedOut] = await oauth.revoke(form, req.headers.authorization);
      if (signedOut) { log('auth', `app signed out: ${signedOut}`, ''); if (options.onSignedOut) options.onSignedOut(signedOut); }
      return send(res, status, out, { Pragma: 'no-cache' });
    }
    const sessionMatch = SESSION_MCP.exec(p);
    if (p === '/mcp' || sessionMatch) {
      const sessionId = sessionMatch ? sessionMatch[1] : null;
      const origin = req.headers.origin;
      if (origin && !config.allowedOrigins.includes(origin)) return send(res, 403, { error: 'origin not allowed' });
      const cors = origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin', 'Access-Control-Expose-Headers': 'WWW-Authenticate' } : {};
      if (req.method === 'OPTIONS') {
        return send(res, 204, '', { ...cors, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id' });
      }
      const expectedResource = sessionId ? `${base()}/s/${sessionId}/mcp` : `${base()}/mcp`;
      // A session token is bound to the live registration (id + nonce). With no live session it can only be refused below.
      const liveSession = sessionId && hub ? hub.sessionInfo(sessionId) : null;
      const who = oauth.verify(req.headers.authorization, base(), expectedResource, sessionId && liveSession ? liveSession.nonce : undefined);
      if (!who) return unauthorized(res, /^Bearer\s/i.test(String(req.headers.authorization || '')), sessionId ? `/s/${sessionId}/mcp` : '');
      if (!seen.has(who.clientId)) { seen.add(who.clientId); log('auth', `app active: ${who.name}`, sessionId ? `session ${sessionId}` : ''); if (options.onActive) options.onActive(who.name); }
      if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' }, { Allow: 'POST', ...cors });
      let raw;
      try { raw = await readBody(req, config.maxFileBytes * 2 + 64 * 1024); } catch (e) { return send(res, e.status || 400, { error: e.message }, cors); }
      const started = Date.now();
      // Lets a held call (supervisor_inbox wait_s) end when the client goes away.
      const abort = new AbortController();
      res.on('close', () => { if (!res.writableFinished) abort.abort(); });
      const signal = abort.signal;
      let parsedMsg = null;
      try { parsedMsg = JSON.parse(raw); req.rpc = parsedMsg && parsedMsg.method === 'tools/call' ? `tools/call ${parsedMsg.params && parsedMsg.params.name}` : parsedMsg && parsedMsg.method; } catch { req.rpc = 'unparsable'; }
      req.rpcBytes = raw.length;

      // Multi-session routing (zero extra subdomains, single Gemini app):
      // - Dedicated /s/<session>/mcp is pinned to that exact session (with its own nonce-bound OAuth token).
      // - Shared /mcp (when hub is on) requires explicit `session` on every tool call except `list_sessions`, routes
      //   by exact session id, and refuses `--isolated` sessions. Batches run every item through the same checks (P1).
      const sessionSummary = (list) => list.map((s) => `${s.id} (project: ${s.project || 'none'}${s.folder && s.folder !== s.project ? `, folder: ${s.folder}` : ''})`).join(', ');
      const toolError = (msg, text) => {
        const meta = msg && msg.params && typeof msg.params === 'object' && msg.params._meta && typeof msg.params._meta === 'object' ? msg.params._meta : null;
        const modern = !!(meta && META_VERSION in meta);
        const result = { content: [{ type: 'text', text }], isError: true };
        if (modern) { result.resultType = 'complete'; result._meta = { [META_SERVER]: serverInfo }; }
        return { status: 200, body: { jsonrpc: '2.0', id: msg.id, result } };
      };
      // Always strip externally supplied attribution headers; derive client name strictly from verified OAuth identity.
      const verifiedClientName = stripControl(who.name || 'App').trim().slice(0, 80) || 'App';
      const cleanReqHeaders = { ...req.headers };
      delete cleanReqHeaders['x-tether-client-name'];
      delete cleanReqHeaders['x-tether-client-source'];
      const forwardHeaders = { ...cleanReqHeaders, 'x-tether-client-name': verifiedClientName, 'x-tether-client-source': 'oauth' };
      const admissionGate = options.admissionGate || null;
      const callToolLocal = async (msgObj, rawStr) => {
        const releaseGate = admissionGate ? admissionGate.tryEnter() : null;
        if (admissionGate && !releaseGate) {
          return { status: 503, body: { jsonrpc: '2.0', id: msgObj && 'id' in msgObj ? msgObj.id : null, error: { code: -32000, message: 'Tether is updating; retry shortly' } } };
        }
        try {
          const isToolCall = !!(msgObj && msgObj.method === 'tools/call');
          const args = (isToolCall && msgObj.params && msgObj.params.arguments) || {};
          const name = isToolCall ? String((msgObj.params && msgObj.params.name) || '?').slice(0, 60) : '';
          const project = typeof args.project === 'string' ? args.project : '';
          const background = isToolCall && isBackgroundSupervisorWait(name, args);
          let callId = null;
          if (isToolCall) {
            oauth.touch(who.clientId);
            if (options.onCallStart) {
              try { callId = options.onCallStart({ name, project, clientName: verifiedClientName, clientSource: 'oauth', background }); } catch {}
            }
          }
          const tCall = Date.now();
          let localOut = null;
          try {
            localOut = await mcp.handle(rawStr, cleanReqHeaders, { signal });
            return localOut;
          } finally {
            if (localOut) recordLocalDiagnostics(msgObj, localOut, Date.now() - tCall, callId);
            else if (isToolCall && options.onCall) {
              try { options.onCall({ callId, name, project, target: '', clientName: verifiedClientName, clientSource: 'oauth', ms: Date.now() - tCall, error: 'aborted' }); } catch {}
            }
          }
        } finally {
          if (releaseGate) releaseGate();
        }
      };
      const recordLocalDiagnostics = (msg, outItem, ms, callId = null) => {
        try {
          if (msg && (msg.method === 'initialize' || msg.method === 'server/discover') && !greeted.has(who.clientId)) {
            greeted.add(who.clientId);
            const ci = (msg.params && msg.params.clientInfo) || {};
            log('mcp', `${msg.method} by ${String(ci.name || who.name).slice(0, 60)}`, `served as "${serverInfo.title}"`);
          } else if (msg && msg.method === 'tools/call') {
            const name = String((msg.params && msg.params.name) || '?').slice(0, 60);
            const r = outItem.body && outItem.body.result;
            const err = outItem.body && (outItem.body.error || (r && r.isError && r.content && r.content[0] && r.content[0].text));
            if (err) log('mcp', `tool failed: ${name}`, String(typeof err === 'string' ? err : err.message || JSON.stringify(err)).slice(0, 200));
            else if (ms > 10_000) log('mcp', `tool slow: ${name}`, `${Math.round(ms / 1000)} s`);
            if (options.onCall) {
              const args = (msg.params && msg.params.arguments) || {};
              options.onCall({ callId, name, project: typeof args.project === 'string' ? args.project : '', target: typeof args.path === 'string' ? args.path : typeof args.name === 'string' ? args.name : typeof args.query === 'string' ? `"${args.query.slice(0, 40)}"` : '', clientName: verifiedClientName, clientSource: 'oauth', ms, error: err ? String(typeof err === 'string' ? err : err.message || '').split('\n')[0].slice(0, 120) : '' });
            }
          }
        } catch {}
      };

      const dispatchViaHub = async (msg) => {
        if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
          return { status: 200, body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } } };
        }
        const isRequest = typeof msg.method === 'string' && 'id' in msg && msg.id !== null;
        if (!isRequest) return { status: 202, body: null };

        if (sessionId) {
          const target = liveSession ? hub.resolveSession(sessionId) : null;
          if (!target) {
            return { status: 200, body: { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: `No open tether session "${sessionId}". Start tether in that project folder.` } } };
          }
          if (msg.method === 'tools/call') {
            const args = msg.params && msg.params.arguments;
            if (args && typeof args === 'object' && !Array.isArray(args)) {
              if (args.session !== undefined && args.session !== '') {
                if (typeof args.session !== 'string') return toolError(msg, '"session" must be a string');
                if (args.session !== sessionId) return toolError(msg, `This URL is pinned to session "${sessionId}"; cannot target session "${args.session}".`);
              }
              if (onUsage && typeof args.project === 'string' && args.project) { try { onUsage(args.project); } catch {} }
            }
            if (!target.local) oauth.touch(who.clientId);
          }
          if (!target.local) return hub.forwardToWorker(target, JSON.stringify(msg), forwardHeaders, signal);
          return callToolLocal(msg, JSON.stringify(msg));
        }

        // Shared /mcp with hub enabled.
        if (msg.method === 'ping' || msg.method === 'tools/list') {
          return callToolLocal(msg, JSON.stringify(msg));
        }
        if (msg.method === 'initialize' || msg.method === 'server/discover') {
          const routable = hub.routableSessions();
          if (routable.length === 1 && !routable[0].local) {
            const outW = await hub.forwardToWorker(routable[0], JSON.stringify(msg), forwardHeaders, signal);
            recordLocalDiagnostics(msg, outW, Date.now() - started);
            return outW;
          }
          return callToolLocal(msg, JSON.stringify(msg));
        }
        if (msg.method === 'tools/call') {
          const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
          const toolName = params.name;
          if (toolName === 'list_sessions') {
            return callToolLocal(msg, JSON.stringify(msg));
          }
          const args = params.arguments;
          if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
            return toolError(msg, 'arguments must be an object');
          }
          const reqSession = args ? args.session : undefined;
          if (reqSession !== undefined && typeof reqSession !== 'string') return toolError(msg, '"session" must be a string');
          const routable = hub.routableSessions();
          if (!reqSession) {
            if (!routable.length) return toolError(msg, 'No open tether terminal sessions. Start tether in a project folder.');
            return toolError(msg, `Missing required "session" argument. Open sessions: ${sessionSummary(routable)}. Call list_sessions and pass "session" on every tool call.`);
          }
          const target = hub.resolveSession(reqSession);
          if (!target) {
            return toolError(msg, `Unknown tether session "${reqSession}". ${routable.length ? `Open sessions: ${sessionSummary(routable)}.` : 'No tether sessions are open.'} Call list_sessions to see open terminals.`);
          }
          if (target.isolated) {
            return toolError(msg, `Session "${target.id}" is isolated (--isolated) and cannot be reached through shared /mcp. Use its dedicated /s/${target.id}/mcp URL.`);
          }
          if (onUsage && args && typeof args.project === 'string' && args.project) { try { onUsage(args.project); } catch {} }
          if (!target.local) {
            oauth.touch(who.clientId);
            return hub.forwardToWorker(target, JSON.stringify(msg), forwardHeaders, signal);
          }
          return callToolLocal(msg, JSON.stringify(msg));
        }
        return callToolLocal(msg, JSON.stringify(msg));
      };

      let out;
      if (!hub) {
        if (sessionId) {
          const id = parsedMsg && !Array.isArray(parsedMsg) && 'id' in parsedMsg ? parsedMsg.id : null;
          return send(res, 200, { jsonrpc: '2.0', id, error: { code: -32000, message: `No open tether session "${sessionId}". Start tether in that project folder.` } }, cors);
        }
        if (onUsage && parsedMsg && !Array.isArray(parsedMsg) && parsedMsg.method === 'tools/call') {
          const callProj = parsedMsg.params && parsedMsg.params.arguments && parsedMsg.params.arguments.project;
          if (typeof callProj === 'string' && callProj) { try { onUsage(callProj); } catch {} }
        }
        out = await callToolLocal(parsedMsg, raw);
      } else {
        const headerVersion = req.headers['mcp-protocol-version'];
        if (headerVersion !== undefined && !ALL_VERSIONS.includes(headerVersion)) {
          out = { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32022, message: 'Unsupported protocol version', data: { supported: ALL_VERSIONS, requested: headerVersion } } } };
        } else if (parsedMsg === null) {
          out = { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } } };
        } else if (Array.isArray(parsedMsg)) {
          if (parsedMsg.length === 0 || parsedMsg.length > 50) {
            out = { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } } };
          } else {
            const responses = [];
            for (const item of parsedMsg) {
              const r = await dispatchViaHub(item);
              if (r.body !== null) responses.push(r.body);
            }
            out = responses.length === 0 ? { status: 202, body: null } : { status: 200, body: responses };
          }
        } else {
          out = await dispatchViaHub(parsedMsg);
        }
      }
      if (out.body === null) { res.writeHead(202, { ...cors }); return res.end(); }
      return send(res, out.status, out.body, cors);
    }
    return send(res, 404, { error: 'not found' });
  }

  // Request log: one line per HTTP request with metadata only (never bodies or tokens), so a client that stalls can be
  // told apart from a request the bridge rejected (401/413/429…) or one the client abandoned before the answer.
  const requestLog = options.requestLog;
  function logRequest(req, res, t0, outcome) {
    if (!requestLog) return;
    const line = JSON.stringify({ t: new Date(t0).toISOString(), ms: Date.now() - t0, m: req.method, p: req.url.split('?')[0], s: res.statusCode, outcome,
      rpc: req.rpc, in: req.rpcBytes, out: Number(res.getHeader('content-length')) || undefined, accept: req.headers.accept, ua: String(req.headers['user-agent'] || '').slice(0, 60) });
    try {
      try { if (fs.statSync(requestLog).size > 5 * 1024 * 1024) fs.renameSync(requestLog, requestLog + '.1'); } catch {}
      fs.appendFileSync(requestLog, line + '\n');
    } catch {}
  }
  const server = http.createServer((req, res) => {
    const t0 = Date.now();
    let done = false;
    res.on('finish', () => { done = true; logRequest(req, res, t0, 'sent'); });
    res.on('close', () => { if (!done) logRequest(req, res, t0, 'client closed before the answer'); });
    route(req, res).catch((e) => { if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'internal error' }); else res.destroy(); });
  });
  server.headersTimeout = 30_000;
  server.requestTimeout = 120_000;
  return { server, oauth, tools, registry };
}

module.exports = { createServer, VERSION, defaultAppName };
