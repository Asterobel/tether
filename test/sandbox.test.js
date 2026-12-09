'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const S = require('../lib/sandbox');

const win = process.platform === 'win32';
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test('capability SIDs have the S-1-5-21-a-b-c-d shape and are random', () => {
  const a = S.newCapSid();
  const b = S.newCapSid();
  assert.match(a, /^S-1-5-21-\d{1,10}-\d{1,10}-\d{1,10}-\d{1,10}$/);
  assert.ok(S.SID_RE.test(a));
  assert.notEqual(a, b);
  for (const part of a.split('-').slice(4)) assert.ok(Number(part) <= 0xFFFFFFFF);
  assert.ok(!S.SID_RE.test('S-1-5-21-1-2-3'));
  assert.ok(!S.SID_RE.test('S-1-5-18'));
  assert.ok(!S.SID_RE.test('S-1-5-21-1-2-3-4; calc'));
});

test('project keys are normalized and the sandbox is Windows-only', async () => {
  const d = tmp('tether-sb-');
  assert.equal(S.normalizeRoot(d), S.normalizeRoot(path.join(d, '.', 'x', '..')));
  const sb = S.createSandbox({ stateDir: tmp('tether-sb-state-'), platform: 'linux' });
  assert.equal(sb.supported(), false);
  assert.equal(sb.active({ sandbox: 'auto' }), false);
  await assert.rejects(() => sb.ensure(d), /only available on Windows/);
  const w = S.createSandbox({ stateDir: tmp('tether-sb-state-'), platform: 'win32' });
  assert.equal(w.active({ sandbox: 'auto' }), true);
  assert.equal(w.active({}), true);
  assert.equal(w.active({ sandbox: 'off' }), false);
  const c = (await sb.check()).ok;
  assert.equal(c, false);
});

test('sandbox: build, grant, deny writes elsewhere, exit codes, quoting, kill-on-close (Windows only)', { skip: !win }, async () => {
  const stateDir = tmp('tether-sb-state-');
  const sb = S.createSandbox({ stateDir });
  const A = tmp('tether-sb-A-');
  const B = tmp('tether-sb-B-');
  try {
    const info = await sb.ensure(A);
    assert.match(path.basename(info.exe), /^tether-sandbox-[0-9a-f]{12}\.exe$/);
    assert.ok(fs.existsSync(info.tmp));
    // state persists, and a second instance reuses the same SID and exe
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'sandbox.json'), 'utf8'));
    assert.equal(state.projects[S.normalizeRoot(A)].sid, info.sid);
    assert.equal(state.exe.name, path.basename(info.exe));
    const again = await S.createSandbox({ stateDir }).ensure(A);
    assert.equal(again.sid, info.sid);
    assert.equal(again.exe, info.exe);
    // a tampered launcher is rebuilt, never run
    fs.appendFileSync(info.exe, 'x');
    const rebuilt = await S.createSandbox({ stateDir }).compile();
    assert.equal(rebuilt, info.exe);
    assert.ok(spawnSync(rebuilt, ['version']).stdout.toString().startsWith('tether-sandbox'));

    const script = path.join(A, 't.js');
    fs.writeFileSync(script, [
      'const fs = require("fs"); const path = require("path");',
      'const t = (d) => { try { fs.writeFileSync(path.join(d, "f.txt"), "x"); return "ok"; } catch (e) { return e.code; } };',
      'console.log(JSON.stringify({ a: t(process.argv[2]), b: t(process.argv[3]), tmp: t(process.env.TEMP), args: process.argv.slice(4) }));',
      'process.exit(4);',
    ].join('\n'));
    const weird = ['plain', 'with space', 'quote"inside', 'back\\slash', 'trail\\', 'trail space\\', '', 'a"b c\\"d', '--cap'];
    const wrapped = await sb.wrap({ file: process.execPath, args: [script, A, B, ...weird], options: {} }, A, {});
    const r = spawnSync(wrapped.file, wrapped.args, { cwd: A, env: { ...process.env, ...wrapped.env }, encoding: 'utf8' });
    assert.equal(r.status, 4, r.stderr + r.stdout);
    const out = JSON.parse(r.stdout);
    assert.equal(out.a, 'ok');
    assert.match(out.b, /^(EPERM|EACCES)$/);
    assert.equal(out.tmp, 'ok'); // the private temp folder
    assert.deepEqual(out.args, weird); // command-line quoting round-trips
    assert.ok(!fs.existsSync(path.join(B, 'f.txt')));
    assert.ok(fs.existsSync(path.join(A, 'f.txt')));
    // quoting as the launcher computes it
    const q = spawnSync(info.exe, ['quote', '--', ...weird], { encoding: 'utf8' });
    assert.equal(q.stdout, 'plain "with space" "quote\\"inside" back\\slash trail\\ "trail space\\\\" "" "a\\"b c\\\\\\"d" --cap');

    // the launcher refuses a bad SID
    const bad = spawnSync(info.exe, ['--cap', 'S-1-5-18', '--cwd', A, '--', process.execPath, '-v'], { encoding: 'utf8' });
    assert.equal(bad.status, S.LAUNCHER_ERROR);
    assert.match(bad.stderr, /not a capability SID/);

    // killing the launcher takes the whole tree with it (kill-on-close job)
    const pidFile = path.join(A, 'pid.txt');
    const sleeper = path.join(A, 'sleep.js');
    fs.writeFileSync(sleeper, `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000);`);
    const w2 = await sb.wrap({ file: process.execPath, args: [sleeper], options: {} }, A, {});
    const child = spawn(w2.file, w2.args, { cwd: A, stdio: 'ignore', env: { ...process.env, ...w2.env } });
    for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await new Promise((r2) => setTimeout(r2, 100));
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(pid > 0);
    process.kill(pid, 0); // alive
    child.kill();
    let gone = false;
    for (let i = 0; i < 50 && !gone; i++) { try { process.kill(pid, 0); await new Promise((r2) => setTimeout(r2, 100)); } catch { gone = true; } }
    assert.ok(gone, 'the sandboxed grandchild was still running after the launcher died');

    // .cmd files go through cmd.exe with the exact command line
    const cmdFile = path.join(A, 'echo args.cmd');
    fs.writeFileSync(cmdFile, '@echo off\r\necho got %1 %2\r\n');
    const comspec = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe';
    const w3 = await sb.wrap({ file: comspec, args: ['/d', '/s', '/c', `""${cmdFile}" "x y" "z""`], options: { windowsVerbatimArguments: true } }, A, {});
    const r3 = spawnSync(w3.file, w3.args, { cwd: A, env: { ...process.env, ...w3.env }, encoding: 'utf8' });
    assert.match(r3.stdout, /got "x y" "z"/, r3.stderr);

    // read-only projects get no write access to the project folder
    const R = tmp('tether-sb-R-');
    const ro = await sb.wrap({ file: process.execPath, args: ['-v'], options: {} }, R, { readOnly: true });
    const rs = JSON.parse(fs.readFileSync(path.join(stateDir, 'sandbox.json'), 'utf8')).projects[S.normalizeRoot(R)];
    assert.ok(!rs.granted.includes(S.normalizeRoot(R)));
    assert.ok(spawnSync(ro.file, ro.args, { cwd: R, encoding: 'utf8' }).stdout.startsWith('v'));

    // remove revokes: the same SID can no longer write there, and the state is forgotten
    const removed = await sb.remove([A, R]);
    assert.equal(removed.length, 2);
    assert.ok(!fs.existsSync(info.tmp));
    assert.deepEqual(Object.keys(sb.load().projects), []);
    fs.rmSync(path.join(A, 'f.txt'), { force: true });
    const after = spawnSync(info.exe, ['--cap', info.sid, '--cwd', A, '--', process.execPath, script, A, B], { encoding: 'utf8' });
    assert.match(after.stdout, /"a":"(EPERM|EACCES)"/);
  } finally {
    for (const d of [A, B]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('sandbox: real git repo (with read-only .git/objects) can be granted and run_command works (Windows only)', { skip: !win }, async () => {
  const { execFileSync } = require('child_process');
  const sb = S.createSandbox({ stateDir: tmp('tether-sb-state-') });
  const A = tmp('tether-sb-gitrepo-');
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: A });
    execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: A });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: A });
    fs.writeFileSync(path.join(A, 'a.txt'), 'hello\n');
    execFileSync('git', ['add', '.'], { cwd: A });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: A });
    const w = await sb.wrap({ file: process.execPath, args: ['-e', 'console.log("ok")'], options: {} }, A, {});
    const r = spawnSync(w.file, w.args, { cwd: A, env: { ...process.env, ...w.env }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /ok/);
    await sb.remove([A]);
  } finally { fs.rmSync(A, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test('sandbox: .git/config and .git/hooks cannot be written from inside (Windows only)', { skip: !win }, async () => {
  const sb = S.createSandbox({ stateDir: tmp('tether-sb-state-') });
  const A = tmp('tether-sb-G-');
  try {
    fs.mkdirSync(path.join(A, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(A, '.git', 'config'), '[core]\n');
    const script = path.join(A, 'g.js');
    fs.writeFileSync(script, [
      'const fs = require("fs"); const r = {};',
      'try { fs.appendFileSync(".git/config", "[alias]\\n"); r.cfg = "ok"; } catch (e) { r.cfg = e.code; }',
      'try { fs.writeFileSync(".git/hooks/pre-commit", "x"); r.hook = "ok"; } catch (e) { r.hook = e.code; }',
      'try { fs.writeFileSync("normal.txt", "x"); r.normal = "ok"; } catch (e) { r.normal = e.code; }',
      'console.log(JSON.stringify(r));',
    ].join('\n'));
    const w = await sb.wrap({ file: process.execPath, args: [script], options: {} }, A, {});
    const r = spawnSync(w.file, w.args, { cwd: A, env: { ...process.env, ...w.env }, encoding: 'utf8' });
    const o = JSON.parse(r.stdout);
    assert.match(o.cfg, /EPERM|EACCES/);
    assert.match(o.hook, /EPERM|EACCES/);
    assert.equal(o.normal, 'ok');
    await sb.remove([A]);
  } finally { fs.rmSync(A, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test('sandbox launcher stays Medium integrity and never writes LABEL_SECURITY_INFORMATION onto project folders', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sandbox', 'TetherSandbox.cs'), 'utf8');
  assert.doesNotMatch(src, /\bLABEL_SECURITY_INFORMATION\b/);
  assert.doesNotMatch(src, /\bTokenIntegrityLevel\b/);
  assert.match(src, /Member_of_Any \{/); // the owner-only conditional ACE is keyed on the logon-type SID set, not INTERACTIVE alone
});

test('sandbox: stateDir (~/.tether) and supervisor.json cannot be read from inside (Windows only)', { skip: !win }, async () => {
  const stateDir = tmp('tether-sb-state-');
  const sb = S.createSandbox({ stateDir });
  const A = tmp('tether-sb-S-');
  const B = tmp('tether-sb-S2-');
  try {
    fs.writeFileSync(path.join(stateDir, 'config.json'), '{"secret":"cfg"}\n');
    fs.writeFileSync(path.join(stateDir, 'supervisor.json'), '{"port":9999,"token":"top-secret-token"}\n');
    const probeSrc = [
      'const fs = require("fs"); const path = require("path");',
      'const stateDir = process.argv[2];',
      'const tryRead = (p) => { try { fs.readFileSync(p, "utf8"); return "ok"; } catch (e) { return e.code; } };',
      'const tryList = (p) => { try { fs.readdirSync(p); return "ok"; } catch (e) { return e.code; } };',
      'const tryTmp = () => { try { fs.writeFileSync(path.join(process.env.TEMP, "t.txt"), "ok"); return fs.readFileSync(path.join(process.env.TEMP, "t.txt"), "utf8"); } catch (e) { return e.code; } };',
      'console.log(JSON.stringify({ cfg: tryRead(path.join(stateDir, "config.json")), sup: tryRead(path.join(stateDir, "supervisor.json")), dir: tryList(stateDir), tmp: tryTmp() }));',
    ].join('\n');
    const scriptA = path.join(A, 'read-state.js');
    const scriptB = path.join(B, 'read-state.js');
    fs.writeFileSync(scriptA, probeSrc);
    fs.writeFileSync(scriptB, probeSrc);

    const wA = await sb.wrap({ file: process.execPath, args: [scriptA, stateDir], options: {} }, A, {});
    const wB = await sb.wrap({ file: process.execPath, args: [scriptB, stateDir], options: {} }, B, {});
    // Owner process (interactive) must still be able to read stateDir files
    assert.match(fs.readFileSync(path.join(stateDir, 'supervisor.json'), 'utf8'), /top-secret-token/);

    const rA = spawnSync(wA.file, wA.args, { cwd: A, env: { ...process.env, ...wA.env }, encoding: 'utf8' });
    assert.equal(rA.status, 0, rA.stderr + rA.stdout);
    const oA = JSON.parse(rA.stdout);
    assert.match(oA.cfg, /^(EPERM|EACCES)$/, `config.json must not be readable from sandbox A (got ${oA.cfg})`);
    assert.match(oA.sup, /^(EPERM|EACCES)$/, `supervisor.json must not be readable from sandbox A (got ${oA.sup})`);
    assert.match(oA.dir, /^(EPERM|EACCES)$/, `stateDir listing must be refused from sandbox A (got ${oA.dir})`);
    assert.equal(oA.tmp, 'ok', `sandbox A temp folder must remain usable (got ${oA.tmp})`);

    // Removing project A must keep stateDir protected against remaining project B AND keep B's temp folder usable
    await sb.remove([A]);
    const rB = spawnSync(wB.file, wB.args, { cwd: B, env: { ...process.env, ...wB.env }, encoding: 'utf8' });
    assert.equal(rB.status, 0, rB.stderr + rB.stdout);
    const oB = JSON.parse(rB.stdout);
    assert.match(oB.cfg, /^(EPERM|EACCES)$/, `config.json must stay unreadable from sandbox B after removing A (got ${oB.cfg})`);
    assert.match(oB.sup, /^(EPERM|EACCES)$/, `supervisor.json must stay unreadable from sandbox B after removing A (got ${oB.sup})`);
    assert.equal(oB.tmp, 'ok', `sandbox B temp folder must remain usable after removing A (got ${oB.tmp})`);

    await sb.remove([B]);
    assert.match(fs.readFileSync(path.join(stateDir, 'config.json'), 'utf8'), /cfg/);
  } finally {
    fs.rmSync(A, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    fs.rmSync(B, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('sandbox check CLI (`TETHER_HOME=<temp> node tether.js sandbox check`) passes end-to-end (Windows only)', { skip: !win }, (t) => {
  const home = tmp('tether-sb-cli-');
  try {
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'tether.js'), 'sandbox', 'check'], {
      env: { ...process.env, TETHER_HOME: home },
      encoding: 'utf8',
    });
    const out = (r.stdout + r.stderr).replace(/\x1b\[[0-9;]*m/g, '');
    t.diagnostic(out.trim());
    assert.equal(r.status, 0, out);
    assert.match(out, /read of protected state folder is refused: (EPERM|EACCES)/);
    assert.match(out, /The sandbox works\./);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('sandbox check proves the sandbox works (Windows only)', { skip: !win }, async () => {
  const sb = S.createSandbox({ stateDir: tmp('tether-sb-state-') });
  const r = await sb.check();
  assert.ok(r.ok, JSON.stringify(r.steps));
  assert.ok(r.steps.length >= 4);
});
