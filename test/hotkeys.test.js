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
const { VScreen } = require('./helpers/vscreen');

const LOOPBACK = ['127', '0', '0', '1'].join('.');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');

async function checkHotkeys(hub) {
  const mode = hub ? 'hub worker' : 'standalone';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-hk-'));
  const homeDir = path.join(root, 'home');
  const proj = path.join(root, 'proj');
  fs.mkdirSync(homeDir); fs.mkdirSync(proj);
  const port = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, LOOPBACK, () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  fs.writeFileSync(path.join(homeDir, 'config.json'), JSON.stringify({ port, tunnel: 'none', updateCheck: false, sandbox: 'off', hub, projects: { proj } }));
  const child = spawn(process.execPath, [path.join(__dirname, 'helpers', 'fake-tty.js'), '--tunnel', 'none', '--port', String(port)], { cwd: proj, env: { ...process.env, TETHER_ALTSCREEN: '0', TETHER_HOME: homeDir }, stdio: ['pipe', 'pipe', 'pipe'] });
  const vs = new VScreen({ rows: 30, columns: 100 });
  let raw = '';
  child.stdout.on('data', (d) => { raw += d; vs.write(d.toString()); });
  child.stderr.on('data', (d) => { raw += d; });
  const exited = new Promise((r) => child.on('exit', (c) => r(c)));
  const until = async (re, ms = 20_000, sliceFrom = 0) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const text = strip(raw.slice(sliceFrom));
      if (re.test(text)) return text;
      await sleep(50);
    }
    assert.fail(`${mode}: timeout waiting for ${re}\n${strip(raw.slice(sliceFrom))}`);
  };
  const lines = () => vs.all().filter(Boolean);
  const visible = () => vs.visible().join('\n');
  try {
    await until(/Mode\s+\S/);
    await sleep(200);
    assert.match(strip(raw), /\/ for commands.*u to switch project.*p to pause.*h for help.*ctrl\+c to quit/);
    const home = lines();

    // Right-click (SGR mouse button 2), bracketed paste containing 'a', burst paste, and bare 'a' never add a project
    const noAddMark = raw.length;
    child.stdin.write('\x1b[<2;10;5M');
    child.stdin.write('\x1b[200~add a folder\x1b[201~');
    child.stdin.write('some pasted text with a');
    child.stdin.write('a');
    await sleep(250);
    assert.doesNotMatch(strip(raw.slice(noAddMark)), /Add folder/);
    assert.deepStrictEqual(lines(), home, `${mode}: right-click, paste, and bare a do nothing on home`);

    // Command palette opens with `/` and closes cleanly with Esc (T3 Code hidden by default; Settings shown)
    const palMark = raw.length;
    child.stdin.write('/');
    await until(/Commands[\s\S]*Add folder[\s\S]*Approval mode/, 20_000, palMark);
    assert.doesNotMatch(strip(raw.slice(palMark)), /T3 Code setup/, `${mode}: T3 Code setup hidden in palette when disabled`);
    child.stdin.write('\x1b');
    await sleep(200);
    assert.deepStrictEqual(lines(), home, `${mode}: Esc restores home after command palette`);

    const before = raw.length;
    child.stdin.write('h'); // one keystroke, no Enter
    await until(/Session[\s\S]*esc to close/, 20_000, before);
    assert.match(strip(raw), /Supervisor\s+127\.0\.0\.1:\d+/);
    assert.match(strip(raw), /Config\s+\S+config\.json/);
    child.stdin.write('\x1b'); // esc closes help
    await sleep(200);
    assert.match(raw.slice(before), /\x1b\[\d+A\x1b\[0J/, 'the overlay is erased with cursor-up + clear');
    assert.deepStrictEqual(lines(), home, `${mode}: Esc restores home after help`);

    const bareMark = raw.length;
    child.stdin.write('c');
    await sleep(250);
    assert.doesNotMatch(strip(raw.slice(bareMark)), /\bConnect\b|│ http|Code\s+[A-Z0-9]{5}-[A-Z0-9]{5}/);
    assert.deepStrictEqual(lines(), home, `${mode}: bare c does nothing on the home screen`);

    const enterHelpMark = raw.length;
    child.stdin.write('h');
    await until(/Session[\s\S]*esc to close/, 20_000, enterHelpMark);
    const enterConnectMark = raw.length;
    child.stdin.write('c');
    const connectText = await until(/Connect[\s\S]*│ http:\/\/127\.0\.0\.1:\d+\/mcp/, 20_000, enterConnectMark);
    assert.match(connectText, /Code\s+[A-Z0-9]{5}-[A-Z0-9]{5}/);
    if (hub) assert.match(connectText, /Dedicated\s+http:\/\/127\.0\.0\.1:\d+\/s\/[^/\s]+\/mcp/);
    else assert.doesNotMatch(connectText, /Dedicated/);
    assert.doesNotMatch(connectText, /ReferenceError|currentCode|publicUrl/);
    child.stdin.write('\r');
    await sleep(200);
    assert.deepStrictEqual(lines(), home, `${mode}: Enter closes connect and help without stray overlays`);

    const helpMark = raw.length;
    child.stdin.write('h');
    await until(/Session[\s\S]*esc to close/, 20_000, helpMark);
    const nestedMark = raw.length;
    child.stdin.write('c');
    await until(/Connect[\s\S]*│ http:\/\/127\.0\.0\.1:\d+\/mcp/, 20_000, nestedMark);
    const backMark = raw.length;
    child.stdin.write('\x1b');
    await until(/Session[\s\S]*esc to close/, 20_000, backMark);
    assert.match(visible(), /Session[\s\S]*esc to close/, `${mode}: Esc from connect returns to help`);
    assert.doesNotMatch(visible(), /\bConnect\b/);
    child.stdin.write('\x1b');
    await sleep(200);
    assert.deepStrictEqual(lines(), home, `${mode}: second Esc restores home without stray overlays`);
    assert.doesNotMatch(visible(), /\bConnect\b|^Session$/m);

    child.stdin.write('p');
    await until(/\u25cb paused/);
    assert.match(strip(raw), /\u25cb paused/);
    assert.match(strip(raw), /r to resume/);
    child.stdin.write('\x03'); // ctrl+c in raw mode
    assert.strictEqual(await Promise.race([exited, sleep(10_000).then(() => 'timeout')]), 0, `${mode}: Ctrl+C exits cleanly`);
  } finally {
    child.kill('SIGKILL');
    await sleep(300);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

test('raw hotkeys: h opens help and esc closes it (erased), c connects only from help, p pauses, ctrl+c quits', async () => {
  await checkHotkeys(true);
  await checkHotkeys(false);
});
