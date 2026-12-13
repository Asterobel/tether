#!/usr/bin/env node
'use strict';
// Must run before anything loads lib/config.js (which fixes the settings folder at load time).
const movedSettings = require('./lib/migrate').migrateStateDir();
// tether: share the project folders you choose with Gemini (web) as a custom MCP app, through an outbound-only
// tunnel. Run `tether help`.
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');
const {
  loadSettings, resolveProjects, setActive, readConfigFile, editConfig, changeCommandRule, folderProblem, slug,
  readProjectUsage, recordProjectUsage, orderProjectsForList, normalizeT3CodeEnabled, readT3CodeEnabled,
  STATE_DIR, DEFAULT_CONFIG_FILE, NAME, TUNNELS,
} = require('./lib/config');
const { createServer, VERSION, defaultAppName } = require('./lib/server');
const { createRegistry, createWorkspace } = require('./lib/workspace');
const { createMcp } = require('./lib/mcp');
const { newApprovalCode } = require('./lib/oauth');
const { startTunnel } = require('./lib/tunnel');
const { runSetup, chooseSkills } = require('./lib/setup');
const { createTerminalIO } = require('./lib/prompt');
const { createFullscreen } = require('./lib/fullscreen');
const { checkForUpdate, safeInstallRelease, installCommand, validateInstallDir } = require('./lib/update');
const cmdRules = require('./lib/commands');
const { ACTIONS, MODES, VALUES, resolvePolicy, describe, commandPolicyLabel } = require('./lib/policy');
const { defaultSandbox } = require('./lib/sandbox');
const { createActivity, attachTerminal } = require('./lib/activity');
const banner = require('./lib/banner');
const skillsLib = require('./lib/skills');
const supervisorLib = require('./lib/supervisor');
const { stripControl } = require('./lib/termsafe');
const hubLib = require('./lib/hub');
const { createTheme, GLYPHS, kv, fit, keybar } = require('./lib/ui');
const listview = require('./lib/listview');
const screen = require('./lib/screen');
const modal = require('./lib/modal');
const { chooseFolder } = require('./lib/picker');
const { openPalette } = require('./lib/palette');
const { createSessionState, createAdmissionGate } = require('./lib/session-state');
const { createNotifier } = require('./lib/notify');

const HELP = `Tether (${VERSION}): share your project folders with Gemini (web) as a custom MCP app.

  tether                          Start sharing (the first run opens setup)
  tether setup                    Guided setup: what to share, and how Gemini reaches your PC (compares the options)
  tether add [folder] [options]   Share a project folder (no folder: pick one)   --name <name> --read-only --description "<text>"
  tether add-workspace [folder]   Share every subfolder of a folder, including ones you create later   [--read-only]
  tether remove <name|folder>     Stop sharing a project or workspace
  tether status                   Show the running hub, sessions, config and audit paths
  tether list                     Show what is shared (sorted by recent use; active sessions at the bottom)
  tether sessions                 Show open tether terminals and their session URLs (same domain, no extra subdomains)
  tether use <name>               Make a project the active one: the only project Gemini can change; the rest are read-only
  tether supervise <watch|send|answer|pause|resume|status|reports|report> [--session <id>]
                                       Supervise a running tether session over loopback (never tunneled)
  tether t3code [status|enable|disable|doctor]
                                       Optional T3 Code compatibility (disabled by default; zero Gemini CLI requirement)
  tether acp [--session <id>]          Run local ACP v1 stdio control for T3 Code (requires T3 Code compatibility enabled)
  tether mcp-stdio [--session <id>]    Run local stdio MCP bridge for T3 Code Gateway (requires T3 Code compatibility enabled)
  tether skills [list|select|enable <name|--all>|disable <name|--all>]
                                       Choose which skills (SKILL.md folders) Gemini may load; none are enabled by default
  tether tunnel <kind> [url]      quick | tailscale | ngrok [https://static-domain] | named <url> | none   (own domain: use setup)
  tether mode <ask|auto>          ask: confirm builds, commits, pushes and merges here (default); auto: never ask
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

Start options: --project <name|folder> (repeatable: share only these), --read-only, --session <id>, --isolated,
               --port <n>, --tunnel <kind>, --public-url <url>, --config <file>
Changes made with add/remove apply to a running tether immediately. Settings: ${DEFAULT_CONFIG_FILE}`;

const c = createTheme(); // NO_COLOR / non-TTY aware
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
    return `Shared "${name}" ${GLYPHS.arrow} ${folder}${spec.readOnly ? ' (read-only)' : ''}`;
  });
}

/** Folder picker for `tether add` / `add-workspace` without a path. Returns the chosen path or null (cancelled). */
async function pickFolder(file, title) {
  const cfg = readConfigFile(file);
  const sharedPaths = [...Object.values(cfg.projects || {}).map(specPath), ...(cfg.workspaces || []).map(specPath)];
  const io = createTerminalIO();
  try { return await chooseFolder({ title, sharedPaths, validate: folderProblem, io }); } finally { io.close(); }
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
      if (f._.length > 1 || (f._.length === 0 && !process.stdin.isTTY)) fail('Usage: tether add <folder> [--name <name>] [--read-only] [--description "<text>"]');
      return (async () => {
        const folderArg = f._.length ? f._[0] : await pickFolder(file, 'Add project');
        if (!folderArg) return;
        try { console.log(addProject(file, folderArg, f)); } catch (e) { fail(e.message); }
      })();
    }
    case 'add-workspace': {
      const f = takeFlags(args, { '--read-only': 'bool' });
      if (f._.length > 1 || (f._.length === 0 && !process.stdin.isTTY)) fail('Usage: tether add-workspace <folder> [--read-only]');
      return (async () => {
        const folderArg = f._.length ? f._[0] : await pickFolder(file, 'Add workspace');
        if (!folderArg) return;
        const folder = cleanPath(folderArg);
        const problem = folderProblem(folder); // the same check for typed and picked paths
        if (problem) fail(`${folder}: ${problem}`);
        console.log(editConfig(file, (cfg) => {
          cfg.workspaces = cfg.workspaces || [];
          if (cfg.workspaces.some((w) => samePath(specPath(w), folder))) return 'Already shared as a workspace.';
          cfg.workspaces.push(f['read-only'] ? { path: folder, readOnly: true } : folder);
          return `Every subfolder of ${folder} is now shared as a project${f['read-only'] ? ' (read-only)' : ''}, including folders you create later.`;
        }));
      })();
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
      return (async () => {
        const hubFile = path.join(STATE_DIR, 'hub.json');
        const usageFile = path.join(STATE_DIR, 'usage.json');
        const probed = await hubLib.probeHub(hubFile);
        const liveSessions = (probed && probed.health && Array.isArray(probed.health.sessions)) ? probed.health.sessions : [];
        const sessionByProj = new Map();
        for (const s of liveSessions) if (s.project) sessionByProj.set(s.project.toLowerCase(), s);
        const usage = readProjectUsage(usageFile);
        const ordered = orderProjectsForList(projects, { active, liveProjects: new Set(sessionByProj.keys()), usage });
        const fmtLine = (p) => {
          const live = sessionByProj.get(p.name.toLowerCase());
          const isCur = p.name === active;
          const used = usage[p.name.toLowerCase()];
          const usedTag = used ? c.dim(`  used ${banner.ago(used)}`) : '';
          const activeTag = isCur
            ? c.green(`  active${activeSource === 'cwd' ? ' (this folder)' : activeSource === 'remembered' ? ' (remembered)' : ''}`)
            : live ? c.green(`  active (session ${live.id})`) : '';
          const roTag = (!isCur && !live && p.readOnly) ? c.yellow('  read-only') : (isCur && p.readOnly ? c.yellow('  read-only') : '');
          return `${c.bold(p.name.padEnd(20))} ${p.path}${activeTag}${roTag}${usedTag}${p.source === 'workspace' ? c.dim('  (workspace)') : ''}`;
        };
        if (!projects.length) console.log('Nothing is shared yet. Run: tether add <folder>');
        else {
          for (const p of ordered.inactive) console.log(fmtLine(p));
          if (ordered.active.length) {
            if (ordered.inactive.length) console.log(c.dim('--- active ---'));
            for (const p of ordered.active) console.log(fmtLine(p));
          } else {
            console.log(c.yellow('No active project: start tether in a project folder or run `tether use <name>`. Until then every project is read-only for Gemini.'));
          }
        }
        if (liveSessions.length) {
          console.log(c.dim('open sessions:'));
          for (const s of liveSessions) {
            const flags = [];
            if (s.readOnly) flags.push('read-only');
            if (s.isolated) flags.push('isolated');
            const tag = flags.length ? c.yellow(`  (${flags.join(', ')})`) : '';
            console.log(`  ${c.green(GLYPHS.dot)} ${c.bold(s.id.padEnd(18))} ${s.project || '(none)'}${s.folder && s.folder !== s.project ? c.dim(`  [${s.folder}]`) : ''}${tag}${s.url ? c.dim(`  ${s.url}`) : ''}`);
          }
        }
        for (const w of cfg.workspaces || []) console.log(c.dim(`workspace: ${specPath(w)}`));
        for (const e of errors) console.log(c.yellow(`! ${e}`));
        console.log(c.dim(`tunnel: ${settings.tunnel}${settings.publicUrl ? ` (${settings.publicUrl})` : ''}`));
        console.log(c.dim(`approvals: mode ${cfg.mode || 'ask'} ${GLYPHS.arrow} ${describe(resolvePolicy({ mode: cfg.mode, approvals: cfg.approvals, approveTasks: cfg.approveTasks }))}`));
      })();
    }
    case 'sessions': {
      return (async () => {
        const probed = await hubLib.probeHub(path.join(STATE_DIR, 'hub.json'));
        if (!probed || !probed.health || !Array.isArray(probed.health.sessions) || !probed.health.sessions.length) {
          console.log('No tether session is running.');
          return;
        }
        for (const s of probed.health.sessions) {
          const flags = [];
          if (s.readOnly) flags.push('read-only');
          if (s.isolated) flags.push('isolated');
          const tag = flags.length ? c.yellow(`  (${flags.join(', ')})`) : '';
          console.log(`${c.green(GLYPHS.dot)} ${c.bold(s.id.padEnd(20))} project=${s.project || '(none)'}${s.folder ? `  folder=${s.folder}` : ''}  pid=${s.pid}${tag}${s.url ? `  ${s.url}` : ''}`);
        }
      })();
    }
    case 'status': {
      return (async () => {
        const probed = await hubLib.probeHub(path.join(STATE_DIR, 'hub.json'));
        const sessions = probed && probed.health && Array.isArray(probed.health.sessions) ? probed.health.sessions : [];
        const rows = [
          ['Hub', probed ? `127.0.0.1:${probed.desc.mainPort}  pid ${probed.desc.pid}` : `${GLYPHS.ring} not running`],
          ['Sessions', probed ? sessions.map((x) => x.id).join(', ') || 'none' : ''],
          ['Config', file],
          ['Audit', path.join(STATE_DIR, 'audit.log')],
        ];
        for (const line of kv(rows, { theme: c })) console.log(line);
      })();
    }
    case 'supervise': {
      return runSuperviseCli(args);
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
        if (found.length) console.log(c.dim('Gemini can load only the enabled ones. Change with: tether skills select | enable|disable <name|--all>'));
        return;
      }
      if (sub === 'select' && args.length === 1) {
        if (process.stdin.isTTY) {
          const tio = createTerminalIO();
          return chooseSkills({ configFile: file, io: tio }).catch((e) => fail(e.message)).finally(() => tio.close());
        }
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
        const io = { ask: (q) => ask(rl, q), say: (t) => console.log(t) };
        return chooseSkills({ configFile: file, io }).catch((e) => fail(e.message)).finally(() => rl.close());
      }
      if ((sub !== 'enable' && sub !== 'disable') || !name || args.length !== 2) fail('Usage: tether skills [list|select] | tether skills enable <name|--all> | tether skills disable <name|--all>');
      try {
        if (name === '--all') {
          const r = skillsLib.setAllEnabled(file, sub === 'enable', sources);
          if (sub === 'enable' && !r.total) { console.log('No skills found.'); return; }
          console.log(r.changed
            ? (sub === 'enable' ? `Enabled all ${r.count} skill${r.count === 1 ? '' : 's'}. A running tether uses them right away.` : 'Disabled all skills. A running tether uses it right away.')
            : (sub === 'enable' ? `All ${r.count} skill${r.count === 1 ? '' : 's'} were already enabled.` : 'All skills were already disabled.'));
          return;
        }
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
          return `${f.project}: ${action} ${GLYPHS.arrow} ${value}`;
        }
        c2.approvals = { ...(c2.approvals || {}), [action]: value };
        return `${action} ${GLYPHS.arrow} ${value} (all projects). A running tether uses it right away.`;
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
        console.log(`Checking the sandbox (the first run builds its launcher; this can take a few seconds)${GLYPHS.ellipsis}`);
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
    case 't3code': {
      const [sub = 'status'] = args;
      const t3 = require('./lib/t3code');
      const ctrl = t3.createT3CodeController({ configFile: file, hubFile: path.join(STATE_DIR, 'hub.json') });
      if (sub === 'status') {
        const enabled = ctrl.isEnabled();
        console.log(`T3 Code compatibility: ${enabled ? c.green('enabled') : c.dim('disabled (default)')}`);
        return;
      }
      if (sub === 'enable') {
        return ctrl.enable().then(() => {
          console.log('T3 Code compatibility enabled.');
        });
      }
      if (sub === 'disable') {
        return ctrl.disable().then((res) => {
          console.log(`T3 Code compatibility disabled.${res.hubRevoked ? ` Revoked ${res.hubRevoked} active Hub request(s).` : ''}`);
        });
      }
      if (sub === 'doctor') {
        if (!ctrl.isEnabled()) fail('T3 Code compatibility is disabled. Enable it first with `tether t3code enable` (or press / -> T3 Code compatibility).');
        const diag = t3.detectEnvironment();
        console.log(t3.renderT3CodeSetup({ enabled: true, diag, cols: process.stdout.columns || 80 }, c).join('\n'));
        return;
      }
      fail('Usage: tether t3code [status | enable | disable | doctor]');
      return;
    }
    case 'acp': {
      if (!readT3CodeEnabled(file)) {
        fail('T3 Code compatibility is disabled. Enable it in Command Palette (/) -> T3 Code compatibility or run `tether t3code enable`.');
      }
      const f = takeFlags(args, { '--session': 'value' });
      const acpLib = require('./lib/acp');
      return new Promise((resolve) => {
        const srv = acpLib.createAcpServer({
          defaultSession: f.session || null,
          isEnabled: () => readT3CodeEnabled(file),
        });
        srv.start();
        process.stdin.once('end', resolve);
        process.on('SIGINT', () => { srv.close(); resolve(); });
        process.on('SIGTERM', () => { srv.close(); resolve(); });
      });
    }
    case 'mcp-stdio': {
      if (!readT3CodeEnabled(file)) {
        fail('T3 Code compatibility is disabled. Enable it in Command Palette (/) -> T3 Code compatibility or run `tether t3code enable`.');
      }
      const f = takeFlags(args, { '--session': 'value', '--cwd': 'value' });
      const mcpStdio = require('./lib/mcp-stdio');
      return new Promise((resolve) => {
        const srv = mcpStdio.createMcpStdioBridge({
          configFile: file,
          stateDir: STATE_DIR,
          sessionRef: f.session || null,
          cwd: f.cwd ? cleanPath(f.cwd) : process.cwd(),
          isEnabled: () => readT3CodeEnabled(file),
        });
        srv.start();
        process.stdin.once('end', resolve);
        process.on('SIGINT', () => { srv.close(); resolve(); });
        process.on('SIGTERM', () => { srv.close(); resolve(); });
      });
    }
    default:
      fail(`Unknown command "${cmd}" (see tether help)`);
  }
}

async function resolveSupervisorDescriptor(sessionRef) {
  const probed = await hubLib.probeHub(path.join(STATE_DIR, 'hub.json'));
  const list = (probed && probed.health && Array.isArray(probed.health.sessions)) ? probed.health.sessions : [];
  if (sessionRef) {
    const low = String(sessionRef).toLowerCase();
    const hit = list.find((s) => s.id === sessionRef)
      || list.find((s) => s.id.toLowerCase() === low || (s.project && s.project.toLowerCase() === low));
    if (hit && hit.supervisorFile) {
      const d = supervisorLib.readDescriptor(hit.supervisorFile);
      if (d) return d;
    }
    const direct = supervisorLib.readDescriptor(path.join(STATE_DIR, `supervisor-${hubLib.sanitizeSessionId(sessionRef)}.json`));
    if (direct) return direct;
    fail(`No running tether supervisor found for session "${sessionRef}". Run: tether sessions`);
  }
  const withSup = list.filter((s) => s.supervisorFile);
  if (withSup.length === 1) {
    const d = supervisorLib.readDescriptor(withSup[0].supervisorFile);
    if (d) return d;
  } else if (withSup.length > 1) {
    const here = path.resolve(process.cwd()).toLowerCase();
    const byCwd = withSup.filter((s) => s.cwd && path.resolve(s.cwd).toLowerCase() === here);
    if (byCwd.length === 1) {
      const d = supervisorLib.readDescriptor(byCwd[0].supervisorFile);
      if (d) return d;
    }
    const def = supervisorLib.readDescriptor(path.join(STATE_DIR, 'supervisor.json'));
    if (def && hubLib.isPidAlive(def.pid)) return def;
    fail(`Multiple tether sessions are open (${withSup.map((s) => s.id).join(', ')}). Pass --session <id>.`);
  }
  const desc = supervisorLib.readDescriptor(path.join(STATE_DIR, 'supervisor.json'));
  if (!desc) fail('Tether is not running (or supervision is disabled with "supervisor": false). Start tether first.');
  return desc;
}

async function runSuperviseCli(args) {
  const [sub, ...rest] = args;
  const usage = 'Usage: tether supervise <watch [--all] [--since <n>] | send [--stop] <text> | answer <id> <text> | pause [reason] | resume | status | reports [--since <n>] | report <id>> [--session <id>]';
  if (!sub || sub === 'help' || sub === '--help') { console.log(usage); return; }
  const flagSpec = { '--session': 'value', '--sender': 'value', '--since': 'value', '--all': 'bool', '--json': 'bool', '--stop': 'bool' };
  const f = takeFlags(rest, flagSpec);
  const desc = await resolveSupervisorDescriptor(f.session || null);

  const req = async (opts) => {
    try { return await supervisorLib.requestSupervisor(desc, opts); }
    catch (e) { fail(`Cannot reach running tether supervisor on 127.0.0.1:${desc.port} (${e.code || e.message}). Is tether running?`); }
  };

  if (sub === 'status') {
    const r = await req({ method: 'GET', path: '/status' });
    if (r.status !== 200 || !r.json) fail(`Supervisor returned ${r.status}: ${r.text}`);
    if (f.json) { console.log(JSON.stringify(r.json, null, 2)); return; }
    const s = r.json;
    console.log(`supervisor 127.0.0.1:${s.port}  pid=${s.pid}${s.sessionId ? `  session=${s.sessionId}` : ''}  active=${s.active || '(none)'}`);
    console.log(`pause: ${s.pause.paused ? s.pause.state : 'none'}${s.pause.ownerPaused ? ` (owner: ${s.pause.ownerReason || 'paused'})` : ''}${s.pause.supervisorPaused ? ` (supervisor: ${s.pause.supervisorReason || 'paused'})` : ''}`);
    console.log(`unread: ${s.unread}  open questions: ${s.openQuestions.length}`);
    for (const q of s.openQuestions) console.log(`  ${stripControl(q.id)}: ${stripControl(q.question)}`); // Gemini wrote these
    return;
  }
  if (sub === 'reports') {
    const r = await req({ method: 'GET', path: `/reports?since=${Math.max(0, Number(f.since) || 0)}` });
    if (r.status !== 200 || !r.json) fail(`Supervisor returned ${r.status}: ${r.text}`);
    if (f.json) { console.log(JSON.stringify(r.json.reports, null, 2)); return; }
    if (!r.json.reports.length) { console.log('No reports.'); return; }
    for (const x of r.json.reports) {
      // Gemini wrote these: strip control characters before printing.
      console.log(`${stripControl(x.id)}  reply_to=${stripControl(x.replyTo || '-')}  ${new Date(x.createdAt).toISOString()}  ${x.size} chars  ${stripControl(x.first)}`);
    }
    return;
  }
  if (sub === 'report') {
    const id = f._[0];
    if (!id || !/^r\d+$/.test(id)) fail('Usage: tether supervise report <id> [--session <id>]  (ids look like r1)');
    const r = await req({ method: 'GET', path: `/reports/${id}` });
    if (r.status === 404) fail(`No report ${id}.`);
    if (r.status !== 200 || !r.json) fail(`Supervisor returned ${r.status}: ${r.text}`);
    if (f.json) { console.log(JSON.stringify(r.json, null, 2)); return; }
    console.log(`${stripControl(r.json.id)}  reply_to=${stripControl(r.json.replyTo || '-')}  ${new Date(r.json.createdAt).toISOString()}  ${r.json.size} chars\n`);
    console.log(String(r.json.text).split(/\r?\n/).map((line) => stripControl(line)).join('\n')); // line breaks kept, control characters stripped
    return;
  }
  if (sub === 'send') {
    const text = f._.join(' ').trim();
    if (!text && !f.stop) fail('Usage: tether supervise send [--stop] <text> [--session <id>]');
    const r = await req({ method: 'POST', path: '/message', body: { text, stop: f.stop === true, sender: f.sender || 'supervisor' } });
    if (r.status !== 201 || !r.json) fail(`Supervisor refused send (${r.status}): ${(r.json && r.json.error) || r.text}`);
    console.log(`Queued ${r.json.id} (${r.json.unread} unread).`);
    return;
  }
  if (sub === 'answer') {
    const [id, ...words] = f._;
    const text = words.join(' ').trim();
    if (!id || !text) fail('Usage: tether supervise answer <id> <text> [--session <id>]');
    const r = await req({ method: 'POST', path: '/answer', body: { id, text, sender: f.sender || 'supervisor' } });
    if (r.status !== 200 || !r.json) fail(`Supervisor refused answer (${r.status}): ${(r.json && r.json.error) || r.text}`);
    console.log(`Answered ${r.json.id} (${r.json.unread} unread).`);
    return;
  }
  if (sub === 'pause') {
    const reason = f._.join(' ').trim();
    const r = await req({ method: 'POST', path: '/pause', body: { reason } });
    if (r.status !== 200 || !r.json) fail(`Supervisor refused pause (${r.status}): ${(r.json && r.json.error) || r.text}`);
    console.log(`Paused (${r.json.pause.state})${reason ? `: ${reason}` : ''}.`);
    return;
  }
  if (sub === 'resume') {
    const r = await req({ method: 'POST', path: '/resume', body: {} });
    if (r.status !== 200 || !r.json) fail(`Supervisor refused resume (${r.status}): ${(r.json && r.json.error) || r.text}`);
    console.log(r.json.pause.paused ? `Supervisor pause cleared, but still paused by owner (${r.json.pause.ownerReason || 'paused'}).` : 'Resumed.');
    return;
  }
  if (sub === 'watch') {
    const since = Math.max(0, Number(f.since) || 0);
    return new Promise((resolve) => {
      const handle = supervisorLib.watchSupervisor(desc, {
        since,
        all: !!f.all,
        onEvent: (ev) => { console.log(f.json ? JSON.stringify(ev) : supervisorLib.formatWatchLine(ev)); },
        onError: (e) => { console.error(c.red(`Error: ${e.message}`)); process.exitCode = 2; resolve(); },
        onEnd: () => resolve(),
      });
      process.on('SIGINT', () => { handle.close(); resolve(); });
      process.on('SIGTERM', () => { handle.close(); resolve(); });
    });
  }
  fail(usage);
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

/**
 * Hidden detached router daemon (`tether --hub-daemon`): owns port 8787, OAuth, `/mcp` + `/s/<id>/mcp` routing,
 * `hub.json`, and the tunnel. Has no workspace of its own; every terminal attaches as an equal worker over loopback.
 * Auto-exits after a short grace period once the last worker closes (or all worker PIDs die).
 */
async function runHubDaemon(settings) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const errFile = path.join(STATE_DIR, 'hub-daemon.err');
  const writeErr = (msg) => { try { fs.writeFileSync(errFile, String(msg) + '\n', { mode: 0o600 }); } catch {} };
  try { fs.rmSync(errFile, { force: true }); } catch {}
  // The daemon has no console (stdio ignored): a crash must leave its reason where the terminal can read it.
  process.on('uncaughtException', (e) => { writeErr(`Hub daemon crashed: ${e && e.stack ? e.stack : e}`); process.exit(2); });
  process.on('unhandledRejection', (e) => { writeErr(`Hub daemon crashed: ${e && e.stack ? e.stack : e}`); process.exit(2); });

  if (defaultSandbox().active(settings)) {
    try {
      await defaultSandbox().protectSelf();
      supervisorLib.setPrivateJsonProtector(defaultSandbox().descriptorProtector());
    } catch {}
  }

  const auditFile = path.join(STATE_DIR, 'audit.log');
  const audit = (entry) => fs.appendFile(auditFile, JSON.stringify({ t: new Date().toISOString(), daemon: true, ...entry }) + '\n', () => {});
  const log = (kind, what, detail) => audit({ kind, what, detail });
  const usageFile = path.join(STATE_DIR, 'usage.json');
  const hubFile = path.join(STATE_DIR, 'hub.json');

  let hub = null;
  const registry = createRegistry(settings, {
    onConfig: (cfg) => { if (hub) hub.setT3CodeEnabled(normalizeT3CodeEnabled(cfg && cfg.t3code)); },
  });
  let approvalCode = newApprovalCode();
  let publicUrl = settings.tunnel === 'none' ? `http://127.0.0.1:${settings.port}` : settings.publicUrl;
  let tunnelReady = false;
  let tunnel = null;
  let stopping = false;
  let server = null;
  let oauth = null;

  const envGrace = process.env.TETHER_HUB_GRACE_MS !== undefined ? Number(process.env.TETHER_HUB_GRACE_MS) : NaN;
  const graceMs = Number.isFinite(envGrace) && envGrace >= 0 ? envGrace : (settings.tunnel === 'none' ? 250 : 10_000);
  const sweepMs = settings.tunnel === 'none' ? 250 : 2000;

  async function shutdown(code = 0) {
    if (stopping) return;
    stopping = true;
    audit({ kind: 'hub', what: 'daemon stopping', detail: `code=${code}` });
    if (oauth) { try { oauth.flush(); } catch {} }
    if (tunnel) { try { tunnel.stop(); } catch {} }
    registry.stop();
    await hub.close();
    if (server) { try { server.close(); } catch {} }
    setTimeout(() => process.exit(code), 250).unref();
  }

  hub = hubLib.createHub({
    hubFile,
    mainPort: settings.port,
    daemon: true,
    stateDir: STATE_DIR,
    graceMs,
    startupGraceMs: 20_000,
    sweepMs,
    onEmpty: () => shutdown(0),
    getPublicUrl: () => publicUrl || `http://127.0.0.1:${settings.port}`,
    getReady: () => tunnelReady,
    getApprovalCode: () => approvalCode,
    getConnections: () => (oauth ? oauth.connections() : []),
    onRotateCode: () => { approvalCode = newApprovalCode(); audit({ kind: 'auth', what: 'code refreshed' }); return approvalCode; },
    t3codeEnabled: settings.t3code === true,
    readT3CodeEnabled: () => readT3CodeEnabled(settings.configFile),
  });

  const created = createServer({
    config: settings,
    registry,
    log,
    approve: async () => false,
    supervisor: null,
    hub,
    onUsage: (proj) => recordProjectUsage(proj, usageFile),
    stateFile: path.join(STATE_DIR, 'oauth.json'),
    requestLog: path.join(STATE_DIR, 'requests.log'),
    approvalCode: () => approvalCode,
    getBase: () => publicUrl || `http://127.0.0.1:${settings.port}`,
    allowLoopbackRedirects: settings.tunnel === 'none',
    onApproved: (name) => {
      approvalCode = newApprovalCode();
      hub.emitEvent({ type: 'approved', clientName: name || 'App', nextCode: approvalCode });
    },
    onSignedOut: (name) => hub.emitEvent({ type: 'signed-out', clientName: name || 'App' }),
    onActive: (name, sid) => hub.emitEvent({ type: 'active', clientName: name || 'App', sessionId: sid || null }),
  });
  server = created.server;
  oauth = created.oauth;

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(settings.port, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
    });
  } catch (e) {
    writeErr(e.code === 'EADDRINUSE' ? `Port ${settings.port} is busy. Is tether already running? (or use --port)` : `Cannot listen on 127.0.0.1:${settings.port}: ${e.message}`);
    process.exit(2);
  }

  await hub.listen(0);
  registry.watch();
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));

  function ready(url) {
    publicUrl = url;
    tunnelReady = true;
    oauth.useIssuer(publicUrl);
    hub.writeDescriptor();
    hub.emitEvent({ type: 'ready', publicUrl, approvalCode, connections: oauth.connections() });
  }

  if (settings.tunnel === 'none') {
    ready(publicUrl);
    return;
  }
  try {
    tunnel = await startTunnel(settings, {
      onReady: ready,
      onInfo: (text) => hub.emitEvent({ type: 'tunnel-info', text }),
      onExit: (message) => { hub.emitEvent({ type: 'tunnel-exit', message }); shutdown(1); },
      audit,
    });
  } catch (e) {
    writeErr(e.message);
    hub.emitEvent({ type: 'tunnel-exit', message: e.message });
    await shutdown(1);
  }
}

async function start(argv) {
  let settings;
  try { settings = loadSettings(argv); } catch (e) { fail(e.message); }
  if (settings.help) { console.log(HELP); return; }
  if (settings.hubDaemon) { await runHubDaemon(settings); return; }

  // Offer a newer release before starting. Interactive terminals only; quiet when offline or unreachable.
  if (process.stdin.isTTY && settings.updateCheck !== false) {
    const update = await checkForUpdate({ version: VERSION, root: __dirname });
    if (update) {
      const io = createTerminalIO();
      const answer = (await io.ask(`Tether (${update.latest}) is available (you have ${update.current}). Update now? [Y/n] `)).trim().toLowerCase();
      io.close();
      if (answer !== 'n' && answer !== 'no') {
        const res = safeInstallRelease(update.latest, { currentRoot: __dirname, currentVersion: VERSION });
        if (res.ok && validateInstallDir(__dirname, update.latest).ok) {
          console.log(c.green(`Updated to ${update.latest}. Starting it${GLYPHS.ellipsis}\n`));
          const r = require('child_process').spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit' });
          process.exit(r.status === null ? 1 : r.status);
        }
        if (res.restored) {
          console.log(c.yellow(`Update to ${update.latest} did not finish (${res.reason}). Restored ${VERSION}; starting the current version.`));
        } else if (res.installedIntact && validateInstallDir(__dirname, VERSION).ok) {
          console.log(c.yellow(`Update to ${update.latest} did not finish (${res.reason}). Starting the current version.`));
        } else {
          console.error(c.red(`Update to ${update.latest} failed and the local installation is incomplete (${res.reason}).`));
          if (res.backupDir) console.error(c.dim(`Backup preserved at: ${res.backupDir}`));
          console.error(c.dim(`Recover by running: ${res.recoveryCommand || installCommand(update.latest)}`));
          process.exit(1);
        }
      }
    }
  }

  fs.mkdirSync(STATE_DIR, { recursive: true });

  // Sandboxed commands run as this user and can read other processes' memory unless the process object says no.
  // Every tether process (hub or worker) protects itself before it holds any token. Commands stay refused if this fails.
  if (defaultSandbox().active(settings)) {
    try {
      await defaultSandbox().protectSelf();
      // Descriptor files (supervisor*.json, hub.json) are born protected, even while a sandboxed command is running.
      supervisorLib.setPrivateJsonProtector(defaultSandbox().descriptorProtector());
    } catch (e) {
      // The sandbox cannot work in this session, so run_command is refused (ensure() fails the same way) and no sandboxed
      // child can exist; descriptors fall back to owner-only files and tether itself keeps starting.
      console.log(c.yellow(`  ! ${e.message}\n    run_command is refused until this works (or set "sandbox": "off").`));
    }
  }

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
  // On a terminal every hotkey is one keystroke (raw mode); piped stdin keeps the old line-based behaviour.
  // The running session owns the terminal's alternate screen (lib/fullscreen.js); it stays inline when piped or plain.
  const fsx = createFullscreen({ onError: (t) => console.log(c.red(t)) });
  const io = process.stdin.isTTY ? createTerminalIO({ onExit: () => process.emit('SIGINT'), fullscreen: () => fsx.active() }) : null;
  const rl = io ? null : readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  // Leaving the alternate screen is the last thing before the process ends: the shell gets its own screen back untouched.
  const closeInput = () => { if (io) io.close(); else rl.close(); fsx.leave(); home.live = false; };

  const auditFile = path.join(STATE_DIR, 'audit.log');
  const audit = (entry) => fs.appendFile(auditFile, JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n', () => {});
  // While an overlay or the folder picker owns the bottom of the screen, other output waits so erasing stays exact.
  let holding = false;
  let homeRefreshPending = false;
  const held = [];
  // The home block (header plus the event lines printed under it) is the live region: a screen that opens replaces it
  // (erased), and it is drawn again on return. Only tracked on a terminal; line mode never erases.
  const cols = () => process.stdout.columns || 80;
  const termRows = () => process.stdout.rows || 24;
  const rowsOfLine = (l) => Math.max(1, Math.ceil(screen.plainLength(l) / cols()));
  const sumRows = (ls) => ls.reduce((n, l) => n + rowsOfLine(l), 0);
  const home = { dupKey: '', dupN: 0, live: false, header: [], events: [], trimmed: false, parts: { top: [], footer: [] }, open: null };
  const homeRows = () => (home.trimmed ? 0 : sumRows(home.header)) + sumRows(home.events);
  const trimHome = () => {
    while (homeRows() > termRows() - 1 && home.events.length) { home.events.shift(); home.trimmed = true; } // scrolled out of reach
    if (homeRows() > termRows() - 1) home.trimmed = true;
  };
  // Full screen: events are kept in a list and the whole frame is repainted (changed rows only) through fsx.
  const admissionGate = createAdmissionGate();
  let sessionState = null;
  let notifier = null;
  let availableUpdate = null;
  const paintHome = () => {
    if (!fsx.active() || !home.live) return;
    if (listview.tooSmall(process.stdout)) { fsx.paint(listview.tooSmallFrame(termRows(), cols())); return; }
    const events = home.open ? [...home.events, home.open] : home.events;
    if (home.ready) {
      fsx.paint(screen.layoutHome({
        model: currentModel(),
        events,
        notification: notifier ? notifier.get() : null,
        rows: termRows(),
        cols: cols(),
        theme: c,
      }));
      return;
    }
    fsx.paint(screen.layoutHome({ ...home.parts, events, notification: notifier ? notifier.get() : null, rows: termRows(), cols: cols(), theme: c }));
  };
  // Identical consecutive event lines (ignoring the clock) become one line with a count.
  const evKey = (l) => String(l).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/^\s*\d\d:\d\d:\d\d\s+/, '');
  const pushEvent = (l) => {
    const k = evKey(l);
    if (k.trim() && home.events.length && k === home.dupKey) { home.dupN++; home.events[home.events.length - 1] = `${l}${c.dim(` ${GLYPHS.times}${home.dupN}`)}`; return; }
    home.dupKey = k; home.dupN = 1; home.events.push(l);
  };
  // Full-screen screens start on row 1 and end on their last content row; inline ones keep their spacing.
  const flow = (lines) => (fsx.active() ? screen.trimBlankEdges(lines) : ['', ...lines]);
  const trackFull = (t) => {
    let text = String(t);
    if (text.startsWith('\r\x1b[2K')) { text = text.slice(5); home.open = null; }
    if (text === '') { /* an open line was cleared */ }
    else if (text.endsWith('\n')) { home.open = null; for (const l of text.slice(0, -1).split('\n')) pushEvent(l); }
    else home.open = text;
    if (home.events.length > 1000) home.events.splice(0, home.events.length - 1000);
    paintHome();
  };
  const track = (t) => {
    if (fsx.active() && home.live) { trackFull(t); return; }
    if (!io || !home.live) return;
    const text = String(t).replace(/^\r\x1b\[2K/, '');
    if (!text.endsWith('\n')) return;
    for (const l of text.slice(0, -1).split('\n')) home.events.push(l);
    trimHome();
  };
  const write = (t) => { track(t); if (!(fsx.active() && home.live)) process.stdout.write(t); };
  const eraseHome = () => {
    if (fsx.active()) { if (home.live) activity.flush(); home.live = false; fsx.clear(); return; }
    if (!io || !home.live) return;
    activity.flush();
    const n = Math.min(homeRows(), termRows() - 1);
    if (n > 0) process.stdout.write(`\x1b[${n}A\x1b[0J`);
    home.live = false;
  };
  const restoreHome = () => {
    if (fsx.active()) { home.live = true; fsx.clear(); paintHome(); return; }
    if (!io || !home.header.length) return;
    home.live = false;
    process.stdout.write(`${[...home.header, ...home.events].join('\n')}\n`);
    home.trimmed = false;
    home.live = true;
    trimHome();
  };
  const out = (t) => { if (holding) held.push(t); else write(t); };
  const flushHeld = () => { while (held.length) write(held.shift()); };
  const release = () => {
    holding = false;
    flushHeld();
    if (homeRefreshPending) refreshHome();
  };
  // One event stream for the screen (and, later, a supervisor feed). audit.log still gets every raw event first.
  let accessOf = () => undefined; // set once the server (and its tool registry) exists
  const activity = createActivity({ classify: (name) => accessOf(name) });
  const logEvent = (kind, what, detail) => activity.publish({ kind: 'log', logKind: kind, name: what, detail: detail || '' });
  const log = (kind, what, detail) => { audit({ kind, what, detail }); logEvent(kind, what, detail); };
  // Every field in an event can carry text Gemini chose (file names, search terms, error text): strip control characters
  // and escape sequences before it reaches the terminal. The colours are added after, by tether itself.
  // On a terminal an event is one row: cut to the width (ANSI-safe, ellipsis). Full screen repaints re-cut on resize.
  const lineFor = (e) => { const l = screen.formatEvent(e, { theme: c, strip: stripControl }); return io && !fsx.active() ? fit(l, cols()) : l; };
  attachTerminal(activity, { write: out, isTTY: !!process.stdout.isTTY, format: lineFor, filter: (e) => {
    // Pause state lives in the header; audit and supervisor subscribers still receive every event.
    if (e.kind === 'log' && e.logKind === 'super' && /^(pause|resume) /.test(e.name) && (io || /^(pause owner pause|resume owner resume)(:|$)/.test(e.name))) return false;
    const liveActivity = readConfigFile(settings.configFile).activity;
    const showActivity = liveActivity !== undefined ? liveActivity !== false : settings.activity !== false;
    return showActivity || e.kind === 'log' || e.kind === 'error';
  } });
  // Any other console output closes the open summary line first, so nothing is printed on top of it.
  const rawLog = console.log.bind(console);
  console.log = (...a) => { activity.flush(); if (holding) held.push(`${a.join(' ')}\n`); else { track(`${a.join(' ')}\n`); if (!(fsx.active() && home.live)) rawLog(...a); } };
  const say = (lines) => { for (const l of lines) console.log(l); };
  const note = (glyph, text) => { const l = screen.statusLine(glyph, text); console.log(io && !fsx.active() ? fit(l, cols()) : l); };
  if (io && fsx.enter()) {
    home.live = true; // the home frame owns the screen from the first line
    // After a resize (screen already cleared): the approval prompt prints again, or home lays out at the new size.
    fsx.setRedraw(() => {
      if (asking && !home.live) { if (asking.shown) process.stdout.write(`${asking.shown.join('\n')}\n`); return; }
      if (home.ready) home.parts = headerParts();
      paintHome();
    });
    home.parts = { top: [], footer: [keybar([['ctrl+c', 'quit']], { theme: c })] }; // until the header is ready
    paintHome();
  }

  // Terminal approvals: one question at a time, auto-decline after 2 minutes.
  const queue = [];
  let asking = null;
  let stack = []; // open screens (lib/modal.js): approvals wait for an empty stack so they are never hidden
  const clean = (t) => String(t).replace(/[\u0000-\u001f\u007f-\u009f]/g, '?'); // visible marker, C0 and C1
  const askNext = () => {
    if (asking || stack.length || !queue.length) return;
    asking = queue.shift();
    if (sessionState) sessionState.setAwaitingApproval({ tool: asking.cmd ? 'run_command' : 'approve', command: asking.cmd ? asking.cmd.command : '' });
    const prompt = asking.cmd
      ? screen.renderApproval(asking.cmd, { theme: c, clean, cols: cols(), rows: termRows(), fullscreen: fsx.active(), headerModel: fsx.active() ? currentModel() : null })
      : screen.renderApprovalText(String(asking.text).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '?'), { theme: c, clean: String, cols: cols(), rows: termRows(), fullscreen: fsx.active(), headerModel: fsx.active() ? currentModel() : null });
    const shown = fsx.active() ? prompt : flow(prompt);
    if (!fsx.active()) shown.push('');
    // On a terminal the prompt replaces the home block and is erased once answered (a one-line result replaces it);
    // other output waits meanwhile. Never truncated: a prompt with a line that would wrap stays in the scrollback.
    const fits = !!io && (fsx.active() || (shown.every((l) => screen.plainLength(l) < cols()) && shown.length < termRows()));
    if (fits) eraseHome();
    if (fsx.active()) fsx.paint(shown);
    else say(shown);
    asking.shown = shown;
    stack = modal.open(stack, 'approval');
    asking.erase = fits ? shown.length : 0;
    if (io) holding = true;
    asking.timer = setTimeout(() => { note(c.error(GLYPHS.err), c.dim('no answer, denied')); done(asking.cmd ? 'deny' : false); }, 120_000);
  };
  const done = (result) => {
    const a = asking; asking = null; clearTimeout(a.timer);
    if (sessionState) sessionState.setAwaitingApproval(null);
    stack = modal.close(stack, 'approval');
    if (a.erase) { if (!fsx.active()) process.stdout.write(`\x1b[${a.erase}A\x1b[0J`); restoreHome(); }
    holding = false;
    audit({ kind: 'approval', what: a.cmd ? `${a.text} [cwd ${a.cmd.cwd}]` : a.text, detail: a.cmd ? result : result ? 'allowed' : 'declined' });
    const ok = a.cmd ? result !== 'deny' : !!result;
    const what = a.cmd ? `  ${clean(a.cmd.command)}` : '';
    note(ok ? c.success(GLYPHS.ok) : c.error(GLYPHS.err), `${ok ? (a.cmd && result !== 'once' ? 'allowed' : 'run once') : 'denied'}${what}`);
    flushHeld();
    if (homeRefreshPending) refreshHome();
    a.resolve(result); askNext();
  };
  let supervisor = null;
  const idleWait = (name) => name === 'supervisor_inbox' && !!supervisor && supervisor.takeIdleWait(); // an empty wait folds into one activity line
  let started = false;
  let onActiveChanged = () => {};
  let linked = false; // an app approved or connected during this run
  let conn = () => ({ url: '', dedicatedUrl: '', code: '', known: [], first: true }); // set per run mode
  let canRotate = () => true; // a hub from an older tether has no new-code route: the key is hidden there
  let rotateCode = async () => {}; // set per run mode: standalone rotates here, a worker asks the hub
  let hubText = '';
  let extraRows = [];

  const usageFile = path.join(STATE_DIR, 'usage.json');
  const interactive = !!io;
  const currentModel = () => {
    const cur = registry.current();
    const active = cur.projects.find((p) => !p.inactive);
    const live = readConfigFile(settings.configFile);
    const sb = defaultSandbox();
    const liveSandbox = { ...settings, sandbox: live.sandbox !== undefined ? live.sandbox : settings.sandbox };
    const cn = conn();
    const ps = supervisorEnabled ? supervisor.pauseState() : { paused: false };
    const snap = sessionState ? sessionState.snapshot() : null;
    const warnings = cur.errors.map((e) => `skipped ${e}`);
    if (!active && cur.projects.length) warnings.push('no active project: tether use <name>');
    const knownConns = snap && snap.connections.length ? snap.connections : (cn.known || []);
    const connected = (snap && snap.connected) || linked || !cn.first || !banner.needsFullSteps(knownConns);
    const lastActive = (snap && snap.lastActive) || (knownConns.length ? banner.ago(banner.newest(knownConns)) : '');
    const enabledSkills = Array.isArray(live.skills) ? live.skills.length : (Array.isArray(settings.skills) ? settings.skills.length : 0);
    return {
      version: VERSION, sessionId,
      project: active ? { name: active.name, path: active.path, readOnly: active.readOnly } : null,
      others: cur.projects.length - (active ? 1 : 0),
      modeText: screen.modeValue(active, { mode: live.mode || 'ask', sandboxActive: sb.active(liveSandbox), sandboxSupported: sb.supported() }),
      paused: !!ps.paused, pausedNote: ps.ownerReason || ps.supervisorReason || '',
      phase: snap ? snap.phase : (ps.paused ? 'paused' : (connected ? 'ready' : 'disconnected')),
      activeCount: snap ? snap.activeCount : 0,
      currentTool: snap ? snap.currentTool : '',
      connected,
      connections: knownConns,
      tunnel: settings.tunnel,
      skillsCount: enabledSkills,
      t3codeEnabled: normalizeT3CodeEnabled(live.t3code),
      updateAvailable: availableUpdate ? availableUpdate.latest : '',
      url: cn.url, code: cn.code, lastActive,
      extra: extraRows, warnings, hasSupervisor: supervisorEnabled, interactive, cols: cols(),
    };
  };
  sessionState = createSessionState({
    onChange: () => { if (started) refreshHome(); },
  });
  notifier = createNotifier({
    onChange: () => { if (started && fsx.active() && home.live) paintHome(); },
  });
  const notify = (text, opts = {}) => { if (notifier) notifier.show(text, opts); };
  const headerLines = () => {
    let lines = screen.renderHeader(currentModel(), c);
    if (io) {
      if (lines.length > termRows() - 3) lines = lines.filter((l) => l !== ''); // small terminal: drop the spacing
      lines = lines.map((l) => fit(l, cols()));
    }
    return lines;
  };
  const headerParts = () => {
    const p = screen.renderHeaderParts(currentModel(), c);
    return { top: p.top, footer: [p.hint] };
  };
  const printHeader = () => {
    if (fsx.active()) { home.ready = true; home.parts = headerParts(); paintHome(); return; }
    const lines = headerLines();
    home.live = false;
    say(lines);
    home.header = io ? lines : [];
    home.events = [];
    home.trimmed = false;
    home.live = !!io;
    if (io) trimHome();
  };
  const refreshHome = () => {
    if (!io || (!home.header.length && !home.parts.top.length)) return;
    if (holding) { homeRefreshPending = true; return; }
    homeRefreshPending = false;
    activity.flush();
    if (fsx.active()) { home.parts = headerParts(); paintHome(); return; }
    const header = headerLines();
    const events = home.events.slice();
    let first = 0;
    let rows;
    if (home.trimmed) {
      const room = Math.max(0, termRows() - 1 - header.length);
      while (sumRows(events) > room && events.length) events.shift();
      rows = sumRows(events);
    } else {
      while (first < header.length && header[first] === home.header[first]) first++;
      if (first === header.length && first === home.header.length) return;
      rows = sumRows(home.header.slice(first)) + sumRows(events);
    }
    const move = rows ? `\x1b[${rows}A` : '';
    // For equal-height changes, overwrite only changed rows and return to the idle cursor.
    if (!home.trimmed && home.header.length === header.length && sumRows(home.header) === header.length) {
      let frame = '';
      for (let i = first; i < header.length; i++) {
        if (home.header[i] === header[i]) continue;
        const up = header.length - i + sumRows(events);
        frame += `\x1b[${up}A\r\x1b[2K${header[i]}\r\x1b[${up}B`;
      }
      process.stdout.write(frame);
    } else {
      process.stdout.write(`${move}\x1b[0J${[...header.slice(first), ...events].join('\n')}\n`);
    }
    home.header = header;
    home.events = events;
    home.trimmed = false;
    trimHome();
  };
  const helpModel = () => ({
    sessionId, hub: hubText, supervisor: supervisorEnabled ? `127.0.0.1:${supervisor.port}` : '', configFile: settings.configFile, auditFile,
    t3codeEnabled: readT3CodeEnabled(settings.configFile),
    cols: cols(), rows: termRows(), fullscreen: fsx.active(), headerModel: fsx.active() ? currentModel() : null,
  });
  const connectModel = () => {
    const current = conn();
    const cm = currentModel();
    return {
      url: current.url || `http://127.0.0.1:${settings.port}/mcp`,
      dedicatedUrl: current.dedicatedUrl || '',
      code: current.code || '',
      tunnel: settings.tunnel,
      cols: cols(),
      rows: termRows(),
      fullscreen: fsx.active(),
      headerModel: fsx.active() ? cm : null,
      known: current.known || [],
      connected: cm.connected,
      canRotate: canRotate() && !cm.connected,
    };
  };
  const withOverlay = async (kind, fn) => {
    stack = modal.open(stack, kind);
    eraseHome();
    holding = true;
    try { return await fn(); } finally { stack = modal.close(stack, kind); restoreHome(); release(); askNext(); }
  };
  const addFolder = () => withOverlay('picker', async () => {
    const cfg = readConfigFile(settings.configFile);
    const sharedPaths = [...Object.values(cfg.projects || {}).map(specPath), ...(cfg.workspaces || []).map(specPath)];
    const picked = await chooseFolder({ title: 'Add folder', sharedPaths, validate: folderProblem, headerModel: fsx.active() ? currentModel : null, io });
    if (!picked) return;
    try {
      const msg = addProject(settings.configFile, picked, {});
      note(c.green(GLYPHS.ok), msg);
      notify(msg, { kind: 'ok' });
    } catch (e) {
      note(c.yellow(GLYPHS.err), e.message);
      notify(e.message, { kind: 'error' });
    }
  });
  const switchProject = () => withOverlay('switch', async () => {
    const projects = registry.current().projects;
    if (!projects.length) return;
    const items = projects.map((p) => ({ label: p.name, status: p.inactive ? '' : 'dot', meta: `${p.inactive ? '' : `active ${GLYPHS.sep} `}${p.path}` }));
    const i = await io.choose('Switch project', items, {
      initial: Math.max(0, projects.findIndex((p) => !p.inactive)), cancellable: true, collapse: false,
      sub: `${projects.length} project${projects.length === 1 ? '' : 's'}`,
      headerModel: fsx.active() ? currentModel : null,
    });
    if (i < 0) return;
    try {
      const name = setActive(settings.configFile, projects[i].name);
      notify(`Switched active project to ${name}`, { kind: 'ok' });
    } catch (e) {
      note(c.yellow(GLYPHS.err), e.message);
      notify(e.message, { kind: 'error' });
    }
  });
  const showConnect = async () => {
    const draw = () => (fsx.active() ? screen.renderConnect(connectModel(), c) : flow(screen.renderConnect(connectModel(), c)));
    if (!io) { say(draw()); return false; }
    let back = false;
    let rotating = false;
    await withOverlay('connect', () => io.showOverlay(draw, {
      closeKeys: ['escape', 'enter'],
      onKey: async (str, key = {}) => {
        if (key.name === 'escape') back = true;
        // One attempt at a time: key repeat while a request is in flight does nothing.
        if (!key.ctrl && !key.meta && String(str).toLowerCase() === 'r' && connectModel().canRotate && !rotating) {
          rotating = true;
          try { await rotateCode(); return draw(); } catch (e) { note(c.yellow(GLYPHS.err), `code not refreshed: ${e.message}`); } finally { rotating = false; }
        }
        return null;
      },
    }));
    return back;
  };
  let t3codeCtrl = null;
  const getT3Code = () => {
    const t3 = require('./lib/t3code');
    if (!t3codeCtrl) t3codeCtrl = t3.createT3CodeController({ configFile: settings.configFile, hubFile, audit });
    return { t3, ctrl: t3codeCtrl };
  };
  const showT3Code = async () => {
    if (!readT3CodeEnabled(settings.configFile)) return false;
    const { t3 } = getT3Code();
    const diag = t3.detectEnvironment();
    const draw = () => {
      const lines = t3.renderT3CodeSetup({ enabled: true, sessionId, diag, cols: cols(), rows: termRows(), fullscreen: fsx.active(), headerModel: fsx.active() ? currentModel() : null }, c);
      return fsx.active() ? lines : flow(lines);
    };
    if (!io) { say(draw()); return false; }
    let back = false;
    await withOverlay('t3code', () => io.showOverlay(draw, {
      closeKeys: ['escape', 'enter'],
      onKey: (str, key = {}) => { if (key.name === 'escape') back = true; },
    }));
    return back;
  };
  const runManualUpdateCheck = async () => {
    notify('Checking for updates...', { kind: 'info', ttlMs: 3000 });
    let unavailable;
    const update = await checkForUpdate({ version: VERSION, root: __dirname, env: { ...process.env, TETHER_NO_UPDATE_CHECK: '' },
      onUnavailable: message => { unavailable = message; } });
    if (unavailable) {
      notify(unavailable, { kind: 'warn' });
      return;
    }
    availableUpdate = update;
    if (update) {
      notify(`Update v${update.latest} available (open / to install)`, { kind: 'update' });
      refreshHome();
    } else {
      notify(`Tether (${VERSION}) is up to date`, { kind: 'ok' });
    }
  };
  const runGuidedUpdate = async () => {
    if (!availableUpdate) return;
    const isBusy = () => !!asking || queue.length > 0 || (sessionState && sessionState.snapshot().activeCount > 0);
    if (admissionGate.inflight > 0 || isBusy()) {
      notify('Finish active requests or approvals before updating', { kind: 'warn' });
      return;
    }
    const target = availableUpdate.latest;
    const confirmed = await withOverlay('update', async () => {
      const i = await io.choose(`Install Tether (${target})`, [
        { label: `Install v${target} now`, status: 'ok', meta: 'runs npm install -g and restarts tether' },
        { label: 'Cancel', status: '', meta: 'stay on current version' },
      ], { initial: 1, cancellable: true, collapse: false, sub: `current v${VERSION}`, headerModel: fsx.active() ? currentModel : null });
      return i === 0;
    });
    if (!confirmed) return;
    // Authoritative synchronous request-admission barrier (works whether or not Supervisor is enabled).
    // If any request entered while the confirmation dialog was open, refuse atomically without altering pause state.
    const lock = admissionGate.beginExclusive({ isBusy });
    if (!lock.ok) {
      notify('Update cancelled: active request or approval in progress', { kind: 'warn' });
      return;
    }
    try {
      closeInput();
      console.log(c.dim(`\n  Installing Tether (${target})${GLYPHS.ellipsis}`));
      const res = safeInstallRelease(target, { currentRoot: __dirname, currentVersion: VERSION });
      if (res.ok) {
        console.log(c.green(`Updated to ${target}. Restart tether to use the new version.`));
        process.exit(0);
      }
      lock.restore();
      const statusMsg = res.restored
        ? `Restored v${VERSION}.`
        : (res.installedIntact ? `Existing v${VERSION} installation is intact.` : 'Installation is incomplete.');
      console.error(c.red(`Update to v${target} did not finish (${res.reason}). ${statusMsg}`));
      if (res.backupDir) console.error(c.dim(`Backup preserved at: ${res.backupDir}`));
      console.error(c.dim(`Restart tether or run: ${res.recoveryCommand || installCommand(target)}`));
      process.exit(1);
    } catch (e) {
      lock.restore();
      throw e;
    }
  };
  const buildPaletteCommands = () => {
    const m = currentModel();
    const cm = connectModel();
    const live = readConfigFile(settings.configFile);
    const sb = defaultSandbox();
    const curMode = live.mode || settings.mode || 'ask';
    const curSandbox = live.sandbox !== undefined ? live.sandbox : settings.sandbox;
    const curActivity = live.activity !== undefined ? live.activity !== false : settings.activity !== false;
    const curAutoTasks = live.autoTasks !== undefined ? live.autoTasks !== false : settings.autoTasks !== false;
    const curUpdateCheck = live.updateCheck !== undefined ? live.updateCheck !== false : settings.updateCheck !== false;
    const t3Enabled = normalizeT3CodeEnabled(live.t3code);

    const saveSetting = (key, value, labelText) => {
      editConfig(settings.configFile, (cfg) => { cfg[key] = value; });
      settings[key] = value;
      registry.refresh();
      refreshHome();
      notify(labelText, { kind: 'ok' });
      return labelText;
    };

    return [
      { id: 'add', kind: 'action', label: 'Add folder', category: 'Projects', shortcut: 'h > a', description: 'Open the file browser to share a project folder.', keywords: ['project', 'folder', 'browse', 'file', 'share'] },
      { id: 'switch', kind: 'action', label: 'Switch project', category: 'Projects', shortcut: 'u', description: 'Choose which shared project is active and writable.', keywords: ['use', 'active', 'project'] },
      { id: 'connect', kind: 'action', label: 'Connect an app', category: 'Apps', shortcut: 'h > c', description: 'Show the MCP connection URL and approval code.', keywords: ['gemini', 'mcp', 'oauth', 'url', 'code'] },
      ...(cm.canRotate ? [{ id: 'rotate', kind: 'action', label: 'Refresh approval code', category: 'Apps', shortcut: 'r', description: 'Generate a new one-time OAuth approval code.', keywords: ['rotate', 'new code'] }] : []),
      ...(supervisorEnabled
        ? [m.paused
          ? { id: 'resume', kind: 'action', label: 'Resume session', category: 'Supervisor', shortcut: 'r', description: 'Resume owner pause so tools can run again.', keywords: ['unpause', 'supervisor'] }
          : { id: 'pause', kind: 'action', label: 'Pause session', category: 'Supervisor', shortcut: 'p', description: 'Pause tool execution immediately.', keywords: ['stop', 'supervisor'] }]
        : []),
      ...(t3Enabled ? [{ id: 't3code-setup', kind: 'action', label: 'T3 Code setup & diagnostics', category: 'Integrations', shortcut: 'h > t', description: 'View T3 Code MCP Gateway / ACP setup and detected local tools.', keywords: ['t3', 't3code', 'acp', 'mcp', 'doctor', 'diagnostics'] }] : []),
      {
        id: 'setting-mode', kind: 'setting', label: 'Approval mode', category: 'Settings',
        value: curMode, valueTone: curMode === 'auto' ? 'accent' : 'dim', defaultValue: 'ask', scope: 'global',
        actionHint: 'Enter or Left/Right to switch ask / auto',
        description: 'Ask confirms commits, pushes, merges, tasks, and commands; auto approves inside the sandbox.',
        keywords: ['settings', 'preferences', 'mode', 'ask', 'auto', 'approvals'],
        onToggle: () => {
          const next = curMode === 'auto' ? 'ask' : 'auto';
          return saveSetting('mode', next, `Approval mode set to ${next}`);
        },
      },
      ...(sb.supported() || curSandbox === 'off' ? [{
        id: 'setting-sandbox', kind: 'setting', label: 'Windows sandbox', category: 'Settings',
        value: curSandbox === 'off' ? 'off' : 'on', valueTone: curSandbox === 'off' ? 'warning' : 'success', defaultValue: 'auto (on)', scope: 'global',
        description: 'Run commands inside the Windows capability-SID sandbox (writes restricted to active project).',
        keywords: ['settings', 'preferences', 'sandbox', 'windows', 'security'],
        onToggle: () => {
          const next = curSandbox === 'off' ? 'auto' : 'off';
          return saveSetting('sandbox', next, `Windows sandbox set to ${next === 'off' ? 'off' : 'on'}`);
        },
      }] : []),
      {
        id: 'setting-activity', kind: 'setting', label: 'Activity feed', category: 'Settings',
        value: curActivity ? 'on' : 'off', valueTone: curActivity ? 'success' : 'dim', defaultValue: 'on', scope: 'global',
        description: 'Show tool call lines in the Activity panel (internal session activity tracking stays on).',
        keywords: ['settings', 'preferences', 'activity', 'feed', 'logs'],
        onToggle: () => {
          const next = !curActivity;
          return saveSetting('activity', next, `Activity feed turned ${next ? 'on' : 'off'}`);
        },
      },
      {
        id: 'setting-autotasks', kind: 'setting', label: 'Auto-detect tasks', category: 'Settings',
        value: curAutoTasks ? 'on' : 'off', valueTone: curAutoTasks ? 'success' : 'dim', defaultValue: 'on', scope: 'global',
        description: 'Detect build and test tasks from package.json, Maven, Gradle, Cargo, Go, .NET, pytest, and Make.',
        keywords: ['settings', 'preferences', 'tasks', 'detect', 'build'],
        onToggle: () => {
          const next = !curAutoTasks;
          return saveSetting('autoTasks', next, `Auto-detect tasks turned ${next ? 'on' : 'off'}`);
        },
      },
      {
        id: 'setting-t3code', kind: 'setting', label: 'T3 Code compatibility', category: 'Integrations',
        value: t3Enabled ? 'on' : 'off', valueTone: t3Enabled ? 'success' : 'dim', defaultValue: 'off', scope: 'global',
        description: 'Enable optional T3 Code integration (local MCP Gateway & ACP control). Disabled by default with zero overhead.',
        keywords: ['settings', 'preferences', 't3', 't3code', 'compatibility', 'toggle', 'mcp', 'acp'],
        onToggle: async () => {
          // Strictly lazy-loaded: lib/t3code.js is only imported when the owner actively toggles this setting.
          const { ctrl } = getT3Code();
          if (ctrl.isEnabled()) {
            const res = await ctrl.disable();
            refreshHome();
            const msg = `T3 Code compatibility disabled${res.hubRevoked ? ` (${res.hubRevoked} revoked)` : ''}`;
            notify(msg, { kind: 'ok' });
            return msg;
          }
          await ctrl.enable();
          refreshHome();
          const msg = 'T3 Code compatibility enabled';
          notify(msg, { kind: 'ok' });
          return msg;
        },
      },
      {
        id: 'setting-updatecheck', kind: 'setting', label: 'Automatic update checks', category: 'Settings',
        value: curUpdateCheck ? 'on' : 'off', valueTone: curUpdateCheck ? 'success' : 'dim', defaultValue: 'on', scope: 'global',
        description: 'Check for newer Tether release tags on startup (skipped for git checkouts).',
        keywords: ['settings', 'preferences', 'update', 'releases', 'startup'],
        onToggle: () => {
          const next = !curUpdateCheck;
          return saveSetting('updateCheck', next, `Automatic update checks turned ${next ? 'on' : 'off'}`);
        },
      },
      ...(availableUpdate ? [{
        id: 'install-update', kind: 'action', label: `Install update v${availableUpdate.latest}`, category: 'Updates', shortcut: '',
        description: `Upgrade from v${VERSION} to v${availableUpdate.latest} after confirmation. Finish active requests first.`,
        keywords: ['update', 'upgrade', 'release', 'version'],
      }] : []),
      { id: 'check-updates', kind: 'action', label: 'Check for updates', category: 'Updates', shortcut: '', description: 'Check GitHub tags for a newer Tether release.', keywords: ['update', 'upgrade', 'version', 'release'] },
      { id: 'help', kind: 'action', label: 'Help & session info', category: 'Help', shortcut: 'h', description: 'View keyboard shortcuts, hub/supervisor ports, and file paths.', keywords: ['keys', 'paths', 'config', 'audit'] },
      { id: 'quit', kind: 'action', label: 'Quit tether', category: 'Session', shortcut: 'ctrl+c', description: 'Stop sharing and exit cleanly.', keywords: ['exit', 'stop'] },
    ];
  };
  const showPalette = async () => {
    if (!io) return;
    const picked = await withOverlay('palette', () => openPalette({
      getCommands: buildPaletteCommands,
      headerModel: fsx.active() ? currentModel : null,
      title: 'Commands & Settings',
      io,
    }));
    if (!picked) return;
    if (picked.id === 'add') return addFolder();
    if (picked.id === 'switch') return switchProject();
    if (picked.id === 'connect') return showConnect();
    if (picked.id === 'rotate') { try { await rotateCode(); } catch (e) { note(c.yellow(GLYPHS.err), `code not refreshed: ${e.message}`); notify(`Code refresh failed: ${e.message}`, { kind: 'error' }); } return; }
    if (picked.id === 'pause') return onAction({ action: 'pause', reason: '' });
    if (picked.id === 'resume') return onAction({ action: 'resume' });
    if (picked.id === 't3code-setup') return showT3Code();
    if (picked.id === 'install-update') return runGuidedUpdate();
    if (picked.id === 'check-updates') return runManualUpdateCheck();
    if (picked.id === 'help') return showHelp();
    if (picked.id === 'quit') return onAction({ action: 'quit' });
  };
  const showHelp = async () => {
    const lines = () => (fsx.active() ? screen.renderHelp(helpModel(), c) : flow(screen.renderHelp(helpModel(), c)));
    if (!io) { say(lines()); return; }
    for (;;) {
      let next = null;
      const t3Enabled = readT3CodeEnabled(settings.configFile);
      await withOverlay('help', () => io.showOverlay(lines, {
        closeKeys: ['escape', 'enter', 'q', 'h', 'c', 'a', ...(t3Enabled ? ['t'] : []), '/', ':', 'ctrl+p', 'ctrl+k'],
        onKey: (str, key = {}) => {
          const k = (key.ctrl && key.name ? `ctrl+${key.name}` : (key.name || str || '')).toLowerCase();
          if (k === 'c') next = 'connect';
          else if (k === 'a') next = 'add';
          else if (k === 't' && t3Enabled) next = 't3code';
          else if (k === '/' || k === ':' || k === 'ctrl+p' || k === 'ctrl+k') next = 'palette';
        },
      }));
      if (!next) break;
      if (next === 'add') { await addFolder(); break; }
      if (next === 'palette') { await showPalette(); break; }
      if (next === 't3code') { const goBack = await showT3Code(); if (!goBack) break; continue; }
      const goBack = await showConnect();
      if (!goBack) break;
    }
  };
  const onAction = ({ action, reason }) => {
    if (action === 'quit') { process.emit('SIGINT'); return; }
    if (action === 'dismiss') { if (notifier) notifier.dismiss(); return; }
    if (action === 'help') return showHelp();
    if (action === 'palette') return showPalette();
    if (action === 'add') return addFolder();
    if (action === 'switch') return switchProject();
    if (action === 'pause') {
      const st = supervisor.ownerPause(reason || '');
      if (sessionState) sessionState.setPause(st);
      if (!io) note(c.yellow(GLYPHS.ring), `paused${reason ? ` ${GLYPHS.sep} ${reason}` : ''}`);
    } else if (action === 'resume') {
      const st = supervisor.ownerResume();
      if (sessionState) sessionState.setPause(st);
      if (!io) {
        if (st.paused) note(c.yellow(GLYPHS.ring), `still paused by supervisor${st.supervisorReason ? ` ${GLYPHS.sep} ${st.supervisorReason}` : ''}`);
        else note(c.green(GLYPHS.dot), 'resumed');
      }
    }
  };
  const hotkeyState = () => ({ asking: !!asking, hasSupervisor: !!supervisor && supervisorEnabled, interactive, hasNotification: !!(notifier && notifier.active) });
  if (io) {
    // Screens (help, palette, chooser, picker) own the keys while open (io handler stack); this root handler sees keys only when
    // none is open, and routes them through the pure state machine in lib/modal.js.
    io.setHandler((str, key = {}) => {
      const r = modal.route(stack, { str, name: key.name, ctrl: key.ctrl, meta: key.meta, pasted: key.pasted }, hotkeyState());
      if (r.to === 'screen') {
        if (r.screen === 'approval' && asking) { const ans = screen.approvalAnswer({ str, name: key.name }, asking.cmd); if (ans !== null) done(ans); }
        return;
      }
      stack = r.stack;
      if (r.action) onAction(r.action);
    });
  } else {
    rl.on('line', (line) => {
      if (asking) { done(screen.approvalAnswer({ line }, asking.cmd)); return; }
      const act = screen.hotkeyAction({ line }, hotkeyState());
      if (act) onAction(act);
    });
  }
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
      note(c.green(GLYPHS.ok), `saved rule "${rule}" for ${out.where || (options.project ? `${options.project} (all projects)` : 'all projects')}`);
    } catch (e) { note(c.yellow(GLYPHS.err), `rule not saved: ${e.message}`); }
    return choice;
  };

  const hubFile = path.join(STATE_DIR, 'hub.json');
  // Only the active project is listed: it is the one Gemini can change. The rest stay readable (list_projects).
  // Before the header is printed this only records usage; afterwards it reports changes as one event line.
  const showProjects = (projects, errors) => {
    const active = projects.find((p) => !p.inactive);
    if (active) recordProjectUsage(active.name, usageFile);
    if (started) {
      if (!projects.length) note(c.yellow(GLYPHS.err), 'no projects shared');
      else if (active) note(c.success(GLYPHS.ok), `project  ${c.bold(active.name)}  ${active.path}${active.readOnly ? c.yellow('  read-only') : ''}`);
      else note(c.yellow(GLYPHS.err), c.yellow('no active project: tether use <name>'));
      for (const e of errors) note(c.yellow(GLYPHS.err), c.yellow(`skipped ${e}`));
    }
    onActiveChanged(active ? active.name : null);
  };
  const registry = createRegistry(settings, { onChange: (p, e) => { if (started) showProjects(p, e); }, onError: (m) => console.log(c.yellow(m)) });

  let sessionId = hubLib.sanitizeSessionId(registry.current().active || 'main', 'main');
  const supervisorEnabled = settings.supervisor !== false;
  supervisor = supervisorLib.createSupervisor({
    stateFile: path.join(STATE_DIR, 'supervisor.json'),
    activity,
    getContext: () => ({ active: registry.current().active || null, sessionId }),
    onAction: (action, detail, fullText) => {
      audit({ kind: 'super', action, what: `${action} ${detail}`, text: fullText });
      logEvent('super', `${action} ${detail}`, fullText && fullText.length > 160 ? fullText.slice(0, 160) + GLYPHS.ellipsis : (fullText || ''));
      if (action === 'pause' || action === 'resume') {
        if (sessionState) sessionState.setPause(supervisor.pauseState());
        refreshHome();
      }
    },
  });

  // Multi-session routing: with hub enabled (default), a hidden detached router daemon (`--hub-daemon`) owns the
  // tunnel, port 8787, OAuth and `hub.json`, and every terminal attaches as an equal worker over loopback. Closing the
  // first terminal causes zero downtime for other terminals, and the daemon auto-exits after the last terminal closes.
  const explicitPort = argv.includes('--port');
  const hubEnabled = settings.hub !== false; // default on; "hub": false means no hub daemon, no hub.json, and a second terminal is refused as before 0.12
  const hubLockFile = path.join(STATE_DIR, 'hub.lock');
  const hubErrFile = path.join(STATE_DIR, 'hub-daemon.err');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function ensureHubDaemon() {
    let probed = await hubLib.probeHub(hubFile);
    if (probed) return probed;
    let locked = hubLib.acquireHubLock(hubLockFile);
    let spawnedPid = 0;
    try {
      if (locked) {
        probed = await hubLib.probeHub(hubFile);
        if (probed) return probed;
        try { fs.rmSync(hubErrFile, { force: true }); } catch {}
        const dArgs = [__filename, '--hub-daemon', '--config', settings.configFile, '--port', String(settings.port), '--tunnel', settings.tunnel];
        if (settings.publicUrl) dArgs.push('--public-url', settings.publicUrl);
        // windowsHide + detached + stdio: 'ignore' guarantees Windows never flashes a console window.
        const child = spawn(process.execPath, dArgs, {
          cwd: os.tmpdir(),
          env: process.env,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        spawnedPid = child.pid || 0;
        child.unref();
      }
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        probed = await hubLib.probeHub(hubFile);
        if (probed) return probed;
        if (spawnedPid && !hubLib.isPidAlive(spawnedPid)) {
          let errText = '';
          try { errText = fs.readFileSync(hubErrFile, 'utf8').trim(); } catch {}
          throw new Error(errText || 'Tether hub daemon exited before starting.');
        }
        await sleep(60);
      }
      let errText = '';
      try { errText = fs.readFileSync(hubErrFile, 'utf8').trim(); } catch {}
      throw new Error(errText || 'Timed out waiting for the tether hub daemon to start.');
    } finally {
      if (locked) hubLib.releaseHubLock(hubLockFile);
    }
  }

  const initialProbe = hubEnabled ? await hubLib.probeHub(hubFile) : null;
  const useHubDaemon = hubEnabled && !(explicitPort && initialProbe && initialProbe.desc.mainPort !== settings.port);

  if (useHubDaemon) {
    let curHub;
    try { curHub = initialProbe || await ensureHubDaemon(); }
    catch (e) { fail(e.message); }

    let liveSessions = [];
    const tools = createWorkspace({
      settings, approve, approveCommand, log, registry, supervisor,
      extraActiveProjects: () => new Set(liveSessions.filter((s) => s.id !== sessionId && s.project).map((s) => s.project.toLowerCase())),
      getSessions: () => liveSessions,
    });
    accessOf = tools.accessOf;
    let hubPublicUrl = (curHub.health && curHub.health.publicUrl) || curHub.desc.publicUrl || `http://127.0.0.1:${curHub.desc.mainPort}`;
    const appName = settings.appName || defaultAppName(hubPublicUrl);
    const serverInfo = { name: slug(appName).toLowerCase(), title: appName, version: VERSION };
    const mcp = createMcp({ tools, serverInfo, supervisor });
    const workerServer = hubLib.createWorkerServer({
      mcp,
      admissionGate,
      onCallStart: ({ name, project, clientName, background }) => {
        linked = true;
        return sessionState.startCall({ name, project, clientName, background });
      },
      onCall: ({ callId, name, project, target, clientName, ms, error }) => {
        const isIdle = idleWait(name);
        sessionState.finishCall(callId, { name, clientName, idle: isIdle });
        if (project) recordProjectUsage(project, usageFile);
        activity.publish({ name, project, target, ms, error, idle: isIdle });
      },
    });
    const wInfo = await workerServer.listen();
    const folderName = path.basename(settings.cwd);
    const reg = await hubLib.registerWithHub(curHub.desc, {
      requestedId: settings.session || registry.current().active || folderName,
      project: registry.current().active || null,
      folder: folderName,
      cwd: settings.cwd,
      pid: process.pid,
      readOnly: !!settings.readOnly,
      isolated: !!settings.isolated,
      port: wInfo.port,
      token: wInfo.token,
    });
    sessionId = reg.id;
    liveSessions = Array.isArray(reg.sessions) ? reg.sessions : [];
    const isFirstSession = liveSessions.length <= 1;

    let supFile = null;
    if (supervisorEnabled) {
      const defaultSup = path.join(STATE_DIR, 'supervisor.json');
      const curSup = supervisorLib.readDescriptor(defaultSup);
      supFile = (!curSup || !hubLib.isPidAlive(curSup.pid)) ? defaultSup : path.join(STATE_DIR, `supervisor-${sessionId}.json`);
      await supervisor.listen(0, supFile);
      await hubLib.updateHubSession(curHub.desc, sessionId, { supervisorFile: supFile });
    }
    onActiveChanged = (activeName) => { hubLib.updateHubSession(curHub.desc, sessionId, { project: activeName || '' }); };

    const hubState = {
      publicUrl: reg.publicUrl || hubPublicUrl,
      ready: !!reg.ready,
      approvalCode: reg.approvalCode || (curHub.health && curHub.health.approvalCode) || '',
      connections: Array.isArray(reg.connections) ? reg.connections : (curHub.health && curHub.health.connections) || [],
    };
    sessionState.syncConnections(hubState.connections, { isConnected: !isFirstSession || !banner.needsFullSteps(hubState.connections) });
    conn = () => ({ url: `${hubState.publicUrl || `http://127.0.0.1:${curHub.desc.mainPort}`}/mcp`, dedicatedUrl: reg.sessionUrl || '', code: hubState.approvalCode, known: hubState.connections, first: isFirstSession });
    const hubCaps = Array.isArray(curHub.health && curHub.health.capabilities) ? curHub.health.capabilities : [];
    canRotate = () => hubCaps.includes('rotate-code');
    // The hub owns the code: ask it for a new one; the answer (and the hub's event) update this copy.
    rotateCode = async () => { hubState.approvalCode = await hubLib.rotateApprovalCode(curHub.desc); refreshHome(); };
    hubText = `127.0.0.1:${curHub.desc.mainPort}  pid ${curHub.desc.pid}`;
    if (!isFirstSession && reg.sessionUrl) extraRows = [[settings.isolated ? 'Chat URL' : 'Dedicated', reg.sessionUrl]];

    if (movedSettings) console.log(c.dim(`  (neon-bridge is now tether: settings moved to ${movedSettings})`));
    showProjects(registry.current().projects, registry.current().errors);
    started = true;
    if (!settings.only) registry.watch();

    let bannerShown = false;
    const printReady = () => {
      if (bannerShown) return;
      bannerShown = true;
      printHeader();
    };

    if (!canRotate()) note(c.yellow(GLYPHS.err), 'the hub is from an older tether; quit every tether window and start again to update it');
    if (hubState.ready) printReady();
    else if (settings.tunnel !== 'none') console.log(c.dim(`  Starting the ${settings.tunnel} tunnel${GLYPHS.ellipsis}`));

    let stopping = false;
    let tunnelExited = false;
    let eventSub = null;
    let reconnecting = false;

    const attachEvents = () => {
      if (eventSub) eventSub.close();
      eventSub = hubLib.subscribeHubEvents(curHub.desc, {
        onEvent: (ev) => {
          if (!ev || typeof ev !== 'object') return;
          if (ev.type === 'snapshot') {
            if (ev.publicUrl) hubState.publicUrl = ev.publicUrl;
            if (ev.approvalCode) hubState.approvalCode = ev.approvalCode;
            if (Array.isArray(ev.connections)) { hubState.connections = ev.connections; sessionState.syncConnections(ev.connections); }
            if (Array.isArray(ev.sessions)) liveSessions = ev.sessions;
            if (ev.ready) { hubState.ready = true; printReady(); }
          } else if (ev.type === 'ready') {
            if (ev.publicUrl) hubState.publicUrl = ev.publicUrl;
            if (ev.approvalCode) hubState.approvalCode = ev.approvalCode;
            if (Array.isArray(ev.connections)) { hubState.connections = ev.connections; sessionState.syncConnections(ev.connections); }
            hubState.ready = true;
            printReady();
          } else if (ev.type === 'sessions' && Array.isArray(ev.sessions)) {
            liveSessions = ev.sessions;
          } else if (ev.type === 'approved') {
            if (ev.nextCode) hubState.approvalCode = ev.nextCode;
            linked = true;
            sessionState.touchActivity({ clientName: stripControl(ev.clientName || 'App') });
            note(c.green(GLYPHS.ok), `${stripControl(ev.clientName || 'App')} approved`);
            notify(`${stripControl(ev.clientName || 'App')} connected`, { kind: 'ok' });
            refreshHome();
          } else if (ev.type === 'code-rotated') {
            if (ev.approvalCode) hubState.approvalCode = ev.approvalCode;
            note(c.green(GLYPHS.ok), 'code refreshed');
            notify('Approval code refreshed', { kind: 'ok' });
            refreshHome();
          } else if (ev.type === 'active') {
            linked = true;
            sessionState.touchActivity({ clientName: stripControl(ev.clientName || 'App') });
            note(c.green(GLYPHS.dot), `${stripControl(ev.clientName || 'App')} connected`);
          } else if (ev.type === 'signed-out') {
            note(c.yellow(GLYPHS.ring), `${stripControl(ev.clientName || 'App')} signed out`);
            notify(`${stripControl(ev.clientName || 'App')} signed out`, { kind: 'warn' });
          } else if (ev.type === 'tunnel-info' && ev.text) {
            console.log(c.yellow(`  ${stripControl(ev.text)}`));
          } else if (ev.type === 'tunnel-exit') {
            tunnelExited = true;
            console.error(c.red(`${ev.message || 'Tunnel stopped.'} Nothing is shared any more; restart tether.`));
            shutdownWorker(1);
          }
        },
        onEnd: async () => {
          if (stopping || tunnelExited || reconnecting) return;
          reconnecting = true;
          try {
            await sleep(250);
            if (stopping || tunnelExited) return;
            curHub = await ensureHubDaemon();
            const re = await hubLib.registerWithHub(curHub.desc, {
              requestedId: sessionId,
              project: registry.current().active || null,
              folder: folderName,
              cwd: settings.cwd,
              pid: process.pid,
              readOnly: !!settings.readOnly,
              isolated: !!settings.isolated,
              port: wInfo.port,
              token: wInfo.token,
            });
            sessionId = re.id;
            liveSessions = Array.isArray(re.sessions) ? re.sessions : [];
            if (supFile) await hubLib.updateHubSession(curHub.desc, sessionId, { supervisorFile: supFile });
            logEvent('config', `reconnected to hub daemon (pid ${curHub.desc.pid})`, `session ${sessionId}`);
            attachEvents();
          } catch (e) {
            if (!stopping) console.error(c.red(`Lost connection to tether hub daemon (${e.message}). Restart tether.`));
          } finally {
            reconnecting = false;
          }
        },
      });
    };
    attachEvents();

    const shutdownWorker = async (code = 0) => {
      if (stopping) return;
      stopping = true;
      console.log(c.dim(`\n  Stopping session "${sessionId}"${GLYPHS.ellipsis}`));
      if (sessionState) sessionState.close();
      if (notifier) notifier.close();
      if (t3codeCtrl) t3codeCtrl.dispose();
      if (eventSub) eventSub.close();
      await hubLib.unregisterFromHub(curHub.desc, sessionId);
      await supervisor.close();
      await workerServer.close();
      registry.stop();
      closeInput();
      setTimeout(() => process.exit(code), 300).unref();
    };
    process.on('SIGINT', () => shutdownWorker(0));
    process.on('SIGTERM', () => shutdownWorker(0));
    return;
  }

  let approvalCode = newApprovalCode();
  let publicUrl = settings.tunnel === 'none' ? `http://127.0.0.1:${settings.port}` : settings.publicUrl;
  const hub = null;

  const { server, oauth, tools: toolRegistry } = createServer({
    config: settings, registry, log, approve, approveCommand, supervisor, hub, admissionGate,
    onUsage: (proj) => recordProjectUsage(proj, usageFile),
    stateFile: path.join(STATE_DIR, 'oauth.json'),
    requestLog: path.join(STATE_DIR, 'requests.log'),
    approvalCode: () => approvalCode,
    getBase: () => publicUrl || `http://127.0.0.1:${settings.port}`,
    allowLoopbackRedirects: settings.tunnel === 'none',
    onApproved: (name) => {
      approvalCode = newApprovalCode();
      linked = true;
      sessionState.touchActivity({ clientName: stripControl(name || 'App') });
      note(c.green(GLYPHS.ok), `${stripControl(name || 'App')} approved`);
      notify(`${stripControl(name || 'App')} connected`, { kind: 'ok' });
      refreshHome();
    },
    onSignedOut: (name) => {
      note(c.yellow(GLYPHS.ring), `${stripControl(name)} signed out`);
      notify(`${stripControl(name)} signed out`, { kind: 'warn' });
    },
    onCallStart: ({ name, project, clientName, background }) => {
      linked = true;
      return sessionState.startCall({ name, project, clientName, background });
    },
    // One line per action, so a stall can be read off this window: silence while Gemini says "Connecting" means
    // Gemini sent nothing. Turn off with "activity": false in the config (internal session tracking stays active).
    onCall: ({ callId, name, project, target, clientName, ms, error }) => {
      const isIdle = idleWait(name);
      sessionState.finishCall(callId, { name, clientName, idle: isIdle });
      activity.publish({ name, project, target, ms, error, idle: isIdle });
    },
    onActive: (name) => {
      linked = true;
      sessionState.touchActivity({ clientName: stripControl(name) });
      note(c.green(GLYPHS.dot), `${stripControl(name)} connected`);
    },
  });

  accessOf = toolRegistry.accessOf;
  server.on('error', (e) => fail(e.code === 'EADDRINUSE' ? `Port ${settings.port} is busy. Is tether already running? (or use --port)` : `Cannot listen on 127.0.0.1:${settings.port}: ${e.message}`));
  await new Promise((r) => server.listen(settings.port, '127.0.0.1', r));
  if (hub) await hub.listen(0);
  if (supervisorEnabled) await supervisor.listen(0);
  hubText = `127.0.0.1:${settings.port}`;
  if (movedSettings) console.log(c.dim(`  (neon-bridge is now tether: settings moved to ${movedSettings})`));
  showProjects(registry.current().projects, registry.current().errors);
  started = true;
  if (!settings.only) registry.watch();

  conn = () => ({ url: `${publicUrl || `http://127.0.0.1:${settings.port}`}/mcp`, dedicatedUrl: '', code: approvalCode, known: oauth.connections(), first: true });
  rotateCode = async () => { approvalCode = newApprovalCode(); audit({ kind: 'auth', what: 'code refreshed' }); note(c.green(GLYPHS.ok), 'code refreshed'); notify('Approval code refreshed', { kind: 'ok' }); refreshHome(); };
  function ready(url) {
    publicUrl = url;
    oauth.useIssuer(publicUrl);
    sessionState.syncConnections(oauth.connections(), { isConnected: !banner.needsFullSteps(oauth.connections()) });
    if (hub) hub.writeDescriptor();
    printHeader();
  }

  let tunnel = null;
  let stopping = false;
  async function shutdown(code = 0) {
    if (stopping) return;
    stopping = true;
    console.log(c.dim(`\n  Stopping${GLYPHS.ellipsis}`));
    if (sessionState) sessionState.close();
    if (notifier) notifier.close();
    if (t3codeCtrl) t3codeCtrl.dispose();
    if (oauth) { try { oauth.flush(); } catch {} }
    if (tunnel) tunnel.stop();
    registry.stop();
    if (hub) await hub.close();
    await supervisor.close();
    server.close();
    closeInput();
    setTimeout(() => process.exit(code), 500).unref();
  }
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));

  if (settings.tunnel === 'none') { ready(publicUrl); return; }
  console.log(c.dim(`  Starting the ${settings.tunnel} tunnel${GLYPHS.ellipsis}`));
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
  Promise.resolve(commands(argv[0], rest, file)).catch((e) => fail(e && e.message ? e.message : String(e)));
} else start(argv).catch((e) => { console.error(e); process.exit(1); });
