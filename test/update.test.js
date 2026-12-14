'use strict';
require('./_env');
// Stage B fault-injection and transactional self-updater verification.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  checkForUpdate,
  extractCompleteRelease,
  installCommand,
  localInstallCommand,
  parseNpmMajor,
  needsAllowFlags,
  stagedPackageDir,
  validateInstallDir,
  validateLaunchers,
  safeInstallRelease,
  parseChecksums,
  findPendingRecovery,
  inspectInstallation,
  REQUIRED_RUNTIME_FILES,
  LATEST_TARBALL_URL,
  versionTarballUrl,
  checksumsUrl,
} = require('../lib/update');


function createFakeInstall(dir, version, { omit = [], postinstall = null } = {}) {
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

function createFakePrefix(base, version, { platform = 'win32', omit = [] } = {}) {
  const prefix = path.join(base, 'live');
  const pkgDir = stagedPackageDir(prefix, platform);
  createFakeInstall(pkgDir, version, { omit });
  if (platform === 'win32') {
    fs.writeFileSync(path.join(prefix, 'tether.cmd'), `@ECHO OFF\r\nREM ${version}\r\n`);
    fs.writeFileSync(path.join(prefix, 'tether'), `#!/bin/sh\n# ${version}\n`);
  } else {
    fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(prefix, 'bin', 'tether'), `#!/usr/bin/env node\n// ${version}\n`);
  }
  return { prefix, pkgDir };
}

function makeFakeDownloader(version, { payload = null, corruptChecksum = false, omitChecksumEntry = false, failDownload = false } = {}) {
  const bytes = Buffer.from(payload || `fake-tgz-bytes-${version}`);
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  const downloads = [];
  const downloadAsset = async (url, destFile) => {
    downloads.push({ url, destFile });
    if (failDownload) throw new Error('network reset');
    if (url.endsWith('.tgz')) {
      fs.writeFileSync(destFile, bytes);
    } else if (url.endsWith('SHA256SUMS.txt')) {
      const digest = corruptChecksum ? '0'.repeat(64) : hash;
      const line = omitChecksumEntry ? `${digest}  other-file.tgz\n` : `${digest}  tether-${version}.tgz\n`;
      fs.writeFileSync(destFile, line, 'utf8');
    } else {
      throw new Error(`Unexpected url ${url}`);
    }
    return destFile;
  };
  return { downloadAsset, downloads, hash };
}

test('canonical install commands use release tarballs, allow-remote=root, and npm.cmd + allow-scripts on Windows', () => {
  const winLatest = installCommand(null, 'win32');
  assert.strictEqual(winLatest, `npm.cmd install -g --allow-remote=root --allow-scripts=${LATEST_TARBALL_URL} ${LATEST_TARBALL_URL}`);
  const linLatest = installCommand(null, 'linux');
  assert.strictEqual(linLatest, `npm install -g --allow-remote=root ${LATEST_TARBALL_URL}`);
  const winVer = installCommand('0.20.0', 'win32');
  const vUrl = versionTarballUrl('0.20.0');
  assert.strictEqual(winVer, `npm.cmd install -g --allow-remote=root --allow-scripts=${vUrl} ${vUrl}`);
  assert.match(localInstallCommand('C:\\tmp\\tether-0.20.0.tgz', { prefix: 'C:\\tmp\\stage', platform: 'win32' }), /--allow-file=root --allow-scripts="[^"]+tether-0\.20\.0\.tgz"/);
  // A github: spec breaks global installs of a package with a postinstall (0.19.x shipped empty installs).
  for (const cmd of [winLatest, linLatest, winVer, installCommand('0.20.0', 'linux')]) assert.doesNotMatch(cmd, /github:|--allow-git/);
  assert.strictEqual(require('../lib/update').gitInstallCommand, undefined);
});
test('Windows npm success with a missing global stage retries locally and validates before replacement', async t => {
  for (const present of [false, true]) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether stage '));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const { pkgDir } = createFakePrefix(base, '0.19.1');
    const phases = [];
    let archive;
    const result = await safeInstallRelease('0.20.1', {
      currentRoot: pkgDir, currentVersion: '0.19.1', platform: 'win32', tmpRoot: base,
      downloadAsset: makeFakeDownloader('0.20.1').downloadAsset,
      probe: (dir, version) => validateInstallDir(dir, version).ok,
      run(cmd, info) {
        phases.push(info.phase);
        if (info.phase === 'stage') archive = info.tgzPath;
        assert.strictEqual(info.tgzPath, archive);
        if (info.phase === 'stage-local') {
          assert.match(cmd, /--global=false .*--ignore-scripts/);
          if (present) createFakeInstall(path.join(info.stagePrefix, 'node_modules', 'tether'), '0.20.1');
        }
        if (info.phase === 'live') createFakeInstall(pkgDir, '0.20.1');
        return { status: 0 };
      },
    });
    assert.deepStrictEqual(phases, present ? ['stage', 'stage-local', 'live'] : ['stage', 'stage-local']);
    assert.strictEqual(result.ok, present, result.reason);
    assert.ok(validateInstallDir(pkgDir, present ? '0.20.1' : '0.19.1').ok);
  }
});



test('npm 12 allow flags are passed only when npm is 12+ or its version is unknown', () => {
  assert.strictEqual(parseNpmMajor('11.6.0\n'), 11);
  assert.strictEqual(parseNpmMajor('12.0.1'), 12);
  assert.strictEqual(parseNpmMajor('garbage'), null);
  assert.strictEqual(parseNpmMajor(''), null);
  assert.strictEqual(needsAllowFlags(11), false);
  assert.strictEqual(needsAllowFlags(10), false);
  assert.strictEqual(needsAllowFlags(12), true);
  assert.strictEqual(needsAllowFlags(13), true);
  assert.strictEqual(needsAllowFlags(null), true);
});

function linkDir(target, at) {
  fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
}

test('a staged install that npm turned into a link is rejected before the live install is touched', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-upd-stlink-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const { pkgDir } = createFakePrefix(base, '0.19.1');
  const { downloadAsset } = makeFakeDownloader('0.20.0');
  const phases = [];
  const run = (_cmd, info) => {
    phases.push(info.phase);
    // What a github: install of a package with a postinstall does: a link to a (still valid) temp clone.
    const clone = path.join(base, 'git-clone');
    createFakeInstall(clone, '0.20.0');
    const staged = stagedPackageDir(info.stagePrefix, 'win32');
    fs.mkdirSync(path.dirname(staged), { recursive: true });
    try { linkDir(clone, staged); } catch { return null; }
    return { status: 0 };
  };
  const res = await safeInstallRelease('0.20.0', {
    currentRoot: pkgDir, currentVersion: '0.19.1', platform: 'win32', downloadAsset, run, tmpRoot: base,
  });
  if (phases.length && res.stage === 'stage') { t.skip('cannot create links here'); return; }
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.stage, 'validate-stage');
  assert.match(res.reason, /linked/);
  assert.deepStrictEqual(phases, ['stage']);
  assert.strictEqual(validateInstallDir(pkgDir, '0.19.1').ok, true);
});

for (const dangling of [true, false]) {
  test(`a live install that leaves the package folder as a ${dangling ? 'dangling' : 'working'} link rolls back to a real folder`, async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-upd-lvlink-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const { prefix, pkgDir } = createFakePrefix(base, '0.19.1');
    const { downloadAsset } = makeFakeDownloader('0.20.0');
    const clone = path.join(base, 'git-clone');
    let linked = true;
    const run = (_cmd, info) => {
      if (info.phase === 'stage') { createFakeInstall(stagedPackageDir(info.stagePrefix, 'win32'), '0.20.0'); return { status: 0 }; }
      createFakeInstall(clone, '0.20.0');
      fs.rmSync(pkgDir, { recursive: true, force: true });
      try { linkDir(clone, pkgDir); } catch { linked = false; return { status: 1 }; }
      if (dangling) fs.rmSync(clone, { recursive: true, force: true });
      return { status: 0 };
    };
    const res = await safeInstallRelease('0.20.0', {
      currentRoot: pkgDir, currentVersion: '0.19.1', platform: 'win32', downloadAsset, run, tmpRoot: base,
    });
    if (!linked) { t.skip('cannot create links here'); return; }
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.restored, true);
    assert.strictEqual(res.installedIntact, true);
    assert.strictEqual(fs.lstatSync(pkgDir).isSymbolicLink(), false, 'package folder is a real folder again');
    assert.strictEqual(validateInstallDir(pkgDir, '0.19.1').ok, true);
    assert.strictEqual(validateLaunchers(prefix, 'win32').ok, true);
    if (!dangling) assert.strictEqual(validateInstallDir(clone, '0.20.0').ok, true, 'rollback removed the link, not its target');
  });
}
test('a staged CLI that fails its startup probe cannot replace the live package', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-probe-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const { pkgDir } = createFakePrefix(base, '0.20.0');
  const phases = [];
  const res = await safeInstallRelease('0.20.1', {
    currentRoot: pkgDir, currentVersion: '0.20.0', platform: 'win32', tmpRoot: base,
    downloadAsset: makeFakeDownloader('0.20.1').downloadAsset,
    probe: () => false,
    run(cmd, info) {
      phases.push(info.phase);
      createFakeInstall(stagedPackageDir(info.stagePrefix, 'win32'), '0.20.1');
      return { status: 0 };
    },
  });
  assert.deepStrictEqual(phases, ['stage']);
  assert.equal(res.stage, 'validate-stage');
  assert.ok(validateInstallDir(pkgDir, '0.20.0').ok);
});
test('invalid live install or changed candidate cannot enter replacement', async t => {
  for (const damaged of [true, false]) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-gate-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const { pkgDir } = createFakePrefix(base, '0.19.1', { omit: damaged ? ['lib/ui.js'] : [] });
    let live = false;
    const result = await safeInstallRelease('0.20.0', {
      currentRoot: pkgDir, currentVersion: '0.19.1', platform: 'win32', tmpRoot: base,
      downloadAsset: makeFakeDownloader('0.20.0').downloadAsset,
      run(command, info) {
        if (info.phase === 'live') live = true;
        else {
          createFakeInstall(stagedPackageDir(info.stagePrefix, 'win32'), '0.20.0');
          if (!damaged) fs.appendFileSync(info.tgzPath, 'modified');
        }
        return { status: 0 };
      },
    });
    assert.strictEqual(live, false);
    assert.strictEqual(result.stage, damaged ? 'preflight' : 'checksum');
  }
});

test('parseChecksums accepts both archive names', () => {
  const sums = parseChecksums(`${'a'.repeat(64)}  tether-0.20.0.tgz\n${'b'.repeat(64)} *dist/tether.tgz\n`);
  assert.strictEqual(sums.get('tether-0.20.0.tgz'), 'a'.repeat(64));
  assert.strictEqual(sums.get('tether.tgz'), 'b'.repeat(64));
});

test('release discovery never advertises incomplete releases, drafts, or prereleases', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-rel-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Missing SHA256SUMS.txt -> must NOT advertise
  const incomplete = {
    tag_name: 'v0.20.0', draft: false, prerelease: false,
    assets: [{ name: 'tether-0.20.0.tgz', browser_download_url: versionTarballUrl('0.20.0') }],
  };
  assert.strictEqual(extractCompleteRelease(incomplete), null);
  assert.strictEqual(await checkForUpdate({ version: '0.19.1', root, env: {}, fetchRelease: async () => incomplete }), null);

  // Draft or prerelease -> must NOT advertise
  const draft = {
    tag_name: 'v0.20.0', draft: true, prerelease: false,
    assets: [
      { name: 'tether-0.20.0.tgz', browser_download_url: versionTarballUrl('0.20.0') },
      { name: 'SHA256SUMS.txt', browser_download_url: checksumsUrl('0.20.0') },
    ],
  };
  assert.strictEqual(await checkForUpdate({ version: '0.19.1', root, env: {}, fetchRelease: async () => draft }), null);

  // Complete published release -> advertises immutable versioned tarball + checksums URL
  const complete = { ...draft, draft: false };
  assert.strictEqual(await checkForUpdate({ version: '0.19.1', root, env: {},
    list: async () => { throw new Error('Git tag discovery must never run'); },
    fetchRelease: async () => ({ ...complete, prerelease: true }) }), null);
  const found = await checkForUpdate({ version: '0.19.1', root, env: {}, fetchRelease: async () => complete });
  assert.strictEqual(found.latest, '0.20.0');
  assert.strictEqual(found.tarballUrl, versionTarballUrl('0.20.0'));
  assert.strictEqual(found.checksumsUrl, checksumsUrl('0.20.0'));

  // Git checkout skips check
  fs.mkdirSync(path.join(root, '.git'));
  const notices = [];
  assert.strictEqual(await checkForUpdate({ version: '0.19.1', root, env: {}, fetchRelease: async () => complete, onUnavailable: (m) => notices.push(m) }), null);
  assert.match(notices[0], /checkout/i);
});

test('repository package.json has no install scripts (github: installs) and full REQUIRED_RUNTIME_FILES pass validation', () => {
  const repoRoot = path.resolve(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  // Any of these makes npm run a nested global install of the git clone, which leaves the 0.19.x updaters an empty install.
  for (const s of ['preinstall', 'install', 'postinstall', 'prepare', 'prepack', 'build']) {
    assert.strictEqual(pkg.scripts[s], undefined, `package.json must not define scripts.${s}`);
  }
  // The release archive carries the postinstall instead, and it still passes validation there.
  const { POSTINSTALL } = require('../lib/remove-ps1-shim');
  assert.match(POSTINSTALL, /remove-ps1-shim\.js/);
  assert.ok(pkg.files.includes('lib/'), 'lib/ must be included in package files');
  assert.strictEqual(validateInstallDir(repoRoot, pkg.version).ok, true);
  assert.strictEqual(inspectInstallation({ root: repoRoot }).filesOk, true);
});

test('fault injection: failed download aborts before touching live install', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-upd-dl-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const { pkgDir } = createFakePrefix(base, '0.19.1');
  const { downloadAsset } = makeFakeDownloader('0.20.0', { failDownload: true });
  let ran = 0;
  const res = await safeInstallRelease('0.20.0', {
    currentRoot: pkgDir, currentVersion: '0.19.1', platform: 'win32',
    downloadAsset, run: () => { ran++; return { status: 0 }; }, tmpRoot: base,
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.stage, 'download');
  assert.strictEqual(ran, 0);
  assert.strictEqual(validateInstallDir(pkgDir, '0.19.1').ok, true);
});

test('fault injection: checksum mismatch and missing checksum entry reject candidate before staging', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-upd-sha-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const { pkgDir } = createFakePrefix(base, '0.19.1');
  let ran = 0;

  const bad1 = makeFakeDownloader('0.20.0', { corruptChecksum: true });
  const r1 = await safeInstallRelease('0.20.0', {
    currentRoot: pkgDir, currentVersion: '0.19.1', platform: 'win32',
    downloadAsset: bad1.downloadAsset, run: () => { ran++; return { status: 0 }; }, tmpRoot: base,
  });
  assert.strictEqual(r1.ok, false);
  assert.strictEqual(r1.stage, 'checksum');
  assert.match(r1.reason, /Checksum mismatch/);
  assert.strictEqual(ran, 0);

  const bad2 = makeFakeDownloader('0.20.0', { omitChecksumEntry: true });
  const r2 = await safeInstallRelease('0.20.0', {
    currentRoot: pkgDir, currentVersion: '0.19.1', platform: 'win32',
    downloadAsset: bad2.downloadAsset, run: () => { ran++; return { status: 0 }; }, tmpRoot: base,
  });
  assert.strictEqual(r2.ok, false);
  assert.strictEqual(r2.stage, 'checksum');
  assert.strictEqual(ran, 0);
});

test('fault injection: failed backup aborts BEFORE destructive live replacement', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-upd-bkfail-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const { pkgDir } = createFakePrefix(base, '0.19.1');
  const { downloadAsset } = makeFakeDownloader('0.20.0');
  const phases = [];
  const run = (_cmd, info) => {
    phases.push(info.phase);
    if (info.phase === 'stage') createFakeInstall(stagedPackageDir(info.stagePrefix, 'win32'), '0.20.0');
    return { status: 0 };
  };
  const res = await safeInstallRelease('0.20.0', {
    currentRoot: pkgDir, currentVersion: '0.19.1', platform: 'win32',
    downloadAsset, run, tmpRoot: base,
    backupFn: () => { throw new Error('ENOSPC: no space left on device'); },
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.stage, 'backup');
  assert.match(res.reason, /ENOSPC/);
  assert.deepStrictEqual(phases, ['stage'], 'live install must NEVER run when backup fails');
  assert.strictEqual(validateInstallDir(pkgDir, '0.19.1').ok, true);
});

test('fault injection: concurrent update lock prevents overlapping updates', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-upd-lock-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const { pkgDir } = createFakePrefix(base, '0.19.1');
  const recRoot = path.join(base, 'rec');
  fs.mkdirSync(recRoot, { recursive: true });
  fs.writeFileSync(path.join(recRoot, 'update.lock'), JSON.stringify({ pid: process.pid, at: Date.now() }));
  const { downloadAsset, downloads } = makeFakeDownloader('0.20.0');
  const res = await safeInstallRelease('0.20.0', {
    currentRoot: pkgDir, currentVersion: '0.19.1', platform: 'win32',
    downloadAsset, run: () => ({ status: 0 }), tmpRoot: base, recoveryRoot: recRoot,
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.stage, 'lock');
  assert.strictEqual(downloads.length, 0);
});

test('fault injection: single-download guarantee + failed live install restores BOTH package and launchers', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-upd-rb-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const { prefix, pkgDir } = createFakePrefix(base, '0.19.1');
  const { downloadAsset, downloads } = makeFakeDownloader('0.20.0');
  const seenTgzPaths = [];

  const run = (_cmd, info) => {
    seenTgzPaths.push(info.tgzPath);
    assert.strictEqual(fs.existsSync(info.tgzPath), true, 'exact downloaded tarball must still exist for both stage and live');
    if (info.phase === 'stage') {
      createFakeInstall(stagedPackageDir(info.stagePrefix, 'win32'), '0.20.0');
      return { status: 0 };
    }
    // Simulate destructive npm failure deleting both package dir and tether.cmd, leaving broken tether.ps1.
    fs.rmSync(pkgDir, { recursive: true, force: true });
    fs.rmSync(path.join(prefix, 'tether.cmd'), { force: true });
    fs.writeFileSync(path.join(prefix, 'tether.ps1'), '# broken shim\n');
    return { status: 1 };
  };

  const res = await safeInstallRelease('0.20.0', {
    currentRoot: pkgDir, currentVersion: '0.19.1', platform: 'win32',
    downloadAsset, run, tmpRoot: base,
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.restored, true);
  assert.strictEqual(res.installedIntact, true);
  assert.strictEqual(downloads.length, 2, 'downloaded tgz + SHA256SUMS.txt exactly once');
  assert.strictEqual(seenTgzPaths[0], seenTgzPaths[1], 'live install used the exact same validated tarball as staging');
  assert.strictEqual(validateInstallDir(pkgDir, '0.19.1').ok, true);
  assert.strictEqual(validateLaunchers(prefix, 'win32').ok, true);
  assert.strictEqual(fs.existsSync(path.join(prefix, 'tether.ps1')), false, 'stray ps1 shim removed on rollback');
  assert.match(fs.readFileSync(path.join(prefix, 'tether.cmd'), 'utf8'), /0\.19\.1/);
});

test('fault injection: partial live replacement (missing TetherSandbox.cs) rolls back cleanly', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-upd-part-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const { pkgDir } = createFakePrefix(base, '0.19.1');
  const { downloadAsset } = makeFakeDownloader('0.20.0');
  const run = (_cmd, info) => {
    if (info.phase === 'stage') {
      createFakeInstall(stagedPackageDir(info.stagePrefix, 'win32'), '0.20.0');
      return { status: 0 };
    }
    fs.rmSync(pkgDir, { recursive: true, force: true });
    createFakeInstall(pkgDir, '0.20.0', { omit: ['lib/sandbox/TetherSandbox.cs'] });
    return { status: 0 };
  };
  const res = await safeInstallRelease('0.20.0', {
    currentRoot: pkgDir, currentVersion: '0.19.1', platform: 'win32',
    downloadAsset, run, tmpRoot: base,
  });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.restored, true);
  assert.ok(res.missing.includes('lib/sandbox/TetherSandbox.cs'));
  assert.strictEqual(validateInstallDir(pkgDir, '0.19.1').ok, true);
});

test('fault injection: interrupted live install and successful update cleanup + pending recovery scan', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-upd-ok-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const { prefix, pkgDir } = createFakePrefix(base, '0.19.1');
  const recRoot = path.join(base, 'rec');
  const { downloadAsset, hash } = makeFakeDownloader('0.20.0');

  // 1. Interrupted live install rolls back
  const rInt = await safeInstallRelease('0.20.0', {
    currentRoot: pkgDir, currentVersion: '0.19.1', platform: 'win32',
    downloadAsset, tmpRoot: base, recoveryRoot: recRoot,
    run: (_cmd, info) => {
      if (info.phase === 'stage') { createFakeInstall(stagedPackageDir(info.stagePrefix, 'win32'), '0.20.0'); return { status: 0 }; }
      fs.rmSync(pkgDir, { recursive: true, force: true });
      throw new Error('SIGINT interrupted');
    },
  });
  assert.strictEqual(rInt.ok, false);
  assert.strictEqual(rInt.restored, true);
  assert.strictEqual(validateInstallDir(pkgDir, '0.19.1').ok, true);

  // 2. Successful update installs v0.20.0 and leaves zero staging/backup leftovers
  const rOk = await safeInstallRelease('0.20.0', {
    currentRoot: pkgDir, currentVersion: '0.19.1', platform: 'win32',
    downloadAsset, tmpRoot: base, recoveryRoot: recRoot,
    run: (_cmd, info) => {
      if (info.phase === 'stage') { createFakeInstall(stagedPackageDir(info.stagePrefix, 'win32'), '0.20.0'); return { status: 0 }; }
      fs.rmSync(pkgDir, { recursive: true, force: true });
      createFakeInstall(pkgDir, '0.20.0');
      fs.writeFileSync(path.join(prefix, 'tether.cmd'), '@ECHO OFF\r\nREM 0.20.0\r\n');
      return { status: 0 };
    },
  });
  assert.strictEqual(rOk.ok, true);
  assert.strictEqual(rOk.version, '0.20.0');
  assert.strictEqual(rOk.sha256, hash);
  assert.strictEqual(validateInstallDir(pkgDir, '0.20.0').ok, true);
  assert.deepStrictEqual(findPendingRecovery(recRoot), []);
});
