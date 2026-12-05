'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const STATE_DIR = process.env.NEON_BRIDGE_HOME || path.join(os.homedir(), '.neon-bridge');

// Never share these, whatever the project. Projects can add more with "deny" in the config file.
const BASE_DENY = [
  '.git', '**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/*.jks', '**/*.keystore',
  '**/id_rsa*', '**/id_ed25519*', '**/id_ecdsa*', '**/.ssh', '**/.aws', '**/.npmrc', '**/.netrc', '**/.git-credentials',
];

const DEFAULTS = {
  projects: {}, // name -> { path, description?, deny?, tasks?, readOnly? }
  project: null, // single-project shorthand: path (uses top-level tasks)
  port: 8787,
  readOnly: false,
  tunnel: 'quick', // quick | named | none
  publicUrl: null, // required for "named"
  cloudflared: 'cloudflared',
  deny: [], // applies to every project
  tasks: {}, // for the "project" shorthand: name -> { command, description?, cwd?, timeoutSec? }
  approveTasks: true,
  allowedOrigins: ['https://gemini.google.com'],
  maxFileBytes: 2 * 1024 * 1024,
};

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === '--config') out.config = next();
    else if (a === '--project') (out.only = out.only || []).push(next());
    else if (a === '--port') out.port = Number(next());
    else if (a === '--read-only') out.readOnly = true;
    else if (a === '--tunnel') out.tunnel = next();
    else if (a === '--public-url') out.publicUrl = next();
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`Unknown option ${a} (see --help)`);
  }
  return out;
}

function loadConfig(argv) {
  const args = parseArgs(argv);
  if (args.help) return { help: true };
  const file = args.config || path.join(STATE_DIR, 'config.json');
  let fromFile = {};
  if (fs.existsSync(file)) fromFile = JSON.parse(fs.readFileSync(file, 'utf8'));
  else if (args.config) throw new Error(`Config file not found: ${file}`);
  const { only, config: _c, ...flags } = args;
  const cfg = { ...DEFAULTS, ...fromFile, ...flags };
  cfg.configFile = fs.existsSync(file) ? file : null;
  cfg.projects = buildProjects(cfg, only);
  validate(cfg);
  return cfg;
}

const slug = (s) => String(s).replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'project';

/** Normalises "projects", the "project" shorthand and --project flags into [{ name, path, description, deny, tasks, readOnly }]. */
function buildProjects(cfg, only) {
  const defined = {};
  for (const [name, p] of Object.entries(cfg.projects || {})) {
    const spec = typeof p === 'string' ? { path: p } : p;
    if (!spec || typeof spec.path !== 'string') throw new Error(`Project "${name}" needs a "path"`);
    defined[name] = spec;
  }
  if (cfg.project) defined[slug(path.basename(path.resolve(cfg.project)))] = { path: cfg.project, tasks: cfg.tasks };
  let chosen = defined;
  if (only && only.length) {
    // --project picks configured projects by name, or shares a folder ad hoc (no tasks).
    chosen = {};
    for (const item of only) {
      if (Object.prototype.hasOwnProperty.call(defined, item)) chosen[item] = defined[item];
      else if (fs.existsSync(item) && fs.statSync(item).isDirectory()) {
        const match = Object.entries(defined).find(([, d]) => path.resolve(d.path).toLowerCase() === path.resolve(item).toLowerCase());
        if (match) chosen[match[0]] = match[1];
        else chosen[slug(path.basename(path.resolve(item)))] = { path: item };
      } else throw new Error(`--project ${item}: not a configured project name or an existing folder. Configured: ${Object.keys(defined).join(', ') || 'none'}`);
    }
  }
  return Object.entries(chosen).map(([name, p]) => ({
    name,
    path: p.path,
    description: typeof p.description === 'string' ? p.description : '',
    deny: [...BASE_DENY, ...(cfg.deny || []), ...(p.deny || [])],
    tasks: p.tasks || {},
    readOnly: !!(cfg.readOnly || p.readOnly),
  }));
}

function validate(cfg) {
  if (!cfg.projects.length) throw new Error('No projects. Add "projects" to the config file or pass --project <folder>.');
  const seen = new Set();
  for (const p of cfg.projects) {
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(p.name)) throw new Error(`Project name "${p.name}" may only use letters, digits, _ . -`);
    const project = path.resolve(p.path);
    if (!fs.existsSync(project) || !fs.statSync(project).isDirectory()) throw new Error(`Project "${p.name}": folder not found: ${project}`);
    const forbidden = [path.parse(project).root, os.homedir()].map((x) => path.resolve(x).toLowerCase());
    if (forbidden.includes(project.toLowerCase())) throw new Error(`Project "${p.name}": refusing to share a drive root or your home folder. Point it at one repository.`);
    if (seen.has(project.toLowerCase())) throw new Error(`Folder ${project} is listed twice`);
    seen.add(project.toLowerCase());
    p.path = project;
    for (const [name, t] of Object.entries(p.tasks)) {
      if (!/^[A-Za-z0-9_.-]{1,40}$/.test(name)) throw new Error(`Task name "${name}" may only use letters, digits, _ . -`);
      if (!t || typeof t.command !== 'string' || !t.command.trim()) throw new Error(`Task "${name}" in "${p.name}" needs a "command" string`);
    }
  }
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) throw new Error('Invalid port');
  if (!['quick', 'named', 'none'].includes(cfg.tunnel)) throw new Error('tunnel must be quick, named or none');
  if (cfg.tunnel === 'named') {
    if (!cfg.publicUrl || !/^https:\/\/[a-z0-9.-]+$/i.test(cfg.publicUrl)) throw new Error('A named tunnel needs publicUrl like https://mcp.example.com (no trailing slash)');
    if (!process.env.NEON_BRIDGE_TUNNEL_TOKEN) throw new Error('A named tunnel needs the NEON_BRIDGE_TUNNEL_TOKEN environment variable');
  }
  if (cfg.publicUrl) cfg.publicUrl = cfg.publicUrl.replace(/\/+$/, '');
}

module.exports = { loadConfig, parseArgs, buildProjects, STATE_DIR, BASE_DENY, DEFAULTS };
