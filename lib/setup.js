'use strict';
// `tether setup`: a guided first-time setup. It picks what to share, explains each way of reaching the bridge
// (with upsides and downsides), installs the chosen tunnel client with the owner's consent, and provisions it.
// For a Cloudflare tunnel on the owner's own domain it automates what the dashboard would do: browser login,
// tunnel creation, DNS route. Afterwards it deletes the account-wide login certificate it created, leaving only a
// credential that can run this one tunnel.
//
// io = { ask(question), say(text), choose?(title, items, {initial}), waitWithKeys?(promise, keys) }. In a terminal,
// choose/waitWithKeys come from lib/prompt.js (arrow-key menus); with piped input, menus fall back to numbers.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { STATE_DIR, editConfig, readConfigFile, folderProblem, slug, resolveProjects, loadSettings } = require('./config');
const skillsLib = require('./skills');
const { findBinary, INSTALL } = require('./tunnel');

const OS = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux';
const CF_DIR = path.join(STATE_DIR, 'cloudflare');
const HOSTNAME = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const bold = (s) => `\x1b[1m${s}\x1b[0m`;
const dim = (s) => `\x1b[2m${s}\x1b[0m`;

const OPTIONS = [
  {
    key: 'quick', title: 'Cloudflare quick tunnel', account: 'none',
    pros: ['Nothing to set up: works right now', 'No account needed'],
    cons: ['New link every time you start, so you re-add the app in Gemini each time', 'Cloudflare may briefly rate-limit it if you restart a lot'],
  },
  {
    key: 'cloudflare', title: 'Cloudflare tunnel on your own domain', account: 'free Cloudflare account + a domain on Cloudflare',
    pros: ['Permanent link on your domain; you pick the name (tether., neon., mcp., ai. or your own)', 'Cloudflare\'s full protection, logs and rules on your domain', 'Automated here: you only log in and pick the domain in your browser'],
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

/**
 * Runs a program. inherit=true hands it the terminal (installers); otherwise output is captured, and onOutput (if
 * given) sees it as it arrives.
 */
function runProgram(cmd, args, { inherit = false, onOutput } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'], windowsHide: !inherit });
    let stdout = '', stderr = '';
    if (!inherit) {
      child.stdout.on('data', (d) => { stdout += d; if (onOutput) onOutput(String(d)); });
      child.stderr.on('data', (d) => { stderr += d; if (onOutput) onOutput(String(d)); });
    }
    child.on('error', (e) => resolve({ code: -1, stdout, stderr: e.message, missing: e.code === 'ENOENT' }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/** Opens an https URL in the default browser, without a shell (URLs contain & and %). */
function openUrl(url) {
  if (!/^https:\/\/[^\s"']+$/.test(url)) return;
  const [cmd, args] = OS === 'win' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : OS === 'mac' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).unref(); } catch {}
}

function installCommand(kind) {
  const winget = (id) => ['winget', ['install', '--id', id, '--exact', '--accept-package-agreements', '--accept-source-agreements']];
  if (OS === 'win') return { cloudflared: winget('Cloudflare.cloudflared'), tailscale: winget('Tailscale.Tailscale'), ngrok: winget('Ngrok.Ngrok') }[kind];
  if (OS === 'mac') return { cloudflared: ['brew', ['install', 'cloudflared']], tailscale: ['brew', ['install', '--cask', 'tailscale']], ngrok: ['brew', ['install', 'ngrok']] }[kind];
  return null; // Linux: distribution-specific; show instructions instead
}

/** The program path if installed (PATH or a known install folder), else null. */
async function locate(kind, run) {
  const bin = findBinary(kind, kind);
  const r = await run(bin, ['--version']);
  return r.missing ? null : bin;
}

/** A menu: arrow keys in a terminal, numbers otherwise. Returns the chosen index (Enter = initial). */
async function pick(io, title, items, initial = 0) {
  if (io.choose) return io.choose(title, items, { initial });
  io.say(bold(title));
  items.forEach((it, k) => {
    io.say(`  ${k + 1}) ${it.label}${it.note ? dim(`  ${it.note}`) : ''}`);
    for (const d of it.detail || []) io.say(`     ${d}`);
  });
  for (;;) {
    const a = (await io.ask(`Choose 1-${items.length} (Enter for ${initial + 1}): `)).trim();
    if (!a) return initial;
    const n = Number(a);
    if (Number.isInteger(n) && n >= 1 && n <= items.length) return n - 1;
  }
}

// The link is not tied to any one model or app, so offer neutral names alongside model-specific ones.
const SUBDOMAIN_SUGGESTIONS = ['tether', 'neon', 'mcp', 'ai'];
const SUBDOMAIN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/**
 * Asks which shared project is active: the only one Gemini can change; the rest stay readable. Defaults to the
 * project holding the current folder, else the one already chosen. A single project is simply made active.
 */
async function chooseActive({ configFile, io, cwd }) {
  const { projects } = resolveProjects(readConfigFile(configFile), loadSettings(['--config', configFile]));
  if (!projects.length) return null;
  const within = (child, parent) => { const r = path.relative(parent, child); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
  const current = readConfigFile(configFile).active;
  let initial = projects.findIndex((p) => current && p.name.toLowerCase() === String(current).toLowerCase());
  if (initial < 0) initial = projects.findIndex((p) => cwd && within(path.resolve(cwd), p.path));
  if (initial < 0) initial = 0;
  let index = 0;
  if (projects.length > 1) {
    io.say('');
    index = await pick(io, 'Which project may Gemini change? (the others stay readable but read-only; switch any time with: tether use <name>)',
      projects.map((p) => ({ label: p.name, note: p.path })), initial);
  }
  editConfig(configFile, (c) => { c.active = projects[index].name; });
  io.say(`   ✔ Active project: ${projects[index].name}`);
  return projects[index].name;
}

/** Optional: toggles which skills Gemini may load (default none). Skipped when no skills are found. */
async function chooseSkills({ configFile, io }) {
  const cfg = readConfigFile(configFile);
  const found = skillsLib.discover(Array.isArray(cfg.skillSources) ? cfg.skillSources : skillsLib.defaultSources());
  if (!found.length) return;
  const shown = found.slice(0, 30);
  const on = new Set((Array.isArray(cfg.skills) ? cfg.skills : []).map((n) => n.toLowerCase()));
  io.say('');
  for (;;) {
    const items = [{ label: 'Done' }, ...shown.map((s) => ({ label: `[${on.has(s.name.toLowerCase()) ? 'x' : ' '}] ${s.name}`, note: s.description.slice(0, 60) }))];
    const i = await pick(io, 'Skills Gemini may load (pick one to switch it on or off; none are on by default)', items, 0);
    if (i === 0) break;
    const key = shown[i - 1].name.toLowerCase();
    if (on.has(key)) on.delete(key); else on.add(key);
  }
  editConfig(configFile, (c) => { c.skills = found.filter((s) => on.has(s.name.toLowerCase())).map((s) => s.name); });
  if (found.length > shown.length) io.say(dim('   More skills exist: tether skills list / enable <name>'));
}

/** Lets the owner pick a suggested subdomain of `domain` or type their own. Returns the subdomain part. */
async function chooseSubdomain(domain, io) {
  const { ask, say } = io;
  const askCustom = async () => {
    for (;;) {
      let custom = (await ask(`Subdomain (the part before .${domain}): `)).trim().toLowerCase();
      if (custom.endsWith(`.${domain}`)) custom = custom.slice(0, -(domain.length + 1));
      if (SUBDOMAIN.test(custom)) return custom;
      say('  Use letters, digits and hyphens (dots for deeper levels), e.g. code or dev.tools');
    }
  };
  if (io.choose) {
    const items = [...SUBDOMAIN_SUGGESTIONS.map((s) => ({ label: `${s}.${domain}` })), { label: 'Custom…', note: 'type your own' }];
    const i = await io.choose('Link address', items, { initial: 0 });
    return i < SUBDOMAIN_SUGGESTIONS.length ? SUBDOMAIN_SUGGESTIONS[i] : askCustom();
  }
  say('\nChoose the link address:');
  SUBDOMAIN_SUGGESTIONS.forEach((s, i) => say(`  ${i + 1}) ${s}.${domain}`));
  say(`  ${SUBDOMAIN_SUGGESTIONS.length + 1}) Custom…`);
  for (;;) {
    const a = (await ask(`Choose 1-${SUBDOMAIN_SUGGESTIONS.length + 1} (Enter for ${SUBDOMAIN_SUGGESTIONS[0]}.${domain}): `)).trim().toLowerCase();
    if (!a) return SUBDOMAIN_SUGGESTIONS[0];
    const n = Number(a);
    if (Number.isInteger(n) && n >= 1 && n <= SUBDOMAIN_SUGGESTIONS.length) return SUBDOMAIN_SUGGESTIONS[n - 1];
    if (n === SUBDOMAIN_SUGGESTIONS.length + 1 || a === 'custom') return askCustom();
    if (SUBDOMAIN.test(a) && !/^\d+$/.test(a)) return a; // typed a name directly
  }
}

/** The zone token inside cloudflared's login certificate: { zoneID, accountID, apiToken } or null. */
function certToken(certPath) {
  try {
    const pem = fs.readFileSync(certPath, 'utf8');
    const m = /-----BEGIN ARGO TUNNEL TOKEN-----([\s\S]+?)-----END ARGO TUNNEL TOKEN-----/.exec(pem);
    if (!m) return null;
    const j = JSON.parse(Buffer.from(m[1].replace(/\s+/g, ''), 'base64').toString('utf8'));
    return j && /^[a-f0-9]{32}$/i.test(j.zoneID || '') && typeof j.apiToken === 'string' ? j : null;
  } catch { return null; }
}

/** The domain the owner picked in the browser, read from Cloudflare's API with the certificate's own token. */
async function detectDomain(certPath, fetchImpl = globalThis.fetch) {
  const t = certToken(certPath);
  if (!t || !fetchImpl) return null;
  try {
    const r = await fetchImpl(`https://api.cloudflare.com/client/v4/zones/${t.zoneID}`, { headers: { Authorization: `Bearer ${t.apiToken}` }, signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    const name = j && j.success && j.result && typeof j.result.name === 'string' ? j.result.name.toLowerCase() : null;
    return name && HOSTNAME.test(name) ? name : null;
  } catch { return null; }
}

/**
 * Provisions a locally managed Cloudflare tunnel: log in and pick the domain in the browser, then name the link
 * here; the tunnel and its DNS record are created. run/say/ask/open/fetch are injectable for tests.
 * Returns { id, credentialsFile, hostname } or throws with a readable reason.
 */
async function provisionCloudflare({ cloudflared, run = runProgram, say = console.log, ask, choose, waitWithKeys, open = null, fetchImpl, home = os.homedir(), previous = null }) {
  const io = { ask, say, choose };
  const certDir = path.join(home, '.cloudflared');
  const certPath = path.join(certDir, 'cert.pem');
  // An existing login (perhaps for another domain) is set aside and restored afterwards, never overwritten.
  const backup = fs.existsSync(certPath) ? `${certPath}.tether-backup` : null;
  if (backup) fs.renameSync(certPath, backup);
  fs.mkdirSync(CF_DIR, { recursive: true });

  try {
    if (open) {
      // Cloudflare drops the domain-picker page if you have to log in first, so log in first, separately.
      say(`\n${bold('1.')} Log in to Cloudflare. Your browser opens the login page; if you're already logged in, just come back.`);
      open('https://dash.cloudflare.com/login');
      await ask('   Press Enter once you\'re logged in… ');
      say(`${bold('2.')} Pick the domain. Your browser opens a page listing your domains: click the one for the link, then ${bold('Authorize')}.`);
    } else {
      say('\nA browser window opens with Cloudflare. Log in, click the domain you want the link on, then Authorize.');
    }
    let loginUrl = null;
    const login = run(cloudflared, ['tunnel', 'login'], {
      onOutput: (text) => {
        const m = /https:\/\/dash\.cloudflare\.com\/argotunnel\S+/.exec(text);
        if (m && !loginUrl) {
          loginUrl = m[0];
          say(dim(`   Page didn't open, or it lost the domain list? ${waitWithKeys ? 'Press R to open it again, or open:' : 'Open:'}`));
          say(dim(`   ${loginUrl}`));
        }
      },
    });
    say(dim('   Waiting for you to authorize in the browser…'));
    const done = waitWithKeys && open ? await waitWithKeys(login, { r: () => { if (loginUrl) { open(loginUrl); say(dim('   Opened the domain page again.')); } } }) : await login;
    if (done.code !== 0 || !fs.existsSync(certPath)) throw new Error('Cloudflare login did not finish. Run tether setup again to retry.');

    let domain = await detectDomain(certPath, fetchImpl);
    if (domain) say(`   Domain: ${bold(domain)}`);
    while (!domain || !HOSTNAME.test(domain)) domain = (await ask('Which domain did you click? (e.g. yourdomain.com): ')).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^\*\./, '');
    const sub = await chooseSubdomain(domain, io);
    const hostname = `${sub}.${domain}`;
    const credentialsFile = path.join(CF_DIR, `${slug(hostname)}.json`);

    let id = null;
    if (fs.existsSync(credentialsFile)) {
      try { id = JSON.parse(fs.readFileSync(credentialsFile, 'utf8')).TunnelID || null; } catch {}
      if (id) say(`Reusing the tunnel created earlier for ${hostname}.`);
    }
    if (!id) {
      const name = `tether-${slug(hostname).replace(/\./g, '-')}`.slice(0, 60);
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
    if (previous && previous.hostname && previous.hostname !== hostname) {
      await removeOldLink({ previous, cloudflared, run, say, ask: io.ask, choose, certPath, fetchImpl });
    }
    return { id, credentialsFile, hostname };
  } finally {
    // The login certificate can manage every tunnel and DNS record on the chosen domain; running needs only the
    // per-tunnel credentials file, so the certificate is deleted and any earlier login is put back.
    try { fs.rmSync(certPath, { force: true }); } catch {}
    if (backup) { try { fs.renameSync(backup, certPath); } catch {} }
    say(dim('Removed the Cloudflare login certificate; only this tunnel\'s own credential stays on this PC.'));
  }
}

async function ensureInstalled(kind, { run, say, ask }) {
  let bin = await locate(kind, run);
  if (bin) return bin;
  const cmd = installCommand(kind);
  if (!cmd) { say(`${kind} is not installed. Install it with:\n    ${INSTALL[kind][OS]}\nthen run tether setup again.`); return null; }
  const yes = (await ask(`${kind} is not installed. Install it now with "${cmd[0]} ${cmd[1].join(' ')}"? [Y/n] `)).trim().toLowerCase();
  if (yes === 'n' || yes === 'no') return null;
  const r = await run(cmd[0], cmd[1], { inherit: true });
  if (r.code !== 0) { say(`The install did not finish (exit ${r.code}).`); return null; }
  bin = await locate(kind, run);
  if (!bin) say(`${kind} was installed but is not found yet. Open a new terminal and run tether setup again.`);
  return bin;
}

const sameFolder = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const entryPath = (e) => (typeof e === 'string' ? e : e.path);

/**
 * Offers to delete the link being replaced: its DNS record (only if it still points at the old tunnel) and the old
 * tunnel with its credential. Uses the login certificate while it still exists. Failures only print what to do.
 */
async function removeOldLink({ previous, cloudflared, run, say, ask, choose, certPath, fetchImpl = globalThis.fetch }) {
  const io = { ask, say, choose };
  const yes = (await pick(io, `Remove the old link ${previous.hostname}?`, [
    { label: 'Yes, remove it', detail: ['Deletes its DNS record and its tunnel. Apps using the old link stop working.'] },
    { label: 'No, keep it' },
  ], 0)) === 0;
  if (!yes) return;
  const t = certToken(certPath);
  let dnsDone = false;
  if (t && fetchImpl && previous.id) {
    try {
      const api = (p, opts = {}) => fetchImpl(`https://api.cloudflare.com/client/v4/zones/${t.zoneID}${p}`, { ...opts, headers: { Authorization: `Bearer ${t.apiToken}` }, signal: AbortSignal.timeout(8000) }).then((r) => r.json());
      const list = await api(`/dns_records?type=CNAME&name=${encodeURIComponent(previous.hostname)}`);
      const rec = list && list.success && (list.result || []).find((r) => String(r.content).toLowerCase() === `${previous.id}.cfargotunnel.com`);
      if (rec) {
        const del = await api(`/dns_records/${encodeURIComponent(rec.id)}`, { method: 'DELETE' });
        dnsDone = !!(del && del.success);
      } else if (list && list.success) dnsDone = true; // nothing left pointing at the old tunnel
    } catch {}
  }
  say(dnsDone ? `   ✔ Removed the DNS record for ${previous.hostname}.` : `   Couldn't remove the DNS record for ${previous.hostname}; delete it in the Cloudflare dashboard under DNS.`);
  if (previous.id) {
    const del = await run(cloudflared, ['tunnel', '--origincert', certPath, 'delete', previous.id]);
    if (del.code === 0) {
      say('   ✔ Deleted the old tunnel.');
      if (previous.credentialsFile) { try { fs.rmSync(previous.credentialsFile, { force: true }); } catch {} }
    } else {
      const why = (del.stderr || del.stdout || '').trim().split('\n').pop();
      say(`   Couldn't delete the old tunnel${/active connections/i.test(why) ? ' because it is still running (stop the old copy first)' : ''}. Delete it later in the Cloudflare dashboard: Zero Trust → Networks → Tunnels.`);
    }
  }
}

/** The interactive wizard. */
async function runSetup({ configFile, io, run = runProgram, open = io.interactive ? openUrl : null, fetchImpl }) {
  const { ask, say } = io;
  const cfg = readConfigFile(configFile);

  say(`\n${bold('tether setup')}  ${dim('· 3 short steps · run it again any time to change things')}\n`);

  // 1. What to share: one folder, then on to step 2. With something already shared, Continue comes first.
  const countProjects = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').length; } catch { return 0; } };
  for (;;) {
    const now = readConfigFile(configFile);
    const shared = [...Object.keys(now.projects || {}), ...(now.workspaces || []).map((w) => `everything in ${entryPath(w)}`)];
    const one = { key: 'one', label: shared.length ? 'Add a project folder' : 'Share one project folder', detail: ['Gemini sees only that folder.'] };
    const many = { key: 'many', label: shared.length ? 'Add a folder of projects' : 'Share a folder of projects', detail: ['Each folder inside becomes a project, including ones you add later.'] };
    const items = shared.length ? [{ key: 'done', label: 'Continue' }, one, many] : [one, many];
    if (shared.length) say(`   Shared so far: ${shared.join(', ')}`);
    const choice = items[await pick(io, shared.length ? 'Step 1 of 3 · Add another folder, or continue?' : 'Step 1 of 3 · What can Gemini work on?', items, 0)].key;
    if (choice === 'done') break;
    const folderAnswer = (await ask('   Folder (paste or drag it here): ')).trim().replace(/^["']|["']$/g, '');
    if (!folderAnswer) continue;
    const folder = path.resolve(folderAnswer);
    const problem = folderProblem(folder);
    if (problem) { say(`   ${problem}`); continue; }
    editConfig(configFile, (c) => {
      if (choice === 'one') {
        c.projects = c.projects || {};
        if (Object.values(c.projects).some((p) => sameFolder(entryPath(p), folder))) return say(`   ${folder} is already shared.`);
        let name = slug(path.basename(folder));
        for (let i = 2; c.projects[name]; i++) name = `${slug(path.basename(folder)).slice(0, 36)}-${i}`;
        c.projects[name] = { path: folder };
        say(`   ✔ Added "${name}".`);
      } else {
        c.workspaces = c.workspaces || [];
        if (c.workspaces.some((w) => sameFolder(entryPath(w), folder))) return say(`   ${folder} is already shared.`);
        c.workspaces.push(folder);
        const n = countProjects(folder);
        say(`   ✔ Added ${folder}: ${n} project${n === 1 ? '' : 's'} inside, plus any you add later.`);
      }
    });
    say(dim('   Share more any time with: tether add <folder>  (or tether add-workspace <folder>)'));
    break; // one folder, then straight on to step 2
  }

  // 2. How Gemini reaches the bridge
  say('');
  say(dim('Every option connects outward from your PC: no ports are opened and your IP is not shown.'));
  const installed = {};
  for (const kind of ['cloudflared', 'tailscale', 'ngrok']) installed[kind] = !!(await locate(kind, run));
  const current = cfg.tunnel || 'quick';
  const items = OPTIONS.map((o) => {
    const kind = o.key === 'quick' || o.key === 'cloudflare' ? 'cloudflared' : o.key;
    const notes = [o.key === 'cloudflare' ? 'recommended with a domain' : o.key === 'tailscale' ? 'recommended without one' : '', installed[kind] ? 'installed' : '', o.key === current ? 'current' : ''].filter(Boolean);
    return { label: o.title, note: notes.join(' · '), detail: [dim(`account: ${o.account}`), ...o.pros.map((p) => `+ ${p}`), ...o.cons.map((c) => `- ${c}`)] };
  });
  const chosen = OPTIONS[await pick(io, 'Step 2 of 3 · How should Gemini reach your PC?', items, Math.max(0, OPTIONS.findIndex((o) => o.key === current)))];

  const ctx = { run, say, ask };
  if (chosen.key === 'quick' || chosen.key === 'cloudflare') {
    const cloudflared = await ensureInstalled('cloudflared', ctx);
    if (!cloudflared) return say('Setup stopped: cloudflared is needed for this option.');
    if (chosen.key === 'cloudflare') {
      const keep = cfg.tunnel === 'cloudflare' && cfg.publicUrl && cfg.cloudflareTunnel && fs.existsSync(cfg.cloudflareTunnel.credentialsFile || '');
      let redo = true;
      if (keep) redo = (await pick(io, `You already have ${cfg.publicUrl}`, [{ label: 'Keep it' }, { label: 'Set up a new link' }], 0)) === 1;
      if (redo) {
        let t;
        const previous = cfg.tunnel === 'cloudflare' && cfg.publicUrl && cfg.cloudflareTunnel ? { hostname: new URL(cfg.publicUrl).hostname, id: cfg.cloudflareTunnel.id, credentialsFile: cfg.cloudflareTunnel.credentialsFile } : null;
        try { t = await provisionCloudflare({ cloudflared, run, say, ask, choose: io.choose, waitWithKeys: io.waitWithKeys, open, fetchImpl, previous }); }
        catch (e) { return say(`\nSetup stopped: ${e.message}`); }
        editConfig(configFile, (c) => { c.tunnel = 'cloudflare'; c.publicUrl = `https://${t.hostname}`; c.cloudflareTunnel = { id: t.id, credentialsFile: t.credentialsFile }; });
      }
    } else editConfig(configFile, (c) => { c.tunnel = 'quick'; delete c.publicUrl; });
  } else if (chosen.key === 'tailscale') {
    const ts = await ensureInstalled('tailscale', ctx);
    if (!ts) return say('Setup stopped: Tailscale is needed for this option.');
    const st = await run(ts, ['status', '--json']);
    let running = false;
    try { running = JSON.parse(st.stdout).BackendState === 'Running'; } catch {}
    if (!running) {
      say('Sign in to Tailscale (a browser window or link appears).');
      await run(ts, ['up'], { inherit: true });
    }
    say(dim('The first time tether starts, Tailscale may print a link to turn on Funnel for your account: open it and approve.'));
    editConfig(configFile, (c) => { c.tunnel = 'tailscale'; delete c.publicUrl; });
  } else if (chosen.key === 'ngrok') {
    const ng = await ensureInstalled('ngrok', ctx);
    if (!ng) return say('Setup stopped: ngrok is needed for this option.');
    if (open) open('https://dashboard.ngrok.com/get-started/your-authtoken');
    const token = (await ask('Paste your ngrok auth token (dashboard.ngrok.com → Your Authtoken), or press Enter if already set: ')).trim();
    if (token) {
      const r = await run(ng, ['config', 'add-authtoken', token]);
      if (r.code !== 0) return say(`Setup stopped: ngrok did not accept the token (${(r.stderr || r.stdout).trim()}).`);
    }
    const domain = (await ask('Your free static domain (dashboard.ngrok.com → Domains, e.g. name.ngrok-free.app), or Enter for a random link: ')).trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    editConfig(configFile, (c) => { c.tunnel = 'ngrok'; if (domain) c.publicUrl = `https://${domain}`; else delete c.publicUrl; });
  }

  // 3. Approvals and the app's name
  say('');
  const now = readConfigFile(configFile);
  const modes = [
    { label: 'Ask', note: 'recommended', detail: ['You confirm builds/tests, commits, pushes and merges in the tether window.', 'File edits and branch changes go through (Gemini asks before each write).'] },
    { label: 'Auto', detail: ['Nothing is asked: Gemini builds, commits, pushes and merges on its own.', 'Fastest; git is your undo. Fine-tune later: tether approvals'] },
  ];
  const m = await pick(io, 'Step 3 of 3 · How much may Gemini do without asking?', modes, now.mode === 'auto' ? 1 : 0);
  editConfig(configFile, (c) => { c.mode = m === 1 ? 'auto' : 'ask'; });
  await chooseActive({ configFile, io, cwd: process.cwd() });
  await chooseSkills({ configFile, io });
  const { defaultAppName } = require('./server');
  const suggested = now.appName || defaultAppName(now.publicUrl || 'http://localhost');
  const name = (await ask(`   Name Gemini shows for this app (Enter for "${suggested}"): `)).trim().slice(0, 60);
  if (name && name !== suggested) editConfig(configFile, (c) => { c.appName = name; });

  const fin = readConfigFile(configFile);
  say(`\n${bold('✔ Setup complete.')}`);
  say(`   Link:      ${fin.publicUrl ? `${fin.publicUrl}/mcp` : 'printed each time tether starts'}`);
  say(`   Approvals: ${fin.mode || 'ask'}`);
  say(`   Start sharing with: ${bold('tether')}`);
}

module.exports = { runSetup, chooseActive, chooseSkills, provisionCloudflare, chooseSubdomain, detectDomain, certToken, openUrl, OPTIONS, HOSTNAME, CF_DIR };
