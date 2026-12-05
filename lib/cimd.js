'use strict';
// OAuth Client ID Metadata Documents (the MCP 2025-11-25+ preferred way for clients to identify themselves): the
// client_id is an https URL serving a JSON document that describes the client. Fetching a client-supplied URL from
// this PC is a server-side request, so it is locked down: https only, public addresses only (checked at connect time,
// so DNS rebinding cannot point it inward), no redirects, 5 s timeout, 16 KB cap, cached for 10 minutes.
const https = require('https');
const dns = require('dns');
const net = require('net');

const MAX_BYTES = 16 * 1024;
const TIMEOUT_MS = 5000;
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map();

function isCimdClientId(id) {
  if (typeof id !== 'string' || id.length > 2048 || !id.startsWith('https://')) return false;
  let u;
  try { u = new URL(id); } catch { return false; }
  if (u.hash || u.username || u.password) return false;
  if (!u.pathname || u.pathname === '/') return false;
  // URL parsing normalises dot segments away, so check the raw text (including percent-encoded dots).
  const rawPath = id.slice(id.indexOf('/', 8)).split(/[?#]/)[0];
  if (rawPath.split('/').some((seg) => /^(\.|%2e){1,2}$/i.test(seg))) return false;
  return true;
}

function privateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return privateAddress(v.slice(7));
  return v === '::' || v === '::1' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || v.startsWith('ff');
}

function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, { all: true }, (err, addresses) => {
    if (err) return callback(err);
    const bad = addresses.find((a) => privateAddress(a.address));
    if (bad || !addresses.length) return callback(Object.assign(new Error('client metadata host resolves to a private address'), { code: 'EPRIVATE' }));
    if (options && options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && privateAddress(host)) return reject(new Error('client metadata URL points to a private address'));
    const req = https.get(url, { lookup: safeLookup, timeout: TIMEOUT_MS, headers: { Accept: 'application/json', 'User-Agent': 'neon-bridge' } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`client metadata returned HTTP ${res.statusCode}`)); }
      let size = 0;
      const chunks = [];
      res.on('data', (c) => { size += c.length; if (size > MAX_BYTES) { req.destroy(new Error('client metadata document is too large')); return; } chunks.push(c); });
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('client metadata is not JSON')); } });
    });
    req.on('timeout', () => req.destroy(new Error('client metadata request timed out')));
    req.on('error', reject);
  });
}

/** Resolves a CIMD client_id to { name, redirectUris, method: 'none' } or throws with a reason. */
async function resolveClient(clientId, { fetcher = fetchJson, now = Date.now, validRedirect } = {}) {
  const hit = cache.get(clientId);
  if (hit && hit.exp > now()) return hit.client;
  const doc = await fetcher(clientId);
  if (!doc || typeof doc !== 'object' || doc.client_id !== clientId) throw new Error('client metadata client_id does not match its URL');
  const uris = doc.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 20 || !uris.every((u) => typeof u === 'string' && validRedirect(u))) throw new Error('client metadata has no valid redirect_uris');
  const method = doc.token_endpoint_auth_method || 'none';
  if (method !== 'none') throw new Error(`client authentication "${method}" is not supported (public clients only)`);
  const client = { name: typeof doc.client_name === 'string' ? doc.client_name.slice(0, 100) : new URL(clientId).hostname, redirectUris: uris, method: 'none', cimd: true };
  cache.set(clientId, { client, exp: now() + CACHE_MS });
  if (cache.size > 100) cache.delete(cache.keys().next().value);
  return client;
}

module.exports = { isCimdClientId, resolveClient, privateAddress, clearCache: () => cache.clear() };
