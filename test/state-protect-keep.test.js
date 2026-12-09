'use strict';
require('./_env');
// Item 2: removing the last sandboxed project must not strip the protection from the settings folder while another
// tether process (sharing it) is still running. The folder stays protected for good: owner-only, whatever happens.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const supLib = require('../lib/supervisor');
const { createSandbox } = require('../lib/sandbox');

const win = process.platform === 'win32';
const REPO = path.join(__dirname, '..');

test('removing the last project leaves ~/.tether protected while a second tether process is alive', { skip: !win }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-keep-'));
  const stateDir = path.join(base, 'state');
  const p1 = path.join(base, 'p1'); const p2 = path.join(base, 'p2');
  for (const d of [stateDir, p1, p2]) fs.mkdirSync(d);
  const sb = createSandbox({ stateDir });
  let other = null;
  try {
    await sb.ensure(p1);
    supLib.setPrivateJsonProtector(sb.descriptorProtector());
    const desc = path.join(stateDir, 'supervisor.json');
    supLib.writePrivateJson(desc, { token: 'SECRET' });
    // The second tether process: same settings folder, its own sandboxed project, alive for the whole test.
    other = spawn(process.execPath, ['-e', `
      const { createSandbox } = require(${JSON.stringify(path.join(REPO, 'lib', 'sandbox'))});
      createSandbox({ stateDir: ${JSON.stringify(stateDir)} }).ensure(${JSON.stringify(p2)}).then(() => { console.log('READY'); setInterval(() => {}, 1000); });
    `], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    await new Promise((resolve, reject) => {
      other.stdout.on('data', (d) => { if (String(d).includes('READY')) resolve(); });
      other.on('exit', () => reject(new Error('second process exited early')));
    });
    assert.strictEqual(Object.keys(sb.load().projects).length, 2);

    await sb.remove(); // every project, including the other process's: the last-project branch
    assert.strictEqual(Object.keys(sb.load().projects).length, 0);

    // A sandbox token (any capability SID) must still be refused on the folder and the descriptor.
    const exe = await sb.compile();
    const cap = 'S-1-5-21-1-2-3-4';
    const reader = `const fs=require('fs');const r=(f)=>{try{fs.readFileSync(f);return 'READ'}catch(e){return e.code}};` +
      `console.log(r(${JSON.stringify(desc)})+' '+(()=>{try{fs.readdirSync(${JSON.stringify(stateDir)});return 'LIST'}catch(e){return e.code}})())`;
    const out = execFileSync(exe, ['--cap', cap, '--cwd', p1, '--app', process.execPath, '--', process.execPath, '-e', reader], { encoding: 'utf8', windowsHide: true }).trim();
    assert.match(out, /^(EPERM|EACCES) (EPERM|EACCES)$/, `the sandbox can reach the settings folder after the last project was removed: ${out}`);
    // The owner is unaffected.
    assert.ok(fs.readFileSync(desc, 'utf8').includes('SECRET'));
    fs.writeFileSync(path.join(stateDir, 'owner.txt'), 'x');
    supLib.writePrivateJson(desc, { token: 'SECRET2' });
    assert.ok(fs.readFileSync(desc, 'utf8').includes('SECRET2'));
    assert.ok(other.exitCode === null, 'the second process is still running');
  } finally {
    if (other) other.kill();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
