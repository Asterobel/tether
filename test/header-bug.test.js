'use strict';
require('./_env');
// The running screen must describe the policy that is really in force. Old bug: the startup line printed
// "(every build/test run needs your approval here)" from the legacy settings.approveTasks flag, even in auto mode.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const BRIDGE = path.join(__dirname, '..', 'tether.js');
const LOOPBACK = ['127', '0', '0', '1'].join('.');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

async function screenFor(mode) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-hb-'));
  const home = path.join(root, 'home');
  const proj = path.join(root, 'proj');
  fs.mkdirSync(home); fs.mkdirSync(proj);
  const port = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, LOOPBACK, () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ port, tunnel: 'none', updateCheck: false, sandbox: 'off', mode, projects: { proj } }));
  const child = spawn(process.execPath, [BRIDGE, '--tunnel', 'none', '--port', String(port)], { cwd: proj, env: { ...process.env, TETHER_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  try {
    const end = Date.now() + 25_000;
    while (Date.now() < end && !/\bcode\s+[A-Z0-9-]{4,}|Ready\./.test(strip(out))) await sleep(100);
    await sleep(300);
    return strip(out);
  } finally {
    child.kill('SIGTERM'); await sleep(500); child.kill('SIGKILL');
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

test('auto mode never claims builds need approval; ask mode says ask', async () => {
  const auto = await screenFor('auto');
  assert.doesNotMatch(auto, /needs your approval/, auto);
  assert.match(auto, /mode\s+auto/, auto);
  const ask = await screenFor('ask');
  assert.doesNotMatch(ask, /needs your approval/, ask);
  assert.match(ask, /mode\s+ask/, ask);
});
