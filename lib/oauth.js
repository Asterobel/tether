'use strict';
// Minimal OAuth 2.1 authorization server for one owner, as MCP clients (Gemini custom apps) expect:
// RFC 8414 metadata, RFC 7591 dynamic client registration, authorization code + PKCE (S256 only),
// RFC 9207 `iss`, RFC 8707 resource binding, rotating refresh tokens.
// The authorization step is gated by an approval code that is shown only in the owner's terminal, so learning the
// public URL is not enough to connect.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cimd = require('./cimd');
const { stripControl } = require('./termsafe');

const ACCESS_TTL_MS = 60 * 60 * 1000;
// Sliding: every refresh issues a new token with a fresh expiry, so an app in use never expires, while a removed app
// (Gemini never says so) loses its sign-in after 14 days without use.
const REFRESH_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const MAX_CLIENTS = 50;
const MAX_FAILURES = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const SCOPE = 'mcp';

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = (n = 32) => b64url(crypto.randomBytes(n));
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** A human-typeable code: 10 characters from a 32-symbol alphabet (50 bits), shown as XXXXX-XXXXX. */
function newApprovalCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (const b of crypto.randomBytes(10)) s += alphabet[b % 32];
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}
const normalizeCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function validRedirect(uri, allowLoopbackHttp) {
  let u;
  try { u = new URL(uri); } catch { return false; }
  if (u.hash) return false;
  if (u.protocol === 'https:') return true;
  return allowLoopbackHttp && u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]');
}

function createOAuth({ stateFile, approvalCode, now = Date.now, allowLoopbackRedirects = false, fetchClientMetadata, appName = () => 'tether', sessionInfo = () => null }) {
  const currentCode = typeof approvalCode === 'function' ? approvalCode : () => approvalCode;
  let state = { issuer: null, clients: {}, refresh: {} };
  try { state = { ...state, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) }; } catch {}
  // sha256(token) -> { clientId, resource, exp }. Persisted (hashed) with the refresh tokens: clients such as Gemini
  // keep using an access token until its stated expiry and don't refresh on a 401, so a bridge restart must not
  // invalidate them.
  const access = new Map(Object.entries(state.access || {}));
  delete state.access;
  const codes = new Map(); // sha256(code) -> { clientId, redirectUri, challenge, resource, exp }
  let failures = 0;
  let lockedUntil = 0;
  let lastTouchSave = 0;
  let dirtyTouch = false;

  function save() {
    if (!stateFile) return;
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const t = now();
    const live = Object.fromEntries([...access].filter(([, v]) => v.exp >= t));
    try {
      fs.writeFileSync(tmp, JSON.stringify({ ...state, access: live }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, stateFile);
      dirtyTouch = false;
      lastTouchSave = t;
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch {}
      throw e;
    }
  }
  function prune() {
    const t = now();
    for (const [k, v] of access) if (v.exp < t) access.delete(k);
    for (const [k, v] of codes) if (v.exp < t) codes.delete(k);
    for (const [k, v] of Object.entries(state.refresh)) if (v.exp < t) delete state.refresh[k];
  }

  /** Binds stored registrations and refresh tokens to one public URL; a new URL starts clean. */
  function useIssuer(issuer) {
    if (state.issuer !== issuer) { state = { issuer, clients: {}, refresh: {} }; access.clear(); codes.clear(); save(); }
  }

  const SESSION_RESOURCE_PATH = /^\/s\/([A-Za-z0-9][A-Za-z0-9_.-]{0,47})\/mcp$/;
  const resourceOf = (base, resourcePath = '/mcp') => `${base}${resourcePath}`;
  /** The session id a resource URL names, or null for the shared /mcp resource. */
  const sessionIdOf = (base, res) => {
    const s = String(res || '');
    if (!s.startsWith(base)) return null;
    const m = SESSION_RESOURCE_PATH.exec(s.slice(base.length));
    return m ? m[1] : null;
  };
  const isValidResource = (base, res) => {
    if (res === `${base}/mcp`) return true;
    const s = String(res || '');
    return s.startsWith(base) && SESSION_RESOURCE_PATH.test(s.slice(base.length));
  };

  function metadata(base) {
    return {
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      revocation_endpoint: `${base}/revoke`,
      revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      registration_endpoint: `${base}/register`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      scopes_supported: [SCOPE],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
    };
  }
  function resourceMetadata(base, resourcePath = '/mcp') {
    return { resource: resourceOf(base, resourcePath), authorization_servers: [base], scopes_supported: [SCOPE], bearer_methods_supported: ['header'], resource_name: appName() };
  }

  function register(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return [400, { error: 'invalid_client_metadata', error_description: 'JSON object expected' }];
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every((u) => typeof u === 'string' && u.length <= 2048 && validRedirect(u, allowLoopbackRedirects))) {
      return [400, { error: 'invalid_redirect_uri', error_description: 'redirect_uris must be 1-10 https URLs without fragments' }];
    }
    const method = body.token_endpoint_auth_method || 'client_secret_basic';
    if (!['none', 'client_secret_post', 'client_secret_basic'].includes(method)) return [400, { error: 'invalid_client_metadata', error_description: 'unsupported token_endpoint_auth_method' }];
    const clientId = `nb_${random(16)}`;
    const secret = method === 'none' ? null : random(32);
    const ids = Object.keys(state.clients);
    if (ids.length >= MAX_CLIENTS) delete state.clients[ids.sort((a, b) => state.clients[a].createdAt - state.clients[b].createdAt)[0]];
    // Shown in the owner's terminal and on the approval page: no control characters or escape sequences.
    const name = (typeof body.client_name === 'string' ? stripControl(body.client_name).trim().slice(0, 100) : '') || 'MCP client';
    state.clients[clientId] = { name, redirectUris: uris, method, secretHash: secret ? sha256(secret) : null, createdAt: now() };
    save();
    const out = { client_id: clientId, client_id_issued_at: Math.floor(now() / 1000), client_name: name, redirect_uris: uris, token_endpoint_auth_method: method, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] };
    if (secret) { out.client_secret = secret; out.client_secret_expires_at = 0; }
    return [201, out];
  }

  /** Validates an authorization request. Returns { error } (shown on a page, never redirected) or { request }. */
  /** A registered (DCR) client, or a client identified by a metadata document URL (CIMD). */
  async function getClient(id) {
    if (typeof id !== 'string' || !id) return { error: 'Missing client_id.' };
    if (Object.prototype.hasOwnProperty.call(state.clients, id)) return { client: state.clients[id] };
    if (cimd.isCimdClientId(id)) {
      try { return { client: await cimd.resolveClient(id, { fetcher: fetchClientMetadata, now, validRedirect: (u) => validRedirect(u, allowLoopbackRedirects) }) }; }
      catch (e) { return { error: `Could not verify the app's identity: ${e.message}` }; }
    }
    return { error: 'Unknown client. Remove the app in Gemini and add it again.' };
  }

  async function checkAuthorizeRequest(params, base) {
    const { client, error } = await getClient(params.client_id);
    if (!client) return { error };
    if (!client.redirectUris.includes(params.redirect_uri)) return { error: 'redirect_uri does not match the registered value.' };
    if (params.response_type !== 'code') return { error: 'Only response_type=code is supported.' };
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(params.code_challenge || '') || params.code_challenge_method !== 'S256') return { error: 'PKCE with S256 is required.' };
    if (params.resource && !isValidResource(base, params.resource)) return { error: 'The resource parameter does not name this server.' };
    if (params.scope && !String(params.scope).split(' ').every((s) => s === SCOPE || s === '')) return { error: `Unsupported scope; only "${SCOPE}" exists.` };
    // A session resource is only grantable while that session is registered; the token is bound to this registration.
    let session = null;
    const sid = params.resource ? sessionIdOf(base, params.resource) : null;
    if (sid) {
      session = sessionInfo(sid);
      if (!session) return { error: `No open tether session "${sid}". Start tether in that project folder first, then add the app again.` };
    }
    return { request: { clientId: params.client_id, clientName: client.name, returnHost: new URL(params.redirect_uri).host, redirectUri: params.redirect_uri, challenge: params.code_challenge, resource: params.resource || resourceOf(base), state: params.state || '', session } };
  }

  function page(title, inner) {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:30rem;margin:3rem auto;padding:0 1rem;color:#1b1b1b}input[type=text]{font:1.3rem monospace;letter-spacing:.1em;padding:.4rem;width:100%;box-sizing:border-box}button{font-size:1rem;padding:.5rem 1.2rem;margin-top:1rem}.err{color:#b00020}.muted{color:#555;font-size:.9rem}</style></head><body>${inner}</body></html>`;
  }

  async function authorizePage(params, base, message) {
    const checked = await checkAuthorizeRequest(params, base);
    if (checked.error) return [400, page('Cannot connect', `<h1>Cannot connect</h1><p class="err">${esc(checked.error)}</p>`)];
    const hidden = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'resource', 'scope']
      .filter((k) => params[k]).map((k) => `<input type="hidden" name="${k}" value="${esc(params[k])}">`).join('');
    return [200, page('Approve connection', `<h1>Connect to ${esc(appName())}?</h1>
<p><b>${esc(checked.request.clientName)}</b> is asking for access to the project folders you share from this PC through ${esc(appName())}. After approval you return to <b>${esc(checked.request.returnHost)}</b>.</p>
${checked.request.session ? `<p>This approval is for the tether session <b>${esc(checked.request.session.id)}</b> (project: <b>${esc(checked.request.session.project || 'none')}</b>) only.</p>` : ''}
<p>Type the approval code shown in the tether terminal window.</p>
${message ? `<p class="err">${esc(message)}</p>` : ''}
<form method="post" action="${esc(base)}/authorize">${hidden}
<input type="text" name="approval_code" autocomplete="off" autofocus placeholder="XXXXX-XXXXX" maxlength="20" required>
<button type="submit">Approve</button></form>
<p class="muted">If you did not start this, close this page. Nothing is shared until the code is entered.</p>`)];
  }

  /** Returns [status, html] or { redirect }. */
  async function authorizeSubmit(params, base) {
    const checked = await checkAuthorizeRequest(params, base);
    if (checked.error) return [400, page('Cannot connect', `<h1>Cannot connect</h1><p class="err">${esc(checked.error)}</p>`)];
    if (now() < lockedUntil) return authorizePage(params, base, 'Too many wrong codes. Approval is locked for 15 minutes; restart tether to reset.');
    if (!safeEqual(normalizeCode(params.approval_code), normalizeCode(currentCode()))) {
      failures++;
      if (failures >= MAX_FAILURES) { lockedUntil = now() + LOCKOUT_MS; failures = 0; }
      return authorizePage(params, base, 'That code is not right. Each code works once: if you already approved, use the newest code shown in the terminal.');
    }
    failures = 0;
    prune();
    const code = random(32);
    const r = checked.request;
    codes.set(sha256(code), { clientId: r.clientId, redirectUri: r.redirectUri, challenge: r.challenge, resource: r.resource, nonce: r.session ? r.session.nonce : null, exp: now() + CODE_TTL_MS });
    const target = new URL(r.redirectUri);
    target.searchParams.set('code', code);
    if (r.state) target.searchParams.set('state', r.state);
    target.searchParams.set('iss', base);
    return { redirect: target.toString(), clientName: r.clientName };
  }

  async function authenticateClient(form, authorization) {
    let id = form.client_id || '', secret = form.client_secret || '';
    if (authorization && authorization.startsWith('Basic ')) {
      const raw = Buffer.from(authorization.slice(6), 'base64').toString('utf8');
      const i = raw.indexOf(':');
      if (i > 0) { id = decodeURIComponent(raw.slice(0, i)); secret = decodeURIComponent(raw.slice(i + 1)); }
    }
    const { client } = await getClient(id);
    if (!client) return null;
    if (client.method !== 'none' && !(secret && safeEqual(sha256(secret), client.secretHash))) return null;
    return { id, client };
  }

  // since: when the owner approved (kept across refreshes); used: last token issue, i.e. the app was active.
  function issueTokens(clientId, resource, viaCimd, since = now(), nonce = null) {
    const at = random(32), rt = random(32);
    access.set(sha256(at), { clientId, resource, exp: now() + ACCESS_TTL_MS, cimd: !!viaCimd, ...(nonce ? { nonce } : {}) });
    state.refresh[sha256(rt)] = { clientId, resource, exp: now() + REFRESH_TTL_MS, cimd: !!viaCimd, since, used: now(), ...(nonce ? { nonce } : {}) };
    save();
    return { access_token: at, token_type: 'Bearer', expires_in: ACCESS_TTL_MS / 1000, refresh_token: rt, scope: SCOPE };
  }

  // Re-adding the same app URL in Gemini registers a new client with the same name and redirect URIs; once the new one
  // has signed in, older identical registrations for the SAME resource are leftovers: drop them without signing out
  // separate session apps (e.g. /s/<project>/mcp) on the same domain.
  function supersede(clientId, resource) {
    const me = state.clients[clientId];
    if (!me) return;
    const sig = (c) => `${c.name}\n${[...(c.redirectUris || [])].sort().join('\n')}`;
    const mine = sig(me);
    const sameResource = (id) => {
      const refs = Object.values(state.refresh).filter((v) => v.clientId === id);
      const accs = [...access.values()].filter((v) => v.clientId === id);
      const all = [...refs, ...accs];
      return all.length === 0 || all.every((v) => v.resource === resource);
    };
    const old = Object.keys(state.clients).filter((id) => id !== clientId && sig(state.clients[id]) === mine && sameResource(id));
    if (!old.length) return;
    for (const id of old) delete state.clients[id];
    for (const [k, v] of Object.entries(state.refresh)) if (old.includes(v.clientId)) delete state.refresh[k];
    for (const [k, v] of access) if (old.includes(v.clientId)) access.delete(k);
    save();
  }

  /** RFC 7009 token revocation. Revoking a refresh token signs the app out entirely (all its tokens). Always 200. */
  async function revoke(form, authorization) {
    const auth = await authenticateClient(form, authorization);
    if (!auth) return [401, { error: 'invalid_client' }, null];
    const key = sha256(String(form.token || ''));
    let hit = false;
    const r = state.refresh[key];
    if (r && r.clientId === auth.id) {
      hit = true;
      for (const [k, v] of Object.entries(state.refresh)) if (v.clientId === auth.id) delete state.refresh[k];
      for (const [k, v] of access) if (v.clientId === auth.id) access.delete(k);
      save();
    } else {
      const a = access.get(key);
      if (a && a.clientId === auth.id) { access.delete(key); hit = true; save(); }
    }
    return [200, {}, hit ? clientName(auth.id) : null];
  }

  async function token(form, authorization, base) {
    prune();
    const auth = await authenticateClient(form, authorization);
    if (!auth) return [401, { error: 'invalid_client' }];
    if (form.resource && !isValidResource(base, form.resource)) return [400, { error: 'invalid_target' }];
    if (form.grant_type === 'authorization_code') {
      const key = sha256(String(form.code || ''));
      const rec = codes.get(key);
      codes.delete(key); // single use, even when the exchange fails
      if (!rec || rec.exp < now() || rec.clientId !== auth.id) return [400, { error: 'invalid_grant' }];
      if (form.resource && form.resource !== rec.resource) return [400, { error: 'invalid_target' }];
      if (form.redirect_uri !== rec.redirectUri) return [400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' }];
      const verifier = String(form.code_verifier || '');
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !safeEqual(b64url(crypto.createHash('sha256').update(verifier).digest()), rec.challenge)) {
        return [400, { error: 'invalid_grant', error_description: 'PKCE verification failed' }];
      }
      if (!sessionStillBound(base, rec)) return [400, { error: 'invalid_grant', error_description: 'the tether session is no longer open' }];
      supersede(auth.id, rec.resource);
      return [200, issueTokens(auth.id, rec.resource, auth.client.cimd, now(), rec.nonce)];
    }
    if (form.grant_type === 'refresh_token') {
      const key = sha256(String(form.refresh_token || ''));
      const rec = state.refresh[key];
      if (!rec || rec.exp < now() || rec.clientId !== auth.id) return [400, { error: 'invalid_grant' }];
      if (form.resource && form.resource !== rec.resource) return [400, { error: 'invalid_target' }];
      if (!sessionStillBound(base, rec)) return [400, { error: 'invalid_grant', error_description: 'the tether session is no longer open' }];
      delete state.refresh[key]; // rotation: each refresh token works once
      return [200, issueTokens(auth.id, rec.resource, auth.client.cimd, rec.since || now(), rec.nonce)];
    }
    return [400, { error: 'unsupported_grant_type' }];
  }

  /** A code or refresh record for a session resource is valid only while that session is registered under the same nonce. */
  function sessionStillBound(base, rec) {
    const sid = sessionIdOf(base, rec.resource);
    if (!sid) return true;
    const info = sessionInfo(sid);
    return !!(info && rec.nonce && info.nonce === rec.nonce);
  }

  /**
   * Validates `Authorization: Bearer …` for an MCP endpoint (`expectedResource` defaults to `${base}/mcp`). For a session
   * resource the token must carry the nonce of the registration it was issued for: `sessionNonce` is the live one, or
   * undefined to skip the nonce check (only to give an authenticated caller a "no open session" answer).
   */
  function verify(authorization, base, expectedResource = null, sessionNonce = undefined) {
    const m = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(authorization || '');
    if (!m) return false;
    const rec = access.get(sha256(m[1]));
    const want = expectedResource || resourceOf(base);
    if (!rec || rec.exp < now() || rec.resource !== want || !(rec.cimd || state.clients[rec.clientId])) return false;
    if (sessionNonce !== undefined && sessionIdOf(base, rec.resource) && !(rec.nonce && rec.nonce === sessionNonce)) return false;
    return { clientId: rec.clientId, name: clientName(rec.clientId), resource: rec.resource };
  }

  const clientName = (id) => (state.clients[id] && state.clients[id].name) || (id.startsWith('https://') ? new URL(id).hostname : 'app');

  /** Apps holding a valid sign-in for this link, newest activity first: [{ name, since, used }]. */
  function connections() {
    prune();
    const byName = new Map();
    for (const r of Object.values(state.refresh)) {
      if (!state.issuer || !isValidResource(state.issuer, r.resource)) continue;
      const name = clientName(r.clientId);
      const prev = byName.get(name);
      const used = r.used || 0;
      if (!prev || used > prev.used) byName.set(name, { name, since: r.since || 0, used });
    }
    return [...byName.values()].sort((a, b) => b.used - a.used);
  }

  /**
   * Records authenticated MCP activity for `clientId` without extending token expiry, resurrecting revoked
   * tokens, or spamming disk writes (persists at most once per 60s; call `flush()` on clean shutdown).
   */
  function touch(clientId) {
    const t = now();
    let changed = false;
    for (const r of Object.values(state.refresh)) {
      if (r.clientId === clientId && r.exp >= t && t > (r.used || 0)) { r.used = t; changed = true; }
    }
    if (changed) {
      dirtyTouch = true;
      if (t - lastTouchSave >= 60_000) {
        try { save(); } catch {}
      }
    }
    return changed;
  }

  /** Flushes any deferred throttled `used` timestamp updates to disk (safe on clean shutdown). */
  function flush() {
    if (!dirtyTouch) return false;
    try { save(); return true; } catch { return false; }
  }

  return { useIssuer, metadata, resourceMetadata, register, authorizePage, authorizeSubmit, token, verify, touch, flush, resourceOf, connections, revoke,
    clientCount: () => Object.keys(state.clients).length };
}

module.exports = { createOAuth, newApprovalCode, normalizeCode, REFRESH_TTL_MS };
