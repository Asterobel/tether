'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  checkForUpdate,
  latestTag,
  installCommand,
  stageInstallCommand,
  stagedPackageDir,
  validateInstallDir,
  safeInstallRelease,
  REQUIRED_RUNTIME_FILES,
} = require('../lib/update');

const LS = 'aaa\trefs/tags/v0.7.4\nbbb\trefs/tags/v0.10.0\nccc\trefs/tags/v0.9.9\nddd\trefs/tags/not-a-version\n';

function createFakeInstall(dir, version, { omit = [], postinstall = 'node lib/remove-ps1-shim.js' } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const omitSet = new Set(omit);
  for (const rel of REQUIRED_RUNTIME_FILES) {
    if (omitSet.has(rel)) continue;
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (rel === 'package.json') {
      fs.writeFileSync(full, JSON.stringify({
        name: 'tether',
        version,
        scripts: postinstall ? { postinstall } : {},
      }, null, 2));
    } else {
      fs.writeFileSync(full, `// ${rel} ${version}\n`);
    }
  }
}

test('the self-update command allows the postinstall and uses npm.cmd on Windows', () => {
  const expected = (npm) =>
    `${npm} install -g --allow-git=root --allow-scripts=github:Asterobel/tether github:Asterobel/tether#v0.19.1`;
  assert.strictEqual(installCommand('0.19.1', 'win32'), expected('npm.cmd'));
  assert.strictEqual(installCommand('0.19.1', 'linux'), expected('npm'));
  assert.strictEqual(installCommand('0.19.1'), expected(process.platform === 'win32' ? 'npm.cmd' : 'npm'));
  assert.match(stageInstallCommand('0.19.1', 'C:\\tmp\\stage', 'win32'), /^npm\.cmd install -g --prefix "C:\\tmp\\stage" /);
});

test('latest tag is the highest semver, not the last or alphabetical', () => {
  assert.strictEqual(latestTag(LS), '0.10.0');
  assert.strictEqual(latestTag(''), null);
});

test('update offered only when newer, skipped for checkouts, opt-out and offline', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-upd-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const list = async () => LS;
  const notices = [];
  const manual = { version: '0.10.0', root, env: {}, onUnavailable: (m) => notices.push(m) };
  await checkForUpdate({ ...manual, list });
  assert.deepStrictEqual(notices, []);
  await checkForUpdate({ ...manual, list: async () => null });
  assert.match(notices.pop(), /connection/);
  assert.deepStrictEqual(await checkForUpdate({ version: '0.9.0', root, list, env: {} }), { current: '0.9.0', latest: '0.10.0' });
  assert.strictEqual(await checkForUpdate({ version: '0.10.0', root, list, env: {} }), null);
  assert.strictEqual(await checkForUpdate({ version: '0.9.0', root, list: async () => null, env: {} }), null); // offline
  assert.strictEqual(await checkForUpdate({ version: '0.9.0', root, list, env: { TETHER_NO_UPDATE_CHECK: '1' } }), null);
  fs.mkdirSync(path.join(root, '.git'));
  await checkForUpdate({ ...manual, list });
  assert.match(notices.pop(), /checkout/);
  assert.strictEqual(await checkForUpdate({ version: '0.9.0', root, list, env: {} }), null); // git checkout
});

test('repository package.json includes postinstall under lib/ and passes install validation', () => {
  const repoRoot = path.resolve(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.strictEqual(pkg.scripts.postinstall, 'node lib/remove-ps1-shim.js');
  assert.ok(pkg.files.includes('lib/'), 'lib/ must be included in package files');
  assert.strictEqual(validateInstallDir(repoRoot, pkg.version).ok, true);
});

test('staging rejects missing packaged lifecycle scripts without touching live install', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-upd-life-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const liveDir = path.join(base, 'live', 'node_modules', 'tether');
  createFakeInstall(liveDir, '0.19.0');

  let calls = 0;
  const run = (cmd) => {
    calls++;
    const m = /--prefix "([^"]+)"/.exec(cmd);
    assert.ok(m, 'first call must be isolated staging install');
    createFakeInstall(stagedPackageDir(m[1], 'win32'), '0.19.1', { postinstall: 'node scripts/missing-shim.js' });
    return { status: 0 };
  };

  const res = safeInstallRelease('0.19.1', { currentRoot: liveDir, currentVersion: '0.19.0', platform: 'win32', run, tmpRoot: base });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.stage, 'validate-stage');
  assert.ok(res.missing.includes('scripts/missing-shim.js'));
  assert.strictEqual(calls, 1, 'live install must never run when staging fails');
  assert.strictEqual(validateInstallDir(liveDir, '0.19.0').ok, true, 'live install stays untouched');
});

test('failed live install that deletes previous directory rolls back automatically', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-upd-rb-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const liveDir = path.join(base, 'live', 'node_modules', 'tether');
  createFakeInstall(liveDir, '0.19.0');

  const run = (cmd) => {
    const m = /--prefix "([^"]+)"/.exec(cmd);
    if (m) {
      createFakeInstall(stagedPackageDir(m[1], 'win32'), '0.19.1');
      return { status: 0 };
    }
    // Simulate npm deleting the previous global package directory on a failed upgrade.
    fs.rmSync(liveDir, { recursive: true, force: true });
    return { status: 1 };
  };

  const res = safeInstallRelease('0.19.1', { currentRoot: liveDir, currentVersion: '0.19.0', platform: 'win32', run, tmpRoot: base });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.restored, true);
  assert.strictEqual(res.installedIntact, true);
  assert.strictEqual(validateInstallDir(liveDir, '0.19.0').ok, true, 'previous version restored intact');
});

test('partially installed candidate (missing runtime file) is rejected and rolled back', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-upd-part-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const liveDir = path.join(base, 'live', 'node_modules', 'tether');
  createFakeInstall(liveDir, '0.19.0');

  const run = (cmd) => {
    const m = /--prefix "([^"]+)"/.exec(cmd);
    if (m) {
      createFakeInstall(stagedPackageDir(m[1], 'win32'), '0.19.1');
      return { status: 0 };
    }
    // Live install exits 0 but omits TetherSandbox.cs.
    fs.rmSync(liveDir, { recursive: true, force: true });
    createFakeInstall(liveDir, '0.19.1', { omit: ['lib/sandbox/TetherSandbox.cs'] });
    return { status: 0 };
  };

  const res = safeInstallRelease('0.19.1', { currentRoot: liveDir, currentVersion: '0.19.0', platform: 'win32', run, tmpRoot: base });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.restored, true);
  assert.ok(res.missing.includes('lib/sandbox/TetherSandbox.cs'));
  assert.strictEqual(validateInstallDir(liveDir, '0.19.0').ok, true);
});

test('interrupted live update triggers rollback and preserves recovery command', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-upd-int-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const liveDir = path.join(base, 'live', 'node_modules', 'tether');
  createFakeInstall(liveDir, '0.19.0');

  const run = (cmd) => {
    const m = /--prefix "([^"]+)"/.exec(cmd);
    if (m) {
      createFakeInstall(stagedPackageDir(m[1], 'win32'), '0.19.1');
      return { status: 0 };
    }
    fs.rmSync(liveDir, { recursive: true, force: true });
    throw new Error('SIGINT interrupted');
  };

  const res = safeInstallRelease('0.19.1', { currentRoot: liveDir, currentVersion: '0.19.0', platform: 'win32', run, tmpRoot: base });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.restored, true);
  assert.match(res.reason, /SIGINT interrupted/);
  assert.match(res.recoveryCommand, /github:Asterobel\/tether#v0\.19\.1/);
  assert.strictEqual(validateInstallDir(liveDir, '0.19.0').ok, true);
});

test('successful update validates installed version and cleans up staging/backup dirs', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-upd-ok-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const liveDir = path.join(base, 'live', 'node_modules', 'tether');
  createFakeInstall(liveDir, '0.19.0');

  const run = (cmd) => {
    const m = /--prefix "([^"]+)"/.exec(cmd);
    if (m) {
      createFakeInstall(stagedPackageDir(m[1], 'win32'), '0.19.1');
      return { status: 0 };
    }
    fs.rmSync(liveDir, { recursive: true, force: true });
    createFakeInstall(liveDir, '0.19.1');
    return { status: 0 };
  };

  const res = safeInstallRelease('0.19.1', { currentRoot: liveDir, currentVersion: '0.19.0', platform: 'win32', run, tmpRoot: base });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.version, '0.19.1');
  assert.strictEqual(validateInstallDir(liveDir, '0.19.1').ok, true);
  const leftovers = fs.readdirSync(base).filter((n) => n.startsWith('tether-upd-'));
  assert.deepStrictEqual(leftovers, [], 'staging and backup directories cleaned up after success');
});
