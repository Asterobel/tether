'use strict';
// Update check at start: compares this version with the newest vX.Y.Z tag on the GitHub repo, using git (so it works
// for a private repo with the person's own GitHub access, and for a public one). Never prompts for credentials, gives
// up quietly after a few seconds, and is skipped for a git checkout (developers update with git pull).
const fs = require('fs');
const path = require('path');
const { execFile, spawnSync } = require('child_process');

const REPO = 'https://github.com/Asterobel/tether.git';
const INSTALL_SPEC = 'github:Asterobel/tether';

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
async function checkForUpdate({ version, root, repo = REPO, timeoutMs = 4000, list = lsRemote, env = process.env } = {}) {
  if (env.TETHER_NO_UPDATE_CHECK) return null;
  if (root && fs.existsSync(path.join(root, '.git'))) return null; // running from a checkout
  const cur = parse(version);
  if (!cur) return null;
  const out = await list(repo, timeoutMs);
  const latest = out && latestTag(out);
  return latest && newer(parse(latest), cur) ? { current: version, latest } : null;
}

/** Installs the given release globally with npm, in this terminal. Returns true on success. */
function installRelease(latest) {
  // Fixed command text (no user input), run through the shell because npm is a .cmd script on Windows.
  const r = spawnSync(`npm install -g --allow-git=root ${INSTALL_SPEC}#v${latest}`, { stdio: 'inherit', shell: true });
  return r.status === 0;
}

module.exports = { checkForUpdate, installRelease, latestTag, REPO, INSTALL_SPEC };
