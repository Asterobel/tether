'use strict';
require('./_env');
// S2: descriptors (supervisor*.json, hub.json) written while a sandboxed command is already running must never be
// readable by it, not even for the moment between the rename and an ACL step.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const supLib = require('../lib/supervisor');
const { createSandbox } = require('../lib/sandbox');

const win = process.platform === 'win32';

const READER = `
const fs = require('fs');
const files = JSON.parse(process.argv[1]);
const until = Date.now() + Number(process.argv[2]);
let leaks = 0, denied = 0, missing = 0, reads = 0;
while (Date.now() < until) {
  for (const f of files) {
    reads++;
    try { fs.readFileSync(f, 'utf8'); leaks++; } catch (e) { if (e.code === 'ENOENT') missing++; else denied++; }
  }
}
console.log(JSON.stringify({ leaks, denied, missing, reads }));
`;

test('S2: descriptors written while a sandboxed reader loops are never readable by it', { skip: !win }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-s2-'));
  const stateDir = path.join(base, 'state');
  const proj = path.join(base, 'proj');
  fs.mkdirSync(stateDir); fs.mkdirSync(proj);
  const sb = createSandbox({ stateDir });
  try {
    await sb.ensure(proj); // protects stateDir (this is what a running sandboxed command sees)
    // Wire it exactly as tether.js does.
    if (supLib.setPrivateJsonProtector && sb.descriptorProtector) supLib.setPrivateJsonProtector(sb.descriptorProtector());
    const targets = ['hub.json', 'supervisor.json', 'supervisor-other.json'].map((n) => path.join(stateDir, n));
    for (const t of targets) supLib.writePrivateJson(t, { token: 'seed' });
    // The descriptor itself must carry the deny-read ACEs (not only rely on the folder's): the old code replaced them
    // with a bare `user:(F)` via /inheritance:r.
    const sid = Object.values(sb.load().projects)[0].sid;
    const aclOf = (f) => execFileSync(path.join(process.env.SystemRoot, 'System32', 'icacls.exe'), [f], { encoding: 'utf8', windowsHide: true });
    const seedAcl = aclOf(targets[0]);
    assert.match(seedAcl, new RegExp(`${sid}:\\((DENY|N)\\)`), `descriptor lacks the capability-SID deny ACE:\n${seedAcl}`);
    const runReader = async (ms) => {
      const spec = await sb.wrap({ file: process.execPath, args: ['-e', READER, JSON.stringify(targets), String(ms)], options: {} }, proj, {});
      return new Promise((resolve, reject) => {
        require('node:child_process').execFile(spec.file, spec.args, { env: { ...process.env, ...spec.env }, windowsHide: true, timeout: 60_000 }, (err, out) => err ? reject(err) : resolve(JSON.parse(out.trim().split('\n').pop())));
      });
    };
    const first = await runReader(300);
    assert.strictEqual(first.leaks, 0, `a freshly written descriptor was readable by a sandboxed command: ${JSON.stringify(first)}`);
    const reader = runReader(6000);
    await new Promise((r) => setTimeout(r, 1500)); // reader is running
    for (let i = 0; i < 25; i++) {
      for (const t of targets) supLib.writePrivateJson(t, { token: `secret-${i}`, i });
      await new Promise((r) => setTimeout(r, 60));
    }
    const res = await reader;
    assert.ok(res.reads > 1000, `reader must have been busy: ${JSON.stringify(res)}`);
    assert.strictEqual(res.leaks, 0, `sandboxed reader read a descriptor while it was being rewritten: ${JSON.stringify(res)}`);
    for (const t of targets) assert.match(aclOf(t), new RegExp(`${sid}:\\((DENY|N)\\)`), `rewritten descriptor ${path.basename(t)} lost its deny ACE`);
    // The owner can still read the final content, and no temp files were left.
    assert.strictEqual(JSON.parse(fs.readFileSync(targets[0], 'utf8')).token, 'secret-24');
    assert.deepStrictEqual(fs.readdirSync(stateDir).filter((n) => n.endsWith('.tmp')), []);
  } finally {
    supLib.setPrivateJsonProtector && supLib.setPrivateJsonProtector(null);
    try { await sb.remove(); } catch {}
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch {}
  }
});

test('S2: writePrivateJson fails closed (throws, leaves no file) when the ACL step fails', { skip: !win }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-s2f-'));
  try {
    const target = path.join(dir, 'x.json');
    supLib.setPrivateJsonProtector(() => { throw new Error('stamp failed'); });
    assert.throws(() => supLib.writePrivateJson(target, { token: 't' }), /stamp failed/);
    assert.strictEqual(fs.existsSync(target), false, 'no descriptor may be published when protection failed');
    assert.deepStrictEqual(fs.readdirSync(dir), [], 'temp file must be removed');
  } finally {
    supLib.setPrivateJsonProtector(null);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('S2: without sandbox protection the descriptor is owner-only (icacls, errors propagate)', { skip: !win }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-s2o-'));
  try {
    const target = path.join(dir, 'y.json');
    supLib.setPrivateJsonProtector(null);
    supLib.writePrivateJson(target, { token: 't' });
    const acl = execFileSync('icacls', [target], { encoding: 'utf8', windowsHide: true });
    assert.doesNotMatch(acl, /\(I\)/, `inherited entries must be gone:\n${acl}`);
    assert.strictEqual(JSON.parse(fs.readFileSync(target, 'utf8')).token, 't');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
