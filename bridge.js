#!/usr/bin/env node
'use strict';
// neon-bridge: share the project folders you choose with Gemini (web) as a custom MCP app, through an outbound-only
// tunnel. Run `neon-bridge help`.
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const {
  loadSettings, resolveProjects, readConfigFile, editConfig, folderProblem, slug, STATE_DIR, DEFAULT_CONFIG_FILE, NAME, TUNNELS,
} = require('./lib/config');
const { createServer, VERSION } = require('./lib/server');
const { createRegistry } = require('./lib/workspace');
const { newApprovalCode } = require('./lib/oauth');
const { startTunnel } = require('./lib/tunnel');

const HELP = `neon-bridge ${VERSION}: share your project folders with Gemini (web) as a custom MCP app.

  neon-bridge                          Start sharing (the first run asks which folder to share)
  neon-bridge add <folder> [options]   Share a project folder        --name <name> --read-only --description "<text>"
  neon-bridge add-workspace <folder>   Share every subfolder of a folder, including ones you create later   [--read-only]
  neon-bridge remove <name|folder>     Stop sharing a project or workspace
  neon-bridge list                     Show what is shared
  neon-bridge tunnel <kind> [url]      quick (default, no account) | tailscale | ngrok [https://your-static-domain] | named <url> | none
  neon-bridge revoke                   Sign out every connected app (they must approve again)

Start options: --project <name|folder> (repeatable: share only these), --read-only, --port <n>, --tunnel <kind>,
               --public-url <url>, --config <file>
Changes made with add/remove apply to a running bridge immediately. Settings: ${DEFAULT_CONFIG_FILE}`;

const c = { dim: (s) => `\x1b[2m${s}\x1b[0m`, bold: (s) => `\x1b[1m${s}\x1b[0m`, green: (s) => `\x1b[32m${s}\x1b[0m`, yellow: (s) => `\x1b[33m${s}\x1b[0m`, red: (s) => `\x1b[31m${s}\x1b[0m`, cyan: (s) => `\x1b[36m${s}\x1b[0m` };
const time = () => new Date().toTimeString().slice(0, 8);
const fail = (msg) => { console.error(c.red(`Error: ${msg}`)); process.exit(2); };
const cleanPath = (p) => path.resolve(String(p).trim().replace(/^["']|["']$/g, '')); // drag-and-drop adds quotes
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const specPath = (p) => (typeof p === 'string' ? p : p && p.path) || '';

function takeFlags(argv, spec) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (spec[a] === 'bool') out[a.slice(2)] = true;
    else if (spec[a] === 'value') { if (i + 1 >= argv.length) fail(`${a} needs a value`); out[a.slice(2)] = argv[++i]; }
    else if (a.startsWith('--')) fail(`Unknown option ${a}`);
    else out._.push(a);
  }
  return out;
}

/** Registers one folder as a project in the config file. Returns a message; throws on a bad folder or name. */
function addProject(file, folderArg, opts = {}) {
  const folder = cleanPath(folderArg);
  const problem = folderProblem(folder);
  if (problem) throw new Error(`${folder}: ${problem}`);
  return editConfig(file, (cfg) => {
    cfg.projects = cfg.projects || {};
    const existing = Object.entries(cfg.projects).find(([, p]) => samePath(specPath(p), folder));
    if (existing) return `Already shared as "${existing[0]}".`;
    const base = slug(path.basename(folder));
    let name = opts.name || base;
    if (!NAME.test(name)) throw new Error(`Name "${name}" may only use letters, digits, _ . - (max 40)`);
    if (opts.name && cfg.projects[name]) throw new Error(`A project named "${name}" already exists`);
    for (let i = 2; cfg.projects[name]; i++) name = `${base.slice(0, 36)}-${i}`;
    const spec = { path: folder };
    if (opts.description) spec.description = opts.description;
    if (opts['read-only']) spec.readOnly = true;
    cfg.projects[name] = spec;
    return `Shared "${name}" → ${folder}${spec.readOnly ? ' (read-only)' : ''}`;
  });
}

function commands(cmd, args, file) {
  switch (cmd) {
    case 'help':
      console.log(HELP); return;
    case 'add': {
      const f = takeFlags(args, { '--name': 'value', '--description': 'value', '--read-only': 'bool' });
      if (f._.length !== 1) fail('Usage: neon-bridge add <folder> [--name <name>] [--read-only] [--description "<text>"]');
      try { console.log(addProject(file, f._[0], f)); } catch (e) { fail(e.message); }
      return;
    }
    case 'add-workspace': {
      const f = takeFlags(args, { '--read-only': 'bool' });
      if (f._.length !== 1) fail('Usage: neon-bridge add-workspace <folder> [--read-only]');
      const folder = cleanPath(f._[0]);
      const problem = folderProblem(folder);
      if (problem) fail(`${folder}: ${problem}`);
      console.log(editConfig(file, (cfg) => {
        cfg.workspaces = cfg.workspaces || [];
        if (cfg.workspaces.some((w) => samePath(specPath(w), folder))) return 'Already shared as a workspace.';
        cfg.workspaces.push(f['read-only'] ? { path: folder, readOnly: true } : folder);
        return `Every subfolder of ${folder} is now shared as a project${f['read-only'] ? ' (read-only)' : ''}, including folders you create later.`;
      }));
      return;
    }
    case 'remove': {
      if (args.length !== 1) fail('Usage: neon-bridge remove <name|folder>');
      const arg = args[0];
      console.log(editConfig(file, (cfg) => {
        for (const [name, p] of Object.entries(cfg.projects || {})) {
          if (name.toLowerCase() === arg.toLowerCase() || samePath(specPath(p), cleanPath(arg))) { delete cfg.projects[name]; return `Stopped sharing "${name}".`; }
        }
        const i = (cfg.workspaces || []).findIndex((w) => samePath(specPath(w), cleanPath(arg)));
        if (i >= 0) { cfg.workspaces.splice(i, 1); return `Stopped sharing the workspace ${cleanPath(arg)}.`; }
        const fromWorkspace = resolveProjects(cfg, loadSettings(['--config', file])).projects.find((p) => p.name.toLowerCase() === arg.toLowerCase());
        if (fromWorkspace) return `"${fromWorkspace.name}" comes from a workspace folder. Remove the workspace, or move the folder out of it.`;
        return `Nothing named "${arg}" is shared.`;
      }));
      return;
    }
    case 'list': {
      const settings = loadSettings(['--config', file]);
      const cfg = readConfigFile(file);
      const { projects, errors } = resolveProjects(cfg, settings);
      if (!projects.length) console.log('Nothing is shared yet. Run: neon-bridge add <folder>');
      for (const p of projects) console.log(`${c.bold(p.name.padEnd(20))} ${p.path}${p.readOnly ? c.yellow('  read-only') : ''}${p.source === 'workspace' ? c.dim('  (workspace)') : ''}`);
      for (const w of cfg.workspaces || []) console.log(c.dim(`workspace: ${specPath(w)}`));
      for (const e of errors) console.log(c.yellow(`! ${e}`));
      console.log(c.dim(`tunnel: ${settings.tunnel}${settings.publicUrl ? ` (${settings.publicUrl})` : ''}`));
      return;
    }
    case 'tunnel': {
      const [kind, url] = args;
      if (!TUNNELS.includes(kind)) fail(`Usage: neon-bridge tunnel <${TUNNELS.join('|')}> [https://url]`);
      if (kind === 'named' && !url) fail('A named Cloudflare tunnel needs its public URL: neon-bridge tunnel named https://mcp.example.com');
      if (url && !/^https:\/\/[a-z0-9.-]+\/?$/i.test(url)) fail('The URL must look like https://name.example.com');
      console.log(editConfig(file, (cfg) => {
        cfg.tunnel = kind;
        if (url) cfg.publicUrl = url.replace(/\/+$/, ''); else delete cfg.publicUrl;
        return `Tunnel set to ${kind}${url ? ` (${url})` : ''}. Restart neon-bridge to use it.`;
      }));
      return;
    }
    case 'revoke': {
      fs.rmSync(path.join(STATE_DIR, 'oauth.json'), { force: true });
      console.log('Every connected app is signed out. Restart neon-bridge if it is running; apps must approve again with a new code.');
      return;
    }
    default:
      fail(`Unknown command "${cmd}" (see neon-bridge help)`);
  }
}

function ask(rl, question) {
  return new Promise((resolve) => { process.stdout.write(question); rl.once('line', (l) => resolve(l)); });
}

async function start(argv) {
  let settings;
  try { settings = loadSettings(argv); } catch (e) { fail(e.message); }
  if (settings.help) { console.log(HELP); return; }

  fs.mkdirSync(STATE_DIR, { recursive: true });
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });

  // First run: nothing shared yet, so ask for a folder instead of failing.
  if (!settings.only && !resolveProjects(readConfigFile(settings.configFile), settings).projects.length) {
    if (!process.stdin.isTTY) fail('Nothing is shared yet. Run: neon-bridge add <folder>');
    console.log(`${c.bold('Welcome to neon-bridge.')} Nothing is shared yet.`);
    for (;;) {
      const answer = (await ask(rl, 'Folder to share with Gemini (paste or drag it here): ')).trim();
      if (!answer) continue;
      try { console.log(c.green(addProject(settings.configFile, answer))); break; } catch (e) { console.log(c.red(e.message)); }
    }
    console.log(c.dim('Add more any time with: neon-bridge add <folder>   (no restart needed)\n'));
  }

  const auditFile = path.join(STATE_DIR, 'audit.log');
  const audit = (entry) => fs.appendFile(auditFile, JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n', () => {});
  const log = (kind, what, detail) => {
    audit({ kind, what, detail });
    const color = kind === 'auth' ? c.cyan : kind === 'task' ? c.yellow : c.green;
    console.log(`${c.dim(time())} ${color(kind.padEnd(7))} ${what}${detail ? c.dim('  ' + detail) : ''}`);
  };

  // Terminal approvals: one question at a time, auto-decline after 2 minutes.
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

  let started = false;
  const showProjects = (projects, errors) => {
    console.log(`${started ? `${c.dim(time())} ${c.green('config ')} ` : '  '}${c.bold(`${projects.length} project${projects.length === 1 ? '' : 's'} shared`)}${!started && settings.approveTasks ? c.dim('  (every build/test run needs your approval here)') : ''}`);
    for (const p of projects) console.log(`    ${c.bold(p.name.padEnd(20))} ${p.path}${p.readOnly ? c.yellow('  read-only') : ''}${p.source === 'workspace' ? c.dim('  (workspace)') : ''}`);
    for (const e of errors) console.log(c.yellow(`    ! skipped ${e}`));
  };
  const registry = createRegistry(settings, { onChange: (p, e) => { if (started) showProjects(p, e); }, onError: (m) => console.log(c.yellow(m)) });

  let approvalCode = newApprovalCode();
  let publicUrl = settings.tunnel === 'none' ? `http://127.0.0.1:${settings.port}` : settings.publicUrl;
  const { server } = createServer({
    config: settings, registry, log, approve,
    stateFile: path.join(STATE_DIR, 'oauth.json'),
    approvalCode: () => approvalCode,
    getBase: () => publicUrl || `http://127.0.0.1:${settings.port}`,
    allowLoopbackRedirects: settings.tunnel === 'none',
    onApproved: () => { approvalCode = newApprovalCode(); console.log(c.dim(`  That approval code is used up. Next code (for another device): ${approvalCode}`)); },
  });

  server.on('error', (e) => fail(e.code === 'EADDRINUSE' ? `Port ${settings.port} is busy. Is neon-bridge already running? (or use --port)` : `Cannot listen on 127.0.0.1:${settings.port}: ${e.message}`));
  await new Promise((r) => server.listen(settings.port, '127.0.0.1', r));
  console.log(`${c.bold('neon-bridge')} ${VERSION}`);
  showProjects(registry.current().projects, registry.current().errors);
  started = true;
  if (!settings.only) registry.watch();
  console.log(`  settings  ${settings.configFile}`);
  console.log(`  audit log ${auditFile}`);
  console.log(`  listening http://127.0.0.1:${settings.port} (this PC only)\n`);

  function ready(url) {
    publicUrl = url;
    console.log(c.bold(c.green('Ready.')) + ' In Gemini (web): Settings → Connected Apps → Add a custom app, and paste:\n');
    console.log('    ' + c.bold(`${publicUrl}/mcp`) + '\n');
    console.log(`When the sign-in page opens, enter the approval code: ${c.bold(c.cyan(approvalCode))}`);
    if (settings.tunnel === 'quick') console.log(c.dim('This address changes every run. For a permanent one (add the app once): neon-bridge tunnel tailscale'));
    else if (settings.tunnel !== 'none') console.log(c.dim('This address stays the same between runs; an app that already approved reconnects without a new code.'));
    console.log(c.dim('Add projects any time with: neon-bridge add <folder>. Press Ctrl+C to stop sharing.\n'));
  }

  let tunnel = null;
  let stopping = false;
  function shutdown(code = 0) {
    if (stopping) return;
    stopping = true;
    console.log(c.dim('\nStopping: closing the tunnel and the local server.'));
    if (tunnel) tunnel.stop();
    registry.stop();
    server.close();
    rl.close();
    setTimeout(() => process.exit(code), 500).unref();
  }
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));

  if (settings.tunnel === 'none') { ready(publicUrl); return; }
  console.log(c.dim(`Starting the ${settings.tunnel} tunnel…`));
  try {
    tunnel = await startTunnel(settings, {
      onReady: ready,
      onInfo: (t) => console.log(c.yellow(t)),
      onExit: (m) => { console.error(c.red(`${m} Nothing is shared any more; restart neon-bridge.`)); shutdown(1); },
      audit,
    });
  } catch (e) {
    console.error(c.red(e.message));
    shutdown(1);
  }
}

const argv = process.argv.slice(2);
if (argv[0] === '--help' || argv[0] === '-h') console.log(HELP);
else if (argv.length && !argv[0].startsWith('-')) {
  // Subcommands accept --config <file> anywhere.
  const rest = argv.slice(1);
  const i = rest.indexOf('--config');
  const file = i >= 0 && rest[i + 1] ? path.resolve(rest[i + 1]) : DEFAULT_CONFIG_FILE;
  if (i >= 0) rest.splice(i, 2);
  commands(argv[0], rest, file);
} else start(argv).catch((e) => { console.error(e); process.exit(1); });
