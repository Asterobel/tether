'use strict';
// Authoritative CLI command engine shared by external terminal invocations (`tether.js`)
// and in-session Settings command entry (`lib/palette.js`).
// Single source of truth for tokenization, command specs, flag validation, operation-level
// security classification, contextual Details, lightweight completion, and structured execution.
const fs = require('fs');
const { rmSync } = require('./winfs');
const path = require('path');
const cp = require('child_process');
const {
  loadSettings, resolveProjects, setActive, readConfigFile, editConfig, changeCommandRule, folderProblem, slug,
  readProjectUsage, orderProjectsForList,
  STATE_DIR, DEFAULT_CONFIG_FILE, NAME, TUNNELS,
} = require('./config');
const { VERSION } = require('./server');
const { inspectInstallation } = require('./update');
const cmdRules = require('./commands');
const { ACTIONS, MODES, VALUES, resolvePolicy, describe, commandPolicyLabel } = require('./policy');
const { defaultSandbox } = require('./sandbox');
const banner = require('./banner');
const skillsLib = require('./skills');
const supervisorLib = require('./supervisor');
const { stripControl } = require('./termsafe');
const hubLib = require('./hub');
const { createTheme, GLYPHS, kv } = require('./ui');

const ROOT_DIR = path.resolve(__dirname, '..');

class CliError extends Error {
  constructor(message, exitCode = 2) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

const cleanPath = (p) => path.resolve(String(p).trim().replace(/^["']|["']$/g, ''));
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const specPath = (p) => (typeof p === 'string' ? p : p && p.path) || '';

function buildHelpText() {
  return `Tether (${VERSION}): share your project folders with Gemini (web) as a custom MCP app.

  tether                          Start sharing (the first run opens setup)
  tether setup                    Guided setup: what to share, and how Gemini reaches your PC (compares the options)
  tether add [folder] [options]   Share a project folder (no folder: pick one)   --name <name> --read-only --description "<text>"
  tether add-workspace [folder]   Share every subfolder of a folder, including ones you create later   [--read-only]
  tether remove <name|folder>     Stop sharing a project or workspace
  tether status                   Show the running hub, sessions, install diagnostics, config and audit paths
  tether usage [--session|--tools|--json|--reset]
                                       Show local MCP usage, exact payload bytes, batch savings and estimated payload tokens
  tether doctor                   Run installation, launcher, sandbox and update-recovery diagnostics
  tether --version, -v            Print the installed version and exit
  tether list                     Show what is shared (sorted by recent use; active sessions at the bottom)
  tether sessions                 Show open tether terminals and their session URLs (same domain, no extra subdomains)
  tether use <name>               Make a project the active one: the only project Gemini can change; the rest are read-only
  tether supervise <watch|send|answer|pause|resume|status|reports|report> [--session <id>]
                                       Supervise a running tether session over loopback (never tunneled)
  tether skills [list|select|enable <name|--all>|disable <name|--all>|on|off]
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
}

const HELP = buildHelpText();

const START_FLAGS = new Set([
  '--project', '--read-only', '--session', '--isolated', '--port', '--tunnel', '--public-url', '--hub-daemon',
]);

/** True when Settings input has entered explicit Tether CLI command mode (`tether ...`). */
function isCliInput(raw) {
  return /^tether /i.test(String(raw || ''));
}

/**
 * Deterministic CLI argument tokenizer.
 * - Preserves Windows backslashes literally (never treats `\c`, `\t`, `\n`, `\u` as escape sequences).
 * - Inside double quotes `"..."`, `\"` escapes a literal double quote (using standard 2n / 2n+1 backslash counting
 *   directly before `"` so `"D:\dir"` stays `D:\dir` and `"say \"hi\""` becomes `say "hi"`).
 * - Inside single quotes `'...'`, every character is literal until the closing `'`.
 * - Preserves empty quoted arguments (`""`, `''`).
 * - Never performs shell expansion, env-var expansion, globbing, command substitution, or chaining.
 */
function tokenizeCli(line) {
  const s = String(line == null ? '' : line);
  const tokens = [];
  let i = 0;
  const n = s.length;

  while (i < n) {
    while (i < n && /\s/.test(s[i])) i++;
    if (i >= n) break;
    const start = i;
    let value = '';
    let quoted = false;
    let quoteChar = '';

    while (i < n && !/\s/.test(s[i])) {
      const ch = s[i];
      if (ch === '"' || ch === "'") {
        quoted = true;
        quoteChar = ch;
        i++;
        let closed = false;
        while (i < n) {
          const cur = s[i];
          if (ch === '"' && cur === '\\') {
            let bs = 0;
            while (i < n && s[i] === '\\') { bs++; i++; }
            if (i < n && s[i] === '"') {
              value += '\\'.repeat(Math.floor(bs / 2));
              if (bs % 2 === 1) {
                value += '"';
                i++;
              } else {
                closed = true;
                i++;
                break;
              }
            } else {
              value += '\\'.repeat(bs);
            }
            continue;
          }
          if (cur === ch) {
            closed = true;
            i++;
            break;
          }
          value += cur;
          i++;
        }
        if (!closed) {
          return {
            ok: false,
            error: `Unclosed ${ch === '"' ? 'double' : 'single'} quote.`,
            tokens,
            args: tokens.map((t) => t.value),
            trailingSpace: false,
          };
        }
      } else {
        value += ch;
        i++;
      }
    }
    tokens.push({ value, raw: s.slice(start, i), start, end: i, quoted, quoteChar });
  }

  return {
    ok: true,
    error: '',
    tokens,
    args: tokens.map((t) => t.value),
    trailingSpace: /\s$/.test(s),
  };
}

/** Parses flags according to `spec` (`{ '--flag': 'bool' | 'value' }`). Returns `{ ok, flags, error }`. */
function parseFlags(argv, spec = {}, { allowGlobalConfig = false } = {}) {
  const out = { _: [] };
  let configOverride = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (allowGlobalConfig && a === '--config') {
      if (i + 1 >= argv.length) return { ok: false, error: '--config needs a value', flags: out, configOverride };
      configOverride = argv[++i];
      continue;
    }
    if (spec[a] === 'bool') {
      out[a.slice(2)] = true;
    } else if (spec[a] === 'value') {
      if (i + 1 >= argv.length) return { ok: false, error: `${a} needs a value`, flags: out, configOverride };
      out[a.slice(2)] = argv[++i];
    } else if (a.startsWith('--') || (a.length > 1 && a.startsWith('-') && !/^-\d/.test(a))) {
      return { ok: false, error: `Unknown option ${a}`, flags: out, configOverride };
    } else {
      out._.push(a);
    }
  }
  return { ok: true, error: '', flags: out, configOverride };
}

/** Extract `--config <file>` anywhere in subcommand argv, preserving existing external CLI semantics. */
function extractConfigArg(argv, defaultFile = DEFAULT_CONFIG_FILE) {
  const rest = argv.slice();
  const i = rest.indexOf('--config');
  if (i >= 0) {
    if (!rest[i + 1]) throw new CliError('--config needs a value');
    const file = path.resolve(rest[i + 1]);
    rest.splice(i, 2);
    return { file, args: rest, explicitConfig: true };
  }
  return { file: defaultFile, args: rest, explicitConfig: false };
}

const COMMAND_SPECS = [
  {
    name: 'add',
    title: 'Add',
    description: 'Registers a folder with Tether.',
    usage: 'tether add [folder] [--name <name>] [--read-only] [--description "<text>"]',
    flags: { '--name': 'value', '--description': 'value', '--read-only': 'bool' },
    options: ['--name <name>', '--read-only', '--description "<text>"'],
  },
  {
    name: 'add-workspace',
    title: 'Add Workspace',
    description: 'Shares every subfolder of a directory as a project.',
    usage: 'tether add-workspace [folder] [--read-only]',
    flags: { '--read-only': 'bool' },
    options: ['--read-only'],
  },
  {
    name: 'remove',
    title: 'Remove',
    description: 'Stops sharing a project or workspace.',
    usage: 'tether remove <name|folder>',
    flags: {},
    options: [],
    positionalKind: 'projectOrWorkspace',
  },
  {
    name: 'list',
    title: 'List',
    description: 'Shows shared projects, active sessions, tunnel, and approvals.',
    usage: 'tether list',
    flags: {},
    options: [],
  },
  {
    name: 'sessions',
    title: 'Sessions',
    description: 'Shows open Tether terminals and their session URLs.',
    usage: 'tether sessions',
    flags: {},
    options: [],
  },
  {
    name: 'status',
    title: 'Status',
    description: 'Shows runtime, install, sandbox, hub, session, and file paths.',
    usage: 'tether status',
    flags: {},
    options: [],
  },
  {
    name: 'usage',
    title: 'Usage',
    description: 'Shows local MCP requests, tool counts, exact payload bytes, batch savings, and estimated payload tokens.',
    usage: 'tether usage [--session] [--tools] [--json] [--reset]',
    flags: { '--session': 'bool', '--tools': 'bool', '--json': 'bool', '--reset': 'bool' },
    options: ['--session', '--tools', '--json', '--reset'],
  },
  {
    name: 'doctor',
    title: 'Doctor',
    description: 'Runs installation, launcher, sandbox, and update-recovery diagnostics.',
    usage: 'tether doctor',
    flags: {},
    options: [],
  },
  {
    name: 'use',
    title: 'Use Project',
    description: 'Makes one project active and writable; all others become read-only.',
    usage: 'tether use <name>',
    flags: {},
    options: [],
    positionalKind: 'project',
  },
  {
    name: 'mode',
    title: 'Approval Mode',
    description: 'Sets the global approval mode to ask or auto.',
    usage: 'tether mode <ask|auto>',
    subcommands: ['ask', 'auto'],
    flags: {},
    options: [],
  },
  {
    name: 'approvals',
    title: 'Approvals',
    description: 'Views or updates per-action approval policies.',
    usage: 'tether approvals [<action> <ask|auto|deny>] [--project <name>]',
    subcommands: Object.keys(ACTIONS),
    flags: { '--project': 'value' },
    options: ['--project <name>'],
  },
  {
    name: 'commands',
    title: 'Commands',
    description: 'Views or modifies saved run_command allow and deny rules.',
    usage: 'tether commands [allow|deny|remove "<rule>"] [--project <name>] [--force]',
    subcommands: ['allow', 'deny', 'remove'],
    flags: { '--project': 'value', '--force': 'bool' },
    options: ['--project <name>', '--force'],
  },
  {
    name: 'skills',
    title: 'Skills',
    description: 'Lists, selects, enables, or disables SKILL.md folders; on/off is a master switch that keeps your selection.',
    usage: 'tether skills [list|select|enable <name|--all>|disable <name|--all>|on|off]',
    subcommands: ['list', 'select', 'enable', 'disable', 'on', 'off'],
    flags: {},
    options: ['--all'],
  },
  {
    name: 'sandbox',
    title: 'Sandbox',
    description: 'Verifies or removes Windows sandbox project ACLs and temp folders.',
    usage: 'tether sandbox <check|remove> [--project <name>]',
    subcommands: ['check', 'remove'],
    flags: { '--project': 'value' },
    options: ['--project <name>'],
  },
  {
    name: 'supervise',
    title: 'Supervise',
    description: 'Sends notes, answers, pause/resume, or reads status and reports.',
    usage: 'tether supervise <status|pause|resume|send|answer|reports|report|watch> [--session <id>]',
    subcommands: ['status', 'pause', 'resume', 'send', 'answer', 'reports', 'report', 'watch'],
    flags: { '--session': 'value', '--sender': 'value', '--since': 'value', '--all': 'bool', '--json': 'bool', '--stop': 'bool' },
    options: ['--session <id>', '--since <n>', '--stop', '--json', '--all'],
  },
  {
    name: 'tunnel',
    title: 'Tunnel',
    description: 'Sets the tunnel provider and optional public URL.',
    usage: `tether tunnel <${TUNNELS.join('|')}> [https://url]`,
    subcommands: TUNNELS.slice(),
    flags: {},
    options: [],
  },
  {
    name: 'name',
    title: 'App Name',
    description: 'Sets the app display name shown in connected clients.',
    usage: 'tether name <text>',
    flags: {},
    options: [],
  },
  {
    name: 'revoke',
    title: 'Revoke Apps',
    description: 'Signs out every connected app and removes stored OAuth tokens.',
    usage: 'tether revoke',
    flags: {},
    options: [],
  },
  {
    name: 'setup',
    title: 'Setup',
    description: 'Opens the guided setup flow.',
    usage: 'tether setup',
    flags: {},
    options: [],
  },
  {
    name: 'help',
    title: 'Help',
    description: 'Shows the Tether CLI command reference.',
    usage: 'tether help',
    flags: {},
    options: [],
  },
];

const SPEC_BY_NAME = new Map(COMMAND_SPECS.map((s) => [s.name, s]));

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

function addWorkspace(file, folderArg, opts = {}) {
  const folder = cleanPath(folderArg);
  const problem = folderProblem(folder);
  if (problem) throw new Error(`${folder}: ${problem}`);
  return editConfig(file, (cfg) => {
    cfg.workspaces = cfg.workspaces || [];
    if (cfg.workspaces.some((w) => samePath(specPath(w), folder))) return 'Already shared as a workspace.';
    cfg.workspaces.push(opts['read-only'] ? { path: folder, readOnly: true } : folder);
    return `Every subfolder of ${folder} is now shared as a project${opts['read-only'] ? ' (read-only)' : ''}, including folders you create later.`;
  });
}

function helpForSpec(spec) {
  if (!spec) return HELP;
  const lines = [
    `${spec.title}: ${spec.description}`,
    '',
    `Usage: ${spec.usage}`,
  ];
  if (spec.subcommands && spec.subcommands.length) {
    lines.push(`Subcommands: ${spec.subcommands.join(', ')}`);
  }
  if (spec.options && spec.options.length) {
    lines.push(`Options: ${spec.options.join('  ')}`);
  }
  return lines.join('\n');
}

/**
 * Parses and inspects a `tether ...` command line for both in-session Details/authorization and execution.
 * Performs ZERO filesystem writes and ZERO network calls.
 */
function inspectCliLine(rawLine, { inSession = true, configFile = DEFAULT_CONFIG_FILE } = {}) {
  const raw = String(rawLine || '');
  const tok = tokenizeCli(raw);
  if (!tok.ok) {
    return {
      ok: false,
      valid: false,
      raw,
      title: 'Command',
      description: 'Enter a Tether CLI command.',
      error: tok.error,
      category: 'invalid',
      requiresReview: false,
      summaryRows: [],
      usage: 'tether <command> [args] [options]',
      options: [],
    };
  }
  let argv = tok.args.slice();
  if (argv.length && argv[0].toLowerCase() === 'tether') argv = argv.slice(1);
  if (!argv.length) {
    return {
      ok: true,
      valid: false,
      incomplete: true,
      raw,
      argv,
      title: 'Tether CLI',
      description: 'Run any supported Tether CLI command without leaving this session.',
      usage: 'tether <command> [args] [options]',
      options: COMMAND_SPECS.map((s) => s.name),
      summaryRows: [],
      category: 'incomplete',
      requiresReview: false,
      error: '',
    };
  }

  const first = argv[0];
  const restAll = argv.slice(1);

  if (first === '--version' || first === '-v') {
    if (restAll.length) {
      return {
        ok: false, valid: false, raw, argv, command: '--version',
        title: 'Version', description: 'Print the installed Tether version.',
        error: `${first} does not accept extra arguments.`,
        category: 'invalid', requiresReview: false, summaryRows: [], usage: 'tether --version', options: [],
      };
    }
    return {
      ok: true, valid: true, raw, argv, command: '--version', args: [],
      title: 'Version', description: 'Prints the installed Tether version.',
      usage: 'tether --version', options: [], summaryRows: [['Version', VERSION]],
      category: 'read', requiresReview: false, error: '',
    };
  }

  if (first === '--help' || first === '-h' || first === 'help') {
    const targetName = restAll[0];
    const targetSpec = targetName ? SPEC_BY_NAME.get(targetName) : null;
    if (targetName && !targetSpec) {
      return {
        ok: false, valid: false, raw, argv, command: 'help',
        title: 'Help', description: 'Shows Tether CLI help.',
        error: `Unknown command "${targetName}".`,
        category: 'invalid', requiresReview: false, summaryRows: [], usage: 'tether help [command]', options: [],
      };
    }
    return {
      ok: true, valid: true, raw, argv, command: 'help', args: targetName ? [targetName] : [],
      title: targetSpec ? `${targetSpec.title} Help` : 'Help',
      description: targetSpec ? `Shows syntax and options for tether ${targetSpec.name}.` : 'Shows the Tether CLI command reference.',
      usage: targetSpec ? targetSpec.usage : 'tether help [command]',
      options: targetSpec ? targetSpec.options : [],
      summaryRows: targetSpec ? [['Command', `tether ${targetSpec.name}`]] : [],
      category: 'read', requiresReview: false, error: '',
    };
  }

  if (first.startsWith('-')) {
    if (inSession && START_FLAGS.has(first)) {
      return {
        ok: true, valid: false, unsupported: true, raw, argv, command: first,
        title: 'Start Session',
        description: 'Launches a new Tether server process.',
        error: 'Cannot start another Tether session from inside a running session. Run this in a separate terminal.',
        category: 'unsupported', requiresReview: false, summaryRows: [], usage: 'tether [start options]', options: [],
      };
    }
    const flagMatches = ['--help', '--version'].filter((f) => f.startsWith(first.toLowerCase()));
    if (!restAll.length && flagMatches.length) {
      return {
        ok: true, valid: false, incomplete: true, raw, argv, command: first,
        title: 'Commands', description: '', matches: flagMatches,
        category: 'incomplete', requiresReview: false, summaryRows: [], usage: 'tether <command> [args] [options]', options: flagMatches, error: '',
      };
    }
    return {
      ok: false, valid: false, raw, argv, command: first,
      title: 'Unknown Option', description: 'Unrecognized CLI option.',
      error: `Invalid option: ${first}`,
      expected: '--version or --help',
      category: 'invalid', requiresReview: false, summaryRows: [], usage: 'tether help', options: [],
    };
  }

  const spec = SPEC_BY_NAME.get(first);
  if (!spec) {
    const low = first.toLowerCase();
    const prefixMatches = COMMAND_SPECS.map((s) => s.name).filter((n) => n.startsWith(low)).sort((a, b) => a.localeCompare(b));
    if (!restAll.length && prefixMatches.length) {
      return {
        ok: true, valid: false, incomplete: true, raw, argv, command: first,
        title: 'Commands', description: '', matches: prefixMatches,
        category: 'incomplete', requiresReview: false, summaryRows: [], usage: 'tether <command> [args] [options]', options: prefixMatches, error: '',
      };
    }
    const suggestions = COMMAND_SPECS.map((s) => s.name).filter((n) => n.startsWith(low) || n.includes(low));
    return {
      ok: false, valid: false, raw, argv, command: first,
      title: 'Unknown Command',
      description: suggestions.length ? `Did you mean: ${suggestions.slice(0, 4).join(', ')}?` : 'Not a recognized Tether CLI command.',
      error: `Unknown command: ${first}`,
      category: 'invalid', requiresReview: false, summaryRows: [], usage: 'tether help', options: suggestions,
    };
  }

  // Command-specific help: `tether <cmd> --help` or `-h`
  if (restAll.includes('--help') || restAll.includes('-h')) {
    return {
      ok: true, valid: true, raw, argv, command: 'help', args: [spec.name],
      title: `${spec.title} Help`,
      description: spec.description,
      usage: spec.usage,
      options: spec.options,
      summaryRows: [['Command', `tether ${spec.name}`]],
      category: 'read', requiresReview: false, error: '',
    };
  }

  // Pull optional `--config <file>` out cleanly before command-specific parsing.
  let cleanArgs = restAll.slice();
  let effectiveConfig = configFile;
  let explicitConfig = false;
  const cfgIdx = cleanArgs.indexOf('--config');
  if (cfgIdx >= 0) {
    if (cfgIdx + 1 >= cleanArgs.length) {
      return {
        ok: false, valid: false, raw, argv, command: spec.name,
        title: spec.title, description: spec.description,
        error: '--config needs a value.', category: 'invalid', requiresReview: false,
        summaryRows: [], usage: spec.usage, options: spec.options,
      };
    }
    effectiveConfig = path.resolve(cleanArgs[cfgIdx + 1]);
    explicitConfig = true;
    cleanArgs.splice(cfgIdx, 2);
  }

  const base = {
    ok: true,
    valid: true,
    raw,
    argv,
    command: spec.name,
    args: cleanArgs,
    configFile: effectiveConfig,
    explicitConfig,
    title: spec.title,
    description: spec.description,
    usage: spec.usage,
    options: spec.options,
    summaryRows: [],
    category: 'read',
    requiresReview: false,
    reviewTitle: '',
    reviewSummary: '',
    confirmLabel: 'Run Command',
    securityNote: '',
    requiresRestart: false,
    error: '',
  };

  switch (spec.name) {
    case 'list':
    case 'sessions':
    case 'status':
    case 'doctor': {
      if (cleanArgs.length) {
        return { ...base, valid: false, category: 'invalid', error: `${spec.name} does not accept extra arguments. Usage: ${spec.usage}` };
      }
      return { ...base, category: 'read' };
    }

    case 'usage': {
      const pf = parseFlags(cleanArgs, spec.flags);
      if (!pf.ok) return { ...base, valid: false, category: 'invalid', error: pf.error };
      if (pf.flags._.length) {
        return { ...base, valid: false, category: 'invalid', error: `Unexpected argument: ${pf.flags._[0]}. Usage: ${spec.usage}` };
      }
      const rows = [];
      if (pf.flags.reset) rows.push(['Action', 'Reset stored local usage metrics']);
      else {
        const view = [pf.flags.session ? 'Sessions' : '', pf.flags.tools ? 'Tools' : '', pf.flags.json ? 'JSON' : ''].filter(Boolean).join(', ') || 'Summary';
        rows.push(['View', view]);
      }
      return {
        ...base,
        flags: pf.flags,
        category: pf.flags.reset ? 'security' : 'read',
        summaryRows: rows,
      };
    }

    case 'setup': {
      if (cleanArgs.length) {
        return { ...base, valid: false, category: 'invalid', error: `Usage: ${spec.usage}` };
      }
      return { ...base, category: 'interactive', summaryRows: [['Action', 'Open Guided Setup']] };
    }

    case 'add': {
      const pf = parseFlags(cleanArgs, spec.flags);
      if (!pf.ok) return { ...base, valid: false, category: 'invalid', error: pf.error };
      if (pf.flags._.length > 1) return { ...base, valid: false, category: 'invalid', error: `Usage: ${spec.usage}` };
      if (!pf.flags._.length) {
        return {
          ...base,
          flags: pf.flags,
          category: 'interactive',
          summaryRows: [['Action', 'Open File Browser'], ['Access', pf.flags['read-only'] ? 'Read-Only' : 'Read-Write']],
        };
      }
      const folder = cleanPath(pf.flags._[0]);
      const rows = [
        ['Path', folder],
        ['Access', pf.flags['read-only'] ? 'Read-Only' : 'Read-Write'],
      ];
      if (pf.flags.name) rows.push(['Name', pf.flags.name]);
      if (pf.flags.description) rows.push(['Description', pf.flags.description]);
      return { ...base, flags: pf.flags, category: 'config', summaryRows: rows };
    }

    case 'add-workspace': {
      const pf = parseFlags(cleanArgs, spec.flags);
      if (!pf.ok) return { ...base, valid: false, category: 'invalid', error: pf.error };
      if (pf.flags._.length > 1) return { ...base, valid: false, category: 'invalid', error: `Usage: ${spec.usage}` };
      if (!pf.flags._.length) {
        return {
          ...base,
          flags: pf.flags,
          category: 'interactive',
          summaryRows: [['Action', 'Open File Browser'], ['Access', pf.flags['read-only'] ? 'Read-Only' : 'Read-Write']],
        };
      }
      const folder = cleanPath(pf.flags._[0]);
      return {
        ...base,
        flags: pf.flags,
        category: 'config',
        summaryRows: [['Workspace', folder], ['Access', pf.flags['read-only'] ? 'Read-Only' : 'Read-Write']],
      };
    }

    case 'remove': {
      const pf = parseFlags(cleanArgs, {});
      if (!pf.ok) return { ...base, valid: false, category: 'invalid', error: pf.error };
      if (pf.flags._.length === 0) return { ...base, valid: false, incomplete: true, category: 'incomplete', error: '' };
      if (pf.flags._.length > 1) return { ...base, valid: false, category: 'invalid', error: `Unexpected argument: ${pf.flags._[1]}`, expected: 'one project name or folder path' };
      return { ...base, flags: pf.flags, category: 'config', summaryRows: [['Target', pf.flags._[0]]] };
    }

    case 'use': {
      const pf = parseFlags(cleanArgs, {});
      if (!pf.ok) return { ...base, valid: false, category: 'invalid', error: pf.error };
      if (pf.flags._.length === 0) return { ...base, valid: false, incomplete: true, category: 'incomplete', error: '' };
      if (pf.flags._.length > 1) return { ...base, valid: false, category: 'invalid', error: `Unexpected argument: ${pf.flags._[1]}`, expected: 'one project name' };
      return { ...base, flags: pf.flags, category: 'config', summaryRows: [['Active', pf.flags._[0]]] };
    }

    case 'mode': {
      const pf = parseFlags(cleanArgs, {});
      if (!pf.ok) return { ...base, valid: false, category: 'invalid', error: pf.error };
      if (pf.flags._.length === 0) {
        return { ...base, valid: false, incomplete: true, matches: Object.keys(MODES), category: 'incomplete', error: '' };
      }
      const m = pf.flags._[0];
      if (pf.flags._.length === 1 && !(m in MODES)) {
        const subMatches = Object.keys(MODES).filter((k) => k.startsWith(m.toLowerCase()));
        if (subMatches.length) {
          return { ...base, valid: false, incomplete: true, matches: subMatches, category: 'incomplete', error: '' };
        }
        return { ...base, valid: false, category: 'invalid', error: `Invalid mode: ${m}`, expected: 'ask or auto' };
      }
      if (pf.flags._.length > 1) {
        return { ...base, valid: false, category: 'invalid', error: `Unexpected argument: ${pf.flags._[1]}`, expected: 'ask or auto' };
      }
      if (m === 'auto') {
        return {
          ...base,
          flags: pf.flags,
          category: 'security',
          requiresReview: true,
          reviewTitle: 'Review Command',
          reviewSummary: 'Enables Auto approval mode globally (commits, pushes, merges, tasks, and sandboxed commands run without confirmation).',
          confirmLabel: 'Enable Auto Approval',
          securityNote: 'Relaxes approval prompts globally. Requires review.',
          summaryRows: [['Mode', 'Auto'], ['Scope', 'Global']],
        };
      }
      return { ...base, flags: pf.flags, category: 'config', summaryRows: [['Mode', 'Ask'], ['Scope', 'Global']] };
    }

    case 'approvals': {
      const pf = parseFlags(cleanArgs, spec.flags);
      if (!pf.ok) return { ...base, valid: false, category: 'invalid', error: pf.error };
      if (!pf.flags._.length) {
        return { ...base, flags: pf.flags, category: 'read', summaryRows: [['Scope', pf.flags.project ? `Project ${pf.flags.project}` : 'Global']] };
      }
      const [action, value] = pf.flags._;
      const actionNames = Object.keys(ACTIONS);
      if (!(action in ACTIONS)) {
        const subMatches = pf.flags._.length === 1 ? actionNames.filter((a) => a.startsWith(action.toLowerCase())) : [];
        if (subMatches.length) return { ...base, valid: false, incomplete: true, matches: subMatches, category: 'incomplete', error: '' };
        return { ...base, valid: false, category: 'invalid', error: `Invalid action: ${action}`, expected: actionNames.join(', ') };
      }
      if (pf.flags._.length === 1) {
        return { ...base, valid: false, incomplete: true, matches: VALUES.slice(), category: 'incomplete', error: '' };
      }
      if (!VALUES.includes(value)) {
        const valMatches = pf.flags._.length === 2 ? VALUES.filter((v) => v.startsWith(value.toLowerCase())) : [];
        if (valMatches.length) return { ...base, valid: false, incomplete: true, matches: valMatches, category: 'incomplete', error: '' };
        return { ...base, valid: false, category: 'invalid', error: `Invalid policy: ${value}`, expected: 'ask, auto, or deny' };
      }
      if (pf.flags._.length > 2) {
        return { ...base, valid: false, category: 'invalid', error: `Unexpected argument: ${pf.flags._[2]}`, expected: 'action and policy (ask, auto, or deny)' };
      }
      const scope = pf.flags.project ? `Project ${pf.flags.project}` : 'Global';
      const rows = [['Action', action], ['Policy', value[0].toUpperCase() + value.slice(1)], ['Scope', scope]];
      if (value === 'auto') {
        return {
          ...base,
          flags: pf.flags,
          category: 'security',
          requiresReview: true,
          reviewTitle: 'Review Command',
          reviewSummary: `Sets "${action}" approval policy to auto (${scope}), allowing that action without confirmation.`,
          confirmLabel: 'Allow Auto Policy',
          securityNote: `Relaxes "${action}" confirmation requirement. Requires review.`,
          summaryRows: rows,
        };
      }
      return { ...base, flags: pf.flags, category: 'config', summaryRows: rows };
    }

    case 'commands': {
      const [sub, ...rest] = cleanArgs;
      if (!sub) {
        return { ...base, category: 'read', summaryRows: [['Scope', 'Built-in & Saved Rules']] };
      }
      if (!['allow', 'deny', 'remove'].includes(sub)) {
        const subMatches = !rest.length ? ['allow', 'deny', 'remove'].filter((s) => s.startsWith(sub.toLowerCase())) : [];
        if (subMatches.length) return { ...base, valid: false, incomplete: true, matches: subMatches, category: 'incomplete', error: '' };
        return { ...base, valid: false, category: 'invalid', error: `Invalid subcommand: ${sub}`, expected: 'allow, deny, or remove' };
      }
      const pf = parseFlags(rest, spec.flags);
      if (!pf.ok) return { ...base, valid: false, category: 'invalid', error: pf.error };
      if (pf.flags._.length === 0) {
        return { ...base, valid: false, category: 'invalid', error: 'Missing required argument: <rule>', expected: 'a quoted command rule, e.g. "npm test"' };
      }
      if (pf.flags._.length > 1) {
        return { ...base, valid: false, category: 'invalid', error: `Unexpected argument: ${pf.flags._[1]}`, expected: 'one quoted command rule' };
      }
      const rule = pf.flags._[0].trim();
      const problem = cmdRules.ruleProblem(rule);
      if (problem) return { ...base, valid: false, category: 'invalid', error: `Bad rule: ${problem}` };
      if (sub === 'allow' && cmdRules.dangerousPrefix(rule) && !pf.flags.force) {
        return {
          ...base,
          valid: false,
          category: 'invalid',
          error: `"${rule}" is a broad interpreter/shell prefix. Use an exact command or pass --force.`,
        };
      }
      const scope = pf.flags.project ? `Project ${pf.flags.project}` : 'All Projects';
      const rows = [['Action', sub[0].toUpperCase() + sub.slice(1)], ['Command', rule], ['Scope', scope]];
      if (pf.flags.force) rows.push(['Force', 'Yes']);
      if (sub === 'allow') {
        return {
          ...base,
          subcommand: sub,
          flags: pf.flags,
          rule,
          category: 'security',
          requiresReview: true,
          reviewTitle: 'Review Command',
          reviewSummary: `Saves allow rule "${rule}" (${scope})${pf.flags.force ? ' with --force' : ''}, permitting matching commands without confirmation.`,
          confirmLabel: 'Save Allow Rule',
          securityNote: pf.flags.force
            ? 'Broad --force allow rule permits arbitrary invocations through this launcher. Requires review.'
            : 'Permits matching commands without prompting. Requires review.',
          summaryRows: rows,
        };
      }
      return { ...base, subcommand: sub, flags: pf.flags, rule, category: 'config', summaryRows: rows };
    }

    case 'skills': {
      const [sub, ...rest] = cleanArgs;
      if (!sub || sub === 'list') {
        if (rest.length) return { ...base, valid: false, category: 'invalid', error: `Unexpected argument: ${rest[0]}`, expected: 'no additional arguments for list' };
        return { ...base, subcommand: 'list', category: 'read', summaryRows: [['Action', 'List Skills']] };
      }
      if (sub === 'select') {
        if (rest.length) return { ...base, valid: false, category: 'invalid', error: `Unexpected argument: ${rest[0]}`, expected: 'no additional arguments for select' };
        return { ...base, subcommand: 'select', category: 'interactive', summaryRows: [['Action', 'Open Skills Selector']] };
      }
      if (sub === 'on' || sub === 'off') {
        if (rest.length) return { ...base, valid: false, category: 'invalid', error: `Unexpected argument: ${rest[0]}`, expected: `no additional arguments for ${sub}` };
        return { ...base, subcommand: sub, category: 'config', summaryRows: [['Action', sub === 'on' ? 'Turn Skills On' : 'Turn Skills Off']] };
      }
      if (sub === 'enable' || sub === 'disable') {
        if (rest.length === 0) return { ...base, valid: false, incomplete: true, category: 'incomplete', error: '' };
        if (rest.length > 1) return { ...base, valid: false, category: 'invalid', error: `Unexpected argument: ${rest[1]}`, expected: 'one skill name or --all' };
        const target = rest[0];
        const rows = [['Action', sub === 'enable' ? 'Enable' : 'Disable'], ['Skill', target === '--all' ? 'All Discovered Skills' : target]];
        if (sub === 'enable' && target === '--all') {
          return {
            ...base,
            subcommand: sub,
            target,
            category: 'security',
            requiresReview: true,
            reviewTitle: 'Review Command',
            reviewSummary: 'Enables all discovered SKILL.md folders for connected AI clients.',
            confirmLabel: 'Enable All Skills',
            securityNote: 'Grants access to every discovered skill folder. Requires review.',
            summaryRows: rows,
          };
        }
        return { ...base, subcommand: sub, target, category: 'config', summaryRows: rows };
      }
      const subMatches = !rest.length ? ['list', 'select', 'enable', 'disable', 'on', 'off'].filter((s) => s.startsWith(sub.toLowerCase())) : [];
      if (subMatches.length) return { ...base, valid: false, incomplete: true, matches: subMatches, category: 'incomplete', error: '' };
      return { ...base, valid: false, category: 'invalid', error: `Invalid subcommand: ${sub}`, expected: 'list, select, enable, disable, on, or off' };
    }

    case 'sandbox': {
      const [sub, ...rest] = cleanArgs;
      if (!sub) return { ...base, valid: false, incomplete: true, matches: ['check', 'remove'], category: 'incomplete', error: '' };
      if (sub === 'check') {
        if (rest.length) return { ...base, valid: false, category: 'invalid', error: `Unexpected argument: ${rest[0]}`, expected: 'no additional arguments for check' };
        return { ...base, subcommand: 'check', category: 'read', summaryRows: [['Action', 'Verify Windows Sandbox']] };
      }
      if (sub === 'remove') {
        const pf = parseFlags(rest, spec.flags);
        if (!pf.ok) return { ...base, valid: false, category: 'invalid', error: pf.error };
        if (pf.flags._.length) return { ...base, valid: false, category: 'invalid', error: `Unexpected argument: ${pf.flags._[0]}`, expected: 'optional --project <name>' };
        const scope = pf.flags.project ? `Project ${pf.flags.project}` : 'All Projects';
        return {
          ...base,
          subcommand: 'remove',
          flags: pf.flags,
          category: 'destructive',
          requiresReview: true,
          reviewTitle: 'Review Command',
          reviewSummary: `Removes Windows sandbox ACL grants and temp folders (${scope}).`,
          confirmLabel: 'Remove Sandbox Access',
          securityNote: 'Modifies Windows project ACLs and deletes sandbox temp folders. Requires review.',
          summaryRows: [['Action', 'Remove Sandbox Access'], ['Scope', scope]],
        };
      }
      const subMatches = !rest.length ? ['check', 'remove'].filter((s) => s.startsWith(sub.toLowerCase())) : [];
      if (subMatches.length) return { ...base, valid: false, incomplete: true, matches: subMatches, category: 'incomplete', error: '' };
      return { ...base, valid: false, category: 'invalid', error: `Invalid subcommand: ${sub}`, expected: 'check or remove' };
    }

    case 'supervise': {
      const [sub, ...rest] = cleanArgs;
      if (!sub || sub === 'help') {
        return { ...base, subcommand: 'help', category: 'read', summaryRows: [['Action', 'Supervisor Help']] };
      }
      if (!spec.subcommands.includes(sub)) {
        const subMatches = !rest.length ? spec.subcommands.filter((s) => s.startsWith(sub.toLowerCase())) : [];
        if (subMatches.length) return { ...base, valid: false, incomplete: true, matches: subMatches, category: 'incomplete', error: '' };
        return { ...base, valid: false, category: 'invalid', error: `Invalid subcommand: ${sub}`, expected: spec.subcommands.join(', ') };
      }
      const pf = parseFlags(rest, spec.flags);
      if (!pf.ok) return { ...base, valid: false, category: 'invalid', error: pf.error };
      if (sub === 'watch') {
        if (inSession) {
          return {
            ...base,
            subcommand: 'watch',
            flags: pf.flags,
            valid: false,
            unsupported: true,
            category: 'unsupported',
            error: 'supervise watch streams continuously to stdout. Run it in a separate terminal.',
          };
        }
        return { ...base, subcommand: 'watch', flags: pf.flags, category: 'read' };
      }
      if (sub === 'report' && (!pf.flags._[0] || !/^r\d+$/.test(pf.flags._[0]))) {
        return {
          ...base,
          valid: false,
          category: 'invalid',
          error: pf.flags._[0] ? `Invalid report ID: ${pf.flags._[0]}` : 'Missing report ID.',
          expected: 'report ID such as r1',
        };
      }
      if (sub === 'send' && !pf.flags._.join(' ').trim() && !pf.flags.stop) {
        return { ...base, valid: false, category: 'invalid', error: 'Missing message text.', expected: 'message text or --stop' };
      }
      if (sub === 'answer' && (pf.flags._.length < 2 || !pf.flags._.slice(1).join(' ').trim())) {
        return { ...base, valid: false, category: 'invalid', error: 'Missing question ID or answer text.', expected: '<id> <text>' };
      }
      const isRead = ['status', 'reports', 'report'].includes(sub);
      const rows = [['Action', sub]];
      if (pf.flags.session) rows.push(['Session', pf.flags.session]);
      if (sub === 'report' && pf.flags._[0]) rows.push(['Report', pf.flags._[0]]);
      if (sub === 'send') rows.push(['Message', pf.flags._.join(' ').trim() || '(stop)']);
      if (sub === 'answer') rows.push(['Ticket', pf.flags._[0]]);
      return { ...base, subcommand: sub, flags: pf.flags, category: isRead ? 'read' : 'config', summaryRows: rows };
    }

    case 'tunnel': {
      const pf = parseFlags(cleanArgs, {});
      if (!pf.ok) return { ...base, valid: false, category: 'invalid', error: pf.error };
      const [kind, url] = pf.flags._;
      if (!kind) return { ...base, valid: false, incomplete: true, matches: TUNNELS.slice(), category: 'incomplete', error: '' };
      if (kind === 'cloudflare') {
        return { ...base, valid: false, category: 'invalid', error: 'A Cloudflare tunnel on your own domain is created by: tether setup' };
      }
      if (!TUNNELS.includes(kind)) {
        const subMatches = pf.flags._.length === 1 ? TUNNELS.filter((k) => k.startsWith(kind.toLowerCase())) : [];
        if (subMatches.length) return { ...base, valid: false, incomplete: true, matches: subMatches, category: 'incomplete', error: '' };
        return { ...base, valid: false, category: 'invalid', error: `Invalid tunnel: ${kind}`, expected: TUNNELS.join(', ') };
      }
      if (pf.flags._.length > 2) {
        return { ...base, valid: false, category: 'invalid', error: `Unexpected argument: ${pf.flags._[2]}`, expected: '<kind> [https://url]' };
      }
      if (kind === 'named' && !url) {
        return { ...base, valid: false, category: 'invalid', error: 'Missing public URL for named tunnel.', expected: 'https://mcp.example.com' };
      }
      if (url && !/^https:\/\/[a-z0-9.-]+\/?$/i.test(url)) {
        return { ...base, valid: false, category: 'invalid', error: `Invalid URL: ${url}`, expected: 'https://name.example.com' };
      }
      const rows = [['Tunnel', kind]];
      if (url) rows.push(['URL', url]);
      rows.push(['Effect', 'Takes effect on next Tether restart']);
      return { ...base, flags: pf.flags, category: 'config', requiresRestart: true, summaryRows: rows };
    }

    case 'name': {
      const text = cleanArgs.join(' ').trim();
      if (!text) return { ...base, valid: false, incomplete: true, category: 'incomplete', error: '' };
      if (text.length > 60) {
        return { ...base, valid: false, category: 'invalid', error: `App name is too long (${text.length} characters).`, expected: 'up to 60 characters' };
      }
      return { ...base, category: 'config', requiresRestart: true, summaryRows: [['App Name', text], ['Effect', 'Takes effect on next Tether restart']] };
    }

    case 'revoke': {
      if (cleanArgs.length) {
        return { ...base, valid: false, category: 'invalid', error: 'Usage: tether revoke' };
      }
      return {
        ...base,
        category: 'destructive',
        requiresReview: true,
        requiresRestart: true,
        reviewTitle: 'Review Command',
        reviewSummary: 'Signs out every connected app and removes stored OAuth tokens. Apps must approve again.',
        confirmLabel: 'Revoke All Apps',
        securityNote: 'Deletes saved OAuth tokens for all connected apps. Requires review.',
        summaryRows: [['Action', 'Sign Out All Connected Apps']],
      };
    }

    default:
      return { ...base, valid: false, category: 'invalid', error: `Unknown command "${spec.name}"` };
  }
}

/**
 * Lightweight, dependency-free completion derived strictly from COMMAND_SPECS and optional runtime project/skill names.
 * Never scans the filesystem or executes commands. Returns `{ completed, candidates }` or `null` when nothing applies.
 */
function completeCliLine(rawLine, { projects = [], skills = [] } = {}) {
  const raw = String(rawLine || '');
  if (!isCliInput(raw)) return null;
  const tok = tokenizeCli(raw);
  if (!tok.ok) return null;

  const trailing = tok.trailingSpace;
  const tokens = tok.tokens;
  // tokens[0] is 'tether'
  const argTokens = tokens.slice(1);
  const currentTok = trailing ? null : (argTokens[argTokens.length - 1] || null);
  const prevTokens = trailing ? argTokens : argTokens.slice(0, -1);
  const prefix = currentTok ? currentTok.value : '';
  const lowPrefix = prefix.toLowerCase();

  let pool = [];
  if (prevTokens.length === 0) {
    pool = [...COMMAND_SPECS.map((s) => s.name), '--version', '--help'];
  } else {
    const cmdName = prevTokens[0].value;
    const spec = SPEC_BY_NAME.get(cmdName);
    if (!spec) return null;
    const lastPrev = prevTokens[prevTokens.length - 1].value;
    if (lastPrev === '--project') {
      pool = projects.slice();
    } else if (prefix.startsWith('-')) {
      pool = [...Object.keys(spec.flags || {}), '--config', '--help'];
      if (cmdName === 'skills' && (prevTokens[1]?.value === 'enable' || prevTokens[1]?.value === 'disable')) {
        pool.push('--all');
      }
    } else if (prevTokens.length === 1) {
      if (spec.subcommands && spec.subcommands.length) pool = spec.subcommands.slice();
      else if (spec.positionalKind === 'project' || spec.positionalKind === 'projectOrWorkspace') pool = projects.slice();
      else pool = Object.keys(spec.flags || {});
    } else if (cmdName === 'approvals' && prevTokens.length === 2 && prevTokens[1].value in ACTIONS) {
      pool = VALUES.slice();
    } else if (cmdName === 'skills' && prevTokens.length === 2 && (prevTokens[1].value === 'enable' || prevTokens[1].value === 'disable')) {
      pool = ['--all', ...skills];
    } else {
      const usedFlags = new Set(prevTokens.map((t) => t.value));
      pool = Object.keys(spec.flags || {}).filter((f) => !usedFlags.has(f));
    }
  }

  const unique = [...new Set(pool.filter(Boolean))];
  const matches = unique.filter((cand) => cand.toLowerCase().startsWith(lowPrefix)).sort((a, b) => a.localeCompare(b));
  if (!matches.length) return null;

  const commonPrefix = (list) => {
    let p = list[0];
    for (let i = 1; i < list.length; i++) {
      let j = 0;
      while (j < p.length && j < list[i].length && p[j].toLowerCase() === list[i][j].toLowerCase()) j++;
      p = p.slice(0, j);
    }
    return p;
  };

  const pick = matches.length === 1 ? matches[0] : commonPrefix(matches);
  const quotedPick = /\s/.test(pick) ? `"${pick}"` : pick;
  const suffix = matches.length === 1 ? ' ' : '';
  const completed = currentTok
    ? `${raw.slice(0, currentTok.start)}${quotedPick}${suffix}${raw.slice(currentTok.end)}`
    : `${raw}${quotedPick}${suffix}`;

  return {
    completed: completed === raw ? null : completed,
    candidates: matches,
  };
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
    throw new CliError(`No running tether supervisor found for session "${sessionRef}". Run: tether sessions`);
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
    throw new CliError(`Multiple tether sessions are open (${withSup.map((s) => s.id).join(', ')}). Pass --session <id>.`);
  }
  const desc = supervisorLib.readDescriptor(path.join(STATE_DIR, 'supervisor.json'));
  if (!desc) throw new CliError('Tether is not running (or supervision is disabled with "supervisor": false). Start tether first.');
  return desc;
}

async function runSupervise(args, ctx) {
  const [sub, ...rest] = args;
  const usage = 'Usage: tether supervise <watch [--all] [--since <n>] | send [--stop] <text> | answer <id> <text> | pause [reason] | resume | status | reports [--since <n>] | report <id>> [--session <id>]';
  if (!sub || sub === 'help' || sub === '--help') { ctx.out(usage); return { changed: false, effect: 'none' }; }
  const flagSpec = { '--session': 'value', '--sender': 'value', '--since': 'value', '--all': 'bool', '--json': 'bool', '--stop': 'bool' };
  const pf = parseFlags(rest, flagSpec);
  if (!pf.ok) throw new CliError(pf.error);
  const f = pf.flags;

  if (sub === 'watch' && ctx.mode === 'session') {
    throw new CliError('supervise watch streams continuously to stdout. Run it in a separate terminal.');
  }

  const targetSession = f.session || (ctx.mode === 'session' ? ctx.sessionId : null);
  const desc = await resolveSupervisorDescriptor(targetSession);

  const req = async (opts) => {
    try { return await supervisorLib.requestSupervisor(desc, opts); }
    catch (e) { throw new CliError(`Cannot reach running tether supervisor on 127.0.0.1:${desc.port} (${e.code || e.message}). Is tether running?`); }
  };

  if (sub === 'status') {
    const r = await req({ method: 'GET', path: '/status' });
    if (r.status !== 200 || !r.json) throw new CliError(`Supervisor returned ${r.status}: ${r.text}`);
    if (f.json) { ctx.out(JSON.stringify(r.json, null, 2)); return { changed: false, effect: 'none' }; }
    const s = r.json;
    ctx.out(`supervisor 127.0.0.1:${s.port}  pid=${s.pid}${s.sessionId ? `  session=${s.sessionId}` : ''}  active=${s.active || '(none)'}`);
    ctx.out(`pause: ${s.pause.paused ? s.pause.state : 'none'}${s.pause.ownerPaused ? ` (owner: ${s.pause.ownerReason || 'paused'})` : ''}${s.pause.supervisorPaused ? ` (supervisor: ${s.pause.supervisorReason || 'paused'})` : ''}`);
    ctx.out(`unread: ${s.unread}  open questions: ${s.openQuestions.length}`);
    for (const q of s.openQuestions) ctx.out(`  ${stripControl(q.id)}: ${stripControl(q.question)}`);
    return { changed: false, effect: 'none' };
  }
  if (sub === 'reports') {
    const r = await req({ method: 'GET', path: `/reports?since=${Math.max(0, Number(f.since) || 0)}` });
    if (r.status !== 200 || !r.json) throw new CliError(`Supervisor returned ${r.status}: ${r.text}`);
    if (f.json) { ctx.out(JSON.stringify(r.json.reports, null, 2)); return { changed: false, effect: 'none' }; }
    if (!r.json.reports.length) { ctx.out('No reports.'); return { changed: false, effect: 'none' }; }
    for (const x of r.json.reports) {
      ctx.out(`${stripControl(x.id)}  reply_to=${stripControl(x.replyTo || '-')}  ${new Date(x.createdAt).toISOString()}  ${x.size} chars  ${stripControl(x.first)}`);
    }
    return { changed: false, effect: 'none' };
  }
  if (sub === 'report') {
    const id = f._[0];
    if (!id || !/^r\d+$/.test(id)) throw new CliError('Usage: tether supervise report <id> [--session <id>]  (ids look like r1)');
    const r = await req({ method: 'GET', path: `/reports/${id}` });
    if (r.status === 404) throw new CliError(`No report ${id}.`);
    if (r.status !== 200 || !r.json) throw new CliError(`Supervisor returned ${r.status}: ${r.text}`);
    if (f.json) { ctx.out(JSON.stringify(r.json, null, 2)); return { changed: false, effect: 'none' }; }
    ctx.out(`${stripControl(r.json.id)}  reply_to=${stripControl(r.json.replyTo || '-')}  ${new Date(r.json.createdAt).toISOString()}  ${r.json.size} chars\n`);
    ctx.out(String(r.json.text).split(/\r?\n/).map((line) => stripControl(line)).join('\n'));
    return { changed: false, effect: 'none' };
  }
  if (sub === 'send') {
    const text = f._.join(' ').trim();
    if (!text && !f.stop) throw new CliError('Usage: tether supervise send [--stop] <text> [--session <id>]');
    const r = await req({ method: 'POST', path: '/message', body: { text, stop: f.stop === true, sender: f.sender || 'supervisor' } });
    if (r.status !== 201 || !r.json) throw new CliError(`Supervisor refused send (${r.status}): ${(r.json && r.json.error) || r.text}`);
    ctx.out(`Queued ${r.json.id} (${r.json.unread} unread).`);
    return { changed: true, effect: 'supervisor' };
  }
  if (sub === 'answer') {
    const [id, ...words] = f._;
    const text = words.join(' ').trim();
    if (!id || !text) throw new CliError('Usage: tether supervise answer <id> <text> [--session <id>]');
    const r = await req({ method: 'POST', path: '/answer', body: { id, text, sender: f.sender || 'supervisor' } });
    if (r.status !== 200 || !r.json) throw new CliError(`Supervisor refused answer (${r.status}): ${(r.json && r.json.error) || r.text}`);
    ctx.out(`Answered ${r.json.id} (${r.json.unread} unread).`);
    return { changed: true, effect: 'supervisor' };
  }
  if (sub === 'pause') {
    const reason = f._.join(' ').trim();
    const r = await req({ method: 'POST', path: '/pause', body: { reason } });
    if (r.status !== 200 || !r.json) throw new CliError(`Supervisor refused pause (${r.status}): ${(r.json && r.json.error) || r.text}`);
    ctx.out(`Paused (${r.json.pause.state})${reason ? `: ${reason}` : ''}.`);
    return { changed: true, effect: 'supervisor' };
  }
  if (sub === 'resume') {
    const r = await req({ method: 'POST', path: '/resume', body: {} });
    if (r.status !== 200 || !r.json) throw new CliError(`Supervisor refused resume (${r.status}): ${(r.json && r.json.error) || r.text}`);
    ctx.out(r.json.pause.paused ? `Supervisor pause cleared, but still paused by owner (${r.json.pause.ownerReason || 'paused'}).` : 'Resumed.');
    return { changed: true, effect: 'supervisor' };
  }
  if (sub === 'watch') {
    const since = Math.max(0, Number(f.since) || 0);
    return new Promise((resolve) => {
      const handle = supervisorLib.watchSupervisor(desc, {
        since,
        all: !!f.all,
        onEvent: (ev) => { ctx.out(f.json ? JSON.stringify(ev) : supervisorLib.formatWatchLine(ev)); },
        onError: (e) => { ctx.err(`Error: ${e.message}`); resolve({ ok: false, exitCode: 2, changed: false, effect: 'none' }); },
        onEnd: () => resolve({ changed: false, effect: 'none' }),
      });
      process.on('SIGINT', () => { handle.close(); resolve({ changed: false, effect: 'none' }); });
      process.on('SIGTERM', () => { handle.close(); resolve({ changed: false, effect: 'none' }); });
    });
  }
  throw new CliError(usage);
}

/**
 * Authoritative shared command executor.
 * Never calls `process.exit()` or `console.log()` directly; all output flows through `write`/`writeErr` and returned `lines`.
 */
async function executeCommand(cmd, rawArgs, {
  configFile = DEFAULT_CONFIG_FILE,
  theme = createTheme(false),
  mode = 'session',
  sessionId = null,
  isTTY = false,
  expectedConfig = null,
  write = null,
  writeErr = null,
  pickFolder = null,
  runSetup = null,
  chooseSkills = null,
  metricsFile = null,
  liveUsageSnapshot = null,
  onResetUsage = null,
} = {}) {
  const lines = [];
  const errLines = [];
  const out = (text) => {
    const s = String(text == null ? '' : text);
    for (const part of s.split('\n')) lines.push(part);
    if (typeof write === 'function') write(s);
  };
  const err = (text) => {
    const s = String(text == null ? '' : text);
    for (const part of s.split('\n')) errLines.push(part);
    if (typeof writeErr === 'function') writeErr(s);
  };
  const ctx = { out, err, theme, mode, sessionId };

  try {
    if (cmd === '--version' || cmd === '-v') {
      if (rawArgs && rawArgs.length) throw new CliError(`${cmd} does not accept extra arguments.`);
      out(VERSION);
      return { ok: true, exitCode: 0, lines, errLines, summary: `Tether ${VERSION}`, changed: false, effect: 'none' };
    }
    if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
      const target = rawArgs && rawArgs[0] ? SPEC_BY_NAME.get(rawArgs[0]) : null;
      if (rawArgs && rawArgs[0] && !target) throw new CliError(`Unknown command "${rawArgs[0]}" (see tether help)`);
      out(target ? helpForSpec(target) : HELP);
      return { ok: true, exitCode: 0, lines, errLines, summary: target ? `Help: tether ${target.name}` : 'Tether CLI Help', changed: false, effect: 'none' };
    }

    const { file, args } = extractConfigArg(rawArgs || [], configFile);
    const spec = SPEC_BY_NAME.get(cmd);
    if (spec && (args.includes('--help') || args.includes('-h'))) {
      out(helpForSpec(spec));
      return { ok: true, exitCode: 0, lines, errLines, summary: `Help: tether ${spec.name}`, changed: false, effect: 'none' };
    }

    switch (cmd) {
      case 'setup': {
        if (args.length) throw new CliError('Usage: tether setup');
        if (typeof runSetup !== 'function') {
          return { ok: true, exitCode: 0, lines, errLines, summary: 'Open guided setup', changed: false, effect: 'none', delegate: { kind: 'setup', configFile: file } };
        }
        await runSetup({ configFile: file });
        return { ok: true, exitCode: 0, lines, errLines, summary: 'Setup complete', changed: true, effect: 'config' };
      }

      case 'add': {
        const pf = parseFlags(args, { '--name': 'value', '--description': 'value', '--read-only': 'bool' });
        if (!pf.ok) throw new CliError(pf.error);
        const f = pf.flags;
        if (f._.length > 1 || (f._.length === 0 && !isTTY && typeof pickFolder !== 'function')) {
          throw new CliError('Usage: tether add <folder> [--name <name>] [--read-only] [--description "<text>"]');
        }
        if (f._.length === 0) {
          if (typeof pickFolder !== 'function') {
            return { ok: true, exitCode: 0, lines, errLines, summary: 'Open File Browser', changed: false, effect: 'none', delegate: { kind: 'add', flags: f, configFile: file } };
          }
          const folderArg = await pickFolder(file, 'Add project');
          if (!folderArg) return { ok: true, exitCode: 0, lines, errLines, summary: 'Cancelled', changed: false, effect: 'none' };
          const msg = addProject(file, folderArg, f);
          out(msg);
          return { ok: true, exitCode: 0, lines, errLines, summary: msg, changed: true, effect: 'registry' };
        }
        const msg = addProject(file, f._[0], f);
        out(msg);
        return { ok: true, exitCode: 0, lines, errLines, summary: msg, changed: true, effect: 'registry' };
      }

      case 'add-workspace': {
        const pf = parseFlags(args, { '--read-only': 'bool' });
        if (!pf.ok) throw new CliError(pf.error);
        const f = pf.flags;
        if (f._.length > 1 || (f._.length === 0 && !isTTY && typeof pickFolder !== 'function')) {
          throw new CliError('Usage: tether add-workspace <folder> [--read-only]');
        }
        if (f._.length === 0) {
          if (typeof pickFolder !== 'function') {
            return { ok: true, exitCode: 0, lines, errLines, summary: 'Open File Browser', changed: false, effect: 'none', delegate: { kind: 'add-workspace', flags: f, configFile: file } };
          }
          const folderArg = await pickFolder(file, 'Add workspace');
          if (!folderArg) return { ok: true, exitCode: 0, lines, errLines, summary: 'Cancelled', changed: false, effect: 'none' };
          const msg = addWorkspace(file, folderArg, f);
          out(msg);
          return { ok: true, exitCode: 0, lines, errLines, summary: msg, changed: true, effect: 'registry' };
        }
        const msg = addWorkspace(file, f._[0], f);
        out(msg);
        return { ok: true, exitCode: 0, lines, errLines, summary: msg, changed: true, effect: 'registry' };
      }

      case 'remove': {
        const pf = parseFlags(args, {});
        if (!pf.ok) throw new CliError(pf.error);
        if (pf.flags._.length !== 1) throw new CliError('Usage: tether remove <name|folder>');
        const arg = pf.flags._[0];
        let changed = false;
        const msg = editConfig(file, (cfg) => {
          for (const [name, p] of Object.entries(cfg.projects || {})) {
            if (name.toLowerCase() === arg.toLowerCase() || samePath(specPath(p), cleanPath(arg))) {
              delete cfg.projects[name];
              changed = true;
              return `Stopped sharing "${name}".`;
            }
          }
          const i = (cfg.workspaces || []).findIndex((w) => samePath(specPath(w), cleanPath(arg)));
          if (i >= 0) {
            cfg.workspaces.splice(i, 1);
            changed = true;
            return `Stopped sharing the workspace ${cleanPath(arg)}.`;
          }
          const fromWorkspace = resolveProjects(cfg, loadSettings(['--config', file])).projects.find((p) => p.name.toLowerCase() === arg.toLowerCase());
          if (fromWorkspace) return `"${fromWorkspace.name}" comes from a workspace folder. Remove the workspace, or move the folder out of it.`;
          return `Nothing named "${arg}" is shared.`;
        });
        out(msg);
        return { ok: true, exitCode: 0, lines, errLines, summary: msg, changed, effect: changed ? 'registry' : 'none' };
      }

      case 'list': {
        if (args.length) throw new CliError('list does not accept extra arguments. Usage: tether list');
        const settings = loadSettings(['--config', file]);
        const cfg = readConfigFile(file);
        const { projects, errors, active, activeSource } = resolveProjects(cfg, settings);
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
          const usedTag = used ? theme.dim(`  used ${banner.ago(used)}`) : '';
          const activeTag = isCur
            ? theme.green(`  active${activeSource === 'cwd' ? ' (this folder)' : activeSource === 'remembered' ? ' (remembered)' : ''}`)
            : live ? theme.green(`  active (session ${live.id})`) : '';
          const roTag = (!isCur && !live && p.readOnly) ? theme.yellow('  read-only') : (isCur && p.readOnly ? theme.yellow('  read-only') : '');
          return `${theme.bold(p.name.padEnd(20))} ${p.path}${activeTag}${roTag}${usedTag}${p.source === 'workspace' ? theme.dim('  (workspace)') : ''}`;
        };
        if (!projects.length) out('Nothing is shared yet. Run: tether add <folder>');
        else {
          for (const p of ordered.inactive) out(fmtLine(p));
          if (ordered.active.length) {
            if (ordered.inactive.length) out(theme.dim('--- active ---'));
            for (const p of ordered.active) out(fmtLine(p));
          } else {
            out(theme.yellow('No active project: start tether in a project folder or run `tether use <name>`. Until then every project is read-only for Gemini.'));
          }
        }
        if (liveSessions.length) {
          out(theme.dim('open sessions:'));
          for (const s of liveSessions) {
            const flags = [];
            if (s.readOnly) flags.push('read-only');
            if (s.isolated) flags.push('isolated');
            const tag = flags.length ? theme.yellow(`  (${flags.join(', ')})`) : '';
            out(`  ${theme.green(GLYPHS.dot)} ${theme.bold(s.id.padEnd(18))} ${s.project || '(none)'}${s.folder && s.folder !== s.project ? theme.dim(`  [${s.folder}]`) : ''}${tag}${s.url ? theme.dim(`  ${s.url}`) : ''}`);
          }
        }
        for (const w of cfg.workspaces || []) out(theme.dim(`workspace: ${specPath(w)}`));
        for (const e of errors) out(theme.yellow(`! ${e}`));
        out(theme.dim(`tunnel: ${settings.tunnel}${settings.publicUrl ? ` (${settings.publicUrl})` : ''}`));
        out(theme.dim(`approvals: mode ${cfg.mode || 'ask'} ${GLYPHS.arrow} ${describe(resolvePolicy({ mode: cfg.mode, approvals: cfg.approvals, approveTasks: cfg.approveTasks }))}`));
        return { ok: true, exitCode: 0, lines, errLines, summary: `${projects.length} shared project${projects.length === 1 ? '' : 's'}`, changed: false, effect: 'none' };
      }

      case 'sessions': {
        if (args.length) throw new CliError('sessions does not accept extra arguments. Usage: tether sessions');
        const probed = await hubLib.probeHub(path.join(STATE_DIR, 'hub.json'));
        if (!probed || !probed.health || !Array.isArray(probed.health.sessions) || !probed.health.sessions.length) {
          out('No tether session is running.');
          return { ok: true, exitCode: 0, lines, errLines, summary: 'No tether session is running.', changed: false, effect: 'none' };
        }
        for (const s of probed.health.sessions) {
          const flags = [];
          if (s.readOnly) flags.push('read-only');
          if (s.isolated) flags.push('isolated');
          const tag = flags.length ? theme.yellow(`  (${flags.join(', ')})`) : '';
          out(`${theme.green(GLYPHS.dot)} ${theme.bold(s.id.padEnd(20))} project=${s.project || '(none)'}${s.folder ? `  folder=${s.folder}` : ''}  pid=${s.pid}${tag}${s.url ? `  ${s.url}` : ''}`);
        }
        return { ok: true, exitCode: 0, lines, errLines, summary: `${probed.health.sessions.length} open session${probed.health.sessions.length === 1 ? '' : 's'}`, changed: false, effect: 'none' };
      }

      case 'status':
      case 'doctor': {
        if (args.length) throw new CliError(`${cmd} does not accept extra arguments. Usage: tether ${cmd}`);
        const probed = await hubLib.probeHub(path.join(STATE_DIR, 'hub.json'));
        const sessions = probed && probed.health && Array.isArray(probed.health.sessions) ? probed.health.sessions : [];
        const diag = inspectInstallation({ root: ROOT_DIR });
        const sb = defaultSandbox();
        const cfg = readConfigFile(file);
        const sbInfo = sb.inspect(cfg);
        const sandboxText = sbInfo.status === 'unavailable'
          ? theme.red(sbInfo.reason)
          : (sbInfo.status === 'launcher-ready' ? theme.green(sbInfo.reason) : sbInfo.reason);
        let npmVer = '';
        try {
          const r = process.platform === 'win32'
            ? cp.spawnSync('cmd.exe', ['/d', '/s', '/c', 'npm.cmd', '-v'], { encoding: 'utf8', timeout: 2500, windowsHide: true })
            : cp.spawnSync('npm', ['-v'], { encoding: 'utf8', timeout: 2500, windowsHide: true });
          if (r && r.status === 0 && r.stdout) npmVer = r.stdout.trim();
        } catch {}
        const rows = [
          ['Version', diag.version],
          ['Install', `${diag.root}${diag.isGitCheckout ? ' (Git checkout)' : ''}`],
          ['Runtime', `Node ${diag.nodeVersion}${npmVer ? ` ${GLYPHS.sep} npm ${npmVer}` : ''}`],
          ['Files', diag.filesOk ? theme.green('OK') : theme.red(`Missing: ${diag.missingFiles.join(', ')}`)],
          ...(diag.prefix ? [['Launchers', diag.launchersOk ? (diag.launcherWarnings.length ? theme.yellow(`OK (${diag.launcherWarnings.length} warning)`) : theme.green('OK')) : theme.red(`Missing: ${diag.missingLaunchers.join(', ')}`)]] : []),
          ['Sandbox', sandboxText],
          ...(diag.pendingRecoveryCount ? [['Recovery', theme.yellow(`${diag.pendingRecoveryCount} incomplete update backup(s): ${diag.pendingRecoveryDirs.join(', ')}`)]] : []),
          ['Hub', probed ? `127.0.0.1:${probed.desc.mainPort}  pid ${probed.desc.pid}` : `${GLYPHS.ring} not running`],
          ['Sessions', probed ? sessions.map((x) => x.id).join(', ') || 'none' : ''],
          ['Config', file],
          ['Audit', path.join(STATE_DIR, 'audit.log')],
        ];
        for (const line of kv(rows, { theme })) out(line);
        for (const w of diag.launcherWarnings) out(theme.yellow(`  ! ${w}`));
        const failedDoctor = cmd === 'doctor' && (!diag.filesOk || !diag.launchersOk);
        return {
          ok: !failedDoctor,
          exitCode: failedDoctor ? 1 : 0,
          lines,
          errLines,
          summary: failedDoctor ? 'Doctor found installation issues' : `Tether ${diag.version} (${probed ? 'Hub running' : 'Idle'})`,
          changed: false,
          effect: 'none',
        };
      }

      case 'usage': {
        const pf = parseFlags(args, SPEC_BY_NAME.get('usage').flags);
        if (!pf.ok) throw new CliError(pf.error);
        if (pf.flags._.length) throw new CliError(`Unexpected argument: ${pf.flags._[0]}. Usage: tether usage [--session] [--tools] [--json] [--reset]`);
        const usageLib = require('./usage');
        const targetMetricsFile = metricsFile || path.join(STATE_DIR, 'metrics.json');
        if (pf.flags.reset) {
          const cleared = usageLib.resetMetricsStore(targetMetricsFile);
          if (typeof onResetUsage === 'function') onResetUsage(cleared.resetEpoch);
          out(`Cleared recorded local usage metrics in ${targetMetricsFile} (config and projects untouched).`);
          return { ok: true, exitCode: 0, lines, errLines, summary: 'Local usage metrics cleared', changed: true, effect: 'none' };
        }
        const store = usageLib.readMetricsStore(targetMetricsFile);
        if (liveUsageSnapshot) {
          const liveSnap = liveUsageSnapshot;
          const idx = store.sessions.findIndex((s) => (s.instanceId && s.instanceId === liveSnap.instanceId) || (s.sessionId === liveSnap.sessionId && s.startedAt === liveSnap.startedAt));
          if (idx >= 0) store.sessions[idx] = liveSnap;
          else if ((liveSnap.measured && liveSnap.measured.mcpRequests > 0) || store.sessions.length === 0) store.sessions.push(liveSnap);
        }
        const agg = usageLib.aggregateMetrics(store);
        const providerTelemetry = usageLib.readLocalProviderTelemetry();
        if (pf.flags.json) {
          out(JSON.stringify({ ...agg, providerTelemetry }, null, 2));
          return { ok: true, exitCode: 0, lines, errLines, summary: 'Usage JSON generated', changed: false, effect: 'none' };
        }
        const report = usageLib.formatUsageReport(agg, {
          showSessions: !!pf.flags.session,
          showTools: !!pf.flags.tools,
          providerTelemetry,
        });
        for (const l of report) out(l);
        return {
          ok: true,
          exitCode: 0,
          lines,
          errLines,
          summary: `${agg.measured.toolCalls} tool call${agg.measured.toolCalls === 1 ? '' : 's'} (${agg.measured.batchCallsSaved} saved)`,
          changed: false,
          effect: 'none',
        };
      }

      case 'supervise': {
        const res = await runSupervise(args, ctx);
        const ok = res && res.ok === false ? false : true;
        return {
          ok,
          exitCode: res && res.exitCode ? res.exitCode : 0,
          lines,
          errLines,
          summary: lines[0] || 'Supervisor command completed',
          changed: !!(res && res.changed),
          effect: (res && res.effect) || 'none',
        };
      }

      case 'use': {
        const pf = parseFlags(args, {});
        if (!pf.ok) throw new CliError(pf.error);
        if (pf.flags._.length !== 1) throw new CliError('Usage: tether use <name>   (see tether list)');
        const activeName = setActive(file, pf.flags._[0]);
        const msg = `Active project: ${activeName}. Every other project is read-only for Gemini. A running tether uses it right away.`;
        out(msg);
        return { ok: true, exitCode: 0, lines, errLines, summary: `Active project set to ${activeName}`, changed: true, effect: 'registry' };
      }

      case 'skills': {
        const [sub, name] = args;
        const cfg = readConfigFile(file);
        const sources = Array.isArray(cfg.skillSources) ? cfg.skillSources : skillsLib.defaultSources();
        if (!sub || sub === 'list') {
          const found = skillsLib.discover(sources);
          const on = new Set((Array.isArray(cfg.skills) ? cfg.skills : []).map((n) => n.toLowerCase()));
          const skillsOn = cfg.skillsOn !== false;
          out(skillsOn ? theme.green(`Skills are on (${on.size} selected).`) : theme.yellow(`Skills are off (${on.size} selected, kept). Turn on with: tether skills on`));
          if (!found.length) out('No skills found. A skill is a folder with a SKILL.md, inside one of:\n  ' + sources.join('\n  '));
          for (const sk of found) out(`${on.has(sk.name.toLowerCase()) ? theme.green('enabled ') : theme.dim('        ')} ${theme.bold(sk.name.padEnd(28))} ${theme.dim(sk.description.slice(0, 80))}`);
          for (const n of on) if (!found.some((sk) => sk.name.toLowerCase() === n)) out(theme.yellow(`enabled  ${n}  (folder not found)`));
          if (found.length) out(theme.dim('Gemini can load only the enabled ones. Change with: tether skills select | enable|disable <name|--all> | on|off'));
          return { ok: true, exitCode: 0, lines, errLines, summary: `${on.size} of ${found.length} skills enabled`, changed: false, effect: 'none' };
        }
        if ((sub === 'on' || sub === 'off') && args.length === 1) {
          const r = skillsLib.setSwitch(file, sub === 'on', { expectedConfig });
          const n = r.count;
          const msg = sub === 'on'
            ? (r.changed ? `Skills on: ${n} skill${n === 1 ? '' : 's'} available to Gemini.` : `Skills were already on (${n} selected).`)
            : (r.changed ? `Skills off. Gemini can't load skills until you run: tether skills on (your ${n} selected skill${n === 1 ? ' is' : 's are'} kept).` : 'Skills were already off.');
          out(msg);
          return { ok: true, exitCode: 0, lines, errLines, summary: msg, changed: r.changed, effect: r.changed ? 'config' : 'none' };
        }
        if (sub === 'select' && args.length === 1) {
          if (typeof chooseSkills !== 'function') {
            return { ok: true, exitCode: 0, lines, errLines, summary: 'Open Skills selector', changed: false, effect: 'none', delegate: { kind: 'skills-select', configFile: file } };
          }
          await chooseSkills({ configFile: file });
          return { ok: true, exitCode: 0, lines, errLines, summary: 'Skills updated', changed: true, effect: 'config' };
        }
        if ((sub !== 'enable' && sub !== 'disable') || !name || args.length !== 2) {
          throw new CliError('Usage: tether skills [list|select|on|off] | tether skills enable <name|--all> | tether skills disable <name|--all>');
        }
        if (name === '--all') {
          const r = skillsLib.setAllEnabled(file, sub === 'enable', sources, { expectedConfig });
          if (sub === 'enable' && !r.total) {
            out('No skills found.');
            return { ok: true, exitCode: 0, lines, errLines, summary: 'No skills found.', changed: false, effect: 'none' };
          }
          const msg = r.changed
            ? (sub === 'enable' ? `Enabled all ${r.count} skill${r.count === 1 ? '' : 's'}. A running tether uses them right away.` : 'Disabled all skills. A running tether uses it right away.')
            : (sub === 'enable' ? `All ${r.count} skill${r.count === 1 ? '' : 's'} were already enabled.` : 'All skills were already disabled.');
          out(msg);
          return { ok: true, exitCode: 0, lines, errLines, summary: msg, changed: r.changed, effect: r.changed ? 'config' : 'none' };
        }
        const r = skillsLib.setEnabled(file, name, sub === 'enable', sources, { expectedConfig });
        const msg = r.changed ? `Skill "${r.name}" ${sub}d. A running tether uses it right away.` : `Skill "${r.name}" was already ${sub}d.`;
        out(msg);
        return { ok: true, exitCode: 0, lines, errLines, summary: msg, changed: r.changed, effect: r.changed ? 'config' : 'none' };
      }

      case 'tunnel': {
        const pf = parseFlags(args, {});
        if (!pf.ok) throw new CliError(pf.error);
        const [kind, url] = pf.flags._;
        if (kind === 'cloudflare') throw new CliError('A Cloudflare tunnel on your own domain is created by: tether setup');
        if (!TUNNELS.includes(kind) || pf.flags._.length > 2) throw new CliError(`Usage: tether tunnel <${TUNNELS.join('|')}> [https://url]`);
        if (kind === 'named' && !url) throw new CliError('A named Cloudflare tunnel needs its public URL: tether tunnel named https://mcp.example.com');
        if (url && !/^https:\/\/[a-z0-9.-]+\/?$/i.test(url)) throw new CliError('The URL must look like https://name.example.com');
        const msg = editConfig(file, (cfg) => {
          cfg.tunnel = kind;
          if (url) cfg.publicUrl = url.replace(/\/+$/, ''); else delete cfg.publicUrl;
          return `Tunnel set to ${kind}${url ? ` (${url})` : ''}. Restart tether to use it.`;
        }, { expectedConfig });
        out(msg);
        return { ok: true, exitCode: 0, lines, errLines, summary: msg, changed: true, effect: 'config', requiresRestart: true };
      }

      case 'mode': {
        const pf = parseFlags(args, {});
        if (!pf.ok) throw new CliError(pf.error);
        const [m] = pf.flags._;
        if (pf.flags._.length !== 1 || !(m in MODES)) throw new CliError('Usage: tether mode <ask|auto>\n  ask   confirm builds, commits, pushes and merges in this terminal (file edits and branches go through)\n  auto  never ask; everything runs');
        const msg = editConfig(file, (cfg) => {
          cfg.mode = m;
          return `Approval mode: ${m}. This only changes the setting: a running tether uses it right away; otherwise start it with: tether`;
        }, { expectedConfig });
        out(msg);
        return { ok: true, exitCode: 0, lines, errLines, summary: `Approval mode set to ${m}`, changed: true, effect: 'config' };
      }

      case 'approvals': {
        const pf = parseFlags(args, { '--project': 'value' });
        if (!pf.ok) throw new CliError(pf.error);
        const f = pf.flags;
        const cfg = readConfigFile(file);
        if (!f._.length) {
          const sandboxOn = defaultSandbox().active({ sandbox: cfg.sandbox || 'auto' });
          const show = (label, policy) => out(`${label}\n${Object.entries(ACTIONS).map(([k, d]) => (k === 'command'
            ? `  ${k.padEnd(7)} ${commandPolicyLabel(policy[k], sandboxOn)}`
            : `  ${k.padEnd(7)} ${policy[k].padEnd(5)} ${theme.dim(d)}`)).join('\n')}`);
          const top = { mode: cfg.mode, approvals: cfg.approvals, approveTasks: cfg.approveTasks };
          show(`Mode: ${cfg.mode || 'ask'}`, resolvePolicy(top));
          for (const [name, p] of Object.entries(cfg.projects || {})) if (p && p.approvals) show(`\nProject ${name}:`, resolvePolicy(top, p.approvals));
          return { ok: true, exitCode: 0, lines, errLines, summary: `Approval policy (mode: ${cfg.mode || 'ask'})`, changed: false, effect: 'none' };
        }
        const [action, value] = f._;
        if (!(action in ACTIONS) || !VALUES.includes(value)) {
          throw new CliError(`Usage: tether approvals <${Object.keys(ACTIONS).join('|')}> <ask|auto|deny> [--project <name>]`);
        }
        const msg = editConfig(file, (c2) => {
          if (f.project) {
            const p = c2.projects && c2.projects[f.project];
            if (!p) throw new CliError(`No project named "${f.project}" in the config (workspace projects follow the global setting)`);
            if (typeof p === 'string') c2.projects[f.project] = { path: p };
            const spec = c2.projects[f.project];
            spec.approvals = { ...(spec.approvals || {}), [action]: value };
            return `${f.project}: ${action} ${GLYPHS.arrow} ${value}`;
          }
          c2.approvals = { ...(c2.approvals || {}), [action]: value };
          return `${action} ${GLYPHS.arrow} ${value} (all projects). A running tether uses it right away.`;
        }, { expectedConfig });
        out(msg);
        return { ok: true, exitCode: 0, lines, errLines, summary: msg, changed: true, effect: 'config' };
      }

      case 'commands': {
        const [sub, ...rest] = args;
        const cfg = readConfigFile(file);
        if (!sub) {
          const rules = (label, cm) => {
            const a = cm && Array.isArray(cm.allow) ? cm.allow : [];
            const d = cm && Array.isArray(cm.deny) ? cm.deny : [];
            out(`${label}${a.length || d.length ? '' : theme.dim('  (none)')}`);
            for (const x of a) out(`  ${theme.green('allow')} ${x}`);
            for (const x of d) out(`  ${theme.red('deny ')} ${x}`);
          };
          out(theme.bold('Read-only commands (run without asking):'));
          for (const x of cmdRules.READ_ONLY) out(`  ${x}`);
          out(`\n${theme.bold('Always refused (cannot be overridden):')}`);
          for (const x of cmdRules.DENY_SUMMARY) out(`  ${x}`);
          out(`\n${theme.bold('Anything else asks you in this terminal, even in auto mode.')} Saved rules:`);
          rules('All projects', cfg.commands);
          for (const [name, p] of Object.entries(cfg.projects || {})) if (p && typeof p === 'object' && p.commands) rules(`Project ${name}`, p.commands);
          for (const e of cmdRules.commandProblems(cfg.commands)) out(theme.yellow(`! ${e}`));
          return { ok: true, exitCode: 0, lines, errLines, summary: 'Command rules', changed: false, effect: 'none' };
        }
        if (!['allow', 'deny', 'remove'].includes(sub)) {
          throw new CliError('Usage: tether commands [allow|deny|remove "<rule>"] [--project <name>] [--force]');
        }
        const pf = parseFlags(rest, { '--project': 'value', '--force': 'bool' });
        if (!pf.ok) throw new CliError(pf.error);
        const f = pf.flags;
        if (f._.length !== 1) throw new CliError(`Usage: tether commands ${sub} "<rule>" [--project <name>]${sub === 'remove' ? '' : ' [--force]'}`);
        const rule = f._[0].trim();
        const problem = cmdRules.ruleProblem(rule);
        if (problem) throw new CliError(`Bad rule: ${problem}`);
        if (sub === 'allow') {
          if (cmdRules.dangerousPrefix(rule) && !f.force) {
            throw new CliError(`"${rule}" would let Gemini run any code through that program (an interpreter, shell or launcher). Allow an exact command instead, e.g. "node build.js", or repeat with --force if you really mean it.`);
          }
          const base = cmdRules.parseRule(rule);
          if (base && cmdRules.builtinDeny(base.fixed)) out(theme.yellow('Note: that command is always refused by tether; the rule will have no effect.'));
        }
        const res = changeCommandRule(file, { project: f.project || null, list: sub === 'deny' ? 'deny' : 'allow', rule, remove: sub === 'remove', expectedConfig });
        let changed = res.changed;
        let msg;
        if (sub === 'remove') {
          const again = changeCommandRule(file, { project: f.project || null, list: 'deny', rule, remove: true });
          changed = res.changed || again.changed;
          msg = changed ? `Removed "${rule}"${f.project ? ` from ${res.where}` : ''}.` : `No saved rule "${rule}"${f.project ? ` for ${res.where}` : ''}.`;
        } else {
          msg = res.changed ? `Saved ${sub} rule "${rule}"${res.where ? ` for ${res.where}` : ' for all projects'}. A running tether uses it right away.` : `Already saved: "${rule}".`;
        }
        out(msg);
        return { ok: true, exitCode: 0, lines, errLines, summary: msg, changed, effect: changed ? 'config' : 'none' };
      }

      case 'sandbox': {
        const [sub, ...rest] = args;
        const sb = defaultSandbox();
        if (sub === 'check') {
          if (!sb.supported()) {
            const msg = 'The sandbox is Windows-only for now; on this system commands run without it.';
            out(msg);
            return { ok: true, exitCode: 0, lines, errLines, summary: msg, changed: false, effect: 'none' };
          }
          out(`Checking the sandbox (the first run builds its launcher; this can take a few seconds)${GLYPHS.ellipsis}`);
          const r = await sb.check({ log: (t) => out(`  ${t}`) });
          out(r.ok ? theme.green('The sandbox works.') : theme.red('The sandbox does not work on this computer. run_command will refuse to run until you fix it or set "sandbox": "off" in the config.'));
          return { ok: r.ok, exitCode: r.ok ? 0 : 1, lines, errLines, summary: r.ok ? 'The sandbox works.' : 'Sandbox check failed', changed: false, effect: 'none' };
        }
        if (sub === 'remove') {
          const pf = parseFlags(rest, { '--project': 'value' });
          if (!pf.ok) throw new CliError(pf.error);
          const f = pf.flags;
          let roots = null;
          if (f.project) {
            const p = resolveProjects(readConfigFile(file), loadSettings(['--config', file])).projects.find((x) => x.name.toLowerCase() === f.project.toLowerCase());
            if (!p) throw new CliError(`No project named "${f.project}"`);
            roots = [p.path];
          }
          const done = await sb.remove(roots);
          const msg = done.length ? `Removed the sandbox's access from ${done.length} project${done.length === 1 ? '' : 's'}:\n  ${done.join('\n  ')}` : 'Nothing to remove.';
          out(msg);
          return { ok: true, exitCode: 0, lines, errLines, summary: done.length ? `Removed sandbox access from ${done.length} project(s)` : 'Nothing to remove.', changed: done.length > 0, effect: 'config' };
        }
        throw new CliError('Usage: tether sandbox check | tether sandbox remove [--project <name>]');
      }

      case 'name': {
        const text = args.join(' ').trim();
        if (!text || text.length > 60) throw new CliError('Usage: tether name <text>   (up to 60 characters; restart tether, then re-add the app in Gemini to see the new name)');
        const msg = editConfig(file, (cfg) => { cfg.appName = text; return `App name set to "${text}". Restart tether to use it.`; });
        out(msg);
        return { ok: true, exitCode: 0, lines, errLines, summary: msg, changed: true, effect: 'config', requiresRestart: true };
      }

      case 'revoke': {
        if (args.length) throw new CliError('Usage: tether revoke');
        rmSync(path.join(STATE_DIR, 'oauth.json'), { force: true });
        const msg = 'Every connected app is signed out. Restart tether if it is running; apps must approve again with a new code.';
        out(msg);
        return { ok: true, exitCode: 0, lines, errLines, summary: 'Signed out all connected apps', changed: true, effect: 'oauth', requiresRestart: true };
      }

      default:
        throw new CliError(`Unknown command "${cmd}" (see tether help)`);
    }
  } catch (e) {
    const code = e instanceof CliError ? e.exitCode : 2;
    const message = e && e.message ? e.message : String(e);
    return { ok: false, exitCode: code, error: message, lines, errLines: [...errLines, message], summary: message, changed: false, effect: 'none' };
  }
}

/** Executes a raw `tether ...` command line via the shared tokenizer + command dispatcher. */
async function executeCliLine(rawLine, opts = {}) {
  const tok = tokenizeCli(rawLine);
  if (!tok.ok) return { ok: false, exitCode: 2, error: tok.error, lines: [], errLines: [tok.error], summary: tok.error, changed: false, effect: 'none' };
  let argv = tok.args.slice();
  if (argv.length && argv[0].toLowerCase() === 'tether') argv = argv.slice(1);
  if (!argv.length) {
    return { ok: false, exitCode: 2, error: 'Enter a Tether CLI command (e.g. tether status).', lines: [], errLines: [], summary: 'No command entered', changed: false, effect: 'none' };
  }
  const first = argv[0];
  if (opts.mode !== 'external' && first.startsWith('-') && START_FLAGS.has(first)) {
    const msg = 'Cannot start another Tether session from inside a running session. Run this in a separate terminal.';
    return { ok: false, exitCode: 2, error: msg, lines: [], errLines: [msg], summary: msg, changed: false, effect: 'none' };
  }
  return executeCommand(first, argv.slice(1), opts);
}

module.exports = {
  HELP,
  COMMAND_SPECS,
  CliError,
  isCliInput,
  tokenizeCli,
  parseFlags,
  inspectCliLine,
  completeCliLine,
  executeCommand,
  executeCliLine,
  addProject,
  addWorkspace,
  helpForSpec,
};
