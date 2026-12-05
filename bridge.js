#!/usr/bin/env node
'use strict';
// neon-bridge: share the project folders you choose with Gemini (web) as a custom MCP app, through an outbound-only
// Cloudflare tunnel. Run `node bridge.js --help`.
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');
const { loadConfig, STATE_DIR } = require('./lib/config');
const { createServer, VERSION } = require('./lib/server');
const { newApprovalCode } = require('./lib/oauth');

const HELP = `neon-bridge ${VERSION}: share the project folders you choose with Gemini as a custom MCP app.

Usage: node bridge.js [--project <name|folder>]... [--config <file>] [--port 8787] [--read-only] [--tunnel quick|named|none] [--public-url https://…]

With no --project, every project in the config is shared. --project (repeatable) limits sharing to the named
projects, or shares a folder ad hoc.

Config file (default ${path.join(STATE_DIR, 'config.json')}) may set: projects ({ name: { path, description, deny,
tasks, readOnly } }), port, readOnly, tunnel, publicUrl, cloudflared, deny (applies to all projects), approveTasks,
allowedOrigins, maxFileBytes. See README.md.`;

const c = { dim: (s) => `\x1b[2m${s}\x1b[0m`, bold: (s) => `\x1b[1m${s}\x1b[0m`, green: (s) => `\x1b[32m${s}\x1b[0m`, yellow: (s) => `\x1b[33m${s}\x1b[0m`, red: (s) => `\x1b[31m${s}\x1b[0m`, cyan: (s) => `\x1b[36m${s}\x1b[0m` };
const time = () => new Date().toTimeString().slice(0, 8);

function main() {
  let config;
  try { config = loadConfig(process.argv.slice(2)); } catch (e) { console.error(c.red(`Error: ${e.message}`)); process.exit(2); }
  if (config.help) { console.log(HELP); return; }

  fs.mkdirSync(STATE_DIR, { recursive: true });
  const auditFile = path.join(STATE_DIR, 'audit.log');
  const audit = (entry) => fs.appendFile(auditFile, JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n', () => {});
  const log = (kind, what, detail) => {
    audit({ kind, what, detail });
    const color = kind === 'auth' ? c.cyan : kind === 'task' ? c.yellow : c.green;
    console.log(`${c.dim(time())} ${color(kind.padEnd(6))} ${what}${detail ? c.dim('  ' + detail) : ''}`);
  };

  // Terminal approvals: one question at a time, auto-decline after 2 minutes.
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  const queue = [];
  let asking = null;
  const askNext = () => {
    if (asking || !queue.length) return;
    asking = queue.shift();
    console.log(`\n${c.bold(c.yellow('APPROVAL NEEDED'))} ${asking.text}\n${c.bold('Type y and press Enter to allow')} (anything else, or 2 minutes of silence, declines):`);
    asking.timer = setTimeout(() => { console.log(c.dim('  … no answer, declined.')); done(false); }, 120_000);
  };
  const done = (ok) => { const a = asking; asking = null; clearTimeout(a.timer); audit({ kind: 'approval', what: a.text, detail: ok ? 'allowed' : 'declined' }); a.resolve(ok); askNext(); };
  rl.on('line', (line) => { if (asking) done(line.trim().toLowerCase() === 'y'); });
  const approve = (text) => new Promise((resolve) => { queue.push({ text, resolve }); askNext(); });

  let approvalCode = newApprovalCode();
  let publicUrl = config.tunnel === 'none' ? (config.publicUrl || `http://127.0.0.1:${config.port}`) : config.publicUrl;
  const { server } = createServer({
    config, log, approve,
    stateFile: path.join(STATE_DIR, 'oauth.json'),
    approvalCode: () => approvalCode,
    getBase: () => publicUrl || `http://127.0.0.1:${config.port}`,
    allowLoopbackRedirects: config.tunnel === 'none',
    onApproved: () => { approvalCode = newApprovalCode(); console.log(c.dim(`  The approval code was used and has been replaced. Next code: ${approvalCode}`)); },
  });

  server.on('error', (e) => { console.error(c.red(`Cannot listen on 127.0.0.1:${config.port}: ${e.message}`)); process.exit(1); });
  server.listen(config.port, '127.0.0.1', () => {
    console.log(`${c.bold('neon-bridge')} ${VERSION}`);
    console.log(`  projects  ${config.projects.length}${config.approveTasks ? c.dim('  (every task run needs your approval here)') : ''}`);
    for (const p of config.projects) {
      const tasks = Object.keys(p.tasks);
      console.log(`    ${c.bold(p.name.padEnd(16))} ${p.path}${p.readOnly ? c.yellow('  read-only') : ''}${tasks.length ? c.dim(`  tasks: ${tasks.join(', ')}`) : ''}`);
    }
    console.log(`  config    ${config.configFile || c.dim('none (defaults and flags)')}`);
    console.log(`  audit log ${auditFile}`);
    console.log(`  listening http://127.0.0.1:${config.port} (this PC only)\n`);
    if (config.tunnel === 'none') ready();
    else startTunnel();
  });

  function ready() {
    console.log(c.bold(c.green('Ready.')) + ' In Gemini (web): Settings → Connected Apps → Add a custom app, and paste:\n');
    console.log('    ' + c.bold(`${publicUrl}/mcp`) + '\n');
    console.log(`When the sign-in page opens, enter the approval code: ${c.bold(c.cyan(approvalCode))}`);
    console.log(c.dim('Press Ctrl+C to stop sharing. Activity is shown below.\n'));
  }

  let tunnel = null;
  function startTunnel() {
    const args = config.tunnel === 'named'
      ? ['tunnel', '--no-autoupdate', 'run', '--token', process.env.NEON_BRIDGE_TUNNEL_TOKEN]
      : ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${config.port}`];
    console.log(c.dim(`Starting Cloudflare ${config.tunnel} tunnel…`));
    tunnel = spawn(config.cloudflared, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let announced = false;
    const onOutput = (d) => {
      const text = d.toString();
      if (config.tunnel === 'quick' && !announced) {
        const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(text);
        if (m) { publicUrl = m[0]; announced = true; setTimeout(ready, 1500); }
      }
      if (config.tunnel === 'named' && !announced && /Registered tunnel connection/i.test(text)) { announced = true; ready(); }
      if (/\bERR\b/.test(text)) audit({ kind: 'tunnel', what: text.trim().slice(0, 500) });
    };
    tunnel.stdout.on('data', onOutput);
    tunnel.stderr.on('data', onOutput);
    tunnel.on('error', (e) => {
      if (e.code === 'ENOENT') console.error(c.red('cloudflared was not found.') + ' Install it once with:\n    winget install --id Cloudflare.cloudflared\nthen open a new terminal and run neon-bridge again (or set "cloudflared" in the config to its full path).');
      else console.error(c.red(`Tunnel failed to start: ${e.message}`));
      shutdown(1);
    });
    tunnel.on('exit', (code) => { if (!stopping) { console.error(c.red(`The tunnel stopped (exit ${code}). Nothing is shared any more; restart neon-bridge.`)); shutdown(1); } });
  }

  let stopping = false;
  function shutdown(code = 0) {
    if (stopping) return;
    stopping = true;
    console.log(c.dim('\nStopping: closing the tunnel and the local server.'));
    if (tunnel && tunnel.exitCode === null) tunnel.kill();
    server.close();
    rl.close();
    setTimeout(() => process.exit(code), 500).unref();
  }
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
}

main();
