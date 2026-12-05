'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkForUpdate, latestTag } = require('../lib/update');

const LS = 'aaa\trefs/tags/v0.7.4\nbbb\trefs/tags/v0.10.0\nccc\trefs/tags/v0.9.9\nddd\trefs/tags/not-a-version\n';

test('latest tag is the highest semver, not the last or alphabetical', () => {
  assert.strictEqual(latestTag(LS), '0.10.0');
  assert.strictEqual(latestTag(''), null);
});

test('update offered only when newer, skipped for checkouts, opt-out and offline', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-upd-'));
  const list = async () => LS;
  assert.deepStrictEqual(await checkForUpdate({ version: '0.9.0', root, list, env: {} }), { current: '0.9.0', latest: '0.10.0' });
  assert.strictEqual(await checkForUpdate({ version: '0.10.0', root, list, env: {} }), null);
  assert.strictEqual(await checkForUpdate({ version: '0.9.0', root, list: async () => null, env: {} }), null); // offline
  assert.strictEqual(await checkForUpdate({ version: '0.9.0', root, list, env: { TETHER_NO_UPDATE_CHECK: '1' } }), null);
  fs.mkdirSync(path.join(root, '.git'));
  assert.strictEqual(await checkForUpdate({ version: '0.9.0', root, list, env: {} }), null); // git checkout
});
