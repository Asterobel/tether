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
  project: null,
  port: 8787,
  readOnly: false,
  tunnel: 'quick', // quick | named | none
  publicUrl: null, // required for "named"
  cloudflared: 'cloudflared',
  deny: [],
  tasks: {}, // name -> { command, description?, cwd?, timeoutSec? }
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
    else if (a === '--project') out.project = next();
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
  const cfg = { ...DEFAULTS, ...fromFile, ...Object.fromEntries(Object.entries(args).filter(([k]) => k !== 'config')) };
  cfg.configFile = fs.existsSync(file) ? file : null;
  cfg.deny = [...BASE_DENY, ...(cfg.deny || [])];
  validate(cfg);
  return cfg;
}

function validate(cfg) {
  if (!cfg.project) throw new Error('No project folder. Pass --project <folder> or set "project" in the config file.');
  const project = path.resolve(cfg.project);
  if (!fs.existsSync(project) || !fs.statSync(project).isDirectory()) throw new Error(`Project folder not found: ${project}`);
  const forbidden = [path.parse(project).root, os.homedir()].map((p) => path.resolve(p).toLowerCase());
  if (forbidden.includes(project.toLowerCase())) throw new Error('Refusing to share a drive root or your home folder. Point --project at one repository.');
  cfg.project = project;
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) throw new Error('Invalid port');
  if (!['quick', 'named', 'none'].includes(cfg.tunnel)) throw new Error('tunnel must be quick, named or none');
  if (cfg.tunnel === 'named') {
    if (!cfg.publicUrl || !/^https:\/\/[a-z0-9.-]+$/i.test(cfg.publicUrl)) throw new Error('A named tunnel needs publicUrl like https://mcp.example.com (no trailing slash)');
    if (!process.env.NEON_BRIDGE_TUNNEL_TOKEN) throw new Error('A named tunnel needs the NEON_BRIDGE_TUNNEL_TOKEN environment variable');
  }
  if (cfg.publicUrl) cfg.publicUrl = cfg.publicUrl.replace(/\/+$/, '');
  for (const [name, t] of Object.entries(cfg.tasks || {})) {
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(name)) throw new Error(`Task name "${name}" may only use letters, digits, _ . -`);
    if (!t || typeof t.command !== 'string' || !t.command.trim()) throw new Error(`Task "${name}" needs a "command" string`);
  }
}

module.exports = { loadConfig, parseArgs, STATE_DIR, BASE_DENY, DEFAULTS };
