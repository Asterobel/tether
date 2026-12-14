'use strict';
require('./_env');
// Settings has a Skills group: Choose Skills opens the selector (select all, deselect, toggle one), and K on Home
// turns every skill off while keeping the selection.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { VScreen } = require('./helpers/vscreen');

const LOOPBACK = ['127', '0', '0', '1'].join('.');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
const DOWN = '\x1b[B';

test('Settings > Choose Skills selects and deselects skills; K switches them off and keeps the selection', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-sk-'));
  const homeDir = path.join(root, 'home');
  const proj = path.join(root, 'proj');
  const src = path.join(root, 'skills');
  for (const name of ['alpha', 'beta']) {
    fs.mkdirSync(path.join(src, name), { recursive: true });
    fs.writeFileSync(path.join(src, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} guidance\n---\n${name} body\n`);
  }
  fs.mkdirSync(homeDir); fs.mkdirSync(proj);
  const port = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, LOOPBACK, () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const cfgFile = path.join(homeDir, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ port, tunnel: 'none', updateCheck: false, sandbox: 'off', hub: false, projects: { proj }, skillSources: [src], skills: [] }));
  const readCfg = () => JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  const child = spawn(process.execPath, [path.join(__dirname, 'helpers', 'fake-tty.js'), '--tunnel', 'none', '--port', String(port)], { cwd: proj, env: { ...process.env, TERM: 'xterm-256color', TETHER_HOME: homeDir }, stdio: ['pipe', 'pipe', 'pipe'] });
  const vs = new VScreen({ rows: 40, columns: 120 });
  let raw = '';
  child.stdout.on('data', (d) => { raw += d; vs.write(d.toString()); });
  child.stderr.on('data', (d) => { raw += d; });
  const exited = new Promise((r) => child.on('exit', (c) => r(c)));
  const until = async (re, ms = 20_000, from = 0) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const text = strip(raw.slice(from));
      if (re.test(text)) return text;
      await sleep(50);
    }
    assert.fail(`timeout waiting for ${re}\n${strip(raw.slice(from))}`);
  };
  const waitFor = async (check, label, ms = 10_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (check()) return; await sleep(50); }
    assert.fail(`timeout waiting for ${label}\n${vs.visible().join('\n')}`);
  };
  try {
    await until(/Mode\s+\S/);
    await sleep(200);

    const palMark = raw.length;
    child.stdin.write('/');
    await until(/Skills for Gemini[\s\S]*Choose Skills/, 20_000, palMark);
    await sleep(200);
    const rows = vs.visible();
    const first = rows.findIndex((l) => /Add Folders/.test(l));
    const target = rows.findIndex((l) => /Choose Skills/.test(l));
    assert.ok(first >= 0 && target > first, 'Choose Skills is listed below the first Settings row');
    assert.strictEqual(target - 1, rows.findIndex((l) => /Skills for Gemini/.test(l)), 'the switch and the chooser sit together');
    for (let i = 0; i < target - first; i++) { child.stdin.write(DOWN); await sleep(40); }
    await sleep(150);

    const selMark = raw.length;
    child.stdin.write('\r');
    await until(/alpha[\s\S]*beta/, 20_000, selMark);
    child.stdin.write('a'); // select all
    await sleep(150);
    child.stdin.write('\r'); // save
    await waitFor(() => JSON.stringify(readCfg().skills) === '["alpha","beta"]', 'both skills selected');

    child.stdin.write('\x1b'); // close Settings
    await sleep(300);
    const offMark = raw.length;
    child.stdin.write('k');
    await waitFor(() => readCfg().skillsOn === false, 'skills switched off');
    await until(/Off \(2 selected\)/, 10_000, offMark);
    assert.deepStrictEqual(readCfg().skills, ['alpha', 'beta'], 'K keeps the selection');
    child.stdin.write('k');
    await waitFor(() => readCfg().skillsOn === true, 'skills switched back on');

    child.stdin.write('\x03');
    assert.strictEqual(await Promise.race([exited, sleep(10_000).then(() => 'timeout')]), 0);
  } finally {
    child.kill('SIGKILL');
    await sleep(300);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
