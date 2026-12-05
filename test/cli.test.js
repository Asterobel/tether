'use strict';
require('./_env');
// The owner-facing commands: add / add-workspace / remove / list / tunnel, against a throwaway config file.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const BRIDGE = path.join(__dirname, '..', 'tether.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nb-cli-'));

function cli(home, ...args) {
  try {
    return { code: 0, out: execFileSync(process.execPath, [BRIDGE, ...args], { env: { ...process.env, TETHER_HOME: home }, encoding: 'utf8' }) };
  } catch (e) { return { code: e.status, out: `${e.stdout}${e.stderr}` }; }
}

test('add, list, remove and tunnel edit the config file', () => {
  const home = tmp();
  const proj = tmp();
  assert.match(cli(home, 'add', proj, '--name', 'demo', '--read-only').out, /Shared "demo"/);
  assert.match(cli(home, 'add', proj).out, /Already shared as "demo"/);
  const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.deepStrictEqual(cfg.projects.demo, { path: path.resolve(proj), readOnly: true });
  assert.match(cli(home, 'list').out, /demo.*read-only/);
  assert.match(cli(home, 'tunnel', 'tailscale').out, /Tunnel set to tailscale/);
  assert.match(cli(home, 'tunnel', 'ngrok', 'https://my-name.ngrok-free.app').out, /ngrok/);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).publicUrl, 'https://my-name.ngrok-free.app');
  assert.match(cli(home, 'remove', 'demo').out, /Stopped sharing "demo"/);
  assert.match(cli(home, 'list').out, /Nothing is shared yet/);
});

test('workspaces are added and removed; refused folders are explained', () => {
  const home = tmp();
  const parent = tmp();
  fs.mkdirSync(path.join(parent, 'site'));
  assert.match(cli(home, 'add-workspace', parent).out, /Every subfolder/);
  assert.match(cli(home, 'list').out, /site.*\(workspace\)/);
  assert.match(cli(home, 'remove', 'site').out, /comes from a workspace/);
  assert.match(cli(home, 'remove', parent).out, /Stopped sharing the workspace/);
  const refused = cli(home, 'add', os.homedir());
  assert.notStrictEqual(refused.code, 0);
  assert.match(refused.out, /home folder/);
  assert.match(cli(home, 'add', home).out, /tether's own settings/);
  assert.notStrictEqual(cli(home, 'frobnicate').code, 0);
});
