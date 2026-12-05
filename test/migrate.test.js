'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { migrateStateDir } = require('../lib/migrate');

test('old ~/.neon-bridge moves to ~/.tether and the saved credential path follows', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-mig-'));
  const old = path.join(home, '.neon-bridge');
  fs.mkdirSync(path.join(old, 'cloudflare'), { recursive: true });
  fs.writeFileSync(path.join(old, 'cloudflare', 't.json'), '{}');
  fs.writeFileSync(path.join(old, 'config.json'), JSON.stringify({ tunnel: 'cloudflare', cloudflareTunnel: { id: 'x', credentialsFile: path.join(old, 'cloudflare', 't.json') } }));
  assert.strictEqual(migrateStateDir(home, {}), path.join(home, '.tether'));
  assert.ok(!fs.existsSync(old));
  const cfg = JSON.parse(fs.readFileSync(path.join(home, '.tether', 'config.json'), 'utf8'));
  assert.strictEqual(cfg.cloudflareTunnel.credentialsFile, path.join(home, '.tether', 'cloudflare', 't.json'));
  assert.ok(fs.existsSync(cfg.cloudflareTunnel.credentialsFile));
  assert.strictEqual(migrateStateDir(home, {}), null); // only once
  assert.strictEqual(migrateStateDir(home, { TETHER_HOME: 'x' }), null);
});
