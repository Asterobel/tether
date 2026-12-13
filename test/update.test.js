'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkForUpdate, latestTag, installCommand } = require('../lib/update');

const LS = 'aaa\trefs/tags/v0.7.4\nbbb\trefs/tags/v0.10.0\nccc\trefs/tags/v0.9.9\nddd\trefs/tags/not-a-version\n';

test('the self-update command allows the postinstall and uses npm.cmd on Windows', () => {
  const expected = (npm) =>
    `${npm} install -g --allow-git=root --allow-scripts=github:Asterobel/tether github:Asterobel/tether#v0.18.1`;
  assert.strictEqual(installCommand('0.18.1', 'win32'), expected('npm.cmd'));
  assert.strictEqual(installCommand('0.18.1', 'linux'), expected('npm'));
  assert.strictEqual(installCommand('0.18.1'), expected(process.platform === 'win32' ? 'npm.cmd' : 'npm'));
});

test('latest tag is the highest semver, not the last or alphabetical', () => {
  assert.strictEqual(latestTag(LS), '0.10.0');
  assert.strictEqual(latestTag(''), null);
});

test('update offered only when newer, skipped for checkouts, opt-out and offline', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-upd-'));
  const list = async () => LS;
  const notices = [];
  const manual = { version: '0.10.0', root, env: {}, onUnavailable: m => notices.push(m) };
  await checkForUpdate({ ...manual, list });
  assert.deepStrictEqual(notices, []);
  await checkForUpdate({ ...manual, list: async () => null });
  assert.match(notices.pop(), /connection/);
  assert.deepStrictEqual(await checkForUpdate({ version: '0.9.0', root, list, env: {} }), { current: '0.9.0', latest: '0.10.0' });
  assert.strictEqual(await checkForUpdate({ version: '0.10.0', root, list, env: {} }), null);
  assert.strictEqual(await checkForUpdate({ version: '0.9.0', root, list: async () => null, env: {} }), null); // offline
  assert.strictEqual(await checkForUpdate({ version: '0.9.0', root, list, env: { TETHER_NO_UPDATE_CHECK: '1' } }), null);
  fs.mkdirSync(path.join(root, '.git'));
  await checkForUpdate({ ...manual, list });
  assert.match(notices.pop(), /checkout/);
  assert.strictEqual(await checkForUpdate({ version: '0.9.0', root, list, env: {} }), null); // git checkout
});
