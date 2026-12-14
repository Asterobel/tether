'use strict';
// Settings and the project registry. The registry lives in the owner's config file (outside every shared folder, so
// the model can never edit it) and is re-read while the bridge runs: `tether add <folder>` or a new folder in a
// workspace shows up without a restart. Two ways to register projects:
//   projects:   { name: { path, description, deny, tasks, readOnly, autoTasks } }   one folder each
//   workspaces: [ "D:/code" | { path, readOnly, deny } ]                            every subfolder is a project
const fs = require('fs');
const { rmSync } = require('./winfs');
const os = require('os');
const path = require('path');
const util = require('util');
const { resolvePolicy, policyProblems } = require('./policy');
const { commandProblems, mergeCommands, ruleProblem } = require('./commands');

const STATE_DIR = resolveStateDir();

/** ~/.tether, or TETHER_HOME. An old ~/.neon-bridge is used until lib/migrate.js has moved it (CLI start only). */
function resolveStateDir() {
  const explicit = process.env.TETHER_HOME || process.env.NEON_BRIDGE_HOME;
  if (explicit) return path.resolve(explicit);
  const dir = path.join(os.homedir(), '.tether');
  const old = path.join(os.homedir(), '.neon-bridge');
  return !fs.existsSync(dir) && fs.existsSync(old) ? old : dir;
}
const DEFAULT_CONFIG_FILE = path.join(STATE_DIR, 'config.json');

// Never shared, whatever the project. Projects add more with "deny".
const BASE_DENY = [
  '.git', '**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/*.jks', '**/*.keystore',
  '**/id_rsa*', '**/id_ed25519*', '**/id_ecdsa*', '**/.ssh', '**/.aws', '**/.npmrc', '**/.netrc', '**/.git-credentials',
  '**/.pypirc', '**/.docker/config.json', '**/*.kdbx', '**/.terraform', '**/*.tfstate', '**/*.tfstate.*',
  '**/supervisor.json', '**/hub.json',
];

const TUNNELS = ['quick', 'cloudflare', 'named', 'tailscale', 'ngrok', 'none'];
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/;
const TASK_NAME = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,59}$/;
const WORKSPACE_SKIP = new Set(['node_modules', '$RECYCLE.BIN', 'System Volume Information']);

const SETTING_DEFAULTS = {
  port: 8787,
  readOnly: false,
  tunnel: 'quick',
  publicUrl: null, // cloudflare/named: required; ngrok: optional static domain
  cloudflareTunnel: null, // { id, credentialsFile } written by `tether setup`
  cloudflared: 'cloudflared',
  tailscale: 'tailscale',
  ngrok: 'ngrok',
  deny: [], // applies to every project
  approveTasks: true, // older setting; approvals.task replaces it
  mode: 'ask', // approval mode: ask | auto (see lib/policy.js)
  approvals: {}, // per-action overrides: { edit|branch|commit|push|merge|task|command: ask|auto|deny }
  commands: { allow: [], deny: [] }, // run_command rules for every project (see lib/commands.js); projects add their own
  sandbox: 'auto', // run_command children run in the Windows sandbox (auto) or not (off); see lib/sandbox.js
  sandboxWritable: [], // extra folders (e.g. your Maven or npm cache) the sandbox may write to, for every project
  active: null, // the one project Gemini may change; every other project is read-only (tether use <name>)
  skillsOn: true, // master switch: false hides skills from Gemini without changing the selection (tether skills off)
  skills: [], // names of skills Gemini may load (tether skills enable <name>); none by default
  skillSources: null, // folders holding skill folders; null = the defaults in lib/skills.js
  updateCheck: true, // look for a newer release at start
  activity: true, // print one line per action in the bridge window
  supervisor: true, // loopback-only supervisor listener (127.0.0.1, never tunneled); false to disable
  hub: true, // multi-terminal hub (a second tether terminal attaches as a worker session); false = one terminal per port, no hub listener or hub.json
  appName: null, // name Gemini shows for the app; default: your domain's name, else the computer name
  autoTasks: true, // detect build/test tasks from project files
  iconStyle: 'auto', // auto | nerd | standard | ascii
  fontPromptDeclined: false,
  nerdFontConfirmations: {}, // { [terminalKey]: { status: 'verified'|'failed', fingerprint, terminal, verifiedAt } }
  allowedOrigins: ['https://gemini.google.com'],
  maxFileBytes: 2 * 1024 * 1024,
};

const slug = (s) => String(s).replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^[-_.]+|-+$/g, '').slice(0, 40) || 'project';
const same = (a, b) => (process.platform === 'win32' || process.platform === 'darwin' ? a.toLowerCase() === b.toLowerCase() : a === b);
const within = (child, parent) => { const r = path.relative(parent, child); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };

function readConfigFile(file) {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const parsed = text.trim() ? JSON.parse(text) : {};
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${file} must contain a JSON object`);
  return parsed;
}

function writeConfigFile(file, cfg) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  const retryable = (e) => e && (e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EBUSY');
  const sab = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      if (!retryable(e) || i >= 15) {
        try { rmSync(tmp, { force: true }); } catch {}
        throw e;
      }
      Atomics.wait(sab, 0, 0, 10);
    }
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return !!(e && e.code === 'EPERM'); }
}

function acquireConfigLock(lockFile) {
  const sab = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 200; i++) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }) + '\n'); }
      finally { fs.closeSync(fd); }
      return true;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      try {
        const d = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        const stale = !d || !isPidAlive(d.pid) || (typeof d.at === 'number' && Date.now() - d.at > 5000);
        if (stale) { try { rmSync(lockFile, { force: true }); } catch {} continue; }
      } catch {
        try {
          const st = fs.statSync(lockFile);
          if (Date.now() - st.mtimeMs > 5000) { try { rmSync(lockFile, { force: true }); } catch {} continue; }
        } catch { continue; }
      }
      Atomics.wait(sab, 0, 0, 10);
    }
  }
  throw new Error(`Timed out waiting for config lock (${lockFile})`);
}

/** Read-modify-write of the config file under an atomic lockfile so concurrent processes never lose updates. */
function editConfig(file, fn, { expectedConfig = null } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lockFile = `${file}.lock`;
  acquireConfigLock(lockFile);
  try {
    const cfg = readConfigFile(file);
    if (expectedConfig !== null && !util.isDeepStrictEqual(cfg, expectedConfig)) {
      throw new Error('Configuration changed while reviewing command. Review again.');
    }
    const message = fn(cfg);
    if ('t3code' in cfg) delete cfg.t3code;
    writeConfigFile(file, cfg);
    return message;
  } finally {
    try { rmSync(lockFile, { force: true }); } catch {}
  }
}

/**
 * Adds or removes a run_command rule in the config file. `project` is a name from "projects" (its own list) or
 * null for the global list. Returns { where: project name | null } or throws when the rule or project is bad.
 */
function changeCommandRule(file, { project = null, list = 'allow', rule, remove = false, expectedConfig = null }) {
  if (list !== 'allow' && list !== 'deny') throw new Error('list must be allow or deny');
  const problem = ruleProblem(rule);
  if (problem) throw new Error(problem);
  return editConfig(file, (cfg) => {
    let holder = cfg;
    let where = null;
    if (project) {
      const key = Object.keys(cfg.projects || {}).find((k) => k.toLowerCase() === String(project).toLowerCase());
      if (!key) throw new Error(`No project named "${project}" in the config (workspace projects use the global list)`);
      if (typeof cfg.projects[key] === 'string') cfg.projects[key] = { path: cfg.projects[key] };
      holder = cfg.projects[key];
      where = key;
    }
    if (!holder.commands || typeof holder.commands !== 'object' || Array.isArray(holder.commands)) holder.commands = {};
    const cur = Array.isArray(holder.commands[list]) ? holder.commands[list] : [];
    const had = cur.includes(rule);
    holder.commands[list] = remove ? cur.filter((r) => r !== rule) : had ? cur : [...cur, rule];
    return { where, changed: remove ? had : !had };
  }, { expectedConfig });
}

/** Why a folder may not be shared, or null. */
function folderProblem(folder, canonical) {
  if (!fs.existsSync(folder)) return 'folder not found';
  if (!fs.statSync(folder).isDirectory()) return 'not a folder';
  const real = fs.realpathSync.native(folder);
  if (typeof canonical === 'function') canonical(real);
  if (same(real, path.parse(real).root)) return 'refusing to share a whole drive';
  if (same(real, fs.realpathSync.native(os.homedir()))) return 'refusing to share your whole home folder';
  if (within(STATE_DIR, real) || within(real, STATE_DIR)) return 'refusing to share a folder containing tether\'s own settings';
  return null;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === '--config') out.config = next();
    else if (a === '--project') (out.only = out.only || []).push(next());
    else if (a === '--port') out.port = Number(next());
    else if (a === '--read-only') out.readOnly = true;
    else if (a === '--session') out.session = next();
    else if (a === '--isolated') out.isolated = true;
    else if (a === '--hub-daemon') out.hubDaemon = true;
    else if (a === '--tunnel') out.tunnel = next();
    else if (a === '--public-url') out.publicUrl = next();
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`Unknown option ${a} (see --help)`);
  }
  return out;
}

/** Settings for this run (file + flags). Projects are resolved separately and may change while running. */
function loadSettings(argv) {
  const args = parseArgs(argv);
  if (args.help) return { help: true };
  const file = path.resolve(args.config || DEFAULT_CONFIG_FILE);
  if (args.config && !fs.existsSync(file)) throw new Error(`Config file not found: ${file}`);
  const fromFile = readConfigFile(file);
  const { only, config: _c, help: _h, ...flags } = args;
  const s = { ...SETTING_DEFAULTS };
  for (const k of Object.keys(SETTING_DEFAULTS)) if (k in fromFile) s[k] = fromFile[k];
  Object.assign(s, flags);
  s.configFile = file;
  s.cwd = process.cwd(); // the folder tether was started in: it picks the active project for this run
  s.startedAt = Date.now();
  s.only = only || null;
  validateSettings(s);
  return s;
}

function validateSettings(s) {
  if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) throw new Error('Invalid port');
  if (!TUNNELS.includes(s.tunnel)) throw new Error(`tunnel must be one of ${TUNNELS.join(', ')}`);
  if (s.publicUrl) {
    if (!/^https:\/\/[a-z0-9.-]+\/?$/i.test(s.publicUrl)) throw new Error('publicUrl must look like https://mcp.example.com');
    s.publicUrl = s.publicUrl.replace(/\/+$/, '');
  }
  if (s.tunnel === 'cloudflare') {
    const t = s.cloudflareTunnel;
    if (!s.publicUrl || !t || !t.id || !t.credentialsFile) throw new Error('The Cloudflare tunnel is not set up yet. Run: tether setup');
    if (!fs.existsSync(t.credentialsFile)) throw new Error(`The Cloudflare tunnel credential is missing (${t.credentialsFile}). Run tether setup again.`);
  }
  if (s.tunnel === 'named') {
    if (!s.publicUrl) throw new Error('A named Cloudflare tunnel needs publicUrl (your tunnel\'s public hostname)');
    if (!(process.env.TETHER_TUNNEL_TOKEN || process.env.NEON_BRIDGE_TUNNEL_TOKEN)) throw new Error('A named Cloudflare tunnel needs the TETHER_TUNNEL_TOKEN environment variable');
  }
  if (s.sandbox !== 'auto' && s.sandbox !== 'off') throw new Error('sandbox must be "auto" or "off"');
  if (typeof s.supervisor !== 'boolean') throw new Error('supervisor must be true or false');
  if (typeof s.hub !== 'boolean') throw new Error('hub must be true or false');
  if (!Array.isArray(s.sandboxWritable) || !s.sandboxWritable.every((p) => typeof p === 'string')) throw new Error('sandboxWritable must be a list of folders');
  if (s.iconStyle !== undefined && !['auto', 'nerd', 'standard', 'ascii'].includes(String(s.iconStyle).toLowerCase())) {
    s.iconStyle = 'auto';
  }
  if (!s.nerdFontConfirmations || typeof s.nerdFontConfirmations !== 'object' || Array.isArray(s.nerdFontConfirmations)) {
    s.nerdFontConfirmations = {};
  }
  if (!Array.isArray(s.deny) || !Array.isArray(s.allowedOrigins)) throw new Error('deny and allowedOrigins must be lists');
}

function normalizeTasks(tasks, where, errors) {
  const out = {};
  if (!tasks) return out;
  if (typeof tasks !== 'object' || Array.isArray(tasks)) { errors.push(`${where}: "tasks" must be an object`); return out; }
  for (const [name, t] of Object.entries(tasks)) {
    const spec = typeof t === 'string' ? { command: t } : t;
    if (!TASK_NAME.test(name)) errors.push(`${where}: task name "${name}" may only use letters, digits, : _ . -`);
    else if (!spec || typeof spec.command !== 'string' || !spec.command.trim()) errors.push(`${where}: task "${name}" needs a "command"`);
    else out[name] = spec;
  }
  return out;
}

/**
 * The current project list: [{ name, path, description, deny, tasks, readOnly, autoTasks, source }] plus problems
 * found (bad entries are skipped and reported, never fatal, so one typo does not take every project offline).
 */
function resolveProjects(fileCfg, settings) {
  const errors = [];
  const list = [];
  const taken = new Map(); // name -> path
  const seenPaths = new Set();
  const globalDeny = [...BASE_DENY, ...(settings.deny || [])];
  // Approval mode is read from the live config file, so `tether mode auto` applies without a restart.
  const top = { mode: fileCfg.mode !== undefined ? fileCfg.mode : settings.mode, approvals: fileCfg.approvals !== undefined ? fileCfg.approvals : settings.approvals, approveTasks: fileCfg.approveTasks !== undefined ? fileCfg.approveTasks : settings.approveTasks };
  errors.push(...policyProblems(top));
  // run_command rules, also read live: top level applies to every project, a project's own rules are added.
  const topCommands = fileCfg.commands !== undefined ? fileCfg.commands : settings.commands;
  errors.push(...commandProblems(topCommands, 'commands'));

  const push = (name, spec, source, workspace) => {
    const where = source === 'workspace' ? `workspace folder ${spec.path}` : `project "${name}"`;
    errors.push(...commandProblems(spec.commands, where));
    const folder = path.resolve(spec.path);
    let identity;
    const problem = folderProblem(folder, real => { identity = ['win32', 'darwin'].includes(process.platform) ? real.toLowerCase() : real; });
    if (problem) { errors.push(`${where}: ${problem}`); return; }
    if (seenPaths.has(identity)) { if (source !== 'workspace') errors.push(`${where}: folder already shared`); return; }
    let finalName = name;
    for (let i = 2; taken.has(finalName.toLowerCase()); i++) finalName = `${name.slice(0, 36)}-${i}`;
    taken.set(finalName.toLowerCase(), folder);
    seenPaths.add(identity);
    list.push({
      name: finalName,
      path: folder,
      description: typeof spec.description === 'string' ? spec.description.slice(0, 300) : '',
      deny: [...globalDeny, ...(Array.isArray(spec.deny) ? spec.deny : [])],
      tasks: normalizeTasks(spec.tasks, where, errors),
      readOnly: !!(settings.readOnly || spec.readOnly),
      autoTasks: spec.autoTasks === undefined ? settings.autoTasks !== false : !!spec.autoTasks,
      policy: resolvePolicy(top, spec.approvals),
      commands: mergeCommands(topCommands, spec.commands),
      source,
      ...(workspace && { workspace }),
    });
  };

  // Explicit projects first, so they keep their names and settings when they also sit inside a workspace.
  for (const [name, p] of Object.entries(fileCfg.projects || {})) {
    const spec = typeof p === 'string' ? { path: p } : p;
    if (!NAME.test(name)) { errors.push(`project name "${name}" may only use letters, digits, _ . - (max 40)`); continue; }
    if (!spec || typeof spec.path !== 'string') { errors.push(`project "${name}" needs a "path"`); continue; }
    push(name, spec, 'project');
  }
  for (const w of fileCfg.workspaces || []) {
    const ws = typeof w === 'string' ? { path: w } : w;
    if (!ws || typeof ws.path !== 'string') { errors.push('each workspace needs a "path"'); continue; }
    const root = path.resolve(ws.path);
    const problem = folderProblem(root);
    if (problem) { errors.push(`workspace ${root}: ${problem}`); continue; }
    if (ws.scope !== undefined) {
      try {
        for (const child of require('./discovery').workspaceChildren(ws, root)) {
          push(slug(path.basename(child)), { ...ws, path: child }, 'workspace', root);
        }
      } catch (e) { errors.push(`workspace ${root}: ${e.message}`); }
      continue;
    }
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { errors.push(`workspace ${root}: ${e.message}`); continue; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isDirectory() || e.name.startsWith('.') || WORKSPACE_SKIP.has(e.name)) continue;
      push(slug(e.name), { path: path.join(root, e.name), readOnly: ws.readOnly, deny: ws.deny, autoTasks: ws.autoTasks, approvals: ws.approvals, commands: ws.commands }, 'workspace', root);
    }
  }

  let projects = list;
  if (settings.only && settings.only.length) {
    projects = [];
    for (const item of settings.only) {
      const byName = list.find((p) => p.name.toLowerCase() === String(item).toLowerCase());
      const byPath = fs.existsSync(item) && list.find((p) => same(p.path, path.resolve(item)));
      if (byName || byPath) { projects.push(byName || byPath); continue; }
      if (fs.existsSync(item) && fs.statSync(item).isDirectory()) {
        const problem = folderProblem(path.resolve(item));
        if (problem) { errors.push(`--project ${item}: ${problem}`); continue; }
        projects.push({ name: slug(path.basename(path.resolve(item))), path: path.resolve(item), description: '', deny: globalDeny, tasks: {}, readOnly: !!settings.readOnly, autoTasks: settings.autoTasks !== false, policy: resolvePolicy(top), commands: mergeCommands(topCommands), source: 'flag' });
      } else errors.push(`--project ${item}: not a registered project or an existing folder`);
    }
  }
  // Only the active project can be changed through tether; every other one is a read-only reference. This is the one
  // place that decides it: tools, the sandbox and the instructions all follow the readOnly flag set here.
  const requested = fileCfg.active; // always the file's current value: a deleted `active` must not linger
  // A `tether use` made after this run started (activeSetAt) beats the start-folder default until restart.
  const changedLive = fileCfg.activeSetAt !== undefined && settings.startedAt !== undefined && Number(fileCfg.activeSetAt) > settings.startedAt;
  const picked = pickActive(projects, requested, !!(settings.only && settings.only.length), changedLive ? null : settings.cwd);
  const identity = fileCfg.activeIdentity;
  if (picked.source === 'remembered' && identity?.name === picked.active &&
      !projects.some(p => p.name === picked.active && typeof identity.path === 'string' && same(p.path, identity.path))) {
    picked.active = null;
    picked.source = null;
    picked.error = 'Active project changed. Choose a project again. All projects are read-only.';
  }
  if (picked.error) errors.push(picked.error);
  projects = projects.map((p) => {
    const inactive = !picked.active || p.name !== picked.active;
    const explicitReadOnly = !!p.readOnly;
    return { ...p, inactive, explicitReadOnly, readOnly: explicitReadOnly || inactive };
  });
  return { projects, errors, active: picked.active, activeSource: picked.source };
}

/** The project whose folder holds `cwd` (the deepest one when folders nest), or null. */
function projectAt(projects, cwd) {
  if (!cwd) return null;
  const real = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
  const here = real(cwd);
  let best = null;
  for (const p of projects) {
    const root = real(p.path);
    if (within(here, root) && (!best || root.length > best.root.length)) best = { p, root };
  }
  return best && best.p;
}

/**
 * Which project is active, and where that came from. Order:
 *  1. the folder tether was started in (`cwd`), when it is inside a shared project (deepest match);
 *  2. the remembered `active` config value (setup, `tether use`);
 *  3. a single shared project; otherwise none, so every project is read-only until `tether use <name>`.
 * A remembered name that is not shared means none (and is reported). `cwd` null skips rule 1.
 */
function pickActive(projects, requested, ignoreUnknown = false, cwd = null) {
  const here = projectAt(projects, cwd);
  if (here) return { active: here.name, source: 'cwd', error: null };
  if (typeof requested === 'string' && requested) {
    const hit = projects.find((p) => p.name.toLowerCase() === requested.toLowerCase());
    if (hit) return { active: hit.name, source: 'remembered', error: null };
    if (!ignoreUnknown) return { active: null, source: null, error: `active project "${requested}" is not shared, so every project is read-only. Run: tether use <name>` };
  }
  return projects.length === 1 ? { active: projects[0].name, source: 'only', error: null } : { active: null, source: null, error: null };
}

/** `tether use <name>`: remembers the active project. Throws when the name is not a shared project. */
function setActive(file, name, expectedPath) {
  const hit = editConfig(file, cfg => {
    const { projects } = resolveProjects(cfg, loadSettings(['--config', file]));
    const project = projects.find((p) => p.name.toLowerCase() === String(name).toLowerCase());
    if (!project) throw new Error(`No shared project named "${name}". Shared: ${projects.map((p) => p.name).join(', ') || 'none'}`);
    if (expectedPath && !same(project.path, expectedPath)) throw new Error('Project changed. Open Projects again.');
    cfg.active = project.name;
    cfg.activeIdentity = { name: project.name, path: project.path };
    cfg.activeSetAt = Date.now();
    return project;
  });
  recordProjectUsage(hit.name, path.join(path.dirname(file), 'usage.json'));
  return hit.name;
}

const DEFAULT_USAGE_FILE = path.join(STATE_DIR, 'usage.json');

/** Reads `{ [projectNameLower]: lastUsedMs }` from `usage.json`. Never throws. */
function readProjectUsage(file = DEFAULT_USAGE_FILE) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  return {};
}

/** Records a project's last-used timestamp in `usage.json` (separate from config.json so watch reloads do not fire). */
function recordProjectUsage(name, file = DEFAULT_USAGE_FILE, now = Date.now()) {
  if (!name || typeof name !== 'string') return;
  try {
    const key = name.toLowerCase();
    const cur = readProjectUsage(file);
    if (cur[key] && now - cur[key] < 1000) return; // throttle rapid calls
    cur[key] = now;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cur, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {}
}

/**
 * Sorts projects for `tether list`: inactive projects first (oldest/unused at top -> most recently used closest to the
 * bottom, alphabetical tie-breaker), followed by active projects/sessions at the bottom so no scrolling is required.
 */
function orderProjectsForList(projects, { active = null, liveProjects = new Set(), usage = {} } = {}) {
  const isLive = (p) => (active && p.name.toLowerCase() === String(active).toLowerCase()) || liveProjects.has(p.name.toLowerCase());
  const usedAt = (p) => Number(usage[p.name.toLowerCase()]) || 0;
  const inactive = [];
  const activeList = [];
  for (const p of projects) (isLive(p) ? activeList : inactive).push(p);
  inactive.sort((a, b) => (usedAt(a) - usedAt(b)) || a.name.localeCompare(b.name));
  activeList.sort((a, b) => (usedAt(a) - usedAt(b)) || a.name.localeCompare(b.name));
  return { inactive, active: activeList };
}

module.exports = {
  loadSettings, parseArgs, resolveProjects, pickActive, setActive, readConfigFile, writeConfigFile, editConfig, changeCommandRule, folderProblem, slug,
  readProjectUsage, recordProjectUsage, orderProjectsForList,
  STATE_DIR, DEFAULT_CONFIG_FILE, DEFAULT_USAGE_FILE, BASE_DENY, SETTING_DEFAULTS, TUNNELS, NAME, TASK_NAME,
};
