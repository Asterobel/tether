'use strict';
// Outbound-only tunnels: each provider runs its own client, which dials out to the provider's edge, so no port is
// opened on this PC. The bridge itself only ever listens on 127.0.0.1.
//   quick      Cloudflare quick tunnel: no account, random https://*.trycloudflare.com URL each run
//   cloudflare Cloudflare tunnel on your own domain, created by `tether setup`: stable URL
//   named      Cloudflare tunnel made in the dashboard: stable URL (token in TETHER_TUNNEL_TOKEN)
//   tailscale  Tailscale Funnel: stable https://<machine>.<tailnet>.ts.net URL, free account
//   ngrok      ngrok: stable URL with your free static domain (publicUrl), or a random one
const { spawn, execFile } = require('child_process');
const { STATE_DIR } = require('./config');

const OS = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux';
const INSTALL = {
  cloudflared: { win: 'winget install --id Cloudflare.cloudflared', mac: 'brew install cloudflared', linux: 'see https://pkg.cloudflare.com/ (or download from https://github.com/cloudflare/cloudflared/releases)' },
  tailscale: { win: 'winget install --id Tailscale.Tailscale   (then sign in)', mac: 'install from https://tailscale.com/download (then sign in)', linux: 'curl -fsSL https://tailscale.com/install.sh | sh && sudo tailscale up' },
  ngrok: { win: 'winget install --id Ngrok.Ngrok   then: ngrok config add-authtoken <your token>', mac: 'brew install ngrok   then: ngrok config add-authtoken <your token>', linux: 'see https://ngrok.com/download   then: ngrok config add-authtoken <your token>' },
};

class TunnelError extends Error {}

// Where installers put these programs. Used when the program is not on PATH yet (for example a terminal opened before
// the install, or an editor's built-in terminal that kept the old PATH).
const fs = require('fs');
const path = require('path');
const env = (k) => process.env[k] || '';
const KNOWN_LOCATIONS = {
  win: {
    cloudflared: [path.join(env('ProgramFiles(x86)'), 'cloudflared', 'cloudflared.exe'), path.join(env('ProgramFiles'), 'cloudflared', 'cloudflared.exe'), path.join(env('LOCALAPPDATA'), 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe')],
    tailscale: [path.join(env('ProgramFiles'), 'Tailscale', 'tailscale.exe'), path.join(env('ProgramFiles(x86)'), 'Tailscale', 'tailscale.exe')],
    ngrok: [path.join(env('LOCALAPPDATA'), 'Microsoft', 'WinGet', 'Links', 'ngrok.exe'), path.join(env('ProgramFiles'), 'ngrok', 'ngrok.exe')],
  },
  mac: {
    cloudflared: ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared'],
    tailscale: ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale'],
    ngrok: ['/opt/homebrew/bin/ngrok', '/usr/local/bin/ngrok'],
  },
  linux: {
    cloudflared: ['/usr/bin/cloudflared', '/usr/local/bin/cloudflared'],
    tailscale: ['/usr/bin/tailscale', '/usr/local/bin/tailscale'],
    ngrok: ['/usr/local/bin/ngrok', '/usr/bin/ngrok', '/snap/bin/ngrok'],
  },
};

/** The program as configured if it runs from PATH or is a path; otherwise the first known install location found. */
function findBinary(configured, kind) {
  if (configured !== kind) return configured; // the owner gave an explicit path
  const dirs = env('PATH').split(path.delimiter).filter(Boolean);
  const names = OS === 'win' ? [`${kind}.exe`, `${kind}.cmd`] : [kind];
  if (dirs.some((d) => names.some((n) => { try { return fs.statSync(path.join(d, n)).isFile(); } catch { return false; } }))) return configured;
  return (KNOWN_LOCATIONS[OS][kind] || []).find((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } }) || configured;
}

function missing(binary, kind) {
  return new TunnelError(`${binary} was not found. Install it once with:\n    ${INSTALL[kind][OS]}\nthen open a new terminal and start tether again (or set "${kind}" in the config to the program's full path).`);
}

function run(binary, args, env) {
  return spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, ...env } });
}

/** Cloudflared ingress config for a locally managed tunnel; only `hostname` reaches the bridge, anything else gets 404. */
function cloudflareConfigYaml({ id, credentialsFile, hostname, port }) {
  const q = (s) => JSON.stringify(String(s)); // JSON strings are valid YAML scalars
  return [
    `tunnel: ${q(id)}`,
    `credentials-file: ${q(credentialsFile)}`,
    'no-autoupdate: true',
    'ingress:',
    `  - hostname: ${q(hostname)}`,
    `    service: ${q(`http://127.0.0.1:${port}`)}`,
    '  - service: http_status:404',
    '',
  ].join('\n');
}

function tailscaleUrl(binary) {
  return new Promise((resolve, reject) => {
    execFile(binary, ['status', '--json'], { windowsHide: true, timeout: 10_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err && err.code === 'ENOENT') return reject(missing(binary, 'tailscale'));
      let st;
      try { st = JSON.parse(stdout); } catch { return reject(new TunnelError('Tailscale is not running. Start it and sign in, then try again.')); }
      const name = st && st.Self && st.Self.DNSName ? st.Self.DNSName.replace(/\.$/, '') : '';
      if (!name || st.BackendState !== 'Running') return reject(new TunnelError('Tailscale is not signed in/running. Open Tailscale, sign in, then try again.'));
      resolve(`https://${name}`);
    });
  });
}

/**
 * Starts the tunnel. Calls onReady(publicUrl) once traffic can flow, onInfo(text) for lines worth showing the owner,
 * onExit(message) if it stops unexpectedly. Returns { stop() }.
 */
async function startTunnel(settings, { onReady, onInfo = () => {}, onExit = () => {}, audit = () => {} }) {
  const target = `http://127.0.0.1:${settings.port}`;
  const bin = { cloudflared: findBinary(settings.cloudflared, "cloudflared"), tailscale: findBinary(settings.tailscale, "tailscale"), ngrok: findBinary(settings.ngrok, "ngrok") };
  let child;
  let ready = false;
  let stopping = false;
  const markReady = (url, delay = 0) => { if (ready) return; ready = true; setTimeout(() => onReady(url), delay); };

  if (settings.tunnel === 'quick') {
    child = run(bin.cloudflared, ['tunnel', '--no-autoupdate', '--url', target]);
  } else if (settings.tunnel === 'cloudflare') {
    const t = settings.cloudflareTunnel;
    const yml = path.join(STATE_DIR, 'cloudflare', `${t.id}.yml`);
    fs.mkdirSync(path.dirname(yml), { recursive: true });
    fs.writeFileSync(yml, cloudflareConfigYaml({ id: t.id, credentialsFile: t.credentialsFile, hostname: new URL(settings.publicUrl).hostname, port: settings.port }));
    child = run(bin.cloudflared, ['tunnel', '--no-autoupdate', '--config', yml, 'run', t.id]);
  } else if (settings.tunnel === 'named') {
    // The token goes through the environment (TUNNEL_TOKEN), not the command line, so other processes cannot read it.
    child = run(bin.cloudflared, ['tunnel', '--no-autoupdate', 'run'], { TUNNEL_TOKEN: process.env.TETHER_TUNNEL_TOKEN || process.env.NEON_BRIDGE_TUNNEL_TOKEN });
  } else if (settings.tunnel === 'tailscale') {
    const url = await tailscaleUrl(bin.tailscale);
    // Foreground mode (no --bg): the funnel closes when tether stops, so nothing stays exposed.
    child = run(bin.tailscale, ['funnel', target]);
    child.publicUrl = url;
  } else if (settings.tunnel === 'ngrok') {
    const args = ['http', target, '--log', 'stdout', '--log-format', 'json'];
    if (settings.publicUrl) args.push('--url', settings.publicUrl);
    child = run(bin.ngrok, args);
  } else {
    throw new TunnelError(`Unknown tunnel "${settings.tunnel}"`);
  }

  const kind = settings.tunnel === 'tailscale' ? 'tailscale' : settings.tunnel === 'ngrok' ? 'ngrok' : 'cloudflared';
  const binary = bin[kind];
  let shownInfo = 0;
  const recent = []; // last lines of tunnel output, shown if it fails before becoming ready
  const onOutput = (d) => {
    const text = d.toString();
    for (const line of text.split(/\r?\n/)) if (line.trim()) { recent.push(line.trim().slice(0, 300)); if (recent.length > 4) recent.shift(); }
    if (settings.tunnel === 'quick') {
      const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(text);
      if (m) markReady(m[0], 1500);
    } else if (settings.tunnel === 'named' || settings.tunnel === 'cloudflare') {
      if (/Registered tunnel connection/i.test(text)) markReady(settings.publicUrl);
    } else if (settings.tunnel === 'tailscale') {
      // First-time use prints a link to enable Funnel for the tailnet; show it.
      if (/https:\/\/login\.tailscale\.com\S*/.test(text) || /enable|not enabled|denied/i.test(text)) onInfo(text.trim());
      if (/Available on the internet|Funnel started|^https:\/\//im.test(text)) markReady(child.publicUrl, 500);
    } else if (settings.tunnel === 'ngrok') {
      for (const line of text.split('\n')) {
        let j; try { j = JSON.parse(line); } catch { continue; }
        if (j.url && /^https:\/\//.test(j.url) && /started tunnel/i.test(j.msg || '')) markReady(j.url.replace(/\/+$/, ''));
        if (j.lvl === 'eror' || j.lvl === 'crit') { onInfo(`ngrok: ${j.err || j.msg}`); }
      }
    }
    if (/\b(ERR|error)\b/i.test(text)) { audit({ kind: 'tunnel', what: text.trim().slice(0, 500) }); if (!ready && shownInfo++ < 5 && settings.tunnel !== 'ngrok') onInfo(text.trim().slice(0, 400)); }
  };
  child.stdout.on('data', onOutput);
  child.stderr.on('data', onOutput);
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', (e) => reject(e.code === 'ENOENT' ? missing(binary, kind) : new TunnelError(`Tunnel failed to start: ${e.message}`)));
  });
  child.on('exit', (code) => {
    if (stopping) return;
    let why = '';
    if (!ready && recent.length) {
      why = '\n' + recent.map((l) => '    ' + l).join('\n');
      if (/status 429/.test(why)) why += '\nCloudflare is rate-limiting free quick tunnels from this connection. Wait a few minutes and try again, or switch to a permanent link: tether setup';
    }
    onExit(`The ${settings.tunnel} tunnel stopped (exit ${code}).${why}`);
  });
  // Tailscale's foreground funnel prints little once running; if the URL is known and the process is up, go.
  if (settings.tunnel === 'tailscale') setTimeout(() => { if (child.exitCode === null) markReady(child.publicUrl); }, 4000);

  return {
    stop() {
      stopping = true;
      if (child.exitCode === null) {
        if (process.platform === 'win32') execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
        else child.kill('SIGTERM');
      }
    },
  };
}

module.exports = { startTunnel, TunnelError, INSTALL, findBinary, cloudflareConfigYaml };
