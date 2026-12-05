'use strict';
// The project used to be called neon-bridge. On the first start of tether, ~/.neon-bridge is moved to ~/.tether and
// the absolute paths saved in its config (the Cloudflare credential) are rewritten. Runs only from the CLI, before
// lib/config.js is loaded, so tests and library use never move anyone's settings. If the move fails (files in use by
// a running copy), nothing changes and the old folder keeps working.
const fs = require('fs');
const os = require('os');
const path = require('path');

function migrateStateDir(home = os.homedir(), env = process.env) {
  if (env.TETHER_HOME || env.NEON_BRIDGE_HOME) return null;
  const dir = path.join(home, '.tether');
  const old = path.join(home, '.neon-bridge');
  if (fs.existsSync(dir) || !fs.existsSync(old)) return null;
  try { fs.renameSync(old, dir); } catch { return null; }
  try {
    const file = path.join(dir, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    const t = cfg.cloudflareTunnel;
    if (t && typeof t.credentialsFile === 'string' && path.resolve(t.credentialsFile).toLowerCase().startsWith(old.toLowerCase() + path.sep)) {
      t.credentialsFile = path.join(dir, path.resolve(t.credentialsFile).slice(old.length + 1));
      fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
    }
  } catch {}
  return dir;
}

module.exports = { migrateStateDir };
