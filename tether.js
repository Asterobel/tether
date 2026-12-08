#!/usr/bin/env node
'use strict';
// Must run before anything loads lib/config.js (which fixes the settings folder at load time).
const movedSettings = require('./lib/migrate').migrateStateDir();
// tether: share the project folders you choose with Gemini (web) as a custom MCP app, through an outbound-only
// tunnel. Run `tether help`.
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const {
  loadSettings, resolveProjects, setActive, readConfigFile, editConfig, changeCommandRule, folderProblem, slug, STATE_DIR, DEFAULT_CONFIG_FILE, NAME, TUNNELS,
} = require('./lib/config');
const { createServer, VERSION } = require('./lib/server');
const { createRegistry } = require('./lib/workspace');
const { newApprovalCode } = require('./lib/oauth');
const { startTunnel } = require('./lib/tunnel');
const { runSetup } = require('./lib/setup');
const { createTerminalIO } = require('./lib/prompt');
const { checkForUpdate, installRelease } = require('./lib/update');
const cmdRules = require('./lib/commands');
const { ACTIONS, MODES, VALUES, resolvePolicy, describe, commandPolicyLabel } = require('./lib/policy');
const { defaultSandbox } = require('./lib/sandbox');
const { createActivity, attachTerminal } = require('./lib/activity');
const banner = require('./lib/banner');
const skillsLib = require('./lib/skills');

const HELP = `tether ${VERSION}: share your project folders with Gemini (web) as a custom MCP app.

  tether                          Start sharing (the first run opens setup)
  tether setup                    Guided setup: what to share, and how Gemini reaches your PC (compares the options)
  tether add <folder> [options]   Share a project folder        --name <name> --read-only --description "<text>"
  tether add-workspace <folder>   Share every subfolder of a folder, including ones you create later   [--read-only]
  tether remove <name|folder>     Stop sharing a project or workspace
  tether list                     Show what is shared (the active project is marked)
  tether use <name>               Make a project the active one: the only project Gemini can change; the rest are read-only
  tether skills [list|enable <name>|disable <name>]
                                       Choose which skills (SKILL.md folders) Gemini may load; none are enabled by default
  tether tunnel <kind> [url]      quick | tailscale | ngrok [https://static-domain] | named <url> | none   (own domain: use setup)
  tether mode <ask|auto>          ask: confirm builds, commits, pushes and merges here (default) · auto: never ask
  tether approvals [<action> <ask|auto|deny>] [--project <name>]
                                       Fine-tune one action: edit, branch, commit, push, merge, task, command
  tether commands                 Show the commands Gemini may run (run_command): built-in lists and your saved rules
  tether commands allow|deny|remove "<rule>" [--project <name>] [--force]
                                       Rules: "git log" is exact, "mvn test *" is any command starting with mvn test
  tether sandbox check            Prove the Windows sandbox works (builds its launcher, tests an allowed and a refused write)
  tether sandbox remove [--project <name>]
                                       Undo the sandbox's access changes on project folders and delete its temp folders
  tether name <text>              The app name shown in Gemini (default: your domain's name, else this PC's name)
  tether revoke                   Sign out every connected app (they must approve again)

Start options: --project <name|folder> (repeatable: share only these), --read-only, --port <n>, --tunnel <kind>,
               --public-url <url>, --config <file>
Changes made with add/remove apply to a running tether immediately. Settings: ${DEFAULT_CONFIG_FILE}`;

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
    case 'setup': {
      if (process.stdin.isTTY) {
        const tio = createTerminalIO();
        return runSetup({ configFile: file, io: tio }).catch((e) => fail(e.message)).finally(() => tio.close());
      }
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
      const io = { ask: (q) => ask(rl, q), say: (t) => console.log(t) };
      return runSetup({ configFile: file, io }).catch((e) => fail(e.message)).finally(() => rl.close());
    }
    case 'add': {
      const f = takeFlags(args, { '--name': 'value', '--description': 'value', '--read-only': 'bool' });
      if (f._.length !== 1) fail('Usage: tether add <folder> [--name <name>] [--read-only] [--description "<text>"]');
      try { console.log(addProject(file, f._[0], f)); } catch (e) { fail(e.message); }
      return;
    }
    case 'add-workspace': {
      const f = takeFlags(args, { '--read-only': 'bool' });
      if (f._.length !== 1) fail('Usage: tether add-workspace <folder> [--read-only]');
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
      if (args.length !== 1) fail('Usage: tether remove <name|folder>');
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
      const { projects, errors, active, activeSource } = resolveProjects(cfg, settings);
      if (!projects.length) console.log('Nothing is shared yet. Run: tether add <folder>');
      else if (!active) console.log(c.yellow('No active project: start tether in a project folder or run `tether use <name>`. Until then every project is read-only for Gemini.'));
      for (const p of projects) console.log(`${c.bold(p.name.padEnd(20))} ${p.path}${p.name === active ? c.green(`  active${activeSource === 'cwd' ? ' (this folder)' : activeSource === 'remembered' ? ' (remembered)' : ''}`) : ''}${p.readOnly ? c.yellow('  read-only') : ''}${p.source === 'workspace' ? c.dim('  (workspace)') : ''}`);
      for (const w of cfg.workspaces || []) console.log(c.dim(`workspace: ${specPath(w)}`));
      for (const e of errors) console.log(c.yellow(`! ${e}`));
      console.log(c.dim(`tunnel: ${settings.tunnel}${settings.publicUrl ? ` (${settings.publicUrl})` : ''}`));
      console.log(c.dim(`approvals: mode ${cfg.mode || 'ask'} → ${describe(resolvePolicy({ mode: cfg.mode, approvals: cfg.approvals, approveTasks: cfg.approveTasks }))}`));
      return;
    }
    case 'use': {
      if (args.length !== 1) fail('Usage: tether use <name>   (see tether list)');
      try { console.log(`Active project: ${setActive(file, args[0])}. Every other project is read-only for Gemini. A running tether uses it right away.`); } catch (e) { fail(e.message); }
      return;
    }
    case 'skills': {
      const [sub, name] = args;
      const cfg = readConfigFile(file);
      const sources = Array.isArray(cfg.skillSources) ? cfg.skillSources : skillsLib.defaultSources();
      if (!sub || sub === 'list') {
        const found = skillsLib.discover(sources);
        const on = new Set((Array.isArray(cfg.skills) ? cfg.skills : []).map((n) => n.toLowerCase()));
        if (!found.length) console.log('No skills found. A skill is a folder with a SKILL.md, inside one of:\n  ' + sources.join('\n  '));
        for (const sk of found) console.log(`${on.has(sk.name.toLowerCase()) ? c.green('enabled ') : c.dim('        ')} ${c.bold(sk.name.padEnd(28))} ${c.dim(sk.description.slice(0, 80))}`);
        for (const n of on) if (!found.some((sk) => sk.name.toLowerCase() === n)) console.log(c.yellow(`enabled  ${n}  (folder not found)`));
        if (found.length) console.log(c.dim('Gemini can load only the enabled ones. Change with: tether skills enable|disable <name>'));
        return;
      }
      if ((sub !== 'enable' && sub !== 'disable') || !name || args.length !== 2) fail('Usage: tether skills [list] | tether skills enable <name> | tether skills disable <name>');
      try {
        const r = skillsLib.setEnabled(file, name, sub === 'enable', sources);
        console.log(r.changed ? `Skill "${r.name}" ${sub}d. A running tether uses it right away.` : `Skill "${r.name}" was already ${sub}d.`);
      } catch (e) { fail(e.message); }
      return;
    }
    case 'tunnel': {
      const [kind, url] = args;
      if (kind === 'cloudflare') fail('A Cloudflare tunnel on your own domain is created by: tether setup');
      if (!TUNNELS.includes(kind)) fail(`Usage: tether tunnel <${TUNNELS.join('|')}> [https://url]`);
      if (kind === 'named' && !url) fail('A named Cloudflare tunnel needs its public URL: tether tunnel named https://mcp.example.com');
      if (url && !/^https:\/\/[a-z0-9.-]+\/?$/i.test(url)) fail('The URL must look like https://name.example.com');
      console.log(editConfig(file, (cfg) => {
        cfg.tunnel = kind;
        if (url) cfg.publicUrl = url.replace(/\/+$/, ''); else delete cfg.publicUrl;
        return `Tunnel set to ${kind}${url ? ` (${url})` : ''}. Restart tether to use it.`;
      }));
      return;
    }
    case 'mode': {
      const [m] = args;
      if (!(m in MODES)) fail('Usage: tether mode <ask|auto>\n  ask   confirm builds, commits, pushes and merges in this terminal (file edits and branches go through)\n  auto  never ask; everything runs');
      console.log(editConfig(file, (cfg) => { cfg.mode = m; return `Approval mode: ${m}. This only changes the setting: a running tether uses it right away; otherwise start it with: tether`; }));
      return;
    }
    case 'approvals': {
      const f = takeFlags(args, { '--project': 'value' });
      const cfg = readConfigFile(file);
      if (!f._.length) {
        const sandboxOn = defaultSandbox().active({ sandbox: cfg.sandbox || 'auto' });
        const show = (label, policy) => console.log(`${label}\n${Object.entries(ACTIONS).map(([k, d]) => (k === 'command'
          ? `  ${k.padEnd(7)} ${commandPolicyLabel(policy[k], sandboxOn)}`
          : `  ${k.padEnd(7)} ${policy[k].padEnd(5)} ${c.dim(d)}`)).join('\n')}`);
        const top = { mode: cfg.mode, approvals: cfg.approvals, approveTasks: cfg.approveTasks };
        show(`Mode: ${cfg.mode || 'ask'}`, resolvePolicy(top));
        for (const [name, p] of Object.entries(cfg.projects || {})) if (p && p.approvals) show(`\nProject ${name}:`, resolvePolicy(top, p.approvals));
        return;
      }
      const [action, value] = f._;
      if (!(action in ACTIONS) || !VALUES.includes(value)) fail(`Usage: tether approvals <${Object.keys(ACTIONS).join('|')}> <ask|auto|deny> [--project <name>]`);
      console.log(editConfig(file, (c2) => {
        if (f.project) {
          const p = c2.projects && c2.projects[f.project];
          if (!p) fail(`No project named "${f.project}" in the config (workspace projects follow the global setting)`);
          if (typeof p === 'string') c2.projects[f.project] = { path: p };
          const spec = c2.projects[f.project];
          spec.approvals = { ...(spec.approvals || {}), [action]: value };
          return `${f.project}: ${action} → ${value}`;
        }
        c2.approvals = { ...(c2.approvals || {}), [action]: value };
        return `${action} → ${value} (all projects). A running tether uses it right away.`;
      }));
      return;
    }
    case 'commands': {
      const [sub, ...rest] = args;
      const cfg = readConfigFile(file);
      if (!sub) {
        const rules = (label, cm) => {
          const a = cm && Array.isArray(cm.allow) ? cm.allow : [];
          const d = cm && Array.isArray(cm.deny) ? cm.deny : [];
          console.log(`${label}${a.length || d.length ? '' : c.dim('  (none)')}`);
          for (const x of a) console.log(`  ${c.green('allow')} ${x}`);
          for (const x of d) console.log(`  ${c.red('deny ')} ${x}`);
        };
        console.log(c.bold('Read-only commands (run without asking):'));
        for (const x of cmdRules.READ_ONLY) console.log(`  ${x}`);
        console.log(`\n${c.bold('Always refused (cannot be overridden):')}`);
        for (const x of cmdRules.DENY_SUMMARY) console.log(`  ${x}`);
        console.log(`\n${c.bold('Anything else asks you in this terminal, even in auto mode.')} Saved rules:`);
        rules('All projects', cfg.commands);
        for (const [name, p] of Object.entries(cfg.projects || {})) if (p && typeof p === 'object' && p.commands) rules(`Project ${name}`, p.commands);
        for (const e of cmdRules.commandProblems(cfg.commands)) console.log(c.yellow(`! ${e}`));
        return;
      }
      if (!['allow', 'deny', 'remove'].includes(sub)) fail('Usage: tether commands [allow|deny|remove "<rule>"] [--project <name>] [--force]');
      const f = takeFlags(rest, { '--project': 'value', '--force': 'bool' });
      if (f._.length !== 1) fail(`Usage: tether commands ${sub} "<rule>" [--project <name>]${sub === 'remove' ? '' : ' [--force]'}`);
      const rule = f._[0].trim();
      const problem = cmdRules.ruleProblem(rule);
      if (problem) fail(`Bad rule: ${problem}`);
      if (sub === 'allow') {
        if (cmdRules.dangerousPrefix(rule) && !f.force) {
          fail(`"${rule}" would let Gemini run any code through that program (an interpreter, shell or launcher). Allow an exact command instead, e.g. "node build.js", or repeat with --force if you really mean it.`);
        }
        const base = cmdRules.parseRule(rule);
        if (base && cmdRules.builtinDeny(base.fixed)) console.log(c.yellow('Note: that command is always refused by tether; the rule will have no effect.'));
      }
      try {
        const out = changeCommandRule(file, { project: f.project || null, list: sub === 'deny' ? 'deny' : 'allow', rule, remove: false, ...(sub === 'remove' ? { remove: true } : {}) });
        if (sub === 'remove') {
          // Remove from the deny list too, so one command clears the rule wherever it is.
          const again = changeCommandRule(file, { project: f.project || null, list: 'deny', rule, remove: true });
          console.log(out.changed || again.changed ? `Removed "${rule}"${f.project ? ` from ${out.where}` : ''}.` : `No saved rule "${rule}"${f.project ? ` for ${out.where}` : ''}.`);
        } else console.log(out.changed ? `Saved ${sub} rule "${rule}"${out.where ? ` for ${out.where}` : ' for all projects'}. A running tether uses it right away.` : `Already saved: "${rule}".`);
      } catch (e) { fail(e.message); }
      return;
    }
    case 'sandbox': {
      const [sub, ...rest] = args;
      const sb = defaultSandbox();
      if (sub === 'check') {
        if (!sb.supported()) { console.log('The sandbox is Windows-only for now; on this system commands run without it.'); return; }
        console.log('Checking the sandbox (the first run builds its launcher; this can take a few seconds)…');
        return sb.check({ log: (t) => console.log(`  ${t}`) }).then((r) => {
          console.log(r.ok ? c.green('The sandbox works.') : c.red('The sandbox does not work on this computer. run_command will refuse to run until you fix it or set "sandbox": "off" in the config.'));
          if (!r.ok) process.exitCode = 1;
        });
      }
      if (sub === 'remove') {
        const f = takeFlags(rest, { '--project': 'value' });
        let roots = null;
        if (f.project) {
          const p = resolveProjects(readConfigFile(file), loadSettings(['--config', file])).projects.find((x) => x.name.toLowerCase() === f.project.toLowerCase());
          if (!p) fail(`No project named "${f.project}"`);
          roots = [p.path];
        }
        return sb.remove(roots).then((done) => console.log(done.length ? `Removed the sandbox's access from ${done.length} project${done.length === 1 ? '' : 's'}:\n  ${done.join('\n  ')}` : 'Nothing to remove.'))
          .catch((e) => fail(e.message));
      }
      fail('Usage: tether sandbox check | tether sandbox remove [--project <name>]');
      return;
    }
    case 'name': {
      const text = args.join(' ').trim();
      if (!text || text.length > 60) fail('Usage: tether name <text>   (up to 60 characters; restart tether, then re-add the app in Gemini to see the new name)');
      console.log(editConfig(file, (cfg) => { cfg.appName = text; return `App name set to "${text}". Restart tether to use it.`; }));
      return;
    }
    case 'revoke': {
      fs.rmSync(path.join(STATE_DIR, 'oauth.json'), { force: true });
      console.log('Every connected app is signed out. Restart tether if it is running; apps must approve again with a new code.');
      return;
    }
    default:
      fail(`Unknown command "${cmd}" (see tether help)`);
  }
}

// Answers are buffered, so lines typed or pasted before a question is shown are not lost.
const pending = new WeakMap(); // rl -> { lines, waiters }
function ask(rl, question) {
  let q = pending.get(rl);
  if (!q) {
    q = { lines: [], waiters: [], active: true, closed: false };
    pending.set(rl, q);
    rl.on('line', (l) => { if (!q.active) return; if (q.waiters.length) q.waiters.shift().resolve(l); else if (q.lines.length < 100) q.lines.push(l); });
    rl.on('close', () => { q.closed = true; while (q.waiters.length) q.waiters.shift().reject(new Error('Input ended before setup finished.')); });
  }
  process.stdout.write(question);
  if (q.lines.length) {
    const l = q.lines.shift();
    if (!process.stdin.isTTY) process.stdout.write(`${l}\n`); // show piped answers; typed ones are already on screen
    return Promise.resolve(l);
  }
  if (q.closed) return Promise.reject(new Error('Input ended before setup finished.'));
  return new Promise((resolve, reject) => q.waiters.push({ resolve, reject }));
}

async function start(argv) {
  let settings;
  try { settings = loadSettings(argv); } catch (e) { fail(e.message); }
  if (settings.help) { console.log(HELP); return; }

  // Offer a newer release before starting. Interactive terminals only; quiet when offline or unreachable.
  if (process.stdin.isTTY && settings.updateCheck !== false) {
    const update = await checkForUpdate({ version: VERSION, root: __dirname });
    if (update) {
      const io = createTerminalIO();
      const answer = (await io.ask(`tether ${update.latest} is available (you have ${update.current}). Update now? [Y/n] `)).trim().toLowerCase();
      io.close();
      if (answer !== 'n' && answer !== 'no') {
        if (installRelease(update.latest)) {
          console.log(c.green(`Updated to ${update.latest}. Starting it…\n`));
          const r = require('child_process').spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit' });
          process.exit(r.status === null ? 1 : r.status);
        }
        console.log(c.yellow('The update did not finish; starting the current version.'));
      }
    }
  }

  fs.mkdirSync(STATE_DIR, { recursive: true });

  // First run: nothing shared yet, so run the guided setup instead of failing.
  if (!settings.only && !resolveProjects(readConfigFile(settings.configFile), settings).projects.length) {
    if (!process.stdin.isTTY) fail('Nothing is shared yet. Run: tether setup');
    console.log(`${c.bold('Welcome to tether.')} Nothing is shared yet, so let's set it up.`);
    const io = createTerminalIO();
    try { await runSetup({ configFile: settings.configFile, io }); } catch (e) { fail(e.message); } finally { io.close(); }
    try { settings = loadSettings(argv); } catch (e) { fail(e.message); }
    if (!resolveProjects(readConfigFile(settings.configFile), settings).projects.length) fail('Nothing is shared yet. Run: tether setup');
    console.log('');
  }
  // Created after setup: the wizard reads keys in raw mode and must have the terminal to itself.
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });

  const auditFile = path.join(STATE_DIR, 'audit.log');
  const audit = (entry) => fs.appendFile(auditFile, JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n', () => {});
  // One event stream for the screen (and, later, a supervisor feed). audit.log still gets every raw event first.
  let accessOf = () => undefined; // set once the server (and its tool registry) exists
  const activity = createActivity({ classify: (name) => accessOf(name) });
  const logEvent = (kind, what, detail) => activity.publish({ kind: 'log', logKind: kind, name: what, detail: detail || '' });
  const log = (kind, what, detail) => { audit({ kind, what, detail }); logEvent(kind, what, detail); };
  const lineFor = (e) => {
    if (e.type === 'summary') return c.dim(`  · ${new Date(e.lastAt).toLocaleTimeString()} ${e.text}${e.open ? ' …' : ''}`);
    if (e.kind === 'log') {
      if (e.logKind === 'blocked') return c.yellow(`${c.dim(time())} ⊘ blocked ${e.name}${e.detail ? ` (${e.detail})` : ''}`);
      const color = e.logKind === 'auth' ? c.cyan : e.logKind === 'task' ? c.yellow : c.green;
      return `${c.dim(time())} ${color(e.logKind.padEnd(7))} ${e.name}${e.detail ? c.dim('  ' + e.detail) : ''}`;
    }
    const took = e.ms < 1000 ? `${e.ms} ms` : `${(e.ms / 1000).toFixed(1)} s`;
    return c.dim(`  · ${new Date(e.at).toLocaleTimeString()} ${e.name}${e.project ? ` [${e.project}]` : ''}${e.target ? ` ${e.target}` : ''} `) + (e.error ? c.yellow(`failed: ${e.error}`) : c.dim(took));
  };
  attachTerminal(activity, { write: (t) => process.stdout.write(t), isTTY: !!process.stdout.isTTY, format: lineFor, filter: (e) => settings.activity !== false || e.kind === 'log' || e.kind === 'error' });
  // Any other console output closes the open summary line first, so nothing is printed on top of it.
  const rawLog = console.log.bind(console);
  console.log = (...a) => { activity.flush(); rawLog(...a); };

  // Terminal approvals: one question at a time, auto-decline after 2 minutes.
  const queue = [];
  let asking = null;
  const askNext = () => {
    if (asking || !queue.length) return;
    asking = queue.shift();
    if (asking.cmd) {
      const o = asking.cmd;
      const clean = (t) => String(t).replace(/[\u0000-\u001f\u007f]/g, '?');
      console.log(`\n${c.bold(c.yellow('APPROVAL NEEDED'))} run a command${o.project ? ` in project ${c.bold(clean(o.project))}` : ''}\n  command  ${c.bold(clean(o.command))}\n  cwd      ${clean(o.cwd)}${o.note ? `\n  ${c.yellow('note')}     ${clean(o.note)}` : ''}`);
      console.log(`${c.bold('[y]')} run once  ${c.bold('[a]')} always allow "${clean(o.exact)}"${o.allowPrefix ? `  ${c.bold('[p]')} always allow "${clean(o.allowPrefix)}"` : ''}  ${c.bold('[n]')} deny   (Enter, anything else, or 2 minutes of silence denies)`);
    } else console.log(`\n${c.bold(c.yellow('APPROVAL NEEDED'))} ${asking.text}\n${c.bold('Type y and press Enter to allow')} (anything else, or 2 minutes of silence, declines):`);
    asking.timer = setTimeout(() => { console.log(c.dim('  … no answer, declined.')); done(asking.cmd ? 'deny' : false); }, 120_000);
  };
  const done = (result) => {
    const a = asking; asking = null; clearTimeout(a.timer);
    audit({ kind: 'approval', what: a.cmd ? `${a.text} [cwd ${a.cmd.cwd}]` : a.text, detail: a.cmd ? result : result ? 'allowed' : 'declined' });
    a.resolve(result); askNext();
  };
  let steps = () => {}; // prints the add steps; set once the link is known
  rl.on('line', (line) => {
    if (!asking) { if (line.trim().toLowerCase() === 'h') steps(); return; }
    const ans = line.trim().toLowerCase();
    if (asking.cmd) done(ans === 'y' ? 'once' : ans === 'a' ? 'exact' : ans === 'p' && asking.cmd.allowPrefix ? 'prefix' : 'deny');
    else done(ans === 'y');
  });
  const approve = (text) => new Promise((resolve) => { queue.push({ text, resolve }); askNext(); });
  const approveCommand = async (text, options = {}) => {
    const choice = await new Promise((resolve) => { queue.push({ text, resolve, cmd: options }); askNext(); });
    if (choice !== 'exact' && choice !== 'prefix') return choice;
    const rule = choice === 'prefix' && options.allowPrefix ? options.allowPrefix : options.exact;
    if (!rule) return 'once';
    // The project's own list when it is registered by name; workspace and flag projects have none, so the global list.
    try {
      let out;
      try { out = changeCommandRule(settings.configFile, { project: options.project, list: 'allow', rule }); }
      catch { out = changeCommandRule(settings.configFile, { project: null, list: 'allow', rule }); }
      console.log(c.green(`  ✔ saved rule "${rule}" for ${out.where || (options.project ? `${options.project} (all projects)` : 'all projects')}`));
    } catch (e) { console.log(c.yellow(`  Could not save the rule (${e.message}); it ran once.`)); }
    return choice;
  };

  let started = false;
  // Only the active project is listed: it is the one Gemini can change. The rest stay readable (list_projects).
  const showProjects = (projects, errors) => {
    const active = projects.find((p) => !p.inactive);
    const from = { cwd: ' (this folder)', remembered: ' (remembered)' }[registry.current().activeSource] || '';
    const others = projects.length - (active ? 1 : 0);
    const prefix = started ? `${c.dim(time())} ${c.green('config ')} ` : '  ';
    if (!projects.length) console.log(`${prefix}${c.bold('no projects shared')}`);
    else if (active) {
      console.log(`${prefix}${c.bold('Active:')} ${c.bold(active.name)}${c.dim(from)}  ${active.path}${active.readOnly ? c.yellow('  read-only') : ''}${!started && settings.approveTasks ? c.dim('  (every build/test run needs your approval here)') : ''}`);
      if (others) console.log(c.dim(`    +${others} more available read-only (tether list)`));
    } else console.log(`${prefix}${c.yellow(`No active project: start tether in a project folder or run \`tether use <name>\` (all ${projects.length} are read-only for Gemini until then)`)}`);
    for (const e of errors) console.log(c.yellow(`    ! skipped ${e}`));
  };
  const registry = createRegistry(settings, { onChange: (p, e) => { if (started) showProjects(p, e); }, onError: (m) => console.log(c.yellow(m)) });

  let approvalCode = newApprovalCode();
  let publicUrl = settings.tunnel === 'none' ? `http://127.0.0.1:${settings.port}` : settings.publicUrl;
  const { server, oauth, tools: toolRegistry } = createServer({
    config: settings, registry, log, approve, approveCommand,
    stateFile: path.join(STATE_DIR, 'oauth.json'),
    requestLog: path.join(STATE_DIR, 'requests.log'),
    approvalCode: () => approvalCode,
    getBase: () => publicUrl || `http://127.0.0.1:${settings.port}`,
    allowLoopbackRedirects: settings.tunnel === 'none',
    onApproved: (name) => { approvalCode = newApprovalCode(); console.log(c.green(`  ✔ ${name || 'App'} approved.`) + c.dim(` That code is used up. Next code (for another app or device): ${approvalCode}`)); },
    onSignedOut: (name) => console.log(c.yellow(`  ○ ${name} signed out (app removed or disconnected in Gemini)`)),
    // One line per action, so a stall can be read off this window: silence while Gemini says "Connecting" means
    // Gemini sent nothing. Turn off with "activity": false in the config.
    onCall: ({ name, project, target, ms, error }) => activity.publish({ name, project, target, ms, error }),
    onActive: (name) => console.log(c.green(`  ● ${name} connected`) + c.dim(` (${new Date().toLocaleTimeString()})`)),
  });

  accessOf = toolRegistry.accessOf;
  server.on('error', (e) => fail(e.code === 'EADDRINUSE' ? `Port ${settings.port} is busy. Is tether already running? (or use --port)` : `Cannot listen on 127.0.0.1:${settings.port}: ${e.message}`));
  await new Promise((r) => server.listen(settings.port, '127.0.0.1', r));
  console.log(`${c.bold('tether')} ${VERSION}`);
  if (movedSettings) console.log(c.dim(`  (neon-bridge is now tether: settings moved to ${movedSettings})`));
  showProjects(registry.current().projects, registry.current().errors);
  started = true;
  if (!settings.only) registry.watch();
  {
    const live = readConfigFile(settings.configFile);
    const mode = live.mode || 'ask';
    console.log(`  approvals mode ${mode === 'auto' ? c.yellow('auto (nothing is asked)') : 'ask'}  ${c.dim(describe(resolvePolicy({ mode, approvals: live.approvals, approveTasks: live.approveTasks })))}`);
  }
  {
    const live = readConfigFile(settings.configFile);
    const policy = resolvePolicy({ mode: live.mode, approvals: live.approvals, approveTasks: live.approveTasks });
    const sb = defaultSandbox();
    const on = sb.active(settings);
    console.log(`  command   ${commandPolicyLabel(policy.command, on)}`);
    console.log(`  sandbox   ${!sb.supported() ? 'Windows-only for now (commands run without one on this system)' : on ? 'on (commands can write only inside the project and a private temp folder)' : 'off ("sandbox": "off")'}`);
  }
  console.log(`  settings  ${settings.configFile}`);
  console.log(`  audit log ${auditFile}`);
  console.log(`  listening http://127.0.0.1:${settings.port} (this PC only)\n`);

  // The full add steps (URL and approval code). `h` prints them any time.
  const showSteps = () => {
    for (const line of banner.addSteps({ publicUrl: publicUrl || `http://127.0.0.1:${settings.port}`, code: approvalCode, tunnel: settings.tunnel, known: oauth.connections(), c })) console.log(line);
  };
  steps = showSteps;
  function ready(url) {
    publicUrl = url;
    oauth.useIssuer(publicUrl);
    const known = oauth.connections();
    if (banner.needsFullSteps(known)) {
      console.log(c.bold(c.green('Ready.')) + ' Not connected yet.\n');
      showSteps();
    } else {
      // A stored sign-in only proves an app was approved; Gemini never says when an app is removed. "● connected"
      // (printed on actual use) is the real signal, so the banner says "waiting", not "connected".
      console.log(c.bold(c.green('Ready.')) + banner.readyLine(known).slice('Ready.'.length));
    }
    console.log(c.dim('Add projects any time with: tether add <folder>. Press Ctrl+C to stop sharing.\n'));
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
      onExit: (m) => { console.error(c.red(`${m} Nothing is shared any more; restart tether.`)); shutdown(1); },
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
