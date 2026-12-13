#!/usr/bin/env node
'use strict';
// Canonical release artifact builder & verifier for Tether.
// Builds ONE npm tarball (`tether-<version>.tgz`), validates every packaged file (and confirms removed T3 Code
// modules / secrets are absent), copies exact verified bytes to `tether.tgz`, and emits `SHA256SUMS.txt`.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const { REQUIRED_RUNTIME_FILES, sha256File } = require('../lib/update');
const { POSTINSTALL } = require('../lib/remove-ps1-shim');

// Any of these makes npm prepare a git dependency with a nested install (pacote lib/git.js, #prepareDir).
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall', 'prepare', 'prepack', 'build'];

const ROOT = path.resolve(__dirname, '..');
const CONTENTS = new Set([...REQUIRED_RUNTIME_FILES, 'README.md', 'docs/reference.md',
  'NOTICE', 'LICENSE', 'tether.config.example.json']);

function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const outDir = path.resolve(process.argv[2] || path.join(os.tmpdir(), `tether-release-${pkg.version}`));
  fs.mkdirSync(outDir, { recursive: true });
  const cacheDir = path.join(outDir, '.npm-cache');
  const options = { cwd: ROOT, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, npm_config_cache: cacheDir, npm_config_pack_destination: outDir } };
  // The archive gets the Windows shim postinstall; the repository's package.json must not have it (see POSTINSTALL).
  const pkgPath = path.join(ROOT, 'package.json');
  const sourcePkgText = fs.readFileSync(pkgPath, 'utf8');
  if (INSTALL_SCRIPTS.some((s) => pkg.scripts && pkg.scripts[s])) {
    throw new Error('package.json must not have install scripts; they break github: installs. See lib/remove-ps1-shim.js.');
  }
  const releasePkgText = JSON.stringify({ ...pkg, scripts: { ...pkg.scripts, postinstall: POSTINSTALL } }, null, 2) + '\n';
  let pack;
  try {
    fs.writeFileSync(pkgPath, releasePkgText);
    pack = process.platform === 'win32'
      ? spawnSync('cmd.exe', ['/d', '/s', '/c', 'npm.cmd pack'], options)
      : spawnSync('npm', ['pack', '--pack-destination', outDir], options);
  } finally {
    fs.writeFileSync(pkgPath, sourcePkgText);
  }
  // Every file under lib is runtime code. Additions must update both inventories.
  for (const file of fs.readdirSync(path.join(ROOT, 'lib'), { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const rel = path.relative(ROOT, path.join(file.parentPath || file.path, file.name)).split(path.sep).join('/');
    if (!CONTENTS.has(rel)) throw new Error('Unlisted runtime file ' + rel);
  }
  if (pack.status !== 0) {
    console.error(pack.stderr || pack.stdout || 'npm pack failed');
    process.exit(1);
  }
  const versionedName = `tether-${pkg.version}.tgz`;
  const versionedPath = path.join(outDir, versionedName);
  if (!fs.existsSync(versionedPath)) {
    console.error(`Expected packed archive not found: ${versionedPath}`);
    process.exit(1);
  }

  // Inspect tarball contents using system tar (ships on Windows 10/11, macOS, Linux).
  const list = spawnSync('tar', ['-tzf', versionedPath], { encoding: 'utf8' });
  if (list.status !== 0) {
    console.error(list.stderr || 'tar -tzf failed');
    process.exit(1);
  }
  const entries = new Set(
    list.stdout.split(/\r?\n/).map((l) => l.trim().replace(/^package\//, '')).filter(Boolean)
  );
  const missing = REQUIRED_RUNTIME_FILES.filter((f) => !entries.has(f));
  if (missing.length) {
    console.error(`Packed archive missing required runtime files: ${missing.join(', ')}`);
    process.exit(1);
  }
  const unexpected = [...entries].filter(f => !CONTENTS.has(f));
  const absent = [...CONTENTS].filter(f => !entries.has(f));
  if (unexpected.length || absent.length || list.stdout.trim().split(/\r?\n/).length !== entries.size) {
    throw new Error('Archive inventory mismatch ' + JSON.stringify({ unexpected, absent }));
  }
  // Compare the actual packed bytes, including lifecycle entry points, with the release source.
  const check = fs.mkdtempSync(path.join(outDir, 'verify-'));
  try {
    const extract = spawnSync('tar', ['-xzf', versionedPath, '-C', check]);
    if (extract.status !== 0) throw new Error('Archive extraction failed');
    for (const rel of CONTENTS) {
      const file = path.join(check, 'package', rel);
      const expected = rel === 'package.json'
        ? crypto.createHash('sha256').update(releasePkgText).digest('hex')
        : sha256File(path.join(ROOT, rel));
      if (!fs.lstatSync(file).isFile() || sha256File(file) !== expected) {
        throw new Error('Packed bytes differ for ' + rel);
      }
    }
  } finally {
    fs.rmSync(check, { recursive: true, force: true });
  }

  // Create canonical stable-name copy (`tether.tgz`) with identical bytes.
  const latestName = 'tether.tgz';
  const latestPath = path.join(outDir, latestName);
  fs.copyFileSync(versionedPath, latestPath);

  const hashVersioned = sha256File(versionedPath);
  const hashLatest = sha256File(latestPath);
  if (hashVersioned !== hashLatest) {
    console.error('Byte parity check failed between versioned and stable archives.');
    process.exit(1);
  }

  const sumsPath = path.join(outDir, 'SHA256SUMS.txt');
  fs.writeFileSync(sumsPath, `${hashVersioned}  ${versionedName}\n${hashLatest}  ${latestName}\n`, 'utf8');
  fs.rmSync(cacheDir, { recursive: true, force: true });

  console.log(JSON.stringify({
    ok: true,
    version: pkg.version,
    outDir,
    entries: entries.size,
    sizeBytes: fs.statSync(versionedPath).size,
    versionedPath,
    latestPath,
    sumsPath,
    sha256: hashVersioned,
  }, null, 2));
}

if (require.main === module) main();
