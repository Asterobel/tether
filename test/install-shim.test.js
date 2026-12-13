'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { removePowerShellShim, cleanup, cleanupAtStartup } = require('../lib/remove-ps1-shim');

const SHIM = `#!/usr/bin/env pwsh
$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent

$exe=""
if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {
  $exe=".exe"
}
$ret=0
if (Test-Path "$basedir/node$exe") {
  & "$basedir/node$exe"  "$basedir/node_modules/tether/tether.js" $args
  $ret=$LASTEXITCODE
} else {
  & "node$exe"  "$basedir/node_modules/tether/tether.js" $args
  $ret=$LASTEXITCODE
}
exit $ret
`;

function prefixWith(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-shim-'));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

test('removes only npm\'s PowerShell shim and leaves the other launchers alone', (t) => {
  const prefix = prefixWith({ 'tether.ps1': SHIM, 'tether.cmd': '@ECHO off\r\n', tether: '#!/bin/sh\n' });
  t.after(() => fs.rmSync(prefix, { recursive: true, force: true }));

  assert.strictEqual(removePowerShellShim({ prefix, platform: 'win32' }), true);
  assert.strictEqual(fs.existsSync(path.join(prefix, 'tether.ps1')), false);
  assert.strictEqual(fs.existsSync(path.join(prefix, 'tether.cmd')), true);
  assert.strictEqual(fs.existsSync(path.join(prefix, 'tether')), true);
  // Idempotent: npm may run postinstall again.
  assert.strictEqual(removePowerShellShim({ prefix, platform: 'win32' }), false);
});

test('keeps an unrelated tether.ps1 and local .bin shims', (t) => {
  const foreign = prefixWith({ 'tether.ps1': 'Write-Output "not npm"\n' });
  const local = prefixWith({ 'tether.ps1': SHIM.replaceAll('node_modules/tether/tether.js', '../tether/tether.js') });
  t.after(() => { fs.rmSync(foreign, { recursive: true, force: true }); fs.rmSync(local, { recursive: true, force: true }); });

  assert.strictEqual(removePowerShellShim({ prefix: foreign, platform: 'win32' }), false);
  assert.strictEqual(fs.existsSync(path.join(foreign, 'tether.ps1')), true);
  assert.strictEqual(removePowerShellShim({ prefix: local, platform: 'win32' }), false);
  assert.strictEqual(fs.existsSync(path.join(local, 'tether.ps1')), true);
});

test('missing prefix or shim and non-Windows are quiet no-ops', () => {
  assert.strictEqual(removePowerShellShim({ prefix: '', platform: 'win32' }), false);
  assert.strictEqual(removePowerShellShim({ prefix: os.tmpdir(), platform: 'win32' }), false);
  const prefix = prefixWith({ 'tether.ps1': SHIM });
  try {
    assert.strictEqual(removePowerShellShim({ prefix, platform: 'linux' }), false);
    assert.strictEqual(fs.existsSync(path.join(prefix, 'tether.ps1')), true);
  } finally {
    fs.rmSync(prefix, { recursive: true, force: true });
  }
});

test('cleanup removes the shim for the package npm installed in the prefix', (t) => {
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-shim-global-'));
  const packageDir = path.join(prefix, 'node_modules', 'tether');
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(path.join(prefix, 'tether.ps1'), SHIM);
  t.after(() => fs.rmSync(prefix, { recursive: true, force: true }));

  assert.strictEqual(cleanup({ prefix, packageDir, platform: 'win32' }), true);
  assert.strictEqual(fs.existsSync(path.join(prefix, 'tether.ps1')), false);
});

test('cleanup leaves the global prefix alone during a local install', (t) => {
  // npm sets npm_config_prefix for local installs too. The package in that prefix is a different copy, so it must
  // not be treated as this install.
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-shim-local-'));
  const local = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-shim-localpkg-'));
  fs.mkdirSync(path.join(prefix, 'node_modules', 'tether'), { recursive: true });
  fs.writeFileSync(path.join(prefix, 'tether.ps1'), SHIM);
  t.after(() => { fs.rmSync(prefix, { recursive: true, force: true }); fs.rmSync(local, { recursive: true, force: true }); });

  assert.strictEqual(cleanup({ prefix, packageDir: local, platform: 'win32' }), false);
  assert.strictEqual(fs.existsSync(path.join(prefix, 'tether.ps1')), true);
});

test('cleanup repairs an npm-linked install', (t) => {
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-shim-link-'));
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-shim-checkout-'));
  fs.mkdirSync(path.join(prefix, 'node_modules'));
  try {
    fs.symlinkSync(checkout, path.join(prefix, 'node_modules', 'tether'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (e) {
    fs.rmSync(prefix, { recursive: true, force: true });
    fs.rmSync(checkout, { recursive: true, force: true });
    t.skip(`symlinks unavailable: ${e.code}`);
    return;
  }
  fs.writeFileSync(path.join(prefix, 'tether.ps1'), SHIM);
  t.after(() => { fs.rmSync(prefix, { recursive: true, force: true }); fs.rmSync(checkout, { recursive: true, force: true }); });

  assert.strictEqual(cleanup({ prefix, packageDir: checkout, platform: 'win32' }), true);
  assert.strictEqual(fs.existsSync(path.join(prefix, 'tether.ps1')), false);
});

test('manual repair derives the global prefix from the installed script', { skip: process.platform !== 'win32' }, (t) => {
  // Simulate <prefix>/node_modules/tether/lib/remove-ps1-shim.js after an install whose lifecycle scripts were
  // disabled: no npm_config_prefix, just the installed layout.
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-shim-manual-'));
  const libDir = path.join(prefix, 'node_modules', 'tether', 'lib');
  fs.mkdirSync(libDir, { recursive: true });
  fs.copyFileSync(path.resolve(__dirname, '..', 'lib', 'remove-ps1-shim.js'), path.join(libDir, 'remove-ps1-shim.js'));
  fs.writeFileSync(path.join(prefix, 'tether.ps1'), SHIM);
  t.after(() => fs.rmSync(prefix, { recursive: true, force: true }));

  const env = { ...process.env };
  delete env.npm_config_prefix;
  const r = spawnSync(process.execPath, [path.join(libDir, 'remove-ps1-shim.js')], { env, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr || (r.error && r.error.message) || 'spawn failed');
  assert.strictEqual(fs.existsSync(path.join(prefix, 'tether.ps1')), false);
});

test('startup cleanup removes the shim for a global install whose postinstall never ran', (t) => {
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-shim-start-'));
  const packageDir = path.join(prefix, 'node_modules', 'tether');
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(path.join(prefix, 'tether.ps1'), SHIM);
  fs.writeFileSync(path.join(prefix, 'tether.cmd'), '@ECHO off\r\n');
  t.after(() => fs.rmSync(prefix, { recursive: true, force: true }));

  assert.strictEqual(cleanupAtStartup({ packageDir, platform: 'linux' }), false);
  assert.strictEqual(fs.existsSync(path.join(prefix, 'tether.ps1')), true, 'non-Windows leaves it');
  assert.strictEqual(cleanupAtStartup({ packageDir, platform: 'win32' }), true);
  assert.strictEqual(fs.existsSync(path.join(prefix, 'tether.ps1')), false);
  assert.strictEqual(fs.existsSync(path.join(prefix, 'tether.cmd')), true);
  assert.strictEqual(cleanupAtStartup({ packageDir, platform: 'win32' }), false, 'idempotent');
});

test('startup cleanup never touches anything from a checkout or another copy', (t) => {
  // A checkout two levels below a folder with a tether.ps1: not under node_modules, so nothing happens.
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-shim-co-'));
  const checkout = path.join(outer, 'src', 'tether');
  fs.mkdirSync(checkout, { recursive: true });
  fs.writeFileSync(path.join(outer, 'tether.ps1'), SHIM);
  // A copy under some node_modules that is not the package installed at that prefix.
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-shim-other-'));
  fs.mkdirSync(path.join(prefix, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(prefix, 'tether.ps1'), SHIM);
  t.after(() => { fs.rmSync(outer, { recursive: true, force: true }); fs.rmSync(prefix, { recursive: true, force: true }); });

  assert.strictEqual(cleanupAtStartup({ packageDir: checkout, platform: 'win32' }), false);
  assert.strictEqual(fs.existsSync(path.join(outer, 'tether.ps1')), true);
  assert.strictEqual(cleanupAtStartup({ packageDir: path.join(prefix, 'node_modules', 'tether'), platform: 'win32' }), false,
    'package folder missing: not installed there');
  assert.strictEqual(fs.existsSync(path.join(prefix, 'tether.ps1')), true);
  assert.strictEqual(cleanupAtStartup({ packageDir: path.resolve(__dirname, '..'), platform: 'win32' }), false, 'this repository');
});

test('failed optional shim cleanup never throws or breaks an installation', () => {
  assert.strictEqual(cleanup({ prefix: '\0invalid', packageDir: '\0invalid', platform: 'win32' }), false);
  assert.strictEqual(removePowerShellShim({ prefix: '\0invalid', platform: 'win32' }), false);
});
