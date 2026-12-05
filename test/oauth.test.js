'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createOAuth } = require('../lib/oauth');

const BASE = 'https://bridge.example.com';
const REDIRECT = 'https://oauth-redirect.googleusercontent.com/r/x';

async function signIn(oauth) {
  oauth.useIssuer(BASE);
  const [, reg] = await oauth.register({ client_name: 'Google', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' });
  const verifier = 'v'.repeat(50);
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const params = { client_id: reg.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', approval_code: 'ABCDE-FGHJK' };
  const res = await oauth.authorizeSubmit(params, BASE);
  const code = new URL(res.redirect).searchParams.get('code');
  const [status, tok] = await oauth.token({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: verifier }, undefined, BASE);
  assert.strictEqual(status, 200);
  return tok;
}

test('access tokens survive a restart (Gemini does not refresh on 401), stored only as hashes', async () => {
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nb-oauth-')), 'oauth.json');
  const first = createOAuth({ stateFile, approvalCode: 'ABCDE-FGHJK' });
  const tok = await signIn(first);
  assert.ok(first.verify(`Bearer ${tok.access_token}`, BASE));
  const saved = fs.readFileSync(stateFile, 'utf8');
  assert.ok(!saved.includes(tok.access_token) && !saved.includes(tok.refresh_token));
  const restarted = createOAuth({ stateFile, approvalCode: 'ABCDE-FGHJK' });
  restarted.useIssuer(BASE);
  assert.ok(restarted.verify(`Bearer ${tok.access_token}`, BASE));
  // Expired tokens are not written back.
  let t = Date.now();
  const later = createOAuth({ stateFile, approvalCode: 'ABCDE-FGHJK', now: () => t });
  later.useIssuer(BASE);
  t += 2 * 60 * 60 * 1000;
  assert.ok(!later.verify(`Bearer ${tok.access_token}`, BASE));
});
