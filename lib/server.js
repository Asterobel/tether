'use strict';
const fs = require('fs');
// HTTP front: OAuth endpoints, protected-resource metadata and the MCP endpoint. Listens on 127.0.0.1 only; the
// tunnel (or a test) is the only way in.
const http = require('http');
const os = require('os');
const { createWorkspace, createRegistry } = require('./workspace');
const { slug } = require('./config');
const { createOAuth } = require('./oauth');
const { createMcp } = require('./mcp');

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
  const { config, log = () => {}, approve = async () => false, approveCommand, supervisor = null, hub = null, onUsage = null } = options;
  const registry = options.registry || createRegistry(config);
  const tools = createWorkspace({
    settings: config, approve, approveCommand, log, registry, supervisor,
    extraActiveProjects: hub ? () => hub.activeProjects() : null,
  });
  const oauth = createOAuth({ stateFile: options.stateFile, approvalCode: options.approvalCode, allowLoopbackRedirects: !!options.allowLoopbackRedirects, fetchClientMetadata: options.fetchClientMetadata, appName: () => appName() });
  // The name Gemini shows for the app. Not tied to one model: the owner's domain (gemini.example.com → example),
  // else the computer's name, unless the owner set appName.
  const appName = () => config.appName || defaultAppName(base());
  const serverInfo = { get name() { return slug(appName()).toLowerCase(); }, get title() { return appName(); }, version: VERSION };
  const mcp = createMcp({ tools, serverInfo, supervisor });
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
      const who = oauth.verify(req.headers.authorization, base(), expectedResource);
      if (!who) return unauthorized(res, /^Bearer\s/i.test(String(req.headers.authorization || '')), sessionId ? `/s/${sessionId}/mcp` : '');
      if (!seen.has(who.clientId)) { seen.add(who.clientId); log('auth', `app active: ${who.name}`, sessionId ? `session ${sessionId}` : ''); if (options.onActive) options.onActive(who.name); }
      if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' }, { Allow: 'POST', ...cors });
      let raw;
      try { raw = await readBody(req, config.maxFileBytes * 2 + 64 * 1024); } catch (e) { return send(res, e.status || 400, { error: e.message }, cors); }
      const started = Date.now();
      let parsedMsg = null;
      try { parsedMsg = JSON.parse(raw); req.rpc = parsedMsg && parsedMsg.method === 'tools/call' ? `tools/call ${parsedMsg.params && parsedMsg.params.name}` : parsedMsg && parsedMsg.method; } catch { req.rpc = 'unparsable'; }
      req.rpcBytes = raw.length;

      // Multi-session routing (zero extra subdomains):
      // 1) /s/<session>/mcp routes all JSON-RPC calls directly to that session's tether terminal.
      // 2) Shared /mcp routes tools/call targeting a worker's active project to that worker terminal.
      let routedWorker = null;
      if (sessionId) {
        const target = hub ? hub.resolveSession(sessionId) : null;
        if (!target) {
          const id = parsedMsg && !Array.isArray(parsedMsg) && 'id' in parsedMsg ? parsedMsg.id : null;
          return send(res, 200, { jsonrpc: '2.0', id, error: { code: -32000, message: `No open tether session "${sessionId}". Start tether in that project folder.` } }, cors);
        }
        if (!target.local) routedWorker = target;
      } else if (hub && parsedMsg && !Array.isArray(parsedMsg) && parsedMsg.method === 'tools/call') {
        const callProj = parsedMsg.params && parsedMsg.params.arguments && parsedMsg.params.arguments.project;
        if (typeof callProj === 'string' && callProj) {
          const target = hub.resolveByProject(callProj);
          if (target && !target.local) routedWorker = target;
        }
      }

      if (onUsage && parsedMsg && !Array.isArray(parsedMsg) && parsedMsg.method === 'tools/call') {
        const callProj = parsedMsg.params && parsedMsg.params.arguments && parsedMsg.params.arguments.project;
        if (typeof callProj === 'string' && callProj) { try { onUsage(callProj); } catch {} }
      }

      const out = routedWorker
        ? await hub.forwardToWorker(routedWorker, raw, req.headers)
        : await mcp.handle(raw, req.headers);

      // Diagnostics for calls handled on this terminal (workers log their own calls in their terminal).
      if (!routedWorker) {
        try {
          const msg = parsedMsg;
          const ms = Date.now() - started;
          if (msg && (msg.method === 'initialize' || msg.method === 'server/discover') && !greeted.has(who.clientId)) {
            greeted.add(who.clientId);
            const ci = (msg.params && msg.params.clientInfo) || {};
            log('mcp', `${msg.method} by ${String(ci.name || who.name).slice(0, 60)}`, `served as "${serverInfo.title}"`);
          } else if (msg && msg.method === 'tools/call') {
            const name = String((msg.params && msg.params.name) || '?').slice(0, 60);
            const r = out.body && out.body.result;
            const err = out.body && (out.body.error || (r && r.isError && r.content && r.content[0] && r.content[0].text));
            if (err) log('mcp', `tool failed: ${name}`, String(typeof err === 'string' ? err : err.message || JSON.stringify(err)).slice(0, 200));
            else if (ms > 10_000) log('mcp', `tool slow: ${name}`, `${Math.round(ms / 1000)} s`);
            if (options.onCall) {
              const args = (msg.params && msg.params.arguments) || {};
              options.onCall({ name, project: typeof args.project === 'string' ? args.project : '', target: typeof args.path === 'string' ? args.path : typeof args.name === 'string' ? args.name : typeof args.query === 'string' ? `"${args.query.slice(0, 40)}"` : '', ms, error: err ? String(typeof err === 'string' ? err : err.message || '').split('\n')[0].slice(0, 120) : '' });
            }
          }
        } catch {}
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
