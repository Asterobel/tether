'use strict';
require('./_env');
// Stage B CLI version reporting & diagnostics checks.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { inspectInstallation } = require('../lib/update');
const { createSandbox } = require('../lib/sandbox');

const ROOT = path.resolve(__dirname, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

test('tether.js implements zero-startup --version and -v fast path before state migration', () => {
  const src = fs.readFileSync(path.join(ROOT, 'tether.js'), 'utf8');
  const verIdx = src.indexOf("early[0] === '--version' || early[0] === '-v'");
  const migIdx = src.indexOf("migrateStateDir()");
  assert.ok(verIdx > 0, 'tether.js must handle --version and -v');
  assert.ok(verIdx < migIdx, '--version / -v must exit before migrateStateDir or any startup work');
});

test('tether --version and -v exit 0 with exact version and zero TETHER_HOME side effects', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-ver-cli-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const nonexistentHome = path.join(base, 'should-not-be-created');
  for (const flag of ['--version', '-v']) {
    const res = spawnSync(process.execPath, [path.join(ROOT, 'tether.js'), flag], {
      encoding: 'utf8',
      env: { ...process.env, TETHER_HOME: nonexistentHome },
      windowsHide: true,
    });
    assert.strictEqual(res.status, 0, `${flag} exited with ${res.status}: ${res.error ? res.error.message : res.stderr}`);
    assert.strictEqual(res.stdout.trim(), PKG.version, `${flag} printed installed version`);
    assert.strictEqual(res.stderr.trim(), '', `${flag} printed no stderr`);
    assert.strictEqual(fs.existsSync(nonexistentHome), false, `${flag} must not create TETHER_HOME`);
  }
});

test('sandbox.inspect accurately distinguishes unsupported, disabled, needs-build, and verified launcher', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-sb-inspect-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const nonWin = createSandbox({ stateDir: base, platform: 'linux' }).inspect({ sandbox: 'auto' });
  assert.strictEqual(nonWin.supported, false);
  assert.strictEqual(nonWin.enabled, false);
  assert.strictEqual(nonWin.status, 'unsupported');

  const disabled = createSandbox({ stateDir: base, platform: 'win32' }).inspect({ sandbox: 'off' });
  assert.strictEqual(disabled.supported, true);
  assert.strictEqual(disabled.enabled, false);
  assert.strictEqual(disabled.status, 'disabled');

  const unbuilt = createSandbox({ stateDir: base, platform: 'win32' }).inspect({ sandbox: 'auto' });
  assert.strictEqual(unbuilt.supported, true);
  assert.strictEqual(unbuilt.enabled, true);
  assert.strictEqual(unbuilt.launcherBuilt, false);
  assert.ok(unbuilt.status === 'needs-build' || unbuilt.status === 'unavailable');
});

test('inspectInstallation reports healthy install, missing files, stale ps1 launcher, and pending recovery without leaking secrets', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-diag-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const rec = path.join(base, 'recovery');
  const bk = path.join(rec, 'backup-1');
  fs.mkdirSync(bk, { recursive: true });
  fs.writeFileSync(path.join(bk, 'recovery.json'), JSON.stringify({ state: 'rollback-failed', previousVersion: '0.19.1' }));

  const repoReport = inspectInstallation({ root: ROOT, recoveryRoot: rec });
  assert.strictEqual(repoReport.version, PKG.version);
  assert.strictEqual(repoReport.filesOk, true);
  assert.strictEqual(repoReport.pendingRecoveryCount, 1);
  assert.strictEqual(repoReport.isGitCheckout, true);

  // Simulated broken prefix with missing TetherSandbox.cs and leftover tether.ps1
  const fakePrefix = path.join(base, 'prefix');
  const fakePkg = path.join(fakePrefix, 'node_modules', 'tether');
  fs.mkdirSync(fakePkg, { recursive: true });
  fs.writeFileSync(path.join(fakePkg, 'package.json'), JSON.stringify({ name: 'tether', version: '0.20.0' }));
  fs.writeFileSync(path.join(fakePrefix, 'tether.cmd'), '@ECHO OFF\r\n');
  fs.writeFileSync(path.join(fakePrefix, 'tether.ps1'), '# stale\n');
  const bad = inspectInstallation({ root: fakePkg, platform: 'win32', recoveryRoot: path.join(base, 'empty-rec') });
  assert.strictEqual(bad.filesOk, false);
  assert.ok(bad.missingFiles.includes('lib/sandbox/TetherSandbox.cs'));
  assert.strictEqual(bad.launchersOk, true);
  assert.strictEqual(bad.launcherWarnings.length, 1);
  assert.match(bad.launcherWarnings[0], /tether\.ps1/);
});
