'use strict';
// Update check at start: compares this version with the newest vX.Y.Z tag on the GitHub repo, using git (so it works
// for a private repo with the person's own GitHub access, and for a public one). Never prompts for credentials, gives
// up quietly after a few seconds, and is skipped for a git checkout (developers update with git pull).
//
// Self-updates stage and validate the candidate in an isolated prefix before modifying the live installation, back up
// the existing package outside the target directory, validate the final installed version and required runtime files,
// and roll back automatically if the live install fails or leaves a partial directory.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawnSync } = require('child_process');

const REPO = 'https://github.com/Asterobel/tether.git';
const INSTALL_SPEC = 'github:Asterobel/tether';
// npm 12+ blocks lifecycle scripts by default. The install runs Tether's postinstall, which removes npm's PowerShell
// shim so `tether` keeps working under a restricted execution policy. The key matches every tag of this repository;
// npm 11 and older accept the flag with an "unknown config" warning and run the script anyway.
const ALLOW_SCRIPTS = 'github:Asterobel/tether';

const REQUIRED_RUNTIME_FILES = [
  'package.json',
  'tether.js',
  'lib/update.js',
  'lib/screen.js',
  'lib/frame.js',
  'lib/hub.js',
  'lib/server.js',
  'lib/tools.js',
  'lib/sandbox.js',
  'lib/sandbox/TetherSandbox.cs',
  'lib/remove-ps1-shim.js',
];

/** The fixed global-install command, also shown by the CLI when an update fails. Windows PowerShell resolves
 *  `npm.ps1` before `npm.cmd`; the batch launcher still works when scripts are restricted. */
function installCommand(latest, platform = process.platform) {
  const npm = platform === 'win32' ? 'npm.cmd' : 'npm';
  return `${npm} install -g --allow-git=root --allow-scripts=${ALLOW_SCRIPTS} ${INSTALL_SPEC}#v${latest}`;
}

/** Isolated staging install command used to validate a candidate release before touching the live installation. */
function stageInstallCommand(latest, stagePrefix, platform = process.platform) {
  const npm = platform === 'win32' ? 'npm.cmd' : 'npm';
  return `${npm} install -g --prefix "${stagePrefix}" --allow-git=root --allow-scripts=${ALLOW_SCRIPTS} ${INSTALL_SPEC}#v${latest}`;
}

/** Where npm places the package directory inside a global prefix on this platform. */
function stagedPackageDir(prefix, platform = process.platform) {
  return platform === 'win32'
    ? path.join(prefix, 'node_modules', 'tether')
    : path.join(prefix, 'lib', 'node_modules', 'tether');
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
  if (m && !required.includes(m[1])) required.push(m[1]);

  const missing = required.filter((rel) => !fs.existsSync(path.join(dir, rel)));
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

const parse = (v) => { const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v).trim()); return m ? m.slice(1).map(Number) : null; };
const newer = (a, b) => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]; return false; };

/** The newest release tag in `git ls-remote --tags` output, as "X.Y.Z", or null. */
function latestTag(lsRemoteOutput) {
  let best = null;
  for (const line of String(lsRemoteOutput).split('\n')) {
    const m = /refs\/tags\/(v\d+\.\d+\.\d+)$/.exec(line.trim());
    const v = m && parse(m[1]);
    if (v && (!best || newer(v, best))) best = v;
  }
  return best ? best.join('.') : null;
}

function lsRemote(repo, timeoutMs) {
  return new Promise((resolve) => {
    execFile('git', ['ls-remote', '--tags', '--refs', repo], {
      timeout: timeoutMs, windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' },
    }, (err, stdout) => resolve(err ? null : stdout));
  });
}

/** { current, latest } when a newer release exists, else null. */
async function checkForUpdate({ version, root, repo = REPO, timeoutMs = 4000, list = lsRemote, env = process.env, onUnavailable } = {}) {
  if (env.TETHER_NO_UPDATE_CHECK) return null;
  if (root && fs.existsSync(path.join(root, '.git'))) {
    onUnavailable?.('Git checkout. Use Git to check for updates.');
    return null;
  }
  const cur = parse(version);
  if (!cur) return null;
  const out = await list(repo, timeoutMs);
  const latest = out && latestTag(out);
  if (!latest) onUnavailable?.('Could not read release tags. Check Git and your connection.');
  return latest && newer(parse(latest), cur) ? { current: version, latest } : null;
}

function defaultRun(command) {
  // Fixed command text (no user input), run through the shell because npm is a .cmd script on Windows.
  return spawnSync(command, { stdio: 'inherit', shell: true });
}

function rmQuiet(p) {
  if (!p) return;
  try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
}

/**
 * Stages and validates the candidate release in an isolated prefix, backs up the existing installation outside
 * `currentRoot`, performs the live global install, validates the installed files/version, and automatically rolls
 * back from the backup if the live install fails or leaves a missing/partial directory.
 */
function safeInstallRelease(latest, {
  currentRoot = null,
  currentVersion = null,
  platform = process.platform,
  run = defaultRun,
  tmpRoot = os.tmpdir(),
} = {}) {
  const recoveryCommand = installCommand(latest, platform);
  const liveIntact = (ver) => (currentRoot ? validateInstallDir(currentRoot, ver || null).ok : true);

  // 1. Stage and validate candidate in an isolated prefix before touching the live installation.
  let stagePrefix = null;
  try {
    stagePrefix = fs.mkdtempSync(path.join(tmpRoot, 'tether-upd-stage-'));
    let stageRes;
    try {
      stageRes = run(stageInstallCommand(latest, stagePrefix, platform));
    } catch (e) {
      return {
        ok: false,
        stage: 'stage',
        reason: `Candidate staging interrupted: ${e.message}`,
        missing: [],
        restored: false,
        installedIntact: liveIntact(currentVersion),
        recoveryCommand,
      };
    }
    if (!stageRes || stageRes.status !== 0) {
      return {
        ok: false,
        stage: 'stage',
        reason: 'Candidate install failed during staging; existing installation was not modified.',
        missing: [],
        restored: false,
        installedIntact: liveIntact(currentVersion),
        recoveryCommand,
      };
    }
    const stageVal = validateInstallDir(stagedPackageDir(stagePrefix, platform), latest);
    if (!stageVal.ok) {
      return {
        ok: false,
        stage: 'validate-stage',
        reason: `Candidate package validation failed: ${stageVal.reason}`,
        missing: stageVal.missing,
        restored: false,
        installedIntact: liveIntact(currentVersion),
        recoveryCommand,
      };
    }
  } finally {
    rmQuiet(stagePrefix);
  }

  // 2. Back up the existing installation outside the directory being replaced.
  let backupRoot = null;
  let backupPkg = null;
  if (currentRoot && !fs.existsSync(path.join(currentRoot, '.git')) && validateInstallDir(currentRoot, currentVersion || null).ok) {
    try {
      backupRoot = fs.mkdtempSync(path.join(tmpRoot, 'tether-upd-backup-'));
      backupPkg = path.join(backupRoot, 'tether');
      fs.cpSync(currentRoot, backupPkg, { recursive: true, verbatimSymlinks: true });
      fs.writeFileSync(path.join(backupRoot, 'recovery.json'), JSON.stringify({
        previousVersion: currentVersion || null,
        targetVersion: latest,
        targetDir: currentRoot,
        recoveryCommand,
        createdAt: new Date().toISOString(),
      }, null, 2));
    } catch {
      rmQuiet(backupRoot);
      backupRoot = null;
      backupPkg = null;
    }
  }

  // 3. Perform the live global install.
  let liveRes = null;
  let liveErr = null;
  try {
    liveRes = run(recoveryCommand);
  } catch (e) {
    liveErr = e;
  }

  // 4. Validate the live installation before reporting success.
  let failureReason = liveErr
    ? `Live installation interrupted: ${liveErr.message}`
    : (!liveRes || liveRes.status !== 0 ? 'Live npm install exited with a non-zero status.' : '');
  let missing = [];

  if (!failureReason) {
    if (!currentRoot) {
      rmQuiet(backupRoot);
      return { ok: true, version: latest, stage: 'done', restored: false, installedIntact: true, recoveryCommand };
    }
    const postVal = validateInstallDir(currentRoot, latest);
    if (postVal.ok) {
      rmQuiet(backupRoot);
      return { ok: true, version: latest, stage: 'done', restored: false, installedIntact: true, recoveryCommand };
    }
    failureReason = `Post-install validation failed: ${postVal.reason}`;
    missing = postVal.missing;
  }

  // 5. Roll back if the live installation is missing or partially broken.
  if (currentRoot && !validateInstallDir(currentRoot, currentVersion || null).ok && backupPkg && fs.existsSync(backupPkg)) {
    try {
      rmQuiet(currentRoot);
      fs.mkdirSync(path.dirname(currentRoot), { recursive: true });
      fs.cpSync(backupPkg, currentRoot, { recursive: true, verbatimSymlinks: true });
      if (validateInstallDir(currentRoot, currentVersion || null).ok) {
        rmQuiet(backupRoot);
        return {
          ok: false,
          stage: 'install',
          reason: failureReason,
          missing,
          restored: true,
          installedIntact: true,
          recoveryCommand,
        };
      }
    } catch {}
    // Keep backupRoot intact on disk when automatic restore could not complete.
    return {
      ok: false,
      stage: 'install',
      reason: failureReason,
      missing,
      restored: false,
      installedIntact: false,
      backupDir: backupRoot,
      recoveryCommand,
    };
  }

  const intact = liveIntact(currentVersion);
  if (intact) rmQuiet(backupRoot);
  return {
    ok: false,
    stage: 'install',
    reason: failureReason,
    missing,
    restored: false,
    installedIntact: intact,
    ...(intact || !backupRoot ? {} : { backupDir: backupRoot }),
    recoveryCommand,
  };
}

/** Installs the given release globally with npm, in this terminal. Returns true on success. */
function installRelease(latest, opts = {}) {
  return safeInstallRelease(latest, opts).ok;
}

module.exports = {
  checkForUpdate,
  installRelease,
  safeInstallRelease,
  installCommand,
  stageInstallCommand,
  stagedPackageDir,
  validateInstallDir,
  REQUIRED_RUNTIME_FILES,
  latestTag,
  REPO,
  INSTALL_SPEC,
};
