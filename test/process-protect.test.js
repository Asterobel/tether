'use strict';
require('./_env');
// S1: a sandboxed command runs as the same user at Medium integrity, and a write-restricted token does not restrict
// reads, so it could OpenProcess(PROCESS_VM_READ) on the tether process and scrape every token. Every tether node
// process must therefore carry a DACL the sandbox token cannot use. These tests use the real launcher and real processes.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { createSandbox, findCsc } = require('../lib/sandbox');

const win = process.platform === 'win32';
const REPO = path.join(__dirname, '..');
const PROBE_SRC = path.join(__dirname, 'helpers', 'ProcProbe.cs');
const VM_READ_QUERY = '0410'; // PROCESS_VM_READ | PROCESS_QUERY_INFORMATION

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-pp-'));
  const stateDir = path.join(base, 'state');
  const proj = path.join(base, 'proj');
  fs.mkdirSync(stateDir); fs.mkdirSync(proj);
  const probe = path.join(base, 'ProcProbe.exe');
  execFileSync(findCsc(), ['/nologo', `/out:${probe}`, PROBE_SRC], { windowsHide: true });
  return { base, stateDir, proj, probe, sb: createSandbox({ stateDir }) };
}

/** A real node process that runs `body` (with `sandbox` bound to a sandbox on stateDir), prints its pid and stays alive. */
function startTetherLike(stateDir, body) {
  const code = `const { createSandbox } = require(${JSON.stringify(path.join(REPO, 'lib', 'sandbox.js'))});
    const sandbox = createSandbox({ stateDir: ${JSON.stringify(stateDir)} });
    (async () => { ${body}; console.log('READY ' + process.pid); setInterval(() => {}, 1000); })().catch((e) => { console.log('FAILED ' + e.message); process.exit(1); });`;
  const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  return new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (d) => { out += d; const m = /READY (\d+)/.exec(out); if (m) resolve({ child, pid: Number(m[1]) }); });
    child.on('exit', () => reject(new Error(`child exited early: ${out}`)));
    setTimeout(() => reject(new Error(`child did not become ready: ${out}`)), 60_000);
  });
}

async function sandboxedProbe(env, pid) {
  const spec = await env.sb.wrap({ file: env.probe, args: [String(pid), VM_READ_QUERY, '0002'], options: {} }, env.proj, {});
  return execFileSync(spec.file, spec.args, { env: { ...process.env, ...spec.env }, windowsHide: true }).toString();
}
const ownerProbe = (env, pid) => execFileSync(env.probe, [String(pid), VM_READ_QUERY, '0002'], { windowsHide: true }).toString();

// Must stay first: once this process has used the sandbox it is protected itself, and so is every child it starts.
test('S1: an unprotected node process is readable by the sandbox (the defect this guards against)', { skip: !win }, async () => {
  const env = setup();
  let victim = null;
  try {
    victim = await startTetherLike(env.stateDir, '');
    const out = await sandboxedProbe(env, victim.pid);
    assert.match(out, /proc=OK/, `baseline: without protection the sandbox opens the process:\n${out}`);
  } finally {
    if (victim) victim.child.kill();
    fs.rmSync(env.base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('S1: a sandboxed command cannot open a protected tether process for memory reads', { skip: !win }, async () => {
  const env = setup();
  let victim = null;
  try {
    // The tether-like process protects itself exactly as tether does when it uses the sandbox.
    victim = await startTetherLike(env.stateDir, 'await sandbox.protectSelf()');
    const denied = await sandboxedProbe(env, victim.pid);
    assert.match(denied, /proc=ERR5\b/, `sandboxed OpenProcess(0x0410) must be access denied:\n${denied}`);
    // The owner's own tools still work.
    assert.match(ownerProbe(env, victim.pid), /proc=OK/, 'the non-sandboxed owner must still open the process');
    const tl = execFileSync('tasklist', ['/FI', `PID eq ${victim.pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true }).toString();
    assert.match(tl, new RegExp(`"${victim.pid}"`), 'tasklist must still see the process');
    // And the denial must not depend on the probe asking for exactly 0x0410: no read or write-DAC style access at all.
    for (const access of ['0010', '0400', '0020', '0008', '00040000', '001fffff']) {
      const spec = await env.sb.wrap({ file: env.probe, args: [String(victim.pid), access, '0002'], options: {} }, env.proj, {});
      const out = execFileSync(spec.file, spec.args, { env: { ...process.env, ...spec.env }, windowsHide: true }).toString();
      assert.match(out, /proc=ERR5\b/, `access ${access} must be denied:\n${out}`);
    }
  } finally {
    if (victim) victim.child.kill();
    fs.rmSync(env.base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('S1: sandbox.ensure() protects the calling process before any sandboxed child can exist', { skip: !win }, async () => {
  const env = setup();
  let victim = null;
  try {
    victim = await startTetherLike(env.stateDir, `await sandbox.ensure(${JSON.stringify(env.proj)})`);
    const denied = await sandboxedProbe(env, victim.pid);
    assert.match(denied, /proc=ERR5\b/, `run_command path must protect the process:\n${denied}`);
  } finally {
    if (victim) victim.child.kill();
    fs.rmSync(env.base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('S1: the protection fails closed (refuses) when the helper cannot protect the process', { skip: !win }, async () => {
  const env = setup();
  try {
    const exe = await env.sb.compile();
    assert.throws(() => execFileSync(exe, ['protect-process', '--pid', '999999'], { stdio: 'pipe', windowsHide: true }), /OpenProcess/);
    assert.throws(() => execFileSync(exe, ['protect-process', '--pid', 'abc'], { stdio: 'pipe', windowsHide: true }), /bad --pid/);
  } finally {
    fs.rmSync(env.base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

// Item 4: the thread objects of the tether process carry the same protection, including threads created afterwards.
test('S1: sandboxed OpenThread with read and query masks is denied on every thread, old and new; the owner is not', { skip: !win }, async () => {
  const env = setup();
  let victim = null;
  try {
    // A worker thread is started after the process protected itself; libuv threads appear on the first fs call.
    victim = await startTetherLike(env.stateDir, `await sandbox.protectSelf();
      new (require('worker_threads').Worker)('setInterval(() => {}, 1000)', { eval: true });
      require('fs').readFile(__filename, () => {});
      await new Promise((r) => setTimeout(r, 1500))`);
    for (const [name, mask] of [['THREAD_GET_CONTEXT', '0008'], ['THREAD_QUERY_INFORMATION', '0040'], ['THREAD_QUERY_LIMITED_INFORMATION', '0800'], ['THREAD_SUSPEND_RESUME', '0002'], ['THREAD_SET_CONTEXT', '0010'], ['READ_CONTROL', '00020000']]) {
      const spec = await env.sb.wrap({ file: env.probe, args: [String(victim.pid), '0800', mask], options: {} }, env.proj, {});
      const sb = execFileSync(spec.file, spec.args, { env: { ...process.env, ...spec.env }, windowsHide: true }).toString();
      const [, opened, total] = /threads=(\d+)\/(\d+)/.exec(sb);
      assert.ok(Number(total) >= 5, `the process should have several threads: ${sb}`);
      assert.strictEqual(opened, '0', `${name}: sandbox opened ${opened}/${total} threads`);
      const own = execFileSync(env.probe, [String(victim.pid), '0800', mask], { windowsHide: true }).toString();
      const [, o2, t2] = /threads=(\d+)\/(\d+)/.exec(own);
      assert.strictEqual(o2, t2, `${name}: the owner must open every thread (${own})`);
    }
  } finally {
    if (victim) victim.child.kill();
    fs.rmSync(env.base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
