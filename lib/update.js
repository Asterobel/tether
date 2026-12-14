'use strict';
// Canonical release discovery and transactional self-updater for Tether.
//
// Design:
// 1. Discovers an actual complete published GitHub release containing both its immutable versioned tarball
//    (`tether-<version>.tgz`) and `SHA256SUMS.txt` (never advertises incomplete tags/releases).
// 2. Acquires an exclusive update lock outside the installation directory.
// 3. Downloads the immutable candidate tarball and checksum manifest ONCE and verifies SHA-256.
// 4. Stages THAT EXACT local tarball into an isolated prefix and validates metadata + all required runtime files.
// 5. Backs up BOTH the existing package directory AND npm launchers outside the target directory; aborts before
//    destructive replacement if backup fails.
// 6. Installs THAT EXACT SAME validated tarball live (no second download, no Git repackaging).
// 7. Validates the installed package and launchers; rolls back package + launchers automatically on any failure
//    and re-validates before reporting the previous version usable.
const fs = require('fs');
const { rmSync, cpSync } = require('./winfs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { spawnSync } = require('child_process');
const { STATE_DIR } = require('./config');

const OWNER_REPO = 'Asterobel/tether';
const RELEASE_API_URL = `https://api.github.com/repos/${OWNER_REPO}/releases/latest`;
const LATEST_TARBALL_URL = `https://github.com/${OWNER_REPO}/releases/latest/download/tether.tgz`;

const versionTarballName = (v) => `tether-${v}.tgz`;
const versionTarballUrl = (v) => `https://github.com/${OWNER_REPO}/releases/download/v${v}/${versionTarballName(v)}`;
const checksumsUrl = (v) => `https://github.com/${OWNER_REPO}/releases/download/v${v}/SHA256SUMS.txt`;

const REQUIRED_RUNTIME_FILES = [
  'package.json',
  'tether.js',
  'lib/activity.js',
  'lib/banner.js',
  'lib/cimd.js',
  'lib/cli.js',
  'lib/commands.js',
  'lib/config.js',
  'lib/detect.js',
  'lib/discovery.js',
  'lib/file-icons.js',
  'lib/fonts.js',
  'lib/font-workflow.js',
  'lib/format.js',
  'lib/projects.js',
  'lib/setup-draft.js',
  'lib/frame.js',
  'lib/fullscreen.js',
  'lib/hub.js',
  'lib/jail.js',
  'lib/keys.js',
  'lib/listview.js',
  'lib/mcp.js',
  'lib/migrate.js',
  'lib/modal.js',
  'lib/multiselect.js',
  'lib/notify.js',
  'lib/oauth.js',
  'lib/output.js',
  'lib/palette.js',
  'lib/picker.js',
  'lib/policy.js',
  'lib/prompt.js',
  'lib/remove-ps1-shim.js',
  'lib/sandbox.js',
  'lib/sandbox/TetherSandbox.cs',
  'lib/screen.js',
  'lib/server.js',
  'lib/session-state.js',
  'lib/setup.js',
  'lib/skills.js',
  'lib/supervisor.js',
  'lib/termsafe.js',
  'lib/tools.js',
  'lib/tunnel.js',
  'lib/ui.js',
  'lib/update.js',
  'lib/usage.js',
  'lib/winfs.js',
  'lib/workspace.js',
];

const parse = (v) => {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '').trim());
  return m ? m.slice(1).map(Number) : null;
};
const newer = (a, b) => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
};

/** Canonical one-command global install for a version (immutable release tarball) or latest stable URL. */
function installCommand(latest = null, platform = process.platform) {
  const npm = platform === 'win32' ? 'npm.cmd' : 'npm';
  const url = latest ? versionTarballUrl(latest) : LATEST_TARBALL_URL;
  if (platform === 'win32') {
    return `${npm} install -g --allow-remote=root --allow-scripts=${url} ${url}`;
  }
  return `${npm} install -g --allow-remote=root ${url}`;
}

// There is deliberately no `github:` install command: release archives are verified and carry the postinstall. Git
// installs of 0.19.0 to 0.20.1 are empty (npm's nested prepare install inherits `-g`, links the package folder to a
// temporary clone and deletes it); later tags install from git only because the repository's package.json has no
// install script (see POSTINSTALL in remove-ps1-shim.js), which the 0.19.0 and 0.19.1 updaters rely on.

/** Command that installs a locally downloaded, pre-verified `.tgz` archive (used for both staging and live install). */
function localInstallCommand(tgzPath, { prefix = null, platform = process.platform } = {}) {
  const npm = platform === 'win32' ? 'npm.cmd' : 'npm';
  const abs = path.resolve(tgzPath);
  const prefixFlag = prefix ? ` --prefix "${path.resolve(prefix)}"` : '';
  if (platform === 'win32') {
    return `${npm} install -g${prefixFlag} --allow-file=root --allow-scripts="${abs}" "${abs}"`;
  }
  return `${npm} install -g${prefixFlag} --allow-file=root "${abs}"`;
}

/** Backwards-compatible helper retained for tests/callers inspecting staging install invocations. */
function stageInstallCommand(tgzOrVersion, stagePrefix, platform = process.platform) {
  if (String(tgzOrVersion || '').endsWith('.tgz')) {
    return localInstallCommand(tgzOrVersion, { prefix: stagePrefix, platform });
  }
  const npm = platform === 'win32' ? 'npm.cmd' : 'npm';
  const url = versionTarballUrl(tgzOrVersion);
  return `${npm} install -g --prefix "${stagePrefix}" --allow-remote=root${platform === 'win32' ? ` --allow-scripts=${url}` : ''} ${url}`;
}

/** Where npm places the package directory inside a global prefix on this platform. */
function stagedPackageDir(prefix, platform = process.platform) {
  return platform === 'win32'
    ? path.join(prefix, 'node_modules', 'tether')
    : path.join(prefix, 'lib', 'node_modules', 'tether');
}

/** Derives the global prefix from an installed package directory (`<prefix>/node_modules/tether` or `<prefix>/lib/node_modules/tether`). */
function inferPrefixFromPackageDir(packageDir, platform = process.platform) {
  if (!packageDir) return null;
  const resolved = path.resolve(packageDir);
  if (path.basename(resolved).toLowerCase() !== 'tether') return null;
  const nm = path.dirname(resolved);
  if (path.basename(nm).toLowerCase() !== 'node_modules') return null;
  const parent = path.dirname(nm);
  if (platform !== 'win32' && path.basename(parent).toLowerCase() === 'lib') {
    return path.dirname(parent);
  }
  return parent;
}

/** Returns the launcher paths belonging to Tether inside a global prefix. */
function launcherPaths(prefix, platform = process.platform) {
  if (!prefix) return [];
  const base = path.resolve(prefix);
  if (platform === 'win32') {
    return [
      path.join(base, 'tether'),
      path.join(base, 'tether.cmd'),
      path.join(base, 'tether.ps1'),
    ];
  }
  return [path.join(base, 'bin', 'tether')];
}

/** Validates that required launchers exist in a global prefix after installation. */
function validateLaunchers(prefix, platform = process.platform) {
  if (!prefix) return { ok: true, missing: [], warnings: [] };
  const base = path.resolve(prefix);
  const missing = [];
  const warnings = [];
  if (platform === 'win32') {
    if (!fs.existsSync(path.join(base, 'tether.cmd'))) missing.push('tether.cmd');
    if (fs.existsSync(path.join(base, 'tether.ps1'))) {
      warnings.push('tether.ps1 still exists (PowerShell under Restricted policy may block bare `tether`; run `tether.cmd` or remove tether.ps1).');
    }
  } else {
    if (!fs.existsSync(path.join(base, 'bin', 'tether'))) missing.push('bin/tether');
  }
  return { ok: missing.length === 0, missing, warnings };
}

/**
 * Validates an installed Tether directory: checks package.json metadata, optional expected version,
 * all required runtime files, and any `node <script>` lifecycle script referenced by package.json.
 */
function validateInstallDir(dir, expectedVersion = null) {
  if (!dir || !fs.existsSync(dir)) {
    return { ok: false, reason: 'Installation directory is missing.', missing: ['package.json'] };
  }
  const pkgPath = path.join(dir, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch {
    return { ok: false, reason: 'package.json is missing or unreadable.', missing: ['package.json'] };
  }
  if (!pkg || pkg.name !== 'tether' || typeof pkg.version !== 'string') {
    return { ok: false, reason: 'package.json does not describe a valid tether installation.', missing: [] };
  }
  if (expectedVersion && pkg.version !== expectedVersion) {
    return {
      ok: false,
      reason: `Expected version ${expectedVersion}, found ${pkg.version}.`,
      version: pkg.version,
      missing: [],
    };
  }
  const required = REQUIRED_RUNTIME_FILES.slice();
  const postinstall = pkg.scripts && typeof pkg.scripts.postinstall === 'string' ? pkg.scripts.postinstall.trim() : '';
  const m = /^node\s+([^\s'"]+)$/.exec(postinstall);
  if (m && m[1] !== '-e' && !required.includes(m[1])) required.push(m[1]);

  const missing = required.filter((rel) => {
    const full = path.resolve(dir, rel);
    return !full.startsWith(path.resolve(dir) + path.sep) || !fs.lstatSync(full, { throwIfNoEntry: false })?.isFile();
  });
  if (missing.length > 0) {
    return {
      ok: false,
      reason: `Missing required runtime file(s): ${missing.join(', ')}`,
      version: pkg.version,
      missing,
    };
  }
  return { ok: true, version: pkg.version, missing: [] };
}

/** Parses a SHA256SUMS.txt file into a Map<filename, lowercaseHexDigest>. */
function parseChecksums(text) {
  const map = new Map();
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!m) continue;
    const digest = m[1].toLowerCase();
    const name = path.basename(m[2].trim());
    if (name) map.set(name, digest);
  }
  return map;
}

/** Computes lowercase hex SHA-256 of a file on disk. */
function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function httpsGet(url, { timeoutMs = 10_000, headers = {}, maxRedirects = 5, destFile = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      timeout: timeoutMs,
      headers: { 'User-Agent': 'tether-updater', ...headers },
    }, (res) => {
      const code = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
        res.resume();
        if (maxRedirects <= 0) return reject(new Error('Too many redirects'));
        const nextUrl = new URL(res.headers.location, url).toString();
        return httpsGet(nextUrl, { timeoutMs, headers, maxRedirects: maxRedirects - 1, destFile }).then(resolve, reject);
      }
      if (code < 200 || code >= 300) {
        res.resume();
        return reject(new Error(`HTTP ${code} for ${url}`));
      }
      if (destFile) {
        const ws = fs.createWriteStream(destFile);
        res.pipe(ws);
        ws.on('finish', () => resolve({ status: code, file: destFile }));
        ws.on('error', reject);
        res.on('error', reject);
        return;
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: code, text: data }));
      res.on('error', reject);
    });
    req.on('timeout', () => { req.destroy(new Error('Request timed out')); });
    req.on('error', reject);
  });
}

/** Queries GitHub Releases API for the latest published complete release. Returns parsed release JSON or null. */
async function fetchLatestRelease(apiUrl = RELEASE_API_URL, timeoutMs = 4000) {
  try {
    const res = await httpsGet(apiUrl, {
      timeoutMs,
      headers: { Accept: 'application/vnd.github+json' },
    });
    return JSON.parse(res.text);
  } catch {
    return null;
  }
}

/** Validates that a GitHub release object is published (not draft/prerelease) and contains required versioned assets. */
function extractCompleteRelease(release) {
  if (!release || typeof release !== 'object') return null;
  if (release.draft || release.prerelease) return null;
  const tag = String(release.tag_name || '').trim();
  const parsed = parse(tag);
  if (!parsed) return null;
  const latest = parsed.join('.');
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const tgzName = versionTarballName(latest);
  const tgzAsset = assets.find((a) => a && a.name === tgzName && typeof a.browser_download_url === 'string' && a.browser_download_url);
  const sumAsset = assets.find((a) => a && a.name === 'SHA256SUMS.txt' && typeof a.browser_download_url === 'string' && a.browser_download_url);
  if (!tgzAsset || !sumAsset) return null;
  return {
    latest,
    tag,
    assetName: tgzName,
    tarballUrl: tgzAsset.browser_download_url,
    checksumsUrl: sumAsset.browser_download_url,
  };
}

/**
 * Checks for a newer complete published release.
 */
async function checkForUpdate({
  version,
  root,
  apiUrl = RELEASE_API_URL,
  timeoutMs = 4000,
  fetchRelease = fetchLatestRelease,
  env = process.env,
  onUnavailable,
} = {}) {
  if (env.TETHER_NO_UPDATE_CHECK) return null;
  if (root && fs.existsSync(path.join(root, '.git'))) {
    onUnavailable?.('Git checkout. Use Git to check for updates.');
    return null;
  }
  const cur = parse(version);
  if (!cur) return null;

  const raw = await fetchRelease(apiUrl, timeoutMs);
  if (!raw) {
    onUnavailable?.('Could not reach GitHub Releases. Check your connection.');
    return null;
  }
  const complete = extractCompleteRelease(raw);
  if (!complete) {
    // Published release exists without required assets (incomplete publish) — do not advertise it.
    return null;
  }
  return newer(parse(complete.latest), cur) ? { current: version, ...complete } : null;
}

/** Parses `npm -v` output into its major version, or null when it can't be read. */
function parseNpmMajor(text) {
  const m = /^\s*(\d+)\.\d+\.\d+/.exec(String(text || ''));
  return m ? Number(m[1]) : null;
}

let cachedNpmMajor;
function npmMajor() {
  if (cachedNpmMajor !== undefined) return cachedNpmMajor;
  try {
    const r = process.platform === 'win32'
      ? spawnSync('cmd.exe', ['/d', '/s', '/c', 'npm.cmd', '-v'], { encoding: 'utf8', timeout: 5000, windowsHide: true })
      : spawnSync('npm', ['-v'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    cachedNpmMajor = r && r.status === 0 ? parseNpmMajor(r.stdout) : null;
  } catch {
    cachedNpmMajor = null;
  }
  return cachedNpmMajor;
}

/**
 * npm 12 added `--allow-file`/`--allow-scripts` and refuses file installs and install scripts without them; npm 11
 * and older print "Unknown cli config" for each. Pass them unless npm is known to be older than 12.
 */
const needsAllowFlags = (major) => major === null || major >= 12;

function defaultRun(_command, { tgzPath, stagePrefix, livePrefix, phase }) {
  const prefix = stagePrefix || livePrefix;
  const allow = needsAllowFlags(npmMajor());
  // Keep filesystem paths out of shell source, even for custom prefixes.
  const options = { stdio: 'inherit', windowsHide: true };
  if (process.platform !== 'win32') {
    return spawnSync('npm', ['install', '-g', '--prefix', prefix, ...(allow ? ['--allow-file=root'] : []), tgzPath], options);
  }
  const env = { ...process.env, TETHER_INSTALL_PREFIX: prefix, TETHER_ARCHIVE: tgzPath };
  if (phase === 'stage-local') {
    return spawnSync('cmd.exe', ['/d', '/v:off', '/c',
      `npm.cmd install --global=false --no-save --ignore-scripts --no-audit --no-fund --package-lock=false${allow ? ' --allow-file=root' : ''} "%TETHER_ARCHIVE%"`],
      { ...options, cwd: prefix, env, windowsVerbatimArguments: true });
  }
  const flags = allow ? ' --allow-file=root --allow-scripts="%TETHER_ARCHIVE%"' : '';
  return spawnSync('cmd.exe', ['/d', '/v:off', '/c',
    `npm.cmd install -g --prefix "%TETHER_INSTALL_PREFIX%"${flags} "%TETHER_ARCHIVE%"`],
    { ...options, env, windowsVerbatimArguments: true });
}

function versionProbe(root, version) {
  const r = spawnSync(process.execPath, [path.join(root, 'tether.js'), '--version'],
    { encoding: 'utf8', timeout: 10000, windowsHide: true });
  return r.status === 0 && r.stdout.trim() === version;
}

async function defaultDownloadAsset(url, destFile, timeoutMs = 60_000) {
  await httpsGet(url, { timeoutMs, destFile });
  return destFile;
}

/** True when `p` is a symlink or (on Windows) a junction, dangling or not. A real install is always a plain folder. */
function isLinkPath(p) {
  try { return !!p && fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
}

function rmQuiet(p) {
  if (!p) return;
  // Remove a link itself, never what it points at.
  if (isLinkPath(p)) {
    try { fs.unlinkSync(p); return; } catch {}
    try { fs.rmdirSync(p); return; } catch {}
  }
  try { rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return !!(e && e.code === 'EPERM'); }
}

function acquireUpdateLock(lockFile, staleMs = 30 * 60_000) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }) + '\n'); }
      finally { fs.closeSync(fd); }
      return () => { try { rmSync(lockFile, { force: true }); } catch {} };
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      let stale = false;
      try {
        const d = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        stale = !d || !isPidAlive(d.pid);
      } catch {
        try {
          const st = fs.statSync(lockFile);
          stale = Date.now() - st.mtimeMs > staleMs;
        } catch { stale = true; }
      }
      if (stale && attempt === 0) {
        try { rmSync(lockFile, { force: true }); } catch {}
        continue;
      }
      return null;
    }
  }
  return null;
}

function defaultRecoveryRoot() {
  return path.join(STATE_DIR, 'update-recovery');
}

/** Scans recoveryRoot for any incomplete/failed update backup left on disk. */
function findPendingRecovery(recoveryRoot = defaultRecoveryRoot()) {
  if (!recoveryRoot || !fs.existsSync(recoveryRoot)) return [];
  const found = [];
  let entries;
  try { entries = fs.readdirSync(recoveryRoot, { withFileTypes: true }); } catch { return []; }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const dir = path.join(recoveryRoot, ent.name);
    const metaFile = path.join(dir, 'recovery.json');
    if (!fs.existsSync(metaFile)) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      found.push({ dir, ...meta });
    } catch {
      found.push({ dir, state: 'corrupt-metadata' });
    }
  }
  return found;
}

/** Backs up package directory and npm-generated launchers outside `currentRoot`. Throws on any failure. */
function createBackup({ currentRoot, currentVersion, targetVersion, livePrefix, platform, recoveryRoot, recoveryCommand }) {
  fs.mkdirSync(recoveryRoot, { recursive: true });
  const backupRoot = fs.mkdtempSync(path.join(recoveryRoot, 'backup-'));
  try {
    const backupPkg = path.join(backupRoot, 'tether');
    cpSync(currentRoot, backupPkg, { recursive: true, verbatimSymlinks: true });
    // Verify the copied backup itself is valid before declaring backup ready.
    const check = validateInstallDir(backupPkg, currentVersion || null);
    if (!check.ok) throw new Error(`Backup verification failed: ${check.reason}`);

    const backupLaunchersDir = path.join(backupRoot, 'launchers');
    const savedLaunchers = [];
    if (livePrefix) {
      fs.mkdirSync(backupLaunchersDir, { recursive: true });
      for (const lp of launcherPaths(livePrefix, platform)) {
        if (!fs.existsSync(lp)) continue;
        const rel = path.relative(livePrefix, lp);
        const dest = path.join(backupLaunchersDir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(lp, dest);
        savedLaunchers.push(rel);
      }
    }
    const meta = {
      state: 'in-progress',
      previousVersion: currentVersion || null,
      targetVersion,
      targetDir: currentRoot,
      prefix: livePrefix || null,
      launchers: savedLaunchers,
      recoveryCommand,
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(backupRoot, 'recovery.json'), JSON.stringify(meta, null, 2) + '\n', { mode: 0o600 });
    return { backupRoot, backupPkg, backupLaunchersDir, savedLaunchers, meta };
  } catch (e) {
    rmQuiet(backupRoot);
    throw e;
  }
}

/** Restores package directory and launchers from backup, then validates both. */
function restoreFromBackup(backup, { currentRoot, currentVersion, livePrefix, platform }) {
  if (!backup || !backup.backupPkg || !fs.existsSync(backup.backupPkg)) return false;
  rmQuiet(currentRoot);
  fs.mkdirSync(path.dirname(currentRoot), { recursive: true });
  cpSync(backup.backupPkg, currentRoot, { recursive: true, verbatimSymlinks: true });

  if (livePrefix && backup.savedLaunchers && backup.savedLaunchers.length) {
    // Remove any newly created shims that weren't in the backup (e.g. a newly dropped tether.ps1).
    const savedSet = new Set(backup.savedLaunchers.map((r) => r.toLowerCase()));
    for (const lp of launcherPaths(livePrefix, platform)) {
      const rel = path.relative(livePrefix, lp);
      if (!savedSet.has(rel.toLowerCase()) && fs.existsSync(lp)) {
        try { rmSync(lp, { force: true }); } catch {}
      }
    }
    for (const rel of backup.savedLaunchers) {
      const src = path.join(backup.backupLaunchersDir, rel);
      const dst = path.join(livePrefix, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
  }

  const pkgOk = validateInstallDir(currentRoot, currentVersion || null).ok;
  const launchOk = !livePrefix || validateLaunchers(livePrefix, platform).ok;
  return pkgOk && launchOk;
}

/**
 * Transactional self-update:
 * 1. Acquire update lock (rejects concurrent updates).
 * 2. Download immutable candidate tarball + SHA256SUMS.txt ONCE.
 * 3. Verify SHA-256 checksum.
 * 4. Stage-install THAT EXACT tarball into an isolated prefix and validate all required files.
 * 5. Create mandatory backup (package + launchers) outside currentRoot — abort if backup fails.
 * 6. Install THAT EXACT SAME validated tarball live.
 * 7. Validate live package + launchers; roll back package + launchers on failure and re-validate.
 */
async function safeInstallRelease(releaseOrVersion, {
  currentRoot = null,
  currentVersion = null,
  livePrefix = null,
  platform = process.platform,
  run = defaultRun,
  downloadAsset = defaultDownloadAsset,
  tmpRoot = os.tmpdir(),
  recoveryRoot = null,
  backupFn = createBackup,
  probe = run === defaultRun ? versionProbe : null,
} = {}) {
  const rel = typeof releaseOrVersion === 'string'
    ? {
      latest: releaseOrVersion.replace(/^v/, ''),
      assetName: versionTarballName(releaseOrVersion.replace(/^v/, '')),
      tarballUrl: versionTarballUrl(releaseOrVersion.replace(/^v/, '')),
      checksumsUrl: checksumsUrl(releaseOrVersion.replace(/^v/, '')),
    }
    : releaseOrVersion;
  const latest = rel && rel.latest ? String(rel.latest).replace(/^v/, '') : '';
  const assetName = (rel && rel.assetName) || versionTarballName(latest);
  const tgzUrl = (rel && rel.tarballUrl) || versionTarballUrl(latest);
  const sumUrl = (rel && rel.checksumsUrl) || checksumsUrl(latest);
  const recoveryCommand = installCommand(latest, platform);
  const resolvedPrefix = livePrefix || inferPrefixFromPackageDir(currentRoot, platform);
  const recRoot = recoveryRoot || (tmpRoot === os.tmpdir() ? defaultRecoveryRoot() : path.join(tmpRoot, 'tether-upd-recovery'));
  const liveIntact = (ver) => (currentRoot ? validateInstallDir(currentRoot, ver || null).ok : true);

  // 1. Acquire exclusive update lock.
  const lockFile = path.join(recRoot, 'update.lock');
  let releaseLock;
  try {
    releaseLock = acquireUpdateLock(lockFile);
  } catch (e) {
    return {
      ok: false, stage: 'lock', reason: `Could not acquire update lock: ${e.message}`,
      missing: [], restored: false, installedIntact: liveIntact(currentVersion), recoveryCommand,
    };
  }
  if (!releaseLock) {
    return {
      ok: false, stage: 'lock', reason: 'Another Tether update is already in progress.',
      missing: [], restored: false, installedIntact: liveIntact(currentVersion), recoveryCommand,
    };
  }

  let workDir = null;
  let backup = null;
  try {
    if (!/^\d+\.\d+\.\d+$/.test(latest) || assetName !== versionTarballName(latest) ||
        !currentRoot || !resolvedPrefix || path.resolve(currentRoot) !== stagedPackageDir(path.resolve(resolvedPrefix), platform) ||
        !liveIntact(currentVersion) || fs.lstatSync(currentRoot).isSymbolicLink() ||
        fs.existsSync(path.join(currentRoot, '.git'))) {
      return { ok: false, stage: 'preflight', reason: 'Update requires a valid global Tether installation and versioned archive.',
        missing: [], restored: false, installedIntact: false, recoveryCommand };
    }
    // 2. Download candidate tarball + SHA256SUMS.txt ONCE.
    workDir = fs.mkdtempSync(path.join(tmpRoot, 'tether-upd-work-'));
    const tgzPath = path.join(workDir, assetName);
    const sumPath = path.join(workDir, 'SHA256SUMS.txt');
    try {
      await downloadAsset(tgzUrl, tgzPath);
      await downloadAsset(sumUrl, sumPath);
    } catch (e) {
      return {
        ok: false, stage: 'download', reason: `Failed to download release artifacts: ${e.message}`,
        missing: [], restored: false, installedIntact: liveIntact(currentVersion), recoveryCommand,
      };
    }

    // 3. Verify SHA-256 integrity against SHA256SUMS.txt.
    let expectedHash;
    let actualHash;
    try {
      const sums = parseChecksums(fs.readFileSync(sumPath, 'utf8'));
      expectedHash = sums.get(assetName);
      if (!expectedHash) {
        return {
          ok: false, stage: 'checksum', reason: `SHA256SUMS.txt does not contain an entry for ${assetName}.`,
          missing: [], restored: false, installedIntact: liveIntact(currentVersion), recoveryCommand,
        };
      }
      actualHash = sha256File(tgzPath);
    } catch (e) {
      return {
        ok: false, stage: 'checksum', reason: `Could not verify artifact checksum: ${e.message}`,
        missing: [], restored: false, installedIntact: liveIntact(currentVersion), recoveryCommand,
      };
    }
    if (actualHash !== expectedHash) {
      return {
        ok: false, stage: 'checksum',
        reason: `Checksum mismatch for ${assetName}: expected ${expectedHash.slice(0, 12)}..., got ${actualHash.slice(0, 12)}...`,
        missing: [], restored: false, installedIntact: liveIntact(currentVersion), recoveryCommand,
      };
    }

    // 4. Stage-install THAT EXACT local tarball into an isolated prefix and validate all required files.
    const stagePrefix = path.join(workDir, 'stage-prefix');
    fs.mkdirSync(stagePrefix, { recursive: true });
    let stageRes;
    try {
      stageRes = run(localInstallCommand(tgzPath, { prefix: stagePrefix, platform }), { phase: 'stage', tgzPath, stagePrefix });
    } catch (e) {
      return {
        ok: false, stage: 'stage', reason: `Candidate staging interrupted: ${e.message}`,
        missing: [], restored: false, installedIntact: liveIntact(currentVersion), recoveryCommand,
      };
    }
    if (!stageRes || stageRes.status !== 0) {
      return {
        ok: false, stage: 'stage', reason: 'Candidate install failed during staging; existing installation was not modified.',
        missing: [], restored: false, installedIntact: liveIntact(currentVersion), recoveryCommand,
      };
    }
    let candidate = stagedPackageDir(stagePrefix, platform);
    // Some Windows npm installations exit successfully without populating the global prefix.
    // Retry only an absent package. Never search other prefixes or accept an incomplete package.
    if (platform === 'win32' && !isLinkPath(candidate) && !fs.existsSync(candidate)) {
      if (sha256File(tgzPath) !== expectedHash) {
        return { ok: false, stage: 'checksum', reason: 'Archive changed during staging.',
          missing: [], restored: false, installedIntact: liveIntact(currentVersion), recoveryCommand };
      }
      const local = path.join(workDir, 'local-stage');
      fs.mkdirSync(local);
      fs.writeFileSync(path.join(local, 'package.json'), '{"private":true}');
      candidate = stagedPackageDir(local, platform);
      const retry = run(`npm.cmd install --global=false --prefix "${local}" --ignore-scripts --no-save --no-audit --no-fund --package-lock=false --allow-file=root "${tgzPath}"`,
        { phase: 'stage-local', tgzPath, stagePrefix: local });
      if (retry?.status !== 0 || !fs.existsSync(candidate)) {
        return { ok: false, stage: 'validate-stage', reason: 'npm did not stage Tether. Close Tether sessions and reinstall the verified GitHub release archive.',
          missing: ['package.json'], restored: false, installedIntact: liveIntact(currentVersion), recoveryCommand };
      }
    }
    const stageVal = isLinkPath(candidate)
      ? { ok: false, reason: 'npm linked the package folder instead of installing it.', missing: [] }
      : validateInstallDir(candidate, latest);
    if (!stageVal.ok) {
      return {
        ok: false, stage: 'validate-stage', reason: `Candidate package validation failed: ${stageVal.reason}`,
        missing: stageVal.missing, restored: false, installedIntact: liveIntact(currentVersion), recoveryCommand,
      };
    }

    // 5. Mandatory backup of existing package + launchers outside currentRoot BEFORE destructive replacement.
    if (probe && !probe(candidate, latest)) {
      return { ok: false, stage: 'validate-stage', reason: 'Staged CLI version probe failed.',
        missing: [], restored: false, installedIntact: liveIntact(currentVersion), recoveryCommand };
    }
    if (sha256File(tgzPath) !== expectedHash) {
      return { ok: false, stage: 'checksum', reason: 'Archive changed during staging.',
        missing: [], restored: false, installedIntact: liveIntact(currentVersion), recoveryCommand };
    }
    {
      try {
        backup = backupFn({
          currentRoot,
          currentVersion,
          targetVersion: latest,
          livePrefix: resolvedPrefix,
          platform,
          recoveryRoot: recRoot,
          recoveryCommand,
        });
      } catch (e) {
        return {
          ok: false, stage: 'backup',
          reason: `Backup preparation failed; live installation was not modified (${e.message}).`,
          missing: [], restored: false, installedIntact: liveIntact(currentVersion), recoveryCommand,
        };
      }
    }

    // 6. Install THAT EXACT SAME validated tarball live.
    const liveCmd = localInstallCommand(tgzPath, { prefix: resolvedPrefix, platform });
    let liveRes = null;
    let liveErr = null;
    try {
      liveRes = run(liveCmd, { phase: 'live', tgzPath, livePrefix: resolvedPrefix });
    } catch (e) {
      liveErr = e;
    }

    // 7. Post-install validation of package files and launchers.
    let failureReason = liveErr
      ? `Live installation interrupted: ${liveErr.message}`
      : (!liveRes || liveRes.status !== 0 ? 'Live npm install exited with a non-zero status.' : '');
    let missing = [];

    if (!failureReason) {
      const postVal = !currentRoot ? { ok: true, missing: [] }
        : isLinkPath(currentRoot) ? { ok: false, reason: 'the package folder is a link, not an installed copy.', missing: [] }
          : validateInstallDir(currentRoot, latest);
      const launchVal = resolvedPrefix ? validateLaunchers(resolvedPrefix, platform) : { ok: true, missing: [], warnings: [] };
      if (postVal.ok && launchVal.ok && probe && !probe(currentRoot, latest)) {
        postVal.ok = false;
        postVal.reason = 'Installed CLI version probe failed.';
      }
      if (postVal.ok && launchVal.ok) {
        if (backup) rmQuiet(backup.backupRoot);
        return {
          ok: true,
          version: latest,
          stage: 'done',
          restored: false,
          installedIntact: true,
          warnings: launchVal.warnings,
          sha256: actualHash,
          recoveryCommand,
        };
      }
      if (!postVal.ok) {
        failureReason = `Post-install validation failed: ${postVal.reason}`;
        missing = postVal.missing;
      } else {
        failureReason = `Post-install launcher validation failed: missing ${launchVal.missing.join(', ')}`;
        missing = launchVal.missing;
      }
    }

    // 8. Automatic rollback if live installation is missing, partial, or launchers are broken.
    const curValid = !currentRoot || (!isLinkPath(currentRoot) && validateInstallDir(currentRoot, currentVersion || null).ok &&
      (!resolvedPrefix || validateLaunchers(resolvedPrefix, platform).ok));
    if (currentRoot && !curValid && backup) {
      let restoredOk = false;
      try {
        restoredOk = restoreFromBackup(backup, { currentRoot, currentVersion, livePrefix: resolvedPrefix, platform });
      } catch {
        restoredOk = false;
      }
      if (restoredOk && (!probe || probe(currentRoot, currentVersion))) {
        rmQuiet(backup.backupRoot);
        return {
          ok: false, stage: 'install', reason: failureReason, missing,
          restored: true, installedIntact: true, recoveryCommand,
        };
      }
      // Keep backup intact on disk when automatic rollback failed and mark recovery.json.
      try {
        const metaPath = path.join(backup.backupRoot, 'recovery.json');
        fs.writeFileSync(metaPath, JSON.stringify({ ...backup.meta, state: 'rollback-failed', failureReason }, null, 2) + '\n', { mode: 0o600 });
      } catch {}
      return {
        ok: false, stage: 'install', reason: failureReason, missing,
        restored: false, installedIntact: false, backupDir: backup.backupRoot, recoveryCommand,
      };
    }

    const intact = liveIntact(currentVersion) && (!resolvedPrefix || validateLaunchers(resolvedPrefix, platform).ok);
    if (intact && backup) rmQuiet(backup.backupRoot);
    return {
      ok: false, stage: 'install', reason: failureReason, missing,
      restored: false, installedIntact: intact,
      ...(intact || !backup ? {} : { backupDir: backup.backupRoot }),
      recoveryCommand,
    };
  } finally {
    rmQuiet(workDir);
    releaseLock();
  }
}

/** Installs the given release globally with npm. Returns true on success. */
async function installRelease(releaseOrVersion, opts = {}) {
  const res = await safeInstallRelease(releaseOrVersion, opts);
  return res.ok;
}

/** Read-only installation & launcher health report for `tether status` / `tether doctor` (never exposes secrets). */
function inspectInstallation({ root = path.resolve(__dirname, '..'), platform = process.platform, recoveryRoot = defaultRecoveryRoot() } = {}) {
  const validation = validateInstallDir(root);
  const prefix = inferPrefixFromPackageDir(root, platform);
  const launchers = prefix ? validateLaunchers(prefix, platform) : { ok: true, missing: [], warnings: [] };
  const pendingRecovery = findPendingRecovery(recoveryRoot);
  const isGitCheckout = fs.existsSync(path.join(root, '.git'));
  return {
    version: validation.version || 'unknown',
    root,
    prefix,
    isGitCheckout,
    nodeVersion: process.version,
    filesOk: validation.ok,
    missingFiles: validation.missing || [],
    launchersOk: launchers.ok,
    missingLaunchers: launchers.missing,
    launcherWarnings: launchers.warnings,
    pendingRecoveryCount: pendingRecovery.length,
    pendingRecoveryDirs: pendingRecovery.map((p) => p.dir),
  };
}

module.exports = {
  checkForUpdate,
  extractCompleteRelease,
  fetchLatestRelease,
  installRelease,
  safeInstallRelease,
  runInstall: defaultRun,
  installCommand,
  localInstallCommand,
  stageInstallCommand,
  parseNpmMajor,
  needsAllowFlags,
  stagedPackageDir,
  inferPrefixFromPackageDir,
  launcherPaths,
  validateLaunchers,
  validateInstallDir,
  parseChecksums,
  sha256File,
  findPendingRecovery,
  inspectInstallation,
  REQUIRED_RUNTIME_FILES,
  OWNER_REPO,
  RELEASE_API_URL,
  LATEST_TARBALL_URL,
  versionTarballName,
  versionTarballUrl,
  checksumsUrl,
};
