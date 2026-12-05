'use strict';
// `neon-bridge setup`: a guided first-time setup. It picks what to share, explains each way of reaching the bridge
// (with upsides and downsides), installs the chosen tunnel client with the owner's consent, and provisions it.
// For a Cloudflare tunnel on the owner's own domain it automates what the dashboard would do: browser login,
// tunnel creation, DNS route. Afterwards it deletes the account-wide login certificate it created, leaving only a
// credential that can run this one tunnel.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { STATE_DIR, editConfig, readConfigFile, folderProblem, slug } = require('./config');
const { findBinary, INSTALL, cloudflareConfigYaml } = require('./tunnel');

const OS = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux';
const CF_DIR = path.join(STATE_DIR, 'cloudflare');
const HOSTNAME = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

const OPTIONS = [
  {
    key: 'quick', title: 'Cloudflare quick tunnel', account: 'none',
    pros: ['Nothing to set up: works right now', 'No account needed'],
    cons: ['New link every time you start, so you re-add the app in Gemini each time', 'Cloudflare may briefly rate-limit it if you restart a lot'],
  },
  {
    key: 'cloudflare', title: 'Cloudflare tunnel on your own domain', account: 'free Cloudflare account + a domain on Cloudflare',
    pros: ['Permanent link on your domain; you pick the name (gemini., neon., mcp., ai. or your own)', 'Cloudflare\'s full protection, logs and rules on your domain', 'Setup is automated here: you only approve a login in your browser'],
    cons: ['Needs a domain you already have on Cloudflare', 'Cloudflare decrypts traffic at its edge (as for any Cloudflare site)'],
  },
  {
    key: 'tailscale', title: 'Tailscale Funnel', account: 'free Tailscale account',
    pros: ['Permanent link, no domain needed', 'Encryption ends on your PC: Tailscale only relays scrambled data'],
    cons: ['Installs Tailscale (a background service that also joins your PC to your private Tailscale network)', 'The link includes your PC\'s name (…ts.net)'],
  },
  {
    key: 'ngrok', title: 'ngrok', account: 'free ngrok account',
    pros: ['Permanent link with your free static domain, no domain of your own needed'],
    cons: ['Free plan shows a one-time warning page during sign-in', 'Needs an ngrok auth token pasted once', 'ngrok decrypts traffic at its edge'],
  },
];

/** Runs a program. inherit=true hands it the terminal (for browser logins); otherwise output is captured. */
function runProgram(cmd, args, { inherit = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'], windowsHide: !inherit });
    let stdout = '', stderr = '';
    if (!inherit) { child.stdout.on('data', (d) => { stdout += d; }); child.stderr.on('data', (d) => { stderr += d; }); }
    child.on('error', (e) => resolve({ code: -1, stdout, stderr: e.message, missing: e.code === 'ENOENT' }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function installCommand(kind) {
  if (OS === 'win') return { win: { cloudflared: ['winget', ['install', '--id', 'Cloudflare.cloudflared', '--exact', '--accept-package-agreements', '--accept-source-agreements']], tailscale: ['winget', ['install', '--id', 'Tailscale.Tailscale', '--exact', '--accept-package-agreements', '--accept-source-agreements']], ngrok: ['winget', ['install', '--id', 'Ngrok.Ngrok', '--exact', '--accept-package-agreements', '--accept-source-agreements']] } }.win[kind];
  if (OS === 'mac') return { cloudflared: ['brew', ['install', 'cloudflared']], tailscale: ['brew', ['install', '--cask', 'tailscale']], ngrok: ['brew', ['install', 'ngrok']] }[kind];
  return null; // Linux: distribution-specific; show instructions instead
}

/** The program path if installed (PATH or a known install folder), else null. */
async function locate(kind, run) {
  const bin = findBinary(kind, kind);
  const r = await run(bin, ['--version']);
  return r.missing ? null : bin;
}

// The link is not tied to any one model or app, so offer neutral names alongside model-specific ones.
const SUBDOMAIN_SUGGESTIONS = ['gemini', 'neon', 'mcp', 'ai'];
const SUBDOMAIN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** Lets the owner pick a suggested subdomain of `domain` or type their own. Returns the subdomain part. */
async function chooseSubdomain(domain, { ask, say }) {
  say('\nChoose the link address:');
  SUBDOMAIN_SUGGESTIONS.forEach((s, i) => say(`  ${i + 1}) ${s}.${domain}`));
  say(`  ${SUBDOMAIN_SUGGESTIONS.length + 1}) Custom…`);
  for (;;) {
    const a = (await ask(`Choose 1-${SUBDOMAIN_SUGGESTIONS.length + 1} (Enter for ${SUBDOMAIN_SUGGESTIONS[0]}.${domain}): `)).trim().toLowerCase();
    if (!a) return SUBDOMAIN_SUGGESTIONS[0];
    const n = Number(a);
    if (Number.isInteger(n) && n >= 1 && n <= SUBDOMAIN_SUGGESTIONS.length) return SUBDOMAIN_SUGGESTIONS[n - 1];
    if (n === SUBDOMAIN_SUGGESTIONS.length + 1 || a === 'custom') {
      for (;;) {
        let custom = (await ask(`Subdomain (the part before .${domain}): `)).trim().toLowerCase();
        if (custom.endsWith(`.${domain}`)) custom = custom.slice(0, -(domain.length + 1));
        if (SUBDOMAIN.test(custom)) return custom;
        say('  Use letters, digits and hyphens (dots for deeper levels), e.g. code or dev.tools');
      }
    }
    if (SUBDOMAIN.test(a) && !/^\d+$/.test(a)) return a; // typed a name directly
  }
}

/**
 * Provisions a locally managed Cloudflare tunnel. Flow: browser login, where Cloudflare lists every domain on the
 * account and the owner clicks the one to use; then the owner names that domain and a subdomain here; then the tunnel
 * and its DNS record are created. `run`, `say` and `ask` are injectable for tests.
 * Returns { id, credentialsFile, hostname } or throws with a readable reason.
 */
async function provisionCloudflare({ cloudflared, run = runProgram, say = console.log, ask, home = os.homedir() }) {
  const certDir = path.join(home, '.cloudflared');
  const certPath = path.join(certDir, 'cert.pem');
  // An existing login (perhaps for another domain) is set aside and restored afterwards, never overwritten.
  const backup = fs.existsSync(certPath) ? `${certPath}.neon-bridge-backup` : null;
  if (backup) fs.renameSync(certPath, backup);
  fs.mkdirSync(CF_DIR, { recursive: true });

  try {
    say('\nA browser window opens with Cloudflare. Log in, and Cloudflare lists every domain on your account:');
    say('click the domain you want the link on, then Authorize.');
    const login = await run(cloudflared, ['tunnel', 'login'], { inherit: true });
    if (login.code !== 0 || !fs.existsSync(certPath)) throw new Error('Cloudflare login did not finish. Run neon-bridge setup again to retry.');

    let domain = '';
    while (!HOSTNAME.test(domain)) domain = (await ask('Which domain did you click? (e.g. yourdomain.com): ')).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^\*\./, '');
    const sub = await chooseSubdomain(domain, { ask, say });
    const hostname = `${sub}.${domain}`;
    const credentialsFile = path.join(CF_DIR, `${slug(hostname)}.json`);

    let id = null;
    if (fs.existsSync(credentialsFile)) {
      try { id = JSON.parse(fs.readFileSync(credentialsFile, 'utf8')).TunnelID || null; } catch {}
      if (id) say(`Reusing the tunnel created earlier for ${hostname}.`);
    }
    if (!id) {
      const name = `neon-bridge-${slug(hostname).replace(/\./g, '-')}`.slice(0, 60);
      const created = await run(cloudflared, ['tunnel', '--origincert', certPath, 'create', '--credentials-file', credentialsFile, '-o', 'json', name]);
      if (created.code !== 0) {
        if (/already exists/i.test(created.stderr + created.stdout)) throw new Error(`A tunnel named "${name}" already exists in your Cloudflare account but its credentials are not on this PC. Delete it in the Cloudflare dashboard (Zero Trust → Networks → Tunnels) and run setup again.`);
        throw new Error(`Creating the tunnel failed: ${(created.stderr || created.stdout).trim().split('\n').pop()}`);
      }
      try { id = JSON.parse(created.stdout).id; } catch {}
      if (!id) { try { id = JSON.parse(fs.readFileSync(credentialsFile, 'utf8')).TunnelID; } catch {} }
      if (!id) throw new Error('Cloudflare did not return the new tunnel\'s id');
      say(`Created tunnel ${name}.`);
    }
    try { fs.chmodSync(credentialsFile, 0o600); } catch {}

    let route = await run(cloudflared, ['tunnel', '--origincert', certPath, 'route', 'dns', id, hostname]);
    if (route.code !== 0 && /already exists/i.test(route.stderr + route.stdout)) {
      say(`\n${hostname} already has a DNS record in Cloudflare.`);
      const answer = (await ask(`Replace it so ${hostname} points at this tunnel? This changes your live DNS. Type the hostname to confirm, or press Enter to cancel: `)).trim();
      if (answer.toLowerCase() !== hostname) throw new Error(`Left the existing DNS record for ${hostname} alone. Run setup again with another subdomain.`);
      route = await run(cloudflared, ['tunnel', '--origincert', certPath, 'route', 'dns', '--overwrite-dns', id, hostname]);
    }
    if (route.code !== 0) throw new Error(`Adding the DNS record failed: ${(route.stderr || route.stdout).trim().split('\n').pop()}`);
    // cloudflared names the record it created. If the domain typed here is not the one clicked in the browser, the
    // record lands under the other domain; catch that instead of saving a link that cannot work.
    const out = `${route.stdout}\n${route.stderr}`;
    const made = /CNAME (\S+)/i.exec(out);
    if (made && made[1].replace(/\.$/, '').toLowerCase() !== hostname) {
      throw new Error(`Cloudflare created "${made[1]}" instead of "${hostname}", so the domain clicked in the browser was not ${domain}. Remove that record in the Cloudflare dashboard (DNS), then run setup again and click ${domain}.`);
    }
    say(`${hostname} now points at the tunnel.`);
    return { id, credentialsFile, hostname };
  } finally {
    // The login certificate can manage every tunnel and DNS record on the chosen domain; running needs only the
    // per-tunnel credentials file, so the certificate is deleted and any earlier login is put back.
    try { fs.rmSync(certPath, { force: true }); } catch {}
    if (backup) { try { fs.renameSync(backup, certPath); } catch {} }
    say('Removed the Cloudflare login certificate; only this tunnel\'s own credential stays on this PC.');
  }
}

async function ensureInstalled(kind, { run, say, ask }) {
  let bin = await locate(kind, run);
  if (bin) return bin;
  const cmd = installCommand(kind);
  if (!cmd) { say(`${kind} is not installed. Install it with:\n    ${INSTALL[kind][OS]}\nthen run neon-bridge setup again.`); return null; }
  const yes = (await ask(`${kind} is not installed. Install it now with "${cmd[0]} ${cmd[1].join(' ')}"? [Y/n] `)).trim().toLowerCase();
  if (yes === 'n' || yes === 'no') return null;
  const r = await run(cmd[0], cmd[1], { inherit: true });
  if (r.code !== 0) { say(`The install did not finish (exit ${r.code}).`); return null; }
  bin = await locate(kind, run);
  if (!bin) say(`${kind} was installed but is not found yet. Open a new terminal and run neon-bridge setup again.`);
  return bin;
}

/** The interactive wizard. `io` = { ask(question) -> Promise<string>, say(text) }. */
async function runSetup({ configFile, io, run = runProgram }) {
  const { ask, say } = io;
  const bold = (s) => `\x1b[1m${s}\x1b[0m`;
  const dim = (s) => `\x1b[2m${s}\x1b[0m`;
  const cfg = readConfigFile(configFile);

  say(`\n${bold('neon-bridge setup')}\n`);
  // 1. What to share
  const shared = Object.keys(cfg.projects || {}).length + (cfg.workspaces || []).length;
  say(bold('Step 1 of 3: what Gemini may work on'));
  if (shared) say(dim(`Already shared: ${[...Object.keys(cfg.projects || {}), ...(cfg.workspaces || []).map((w) => (typeof w === 'string' ? w : w.path) + ' (workspace)')].join(', ')}`));
  say('  1) One project folder');
  say('  2) A folder that holds all your projects: each folder inside becomes a project, including ones you add later');
  for (;;) {
    const choice = (await ask(shared ? 'Choose 1 or 2 to add more, or press Enter to continue: ' : 'Choose 1 or 2: ')).trim();
    if (!choice && shared) break;
    if (choice !== '1' && choice !== '2') continue;
    const folderAnswer = (await ask('Folder (paste or drag it here): ')).trim().replace(/^["']|["']$/g, '');
    if (!folderAnswer) continue;
    const folder = path.resolve(folderAnswer);
    const problem = folderProblem(folder);
    if (problem) { say(`  ${problem}`); continue; }
    editConfig(configFile, (c) => {
      if (choice === '1') {
        c.projects = c.projects || {};
        if (Object.values(c.projects).some((p) => path.resolve(typeof p === 'string' ? p : p.path).toLowerCase() === folder.toLowerCase())) return;
        let name = slug(path.basename(folder));
        for (let i = 2; c.projects[name]; i++) name = `${slug(path.basename(folder)).slice(0, 36)}-${i}`;
        c.projects[name] = { path: folder };
        say(`  Shared "${name}".`);
      } else {
        c.workspaces = c.workspaces || [];
        if (!c.workspaces.some((w) => path.resolve(typeof w === 'string' ? w : w.path).toLowerCase() === folder.toLowerCase())) c.workspaces.push(folder);
        say(`  Every folder inside ${folder} is shared.`);
      }
    });
    break;
  }

  // 2. How Gemini reaches the bridge
  say(`\n${bold('Step 2 of 3: how Gemini reaches your PC')}`);
  say(dim('Every option connects outward from your PC: no ports are opened and your IP is not shown. Your files are\nprotected the same way in all of them: approval code, sign-in tokens, deny list and build approvals.\n'));
  const installed = {};
  for (const kind of ['cloudflared', 'tailscale', 'ngrok']) installed[kind] = !!(await locate(kind, run));
  OPTIONS.forEach((o, i) => {
    const kind = o.key === 'quick' || o.key === 'cloudflare' ? 'cloudflared' : o.key;
    say(`  ${bold(`${i + 1}) ${o.title}`)}${o.key === 'cloudflare' ? '  (recommended if you have a domain)' : o.key === 'tailscale' ? '  (recommended otherwise)' : ''}${installed[kind] ? dim('  [installed]') : ''}`);
    say(`     account: ${o.account}`);
    for (const p of o.pros) say(`     + ${p}`);
    for (const c of o.cons) say(`     - ${c}`);
  });
  const current = cfg.tunnel || 'quick';
  let pick;
  for (;;) {
    const a = (await ask(`Choose 1-4 (Enter keeps "${current}"): `)).trim();
    if (!a) { pick = OPTIONS.find((o) => o.key === current) || OPTIONS[0]; break; }
    if (/^[1-4]$/.test(a)) { pick = OPTIONS[Number(a) - 1]; break; }
  }

  const ctx = { run, say, ask };
  if (pick.key === 'quick' || pick.key === 'cloudflare') {
    const cloudflared = await ensureInstalled('cloudflared', ctx);
    if (!cloudflared) return say('Setup stopped: cloudflared is needed for this option.');
    if (pick.key === 'cloudflare') {
      let t;
      try { t = await provisionCloudflare({ cloudflared, run, say, ask }); }
      catch (e) { return say(`\nSetup stopped: ${e.message}`); }
      editConfig(configFile, (c) => { c.tunnel = 'cloudflare'; c.publicUrl = `https://${t.hostname}`; c.cloudflareTunnel = { id: t.id, credentialsFile: t.credentialsFile }; });
    } else editConfig(configFile, (c) => { c.tunnel = 'quick'; delete c.publicUrl; });
  } else if (pick.key === 'tailscale') {
    const ts = await ensureInstalled('tailscale', ctx);
    if (!ts) return say('Setup stopped: Tailscale is needed for this option.');
    const st = await run(ts, ['status', '--json']);
    let running = false;
    try { running = JSON.parse(st.stdout).BackendState === 'Running'; } catch {}
    if (!running) {
      say('Sign in to Tailscale (a browser window or link appears).');
      await run(ts, ['up'], { inherit: true });
    }
    say(dim('The first time neon-bridge starts, Tailscale may print a link to turn on Funnel for your account: open it and approve.'));
    editConfig(configFile, (c) => { c.tunnel = 'tailscale'; delete c.publicUrl; });
  } else if (pick.key === 'ngrok') {
    const ng = await ensureInstalled('ngrok', ctx);
    if (!ng) return say('Setup stopped: ngrok is needed for this option.');
    const token = (await ask('Paste your ngrok auth token (dashboard.ngrok.com → Your Authtoken), or press Enter if already set: ')).trim();
    if (token) {
      const r = await run(ng, ['config', 'add-authtoken', token]);
      if (r.code !== 0) return say(`Setup stopped: ngrok did not accept the token (${(r.stderr || r.stdout).trim()}).`);
    }
    const domain = (await ask('Your free static domain (dashboard.ngrok.com → Domains, e.g. name.ngrok-free.app), or Enter for a random link: ')).trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    editConfig(configFile, (c) => { c.tunnel = 'ngrok'; if (domain) c.publicUrl = `https://${domain}`; else delete c.publicUrl; });
  }

  // 3. Approvals and the app's name
  say(`\n${bold('Step 3 of 3: approvals and name')}`);
  const now = readConfigFile(configFile);
  say('  1) Ask  (recommended): you confirm builds/tests, commits, pushes and merges in the neon-bridge window.');
  say('     File edits and branch changes go through (Gemini asks you before each write).');
  say('  2) Auto: nothing is asked; Gemini can build, commit, push and merge on its own. Fastest; you rely on git to undo.');
  say(dim('  Fine-tune later per action or project: neon-bridge approvals <action> <ask|auto|deny>'));
  for (;;) {
    const a = (await ask(`Choose 1 or 2 (Enter keeps "${now.mode || 'ask'}"): `)).trim();
    if (!a) break;
    if (a === '1' || a === '2') { editConfig(configFile, (c) => { c.mode = a === '1' ? 'ask' : 'auto'; }); break; }
  }
  const { defaultAppName } = require('./server');
  const suggested = now.appName || defaultAppName(now.publicUrl || 'http://localhost');
  const name = (await ask(`Name Gemini shows for this app (Enter for "${suggested}"): `)).trim().slice(0, 60);
  if (name && name !== suggested) editConfig(configFile, (c) => { c.appName = name; });

  say(`\n${bold('Setup complete.')} Start sharing with: ${bold('neon-bridge')}`);
  say(dim('Change any of this later by running neon-bridge setup again.'));
}

module.exports = { runSetup, provisionCloudflare, chooseSubdomain, OPTIONS, HOSTNAME, CF_DIR };
