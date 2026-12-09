'use strict';
require('./_env');
// Single-keystroke hotkeys on a (fake) terminal: no Enter needed, help is an inline overlay that erases itself.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const LOOPBACK = ['127', '0', '0', '1'].join('.');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');

test('raw hotkeys: h opens help and any key closes it (erased), c prints the connect block, p pauses, ctrl+c quits', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-hk-'));
  const home = path.join(root, 'home');
  const proj = path.join(root, 'proj');
  fs.mkdirSync(home); fs.mkdirSync(proj);
  const port = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, LOOPBACK, () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ port, tunnel: 'none', updateCheck: false, sandbox: 'off', projects: { proj } }));
  const child = spawn(process.execPath, [path.join(__dirname, 'helpers', 'fake-tty.js'), '--tunnel', 'none', '--port', String(port)], { cwd: proj, env: { ...process.env, TETHER_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
  let raw = '';
  child.stdout.on('data', (d) => { raw += d; });
  child.stderr.on('data', (d) => { raw += d; });
  const exited = new Promise((r) => child.on('exit', (c) => r(c)));
  const until = async (re, ms = 20_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (re.test(strip(raw))) return; await sleep(50); } assert.fail(`timeout waiting for ${re}\n${strip(raw)}`); };
  try {
    await until(/\bmode\s+\S/);
    assert.match(strip(raw), /h help {2}· {2}a add folder {2}· {2}ctrl\+c quit/);
    const before = raw.length;
    child.stdin.write('h'); // one keystroke, no Enter
    await until(/Session[\s\S]*any key/);
    assert.match(strip(raw), /supervisor\s+127\.0\.0\.1:\d+/);
    assert.match(strip(raw), /config\s+\S+config\.json/);
    child.stdin.write('x'); // any key closes
    await sleep(200);
    assert.match(raw.slice(before), /\x1b\[\d+A\x1b\[0J/, 'the overlay is erased with cursor-up + clear');
    const mark = raw.length;
    child.stdin.write('c');
    await sleep(300);
    assert.match(strip(raw.slice(mark)), /url\s+http:\/\/127\.0\.0\.1:\d+\/mcp/);
    assert.match(strip(raw.slice(mark)), /code\s+[A-Z0-9]{5}-[A-Z0-9]{5}/);
    child.stdin.write('p');
    await until(/status\s+paused/);
    assert.match(strip(raw), /\u23f8 session: proj/);
    assert.match(strip(raw), /r resume/);
    child.stdin.write('\x03'); // ctrl+c in raw mode
    assert.strictEqual(await Promise.race([exited, sleep(10_000).then(() => 'timeout')]), 0);
  } finally {
    child.kill('SIGKILL');
    await sleep(300);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
