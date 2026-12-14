'use strict';
// npm links three shims for a global package on Windows: `tether`, `tether.cmd` and `tether.ps1`. Windows PowerShell
// resolves the PowerShell shim first, and a restricted execution policy refuses to run it, so `tether` never starts.
// Removing only the PowerShell shim makes PowerShell fall back to npm's `.cmd` shim (an application, not a script);
// CMD keeps using `.cmd` and POSIX shells keep using the extensionless shim. npm recreates all three shims on every
// install and update, so this runs from postinstall, after npm has linked them.
//
// This also runs manually, without npm's environment, from `<prefix>\node_modules\tether\lib\`: the prefix is
// derived from this file's location. That is the repair path when lifecycle scripts were disabled at install time.
// Optional shim cleanup must never fail an otherwise functional installation.
const fs = require('fs');
const path = require('path');

const SHIM_TARGET = 'node_modules/tether/tether.js';
const PACKAGE = 'tether';

const realpath = (p) => {
  try { return fs.realpathSync(p); } catch {
    try { return path.resolve(path.dirname(p), fs.readlinkSync(p)); } catch {
      try { return fs.existsSync(p) ? path.resolve(p) : null; } catch { return null; }
    }
  }
};

/** True when this package, or a link to it, is installed at <prefix>\node_modules\tether. */
function installedAt(prefix, packageDir) {
  const target = realpath(path.join(path.resolve(prefix), 'node_modules', PACKAGE));
  const self = realpath(packageDir);
  if (!target || !self) return false;
  return (process.platform === 'win32' ? target.toLowerCase() : target) ===
    (process.platform === 'win32' ? self.toLowerCase() : self);
}

/** Remove npm's tether.ps1 shim for the given global prefix. Returns true when this run removed it. */
function removePowerShellShim({ prefix = process.env.npm_config_prefix, platform = process.platform } = {}) {
  if (platform !== 'win32' || !prefix) return false;
  const shim = path.join(path.resolve(prefix), 'tether.ps1');
  let text;
  try { text = fs.readFileSync(shim, 'utf8'); } catch { return false; } // absent: nothing to do
  // Only remove npm's shim for this package, never an unrelated script that happens to share the name. npm writes
  // the target as $basedir/node_modules/tether/tether.js (forward slashes on Windows too). A local install writes
  // $basedir/../tether/tether.js into node_modules/.bin, which deliberately does not match.
  if (!text.includes('$basedir') || !text.replace(/\\/g, '/').includes(SHIM_TARGET)) return false;
  // unlinkSync, not rmSync: since Node 23.3 rmSync silently keeps files under a non-ASCII prefix on Windows
  // (nodejs/node#56049). This file runs on its own as a repair step, so it doesn't use lib/winfs.js.
  for (let attempt = 0; ; attempt++) {
    try {
      fs.unlinkSync(shim);
      return true;
    } catch (e) {
      if (e.code === 'ENOENT') return false;
      if (attempt >= 3 || !['EBUSY', 'EPERM'].includes(e.code)) return false; // never fail the install over the cleanup
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * (attempt + 1)); } catch {}
    }
  }
}

/** Clean up the install npm is running. Returns true when this run removed the shim. */
function cleanup({ prefix = process.env.npm_config_prefix, packageDir = path.resolve(__dirname, '..'), platform = process.platform } = {}) {
  try {
    if (platform !== 'win32') return false;
    if (!prefix) {
      // Manual repair from <prefix>\node_modules\tether\lib: derive the prefix from the installed layout.
      return removePowerShellShim({ prefix: path.resolve(packageDir, '..', '..'), platform });
    }
    // npm also sets npm_config_prefix for local installs, pointing at the global prefix. Only act when this exact copy
    // (or a link to it) is the package installed there, so a local install never edits the global prefix.
    if (!installedAt(prefix, packageDir)) return false;
    return removePowerShellShim({ prefix, platform });
  } catch {
    return false; // optional shim cleanup must never fail an installation
  }
}

/**
 * Startup backstop for installs where the postinstall didn't run: git installs (the repository's package.json has no
 * install script, see POSTINSTALL), npm 12 without --allow-scripts, or --ignore-scripts. Acts only when this copy is the
 * package installed at <prefix>\node_modules\tether, so a checkout or `npm link` source never edits anything.
 */
function cleanupAtStartup({ packageDir = path.resolve(__dirname, '..'), platform = process.platform } = {}) {
  try {
    if (platform !== 'win32') return false;
    const parent = path.dirname(path.resolve(packageDir));
    if (path.basename(parent).toLowerCase() !== 'node_modules') return false;
    const prefix = path.dirname(parent);
    if (!installedAt(prefix, packageDir)) return false;
    return removePowerShellShim({ prefix, platform });
  } catch {
    return false;
  }
}

// The release archive's postinstall. It lives only in the packed package.json (scripts/pack-release.js adds it), never
// in the repository: npm runs a nested `npm install` in the clone for a git dependency with any install script, and that
// nested install inherits -g and leaves the global install empty. Keeping the repository free of install scripts keeps
// `github:` installs working, which the 0.19.0 and 0.19.1 updaters depend on.
const POSTINSTALL = "node -e \"process.platform==='win32'&&require('fs').existsSync('./lib/remove-ps1-shim.js')&&require('./lib/remove-ps1-shim.js').cleanup()\"";

function main() {
  // postinstall runs with cwd = <prefix>/node_modules/tether and npm_config_prefix set. The fallback covers a manual
  // run from the installed package. Never exit non-zero on optional cleanup failures.
  try { cleanup(); } catch {}
}

if (require.main === module) main();
module.exports = { removePowerShellShim, cleanup, cleanupAtStartup, POSTINSTALL };
