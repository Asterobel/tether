'use strict';
require('./_env');
// Item 1: tether and its sandbox must work when the owner's token has no INTERACTIVE SID (service, scheduled task, SSH),
// and must never fall back to running commands unsandboxed. A genuine BATCH/SERVICE/NETWORK token cannot be created
// without a password or admin rights, so the session is simulated: NoInteractive.exe runs the scenario under the real
// user token with S-1-5-4 switched to deny-only, and TETHER_SANDBOX_EXTRA_LOGON_SID names a SID that token still holds
// (NTLM Authentication, S-1-5-64-10) as the stand-in for the session's logon-type SID. The code path is the production one.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const { findCsc } = require('../lib/sandbox');

const win = process.platform === 'win32';
const REPO = path.join(__dirname, '..');
const STAND_IN = 'S-1-5-64-10'; // NTLM Authentication: held by the owner token, not needed for file access

const SCENARIO = `
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const REPO = ${JSON.stringify(REPO)};
const [D, probe] = process.argv.slice(2);
const out = {};
(async () => {
  const { createSandbox } = require(REPO + '/lib/sandbox');
  const sup = require(REPO + '/lib/supervisor');
  const home = process.env.TETHER_HOME, sb = createSandbox({ stateDir: home });
  const proj = path.join(D, 'proj'); fs.mkdirSync(proj, { recursive: true });
  const groups = execFileSync(path.join(process.env.SystemRoot, 'System32', 'whoami.exe'), ['/groups', '/fo', 'csv', '/nh']).toString();
  out.interactiveDenyOnly = /INTERACTIVE","[^"]*","[^"]*","[^"]*deny only/i.test(groups) || !/INTERACTIVE/.test(groups) || /INTERACTIVE.*deny/i.test(groups);
  try { await sb.protectSelf(); out.protectSelf = 'ok'; } catch (e) { out.protectSelf = 'ERR ' + e.message; }
  try { await sb.ensure(proj); out.ensure = 'ok'; } catch (e) { out.ensure = 'ERR ' + e.message; }
  try { await sb.wrap({ file: process.execPath, args: ['-e', '0'], options: {} }, proj, {}); out.wrap = 'ok'; } catch (e) { out.wrap = 'ERR ' + e.message; }
  if (out.ensure !== 'ok') { console.log(JSON.stringify(out)); return; }
  sup.setPrivateJsonProtector(sb.descriptorProtector());
  try { sup.writePrivateJson(path.join(home, 'supervisor.json'), { token: 'SECRET' }); out.descriptor = 'ok'; } catch (e) { out.descriptor = 'ERR ' + e.message; }
  try { out.ownerReadsDescriptor = fs.readFileSync(path.join(home, 'supervisor.json'), 'utf8').includes('SECRET'); } catch (e) { out.ownerReadsDescriptor = 'ERR ' + e.code; }
  try { fs.writeFileSync(path.join(home, 'owner-note.txt'), 'x'); fs.readdirSync(home); out.ownerWritesHome = true; } catch (e) { out.ownerWritesHome = 'ERR ' + e.code; }
  const run = async (file, args) => { const sp = await sb.wrap({ file, args, options: {} }, proj, {}); try { return execFileSync(sp.file, sp.args, { env: { ...process.env, ...sp.env }, stdio: 'pipe' }).toString().trim(); } catch (e) { return 'LAUNCH FAILED: exit ' + e.status + ' ' + String(e.stderr || '').trim() + String(e.stdout || '').trim(); } };
  const rd = (f) => 'try{require("fs").readFileSync(' + JSON.stringify(f) + ');console.log("READ")}catch(e){console.log(e.code)}';
  out.sandboxReadsDescriptor = await run(process.execPath, ['-e', rd(path.join(home, 'supervisor.json'))]);
  out.sandboxReadsConfig = await run(process.execPath, ['-e', rd(path.join(home, 'sandbox.json'))]);
  out.sandboxOpensProcess = (await run(probe, [String(process.pid), '0410', '0008'])).replace(/\\r?\\n/g, ' | ');
  out.check = (await sb.check()).ok;
  console.log(JSON.stringify(out));
})().catch((e) => { out.fatal = e.message; console.log(JSON.stringify(out)); });
`;

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-ni-'));
  const csc = findCsc();
  const probe = path.join(base, 'ProcProbe.exe');
  const wrapper = path.join(base, 'NoInteractive.exe');
  execFileSync(csc, ['/nologo', `/out:${probe}`, path.join(__dirname, 'helpers', 'ProcProbe.cs')], { windowsHide: true });
  execFileSync(csc, ['/nologo', `/out:${wrapper}`, path.join(__dirname, 'helpers', 'NoInteractive.cs')], { windowsHide: true });
  const script = path.join(base, 'scenario.js');
  fs.writeFileSync(script, SCENARIO);
  fs.mkdirSync(path.join(base, 'home'));
  return { base, probe, wrapper, script };
}

function runUnderNoInteractive(env, extraSid) {
  const home = path.join(env.base, extraSid ? 'home-a' : 'home-b');
  fs.mkdirSync(home, { recursive: true });
  const q = (s) => `"${s}"`;
  const childEnv = { ...process.env, TETHER_HOME: home };
  delete childEnv.TETHER_SANDBOX_EXTRA_LOGON_SID;
  if (extraSid) childEnv.TETHER_SANDBOX_EXTRA_LOGON_SID = extraSid;
  return new Promise((resolve, reject) => {
    execFile(env.wrapper, [q(process.execPath), q(env.script), q(path.join(env.base, extraSid ? 'work-a' : 'work-b')), q(env.probe)], { env: childEnv, windowsHide: true, timeout: 150_000 }, (err, stdout, stderr) => {
      const line = String(stdout).trim().split(/\r?\n/).pop();
      try { resolve(JSON.parse(line)); } catch { reject(new Error(`no result (${err && err.message}): ${stdout}\n${stderr}`)); }
    });
  });
}

test('non-interactive: with a logon-type SID other than INTERACTIVE the sandbox works, the owner keeps ~/.tether, and children stay denied', { skip: !win }, async () => {
  const env = setup();
  try {
    const r = await runUnderNoInteractive(env, STAND_IN);
    assert.strictEqual(r.fatal, undefined, JSON.stringify(r));
    assert.strictEqual(r.protectSelf, 'ok', JSON.stringify(r));
    assert.strictEqual(r.ensure, 'ok', JSON.stringify(r));
    assert.strictEqual(r.wrap, 'ok');
    assert.strictEqual(r.descriptor, 'ok', JSON.stringify(r));
    assert.strictEqual(r.ownerReadsDescriptor, true, 'the owner must keep access to its own descriptor');
    assert.strictEqual(r.ownerWritesHome, true, 'the owner must not be locked out of its state folder');
    assert.match(r.sandboxReadsDescriptor, /EPERM|EACCES/);
    assert.match(r.sandboxReadsConfig, /EPERM|EACCES/);
    assert.match(r.sandboxOpensProcess, /proc=ERR5/);
    assert.strictEqual(r.check, true, 'tether sandbox check passes');
  } finally { fs.rmSync(env.base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test('non-interactive: a token with no usable logon-type SID is refused (fail closed), never run unsandboxed', { skip: !win }, async () => {
  const env = setup();
  try {
    const r = await runUnderNoInteractive(env, null);
    assert.match(r.protectSelf, /^ERR .*no logon-type SID/, JSON.stringify(r));
    assert.match(r.ensure, /^ERR /, JSON.stringify(r));
    assert.match(r.wrap, /^ERR /, 'wrap must refuse rather than hand back an unsandboxed command');
  } finally { fs.rmSync(env.base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});
