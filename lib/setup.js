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
const { createTheme, GLYPHS, kv } = require('./ui');

const OS = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux';
const CF_DIR = path.join(STATE_DIR, 'cloudflare');
const HOSTNAME = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const theme = createTheme();
const bold = (s) => theme.bold(s);
const dim = (s) => theme.dim(s);

const OPTIONS = [
  {
    key: 'quick', title: 'Cloudflare Quick', account: 'none',
    pros: ['Instant', 'No account'],
    cons: ['Temporary URL each run'],
  },
  {
    key: 'cloudflare', title: 'Cloudflare Domain', account: 'Cloudflare + domain',
    pros: ['Permanent URL', 'Auto DNS setup'],
    cons: ['Requires domain on Cloudflare'],
  },
  {
    key: 'tailscale', title: 'Tailscale Funnel', account: 'Tailscale',
    pros: ['Permanent URL', 'End-to-end encrypted'],
    cons: ['Runs Tailscale service'],
  },
  {
    key: 'ngrok', title: 'ngrok', account: 'ngrok',
    pros: ['Permanent static domain'],
    cons: ['Auth token required', 'Free plan interstitial'],
  },
];

/**
 * Runs a program. inherit=true hands it the terminal (installers); otherwise output is captured, and onOutput (if
 * given) sees it as it arrives.
 */
function runProgram(cmd, args, { inherit = false, onOutput, signal, env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'], windowsHide: !inherit, env });
    const stop = () => child.kill();
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
    child.once('close', () => signal?.removeEventListener('abort', stop));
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
  io.say(`   ${GLYPHS.ok} Active project: ${projects[index].name}`);
  return projects[index].name;
}

/** Optional: toggles which skills Gemini may load (default none). Skipped when no skills are found. */
function availableSkills(cfg) {
  return skillsLib.discover(Array.isArray(cfg.skillSources) ? cfg.skillSources : skillsLib.defaultSources());
}

function skillItems(found, enabled) {
  const all = found.every(s => enabled.has(s.name.toLowerCase()));
  const count = found.filter(s => enabled.has(s.name.toLowerCase())).length;
  return [
    { label: 'Done', detail: [count + ' Enabled', 'Only enabled skills can be loaded by the app.'], action: 'Done' },
    { label: all ? 'Clear All' : 'Select All', detail: [count + ' of ' + found.length + ' enabled.',
      'Review the selection before finishing.'], action: all ? 'Clear All' : 'Select All' },
    ...found.map(s => {
      const checked = enabled.has(s.name.toLowerCase());
      return { label: (checked ? '[x] ' : '[ ] ') + s.name, checked, action: 'Toggle',
        note: plainText(s.description).slice(0, 60), detail: [checked ? 'Enabled' : 'Disabled', plainText(s.description)] };
    }),
  ];
}

function plainText(text) {
  return String(text || '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
}

async function chooseSkills({ configFile, io, draft, found = null, confirmDiscard }) {
  const cfg = draft || readConfigFile(configFile);
  found ||= availableSkills(cfg);
  if (!found.length) return;
  const enabled = new Set((Array.isArray(cfg.skills) ? cfg.skills : []).map(n => n.toLowerCase()));
  let initial = 0;
  for (;;) {
    const items = skillItems(found, enabled);
    const i = io.choose
      ? await io.choose('Skills', items, { initial, setup: !!draft, confirmation: true, collapse: false, cancellable: true, multi: true })
      : await pick(io, 'Skills', items, 0);
    if (i === -2 && confirmDiscard && !(await confirmDiscard())) continue;
    if (i < 0) return i;
    if (i === 0) break;
    initial = i;
    if (i === 1) {
      const all = found.every(s => enabled.has(s.name.toLowerCase()));
      if (all) enabled.clear();
      else for (const s of found) enabled.add(s.name.toLowerCase());
    } else {
      const key = found[i - 2].name.toLowerCase();
      if (enabled.has(key)) enabled.delete(key); else enabled.add(key);
    }
  }
  const names = found.filter(s => enabled.has(s.name.toLowerCase())).map(s => s.name);
  if (draft) draft.skills = names;
  else editConfig(configFile, c => { c.skills = names; });
  return 0;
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
    const items = [...SUBDOMAIN_SUGGESTIONS.map((s) => ({ label: `${s}.${domain}` })), { label: `Custom${GLYPHS.ellipsis}`, note: 'type your own' }];
    const i = await io.choose('Link Address', items, { initial: 0 });
    return i < SUBDOMAIN_SUGGESTIONS.length ? SUBDOMAIN_SUGGESTIONS[i] : askCustom();
  }
  say('\nChoose the link address:');
  SUBDOMAIN_SUGGESTIONS.forEach((s, i) => say(`  ${i + 1}) ${s}.${domain}`));
  say(`  ${SUBDOMAIN_SUGGESTIONS.length + 1}) Custom${GLYPHS.ellipsis}`);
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
  } catch (e) {
    if (typeof e === 'symbol') throw e;
    return null;
  }
}

/**
 * Provisions a locally managed Cloudflare tunnel: log in and pick the domain in the browser, then name the link
 * here; the tunnel and its DNS record are created. run/say/ask/open/fetch are injectable for tests.
 * Returns { id, credentialsFile, hostname } or throws with a readable reason.
 */
async function provisionCloudflare({ cloudflared, run = runProgram, say = console.log, ask, choose, waitWithKeys, open = null, fetchImpl, home = os.homedir(), previous = null, confirm }) {
  const io = { ask, say, choose };
  const certDir = path.join(home, '.cloudflared');
  const certPath = path.join(certDir, 'cert.pem');
  // An existing login (perhaps for another domain) is set aside and restored afterwards, never overwritten.
  const backup = fs.existsSync(certPath) ? `${certPath}.tether-backup-${require('node:crypto').randomUUID()}` : null;
  if (backup) fs.renameSync(certPath, backup);
  fs.mkdirSync(CF_DIR, { recursive: true });

  try {
    if (open) {
      // Cloudflare drops the domain-picker page if you have to log in first, so log in first, separately.
      say(`\n${bold('1.')} Log in to Cloudflare. Your browser opens the login page; if you're already logged in, just come back.`);
      open('https://dash.cloudflare.com/login');
      await ask(`   Press Enter once you're logged in${GLYPHS.ellipsis} `);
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
    say(dim(`   Waiting for you to authorize in the browser${GLYPHS.ellipsis}`));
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
    if (confirm) await confirm(hostname, !!id);
    if (!id) {
      const name = `tether-${slug(hostname).replace(/\./g, '-')}`.slice(0, 60);
      const created = await run(cloudflared, ['tunnel', '--origincert', certPath, 'create', '--credentials-file', credentialsFile, '-o', 'json', name]);
      if (created.code !== 0) {
        if (/already exists/i.test(created.stderr + created.stdout)) throw new Error(`Tunnel "${name}" already exists. Check its credentials or choose another hostname.`);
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
  say(dnsDone ? `   ${GLYPHS.ok} Removed the DNS record for ${previous.hostname}.` : `   Couldn't remove the DNS record for ${previous.hostname}; delete it in the Cloudflare dashboard under DNS.`);
  if (previous.id) {
    const del = await run(cloudflared, ['tunnel', '--origincert', certPath, 'delete', previous.id]);
    if (del.code === 0) {
      say(`   ${GLYPHS.ok} Deleted the old tunnel.`);
      if (previous.credentialsFile) { try { fs.rmSync(previous.credentialsFile, { force: true }); } catch {} }
    } else {
      const why = (del.stderr || del.stdout || '').trim().split('\n').pop();
      say(`   Couldn't delete the old tunnel${/active connections/i.test(why) ? ' because it is still running (stop the old copy first)' : ''}. Delete it later in the Cloudflare dashboard: Zero Trust > Networks > Tunnels.`);
    }
  }
}

/** The interactive wizard. */
// One owned child at a time. Wait for exit before releasing login files. A
// cancelled operation can never return a result to the setup commit path.
async function setupOperation(io, title, operation, { back, cancel }) {
  const controller = new AbortController();
  const { signal } = controller;
  const { createBlock, columnsOf, watchResize } = require('./listview');
  const { renderPanel, controlBar } = require('./frame');
  const block = createBlock(io.output);
  const draw = () => {
    const width = Math.max(20, columnsOf(io.output) - 1);
    const theme = io.theme;
    block.draw([...renderPanel({ title: 'Connection', lines: [signal.aborted ? `Stopping process${GLYPHS.ellipsis}` : title], width, theme }),
      ...renderPanel({ title: 'Controls', lines: [controlBar([['Esc', 'Back'], ['Q', 'Cancel Setup']], { width: width - 4, theme, gap: 1 })], width, theme })]);
  };
  draw();
  const stop = watchResize(io.output, draw);
  const restore = io.setHandler((str, key) => {
    if (key.pasted || key.ctrl || key.meta || key.name === 'paste' || signal.aborted) return;
    if (key.name === 'escape') controller.abort(back);
    else if (str.toLowerCase() === 'q') controller.abort(cancel);
    if (signal.aborted) draw();
  });
  try {
    return await operation(signal);
  } finally {
    stop();
    restore();
    block.clear();
    signal.throwIfAborted();
  }
}

async function configureTunnel(tunnel, { original, io, run, menu, back, cancel, open, fetchImpl }) {
  if (tunnel === 'none') return { tunnel };
  if (tunnel === 'named') return { tunnel, publicUrl: original.publicUrl };
  const kind = ['quick', 'cloudflare'].includes(tunnel) ? 'cloudflared' : tunnel;
  const operation = (title, fn) => setupOperation(io, title, fn, { back, cancel });
  const execute = (cmd, args, opts = {}) => operation(`Running ${kind}${GLYPHS.ellipsis}`, signal => run(cmd, args, { ...opts, inherit: false, signal }));
  let message = '';
  const say = t => { message = require('./ui').plain(t).trim(); };
  const confirm = async (title, label, details) => {
    if (await menu(title, [{ label: 'Go Back', detail: details }, { label, detail: details }]) !== 1) throw back;
  };
  const ask = (question, secret = false) => io.editText(question, { back, secret });
  const bin = await ensureInstalled(kind, { run: execute, say, ask: async question => {
    await confirm('Install Tool', 'Install', [question.replace(/\s*\[Y\/n\]\s*$/, '')]);
    return 'y';
  } });
  if (!bin) throw new Error(message || `Could not find ${kind}.`);
  if (tunnel === 'quick') return { tunnel };
  if (tunnel === 'tailscale') {
    const status = await execute(bin, ['status', '--json']);
    let running;
    try { running = JSON.parse(status.stdout).BackendState === 'Running'; } catch {}
    if (!running) {
      await confirm('Tailscale', 'Start Tailscale', ['Enable the Tailscale service on this computer.']);
      const result = await execute(bin, ['up']);
      if (result.code) throw new Error('Sign in to Tailscale, then retry.');
    }
    return { tunnel };
  }
  if (tunnel === 'ngrok') {
    const domain = (await ask('Static domain (leave blank for random)')).trim().replace(/^https:\/\//, '');
    if (domain && !HOSTNAME.test(domain)) throw new Error('Enter a valid domain.');
    const token = (await ask('ngrok token (leave blank to keep current credentials)', true)).trim();
    if (token) {
      await confirm('ngrok', 'Save Token', ['Replace the ngrok token on this computer.']);
      if ((await execute(bin, ['config', 'add-authtoken', token])).code) throw new Error('ngrok rejected the token.');
    }
    return domain ? { tunnel, publicUrl: `https://${domain}` } : { tunnel };
  }
  const previous = original.cloudflareTunnel;
  if (original.tunnel === tunnel && original.publicUrl && previous?.id && fs.existsSync(previous.credentialsFile || '')) {
    if (await menu('Cloudflare Tunnel', [{ label: 'Keep Link', detail: [original.publicUrl] }, { label: 'Change Link' }]) === 0) {
      return { tunnel, publicUrl: original.publicUrl, cloudflareTunnel: previous };
    }
  }
  // Isolate cloudflared login instead of replacing the user's account certificate.
  fs.mkdirSync(CF_DIR, { recursive: true, mode: 0o700 });
  const home = fs.mkdtempSync(path.join(CF_DIR, 'login-'));
  try {
    const result = await provisionCloudflare({
      cloudflared: bin, home, ask, say, open,
      run: (cmd, args, opts) => execute(cmd, args, {
        ...opts, env: { ...process.env, HOME: home, USERPROFILE: home }
      }),
      fetchImpl: (url, opts) => operation(`Looking up domain${GLYPHS.ellipsis}`, signal =>
        (fetchImpl || fetch)(url, { ...opts, signal: AbortSignal.any([signal, opts.signal]) })),
      choose: (title, items) => menu(title, items),
      confirm: (hostname, reuse) => confirm('Cloudflare', reuse ? 'Route DNS' : 'Create Tunnel', [
        hostname, reuse ? 'Route DNS to an existing tunnel.' : 'Create a persistent tunnel and DNS record.',
        'These changes remain if you cancel setup.'
      ])
    });
    if (!fs.existsSync(result.credentialsFile)) throw new Error('Cloudflare tunnel credentials are missing.');
    return { tunnel, publicUrl: `https://${result.hostname}`, cloudflareTunnel: { id: result.id, credentialsFile: result.credentialsFile } };
  } finally {
    try { fs.rmdirSync(path.join(home, '.cloudflared')); } catch {}
    try { fs.rmdirSync(home); } catch {}
  }
}

async function runSetup({ configFile, io, run = runProgram, open = io.interactive ? openUrl : null, fetchImpl }) {
  if (io.interactive && io.setHandler) {
    return require('./setup-draft').runDraft({ configFile, io,
      configure: (tunnel, context) => configureTunnel(tunnel, { ...context, io, run, open, fetchImpl }) });
  }
  const { ask, say } = io;
  const cfg = readConfigFile(configFile);

  say(`\n  ${bold('tether setup')}\n`);

  // 1. Folders
  const countProjects = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').length; } catch { return 0; } };
  for (;;) {
    const now = readConfigFile(configFile);
    const shared = [...Object.keys(now.projects || {}), ...(now.workspaces || []).map((w) => entryPath(w))];
    const one = { key: 'one', label: 'Add project' };
    const many = { key: 'many', label: 'Add workspace' };
    const items = shared.length ? [{ key: 'done', label: 'Continue' }, one, many] : [one, many];
    if (shared.length) say(`  ${dim('shared')}    ${shared.join(', ')}`);
    const choice = items[await pick(io, '1/3  Folders', items, 0)].key;
    if (choice === 'done') break;
    const folderAnswer = (await ask('  Folder: ')).trim().replace(/^["']|["']$/g, '');
    if (!folderAnswer) continue;
    const folder = path.resolve(folderAnswer);
    const problem = folderProblem(folder);
    if (problem) { say(`  ${problem}`); continue; }
    editConfig(configFile, (c) => {
      if (choice === 'one') {
        c.projects = c.projects || {};
        if (Object.values(c.projects).some((p) => sameFolder(entryPath(p), folder))) return say(`  Already shared: ${folder}`);
        let name = slug(path.basename(folder));
        for (let i = 2; c.projects[name]; i++) name = `${slug(path.basename(folder)).slice(0, 36)}-${i}`;
        c.projects[name] = { path: folder };
        say(`  ${GLYPHS.ok} Added "${name}"`);
      } else {
        c.workspaces = c.workspaces || [];
        if (c.workspaces.some((w) => sameFolder(entryPath(w), folder))) return say(`  Already shared: ${folder}`);
        c.workspaces.push(folder);
        const n = countProjects(folder);
        say(`  ${GLYPHS.ok} Added workspace ${folder} (${n} project${n === 1 ? '' : 's'})`);
      }
    });
    break;
  }

  // 2. Tunnel
  say('');
  const installed = {};
  for (const kind of ['cloudflared', 'tailscale', 'ngrok']) installed[kind] = !!(await locate(kind, run));
  const current = cfg.tunnel || 'quick';
  const items = OPTIONS.map((o) => {
    const kind = o.key === 'quick' || o.key === 'cloudflare' ? 'cloudflared' : o.key;
    const notes = [installed[kind] ? 'installed' : '', o.key === current ? 'current' : ''].filter(Boolean);
    return { label: o.title, note: notes.join(` ${GLYPHS.sep} `), detail: [`account: ${o.account}`, ...o.pros.map((p) => `+ ${p}`), ...o.cons.map((c2) => `- ${c2}`)] };
  });
  const chosen = OPTIONS[await pick(io, '2/3  Tunnel', items, Math.max(0, OPTIONS.findIndex((o) => o.key === current)))];

  const ctx = { run, say, ask };
  if (chosen.key === 'quick' || chosen.key === 'cloudflare') {
    const cloudflared = await ensureInstalled('cloudflared', ctx);
    if (!cloudflared) return say('Missing cloudflared.');
    if (chosen.key === 'cloudflare') {
      const keep = cfg.tunnel === 'cloudflare' && cfg.publicUrl && cfg.cloudflareTunnel && fs.existsSync(cfg.cloudflareTunnel.credentialsFile || '');
      let redo = true;
      if (keep) redo = (await pick(io, `Tunnel ${cfg.publicUrl}`, [{ label: 'Keep link' }, { label: 'Replace link' }], 0)) === 1;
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
    if (!ts) return say('Missing tailscale.');
    const st = await run(ts, ['status', '--json']);
    let running = false;
    try { running = JSON.parse(st.stdout).BackendState === 'Running'; } catch {}
    if (!running) {
      await run(ts, ['up'], { inherit: true });
    }
    editConfig(configFile, (c) => { c.tunnel = 'tailscale'; delete c.publicUrl; });
  } else if (chosen.key === 'ngrok') {
    const ng = await ensureInstalled('ngrok', ctx);
    if (!ng) return say('Missing ngrok.');
    if (open) open('https://dashboard.ngrok.com/get-started/your-authtoken');
    const token = (await ask('  ngrok auth token (Enter to skip): ')).trim();
    if (token) {
      const r = await run(ng, ['config', 'add-authtoken', token]);
      if (r.code !== 0) return say(`ngrok rejected token (${(r.stderr || r.stdout).trim()}).`);
    }
    const domain = (await ask('  ngrok static domain (Enter for random): ')).trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    editConfig(configFile, (c) => { c.tunnel = 'ngrok'; if (domain) c.publicUrl = `https://${domain}`; else delete c.publicUrl; });
  }

  // 3. Approvals
  say('');
  const now = readConfigFile(configFile);
  const modes = [
    { label: 'Ask', note: 'confirm builds, commits, commands' },
    { label: 'Auto', note: 'no prompts, sandboxed' },
  ];
  const m = await pick(io, '3/3  Approvals', modes, now.mode === 'auto' ? 1 : 0);
  editConfig(configFile, (c) => { c.mode = m === 1 ? 'auto' : 'ask'; });
  await chooseActive({ configFile, io, cwd: process.cwd() });
  await chooseSkills({ configFile, io });
  const { defaultAppName } = require('./server');
  const suggested = now.appName || defaultAppName(now.publicUrl || 'http://localhost');
  const name = (await ask(`  App name (${suggested}): `)).trim().slice(0, 60);
  if (name && name !== suggested) editConfig(configFile, (c) => { c.appName = name; });

  const fin = readConfigFile(configFile);
  say(`\n  ${theme.green(GLYPHS.ok)} ${bold('Setup complete')}`);
  for (const line of kv([
    ['url', fin.publicUrl ? `${fin.publicUrl}/mcp` : 'temporary'],
    ['mode', fin.mode || 'ask'],
    ['start', bold('tether')],
  ], { indent: 2, minWidth: 8, gap: 2, theme })) say(line);
}

module.exports = { availableSkills, skillItems, runSetup, chooseActive, chooseSkills, provisionCloudflare, chooseSubdomain, detectDomain, certToken, openUrl, OPTIONS, HOSTNAME, CF_DIR, setupOperation, configureTunnel };
