'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const { isCimdClientId, resolveClient, privateAddress, clearCache } = require('../lib/cimd');

const ID = 'https://client.example/oauth/metadata.json';
const valid = (u) => u.startsWith('https://');

test('client_id URLs must be https with a real path', () => {
  assert.ok(isCimdClientId(ID));
  for (const bad of ['http://client.example/x', 'https://client.example', 'https://client.example/', 'https://u:p@client.example/x', 'https://client.example/a/../b', 'https://client.example/x#f', 'nb_abc']) {
    assert.ok(!isCimdClientId(bad), bad);
  }
});

test('private and special addresses are refused', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.10', '172.20.0.1', '169.254.169.254', '100.100.1.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) assert.ok(privateAddress(ip), ip);
  for (const ip of ['8.8.8.8', '142.250.72.14', '2607:f8b0:4005::200e']) assert.ok(!privateAddress(ip), ip);
});

test('a matching document resolves to a public client', async () => {
  clearCache();
  const client = await resolveClient(ID, { validRedirect: valid, fetcher: async () => ({ client_id: ID, client_name: 'Gemini', redirect_uris: ['https://client.example/cb'] }) });
  assert.strictEqual(client.name, 'Gemini');
  assert.strictEqual(client.method, 'none');
});

test('mismatched ids, bad redirects and confidential clients are rejected', async () => {
  const cases = [
    [{ client_id: 'https://other.example/m.json', redirect_uris: ['https://x/cb'] }, /does not match/],
    [{ client_id: ID, redirect_uris: ['http://evil.example/cb'] }, /redirect_uris/],
    [{ client_id: ID, redirect_uris: ['https://x/cb'], token_endpoint_auth_method: 'private_key_jwt' }, /not supported/],
  ];
  for (const [doc, err] of cases) {
    clearCache();
    await assert.rejects(resolveClient(ID, { validRedirect: valid, fetcher: async () => doc }), err);
  }
});
