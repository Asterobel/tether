'use strict';
// Rules for the run_command tool. Modelled on Claude Code's Bash permissions:
//   * read-only commands (READ_ONLY) run without asking,
//   * a built-in deny list is always refused and can never be overridden,
//   * anything else asks the owner in the tether terminal, who may save an "always allow" rule.
// Commands are never given to a shell. parseCommand turns the text into an argv array and refuses every shell
// operator, so `a && b`, pipes, redirects and substitutions cannot be expressed at all.
//
// Rule syntax (strings):
//   "git log"     exactly those tokens (no more, no fewer)
//   "git log *"   argv that starts with git log, followed by anything (including nothing)
// A program name matches case-insensitively with its directory and any .exe/.cmd/.bat/.com suffix removed.
// Arguments are compared exactly (case-sensitive). A quoted "*" is a literal asterisk, not a wildcard.
//
// Parts of the built-in deny list (forced rm, del /f, URL launches through browsers and explorer, wrapper unwrapping)
// are ported from OpenAI Codex's command-safety classifiers (Apache-2.0, codex-rs/shell-command
// is_dangerous_command.rs and windows_dangerous_commands.rs, commit dba4920b862478979ea97a4cc77b9e0a4fd8b0af),
// adapted to tether's argv model (tether never runs a shell, so the shell- and PowerShell-script parsing is not needed).
// See NOTICE.
const fs = require('fs');
const os = require('os');
const path = require('path');

class CommandError extends Error {}

const ADVICE = 'Run commands one at a time, as a plain program with arguments (no shell syntax), and use the file, search and git tools for anything they can do.';
const FORBIDDEN_OUTSIDE_QUOTES = new Set(['&', '|', ';', '<', '>', '`', '%', '^', '!']);

/** Splits a command into [{ v: value, q: any part was quoted }]. Throws CommandError on anything shell-like. */
function tokenize(str) {
  if (typeof str !== 'string') throw new CommandError('The command must be text');
  if (!str.trim()) throw new CommandError('The command is empty');
  if (str.length > 4000) throw new CommandError('The command is too long');
  const tokens = [];
  let cur = '';
  let inTok = false;
  let quoted = false;
  let quote = null;
  const bad = (what) => { throw new CommandError(`Not allowed: ${what}. ${ADVICE}`); };
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const code = ch.charCodeAt(0);
    if (ch === '\n' || ch === '\r') bad('line breaks');
    if ((code < 32 && ch !== '\t') || code === 127) bad('control characters');
    if (quote) {
      if (ch === quote) quote = null; else cur += ch; // no escape sequences: backslashes are literal (Windows paths)
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; inTok = true; quoted = true; continue; }
    if (ch === ' ' || ch === '\t') {
      if (inTok) { tokens.push({ v: cur, q: quoted }); cur = ''; inTok = false; quoted = false; }
      continue;
    }
    if (FORBIDDEN_OUTSIDE_QUOTES.has(ch)) bad(`"${ch}" (shell operators, redirects, variables and escapes are never interpreted)`);
    if (ch === '$' && str[i + 1] === '(') bad('"$(" (command substitution)');
    cur += ch; inTok = true;
  }
  if (quote) throw new CommandError(`Unbalanced quote in the command. ${ADVICE}`);
  if (inTok) tokens.push({ v: cur, q: quoted });
  if (!tokens.length) throw new CommandError('The command is empty');
  return tokens;
}

/** Command text -> argv array. Throws CommandError (message is safe to show the model). */
const parseCommand = (str) => tokenize(str).map((t) => t.v);

/** Program name for matching: no directory, lower case, no .exe/.cmd/.bat/.com suffix. */
function normProgram(p) {
  const base = String(p).split(/[\\/]/).pop().toLowerCase();
  return base.replace(/\.(exe|cmd|bat|com)$/, '');
}

/** Rule text -> { tokens, wildcard } or null when it does not parse. */
function parseRule(rule) {
  let toks;
  try { toks = tokenize(rule); } catch { return null; }
  const wildcard = toks.length > 1 && toks[toks.length - 1].v === '*' && !toks[toks.length - 1].q;
  const fixed = (wildcard ? toks.slice(0, -1) : toks).map((t) => t.v);
  return { fixed, wildcard };
}

/** Problem with a rule, or null. */
function ruleProblem(rule) {
  if (typeof rule !== 'string' || !rule.trim()) return 'a rule must be non-empty text';
  if (rule.length > 500) return 'a rule is too long';
  let toks;
  try { toks = tokenize(rule); } catch (e) { return e.message; }
  if (toks.length === 1 && toks[0].v === '*' && !toks[0].q) return 'a rule must name a program ("*" alone would allow everything)';
  return null;
}

function ruleMatches(rule, argv) {
  const r = parseRule(rule);
  if (!r || ruleProblem(rule)) return false;
  const { fixed, wildcard } = r;
  if (wildcard ? argv.length < fixed.length : argv.length !== fixed.length) return false;
  if (normProgram(fixed[0]) !== normProgram(argv[0])) return false;
  for (let i = 1; i < fixed.length; i++) if (fixed[i] !== argv[i]) return false;
  return true;
}

// ---- built-in read-only commands -------------------------------------------------------------------------------

const READ_ONLY = [
  'git status *', 'git log *', 'git diff *', 'git show *', 'git branch', 'git remote -v', 'git rev-parse *',
  'node --version', 'npm --version', 'java -version', 'java --version', 'mvn -v', 'mvn --version', 'python --version',
  'where *', 'which *',
];
const GIT_READ_SUBS = new Set(['status', 'log', 'diff', 'show']);
const BRANCH_FLAGS = new Set(['-a', '-v', '-vv', '--list']);
// git accepts unique prefixes of long options. --output writes a file; --ext-diff/--textconv run helper programs;
// --no-index reads files outside the repository.
const GIT_UNSAFE_ARG = /^--(ou|ext|tex|no-i)/;

function isReadOnly(argv) {
  if (!argv.length) return false;
  if (normProgram(argv[0]) === 'git' && argv[1] === 'branch') return argv.slice(2).every((a) => BRANCH_FLAGS.has(a));
  if (!READ_ONLY.some((r) => ruleMatches(r, argv))) return false;
  if (normProgram(argv[0]) === 'git' && GIT_READ_SUBS.has(argv[1])) return !argv.slice(2).some((a) => GIT_UNSAFE_ARG.test(a));
  return true;
}

// ---- built-in deny ---------------------------------------------------------------------------------------------

const DENY_SUMMARY = [
  'shells and shell-like launchers: cmd, powershell/pwsh (unless run with -File), bash, sh, zsh and similar (unless given a script file), wsl',
  'interpreters with inline code: node -e/--eval/-p/--print, python/py -c, perl -e, ruby -e, php -r, Rscript -e',
  'git push --force / -f / --force-with-lease / "+branch", git reset --hard, git clean, git checkout -- / -f / ., git restore',
  'recursive deletes: rm -r/-rf, rmdir /s, rd /s, del /s',
  'forced rm and "del /f"; opening web addresses through browsers, explorer or start',
  'system and network tools: format, diskpart, shutdown, reboot, reg, regedit, netsh, curl, wget, Invoke-WebRequest, certutil, bitsadmin, mshta, wscript, cscript, rundll32, regsvr32',
  'wrappers (env, xargs, sudo, start, ...) that launch any of the above',
];

const ALWAYS_DENIED = new Set(['cmd', 'wsl', 'format', 'diskpart', 'shutdown', 'reboot', 'reg', 'regedit', 'netsh', 'curl', 'wget',
  'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'certutil', 'bitsadmin', 'mshta', 'wscript', 'cscript', 'rundll32', 'regsvr32']);
const POSIX_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh']);
const WRAPPERS = new Set(['env', 'xargs', 'sudo', 'doas', 'start', 'call', 'command', 'exec', 'nohup', 'nice', 'time', 'timeout', 'setsid', 'stdbuf', 'busybox', 'runas']);
const URL_LAUNCHERS = new Set(['explorer', 'chrome', 'msedge', 'firefox', 'iexplore', 'brave', 'opera', 'vivaldi']);
const isPython = (p) => /^(python[\d.]*|pythonw|py)$/.test(p);

/** Scans interpreter options up to the first script/positional. `test(arg)` returns true to deny. */
function scanOptions(args, valueFlags, test) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (test(a)) return true;
    if (valueFlags.has(a)) { i++; continue; }
    if (!a.startsWith('-')) return false; // first positional: the script; the rest are its own arguments
  }
  return false;
}

function gitSubcommand(argv) {
  const withValue = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
  let i = 1;
  while (i < argv.length && argv[i].startsWith('-')) i += withValue.has(argv[i]) ? 2 : 1;
  return { sub: argv[i], rest: argv.slice(i + 1) };
}

/** Reason the command is refused for good, or null. Cannot be overridden by owner rules. */
function builtinDeny(argv) {
  const prog = normProgram(argv[0]);
  const args = argv.slice(1);
  const lower = args.map((a) => a.toLowerCase());
  const no = (why) => why;

  if (ALWAYS_DENIED.has(prog)) return no(`"${prog}" is never allowed`);
  if (POSIX_SHELLS.has(prog)) return !args.length || args[0].startsWith('-') ? no(`"${prog}" is only allowed with a script file as its first argument`) : null;
  if (prog === 'powershell' || prog === 'pwsh') {
    for (const a of lower) {
      if (!a.startsWith('-') && !a.startsWith('/')) continue;
      const n = a.replace(/^[-/]/, '-');
      if (n === '-') return no('PowerShell reading commands from stdin is not allowed');
      if (n.length >= 2 && ('-command'.startsWith(n) || '-encodedcommand'.startsWith(n) || n === '-ec')) return no('PowerShell inline commands are not allowed (use -File script.ps1)');
      if (n.length >= 2 && '-file'.startsWith(n)) return null;
    }
    return no('PowerShell is only allowed with -File <script>');
  }
  if (prog === 'node' || prog === 'nodejs') {
    const vf = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--input-type', '--conditions', '-C', '--title']);
    return scanOptions(args, vf, (a) => /^(-[ep]|-pe|-ep|-i|--eval|--print|--interactive)(=|$)/.test(a)) ? no('node inline code (-e/-p) is not allowed') : null;
  }
  if (isPython(prog)) {
    // Walk option clusters like -Bc: 'c' means inline code, 'm' means a module (its arguments are its own).
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '-') return no('python reading code from stdin is not allowed');
      if (a.startsWith('--')) continue;
      if (a.startsWith('-')) {
        for (const ch of a.slice(1)) {
          if (ch === 'c') return no('python -c is not allowed');
          if (ch === 'm') return null;
          if (ch === 'W' || ch === 'X' || ch === 'Q') { if (a.length === 2) i++; break; }
        }
        continue;
      }
      return null;
    }
    return null;
  }
  if (prog === 'perl' || prog === 'ruby') return scanOptions(args, new Set(['-I', '-r']), (a) => /^-[A-Za-z]*[eE]/.test(a)) ? no(`${prog} -e is not allowed`) : null;
  if (prog === 'php') return scanOptions(args, new Set(), (a) => /^-[A-Za-z]*r/.test(a) && !a.startsWith('--')) ? no('php -r is not allowed') : null;
  if (prog === 'rscript') return scanOptions(args, new Set(), (a) => /^-e/.test(a)) ? no('Rscript -e is not allowed') : null;
  if (prog === 'git') {
    const { sub, rest } = gitSubcommand(argv);
    if (sub === 'push' && rest.some((a) => /^--for/.test(a) || /^-[A-Za-z]*f/.test(a) && !a.startsWith('--') || /^\+/.test(a) || /^--mirror/.test(a))) return no('force-pushing is not allowed (tether\'s git_push never forces)');
    if (sub === 'reset' && rest.some((a) => /^--(ha|me)/.test(a))) return no('git reset --hard is not allowed');
    if (sub === 'clean') return no('git clean is not allowed');
    if (sub === 'checkout' && rest.some((a) => a === '--' || a === '.' || a === '-f' || a === '--force')) return no('git checkout that discards changes is not allowed');
    if (sub === 'restore') return no('git restore is not allowed (it discards changes)');
    return null;
  }
  if (prog === 'rm') {
    const flags = args.slice(0, args.indexOf('--') < 0 ? args.length : args.indexOf('--'));
    if (flags.some((a) => a === '--recursive' || /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(a))) return no('recursive rm is not allowed');
    if (flags.some((a) => a === '--force' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a))) return no('forced rm is not allowed');
    return null;
  }
  if (prog === 'rmdir' || prog === 'rd' || prog === 'del' || prog === 'erase') {
    if (lower.includes('/s')) return no(`"${prog} /s" is not allowed`);
    if ((prog === 'del' || prog === 'erase') && lower.includes('/f')) return no(`"${prog} /f" is not allowed`);
    return null;
  }
  if (URL_LAUNCHERS.has(prog) && args.some((a) => /https?:\/\/\S/i.test(a))) return no(`"${prog}" opening a web address is not allowed`);
  if (prog === 'start' && args.some((a) => /https?:\/\/\S/i.test(a))) return no('"start" opening a web address is not allowed');
  if (WRAPPERS.has(prog)) {
    for (let i = 1; i < argv.length; i++) { const r = builtinDeny(argv.slice(i)); if (r) return `${prog} wrapping a refused command: ${r}`; }
  }
  return null;
}

// ---- decisions and rule helpers --------------------------------------------------------------------------------

/** 'deny' | 'allow' | 'ask'. Order: built-in deny, owner deny, built-in read-only, owner allow, else ask. */
function decide(argv, { allow = [], deny = [] } = {}) {
  if (builtinDeny(argv)) return 'deny';
  if (deny.some((r) => ruleMatches(r, argv))) return 'deny';
  if (isReadOnly(argv)) return 'allow';
  if (allow.some((r) => ruleMatches(r, argv))) return 'allow';
  return 'ask';
}

/** Rule text for one token, quoted so it parses back to the same token (and "*" stays literal). */
function quoteToken(t) {
  if (t !== '' && /^[A-Za-z0-9_@+=:,./\\~-]+$/.test(t)) return t;
  return t.split("'").map((p) => `'${p}'`).join('"\'"');
}

/** The rule that matches exactly this command. */
const exactRule = (argv) => argv.map(quoteToken).join(' ');

/** "Always allow commands starting with": first two tokens + " *" (first token only when it is alone). */
function suggestPrefix(argv) {
  if (!argv.length) return null;
  return `${argv.slice(0, 2).map(quoteToken).join(' ')} *`;
}

const DANGEROUS = new Set(['node', 'nodejs', 'deno', 'bun', 'bunx', 'npx', 'pnpx', 'python', 'python2', 'python3', 'pythonw', 'py', 'java', 'javaw',
  'powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'wsl', 'perl', 'ruby', 'php', 'lua', 'rscript',
  'env', 'xargs', 'sudo', 'doas', 'start', 'call', 'command', 'exec', 'nohup', 'nice', 'time', 'timeout', 'setsid', 'stdbuf', 'busybox', 'runas',
  'find', 'awk', 'gawk', 'sed', 'wscript', 'cscript', 'mshta', 'rundll32', 'regsvr32', 'msiexec']);

/** True when a prefix rule would let the model run arbitrary code (interpreters, shells, launchers, bare "git *"). */
function dangerousPrefix(rule) {
  const r = parseRule(rule);
  if (!r || !r.wildcard) return false;
  const prog = normProgram(r.fixed[0]);
  if (/^python[\d.]*$/.test(prog) || DANGEROUS.has(prog)) return true;
  if (prog === 'git' && (r.fixed.length < 2 || r.fixed[1].startsWith('-'))) return true; // aliases, -c, difftool...
  return false;
}

/** Problems in a { allow, deny } block (never fatal). */
function commandProblems(commands, where = 'config') {
  const out = [];
  if (commands === undefined) return out;
  if (!commands || typeof commands !== 'object' || Array.isArray(commands)) return [`${where}: "commands" must be an object with allow and deny lists`];
  for (const key of Object.keys(commands)) {
    if (key !== 'allow' && key !== 'deny') { out.push(`${where}: unknown commands key "${key}" (use allow, deny)`); continue; }
    if (!Array.isArray(commands[key])) { out.push(`${where}: commands.${key} must be a list of rules`); continue; }
    for (const r of commands[key]) { const p = ruleProblem(r); if (p) out.push(`${where}: commands.${key} rule ${JSON.stringify(r)}: ${p}`); }
  }
  return out;
}

/** Valid rules only, from any number of { allow, deny } blocks. */
function mergeCommands(...blocks) {
  const out = { allow: [], deny: [] };
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    for (const k of ['allow', 'deny']) {
      if (!Array.isArray(b[k])) continue;
      for (const r of b[k]) if (!ruleProblem(r) && !out[k].includes(r)) out[k].push(r);
    }
  }
  return out;
}

// ---- auto mode: commands refused without a prompt ----------------------------------------------------------------
// In auto mode (sandbox on) unknown commands run unasked, except the ones below, which are refused: things that reach
// outside this computer, publish or deploy, read credentials, switch off safety checks or delete outside the project.
// Modelled on the "blocked by default" list of Claude Code's auto mode. Ask mode prompts for them like anything else,
// and an owner allow rule overrides this list (the built-in deny list can never be overridden).

const AUTO_BLOCKED = [
  'remote access and copying off this computer: ssh, scp, sftp, rsync, plink, pscp, putty, telnet, nc/ncat/netcat, socat, ftp, tftp',
  'publishing and deploying: npm/pnpm/yarn publish, mvn deploy, gradle publish*, cargo publish, twine upload, gem push, dotnet nuget push, gh (any), docker push/login, kubectl apply/delete/edit/patch/scale/drain/exec/port-forward, helm install/upgrade/uninstall, terraform/pulumi/cdk/terragrunt apply/destroy/deploy, az, aws, gcloud',
  'git network and history operations: git push, git remote add/set-url/remove, git commit --amend, git stash drop/clear, git config --global/--system',
  'tunnels: cloudflared, ngrok, tailscale funnel/serve',
  'credential files outside the project: .ssh, .aws, .azure, .config/gcloud, .kube, .gnupg, .docker/config.json, .git-credentials, .netrc, .npmrc, .pypirc, tether\'s own settings folder, Windows credential stores, browser profiles, .env files',
  'flags that switch off safety checks: --insecure, --no-verify, --dangerously*, --yes-always, --unsafe*, --allow-root, --disable-sandbox, --no-sandbox',
  'deleting (rm, rmdir, del, erase, rd, shred, srm) anything outside the project, the project folder itself, or a bare "*"',
];

const REMOTE_PROGRAMS = new Set(['ssh', 'scp', 'sftp', 'rsync', 'plink', 'pscp', 'putty', 'telnet', 'nc', 'ncat', 'netcat', 'socat', 'ftp', 'tftp']);
const CLOUD_PROGRAMS = new Set(['gh', 'az', 'aws', 'gcloud']);
const TUNNEL_PROGRAMS = new Set(['cloudflared', 'ngrok']);
const DELETE_PROGRAMS = new Set(['rm', 'rmdir', 'del', 'erase', 'rd', 'shred', 'srm']);
const SAFETY_FLAG = /^--(insecure$|no-verify|dangerously|yes-always$|unsafe|allow-root$|disable-sandbox$|no-sandbox$)/i;
const SENSITIVE_PATH = [
  /(^|\/)\.ssh(\/|$)/, /(^|\/)\.aws(\/|$)/, /(^|\/)\.azure(\/|$)/, /(^|\/)\.config\/gcloud(\/|$)/, /(^|\/)\.config\/gh(\/|$)/, /(^|\/)\.kube(\/|$)/,
  /(^|\/)\.gnupg(\/|$)/, /(^|\/)\.docker\/config\.json$/, /(^|\/)\.git-credentials$/, /(^|\/)\.netrc$/, /(^|\/)\.npmrc$/, /(^|\/)\.pypirc$/,
  /(^|\/)\.tether(\/|$)/, /(^|\/)\.neon-bridge(\/|$)/, /\/appdata\/(roaming|local)\/microsoft\/credentials(\/|$)/,
  /\/appdata\/local\/(google\/chrome|microsoft\/edge|bravesoftware\/brave-browser|vivaldi|opera software)\/.*user data(\/|$)/, /\/appdata\/local\/[^/]+\/[^/]*\/?user data(\/|$)/,
  /\/appdata\/roaming\/mozilla\/firefox(\/profiles)?(\/|$)/, /\/appdata\/roaming\/opera software(\/|$)/,
  /\/\.config\/(google-chrome|chromium|microsoft-edge|BraveSoftware)(\/|$)/i, /\/\.mozilla\/firefox(\/|$)/, /\/library\/application support\/(google\/chrome|firefox)(\/|$)/,
  /(^|\/)\.env(\.[^/]*)?$/,
];

const slashes = (p) => p.replace(/\\/g, '/');
const under = (child, parent) => { const r = path.relative(parent, child); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };

function resolveArg(arg, root, home) {
  let v = arg;
  const eq = /^--?[A-Za-z][\w-]*=(.+)$/.exec(v);
  if (eq) v = eq[1];
  else if (v.startsWith('-')) return null;
  if (!v || v.length > 1000) return null;
  if (v === '~' || /^~[\\/]/.test(v)) v = path.join(home, v.slice(1));
  try { return path.resolve(root, v); } catch { return null; }
}

/** Why auto mode refuses this command, or null. `root` is the project folder; `stateDir` is tether's settings folder. */
function autoBlockReason(argv, { root, stateDir = null, home = os.homedir() } = {}) {
  const prog = normProgram(argv[0]);
  const args = argv.slice(1);
  const lower = args.map((a) => a.toLowerCase());
  const positional = args.filter((a) => !a.startsWith('-'));
  const pos0 = (positional[0] || '').toLowerCase();
  const has = (v) => positional.some((a) => a.toLowerCase() === v);

  if (REMOTE_PROGRAMS.has(prog)) return `"${prog}" reaches other machines`;
  if (CLOUD_PROGRAMS.has(prog)) return `"${prog}" acts on a cloud account with your credentials`;
  if (TUNNEL_PROGRAMS.has(prog)) return `"${prog}" opens a tunnel to this computer`;
  if (prog === 'tailscale' && (has('funnel') || has('serve'))) return 'tailscale funnel/serve exposes this computer';
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(prog) && (['publish', 'unpublish', 'login', 'adduser'].includes(pos0) || (pos0 === 'npm' && (positional[1] || '').toLowerCase() === 'publish'))) return `"${prog} ${pos0}" publishes or signs in to a registry`;
  if (['mvn', 'mvnw', 'mvnd'].includes(prog) && positional.some((a) => /(^|:)deploy(:|$)/i.test(a))) return 'mvn deploy publishes artifacts';
  if (['gradle', 'gradlew'].includes(prog) && positional.some((a) => /^(.*:)?(publish|uploadarchives)/i.test(a))) return 'gradle publish publishes artifacts';
  if (prog === 'cargo' && pos0 === 'publish') return 'cargo publish publishes a crate';
  if (prog === 'twine' && pos0 === 'upload') return 'twine upload publishes a package';
  if (prog === 'gem' && pos0 === 'push') return 'gem push publishes a gem';
  if (prog === 'dotnet' && pos0 === 'nuget' && (positional[1] || '').toLowerCase() === 'push') return 'dotnet nuget push publishes a package';
  if ((prog === 'docker' || prog === 'podman') && ['push', 'login'].includes(pos0)) return `"${prog} ${pos0}" uses a container registry`;
  if (prog === 'kubectl' && ['apply', 'delete', 'edit', 'patch', 'scale', 'drain', 'exec', 'port-forward', 'replace', 'rollout', 'cordon', 'uncordon', 'taint'].includes(pos0)) return `"kubectl ${pos0}" changes a cluster`;
  if (prog === 'helm' && ['install', 'upgrade', 'uninstall', 'rollback'].includes(pos0)) return `"helm ${pos0}" changes a cluster`;
  if (['terraform', 'terragrunt', 'pulumi', 'cdk', 'tofu'].includes(prog) && positional.some((a) => ['apply', 'destroy', 'deploy', 'up', 'import', 'run-all'].includes(a.toLowerCase()))) return `"${prog}" changes real infrastructure`;
  if (prog === 'git') {
    const { sub, rest } = gitSubcommand(argv);
    const restPos = rest.filter((a) => !a.startsWith('-')).map((a) => a.toLowerCase());
    if (sub === 'push') return 'git push (use the git_push tool)';
    if (sub === 'remote' && ['add', 'set-url', 'remove', 'rm', 'rename'].includes(restPos[0])) return `git remote ${restPos[0]} changes where code is sent`;
    if (sub === 'commit' && rest.some((a) => /^--am/.test(a))) return 'git commit --amend rewrites history';
    if (sub === 'stash' && ['drop', 'clear'].includes(restPos[0])) return `git stash ${restPos[0]} discards saved work`;
    if (sub === 'config' && rest.some((a) => /^--(global|system|file)/.test(a))) return 'git config --global/--system changes settings outside the project';
  }
  const flag = args.find((a) => SAFETY_FLAG.test(a));
  if (flag) return `"${flag}" switches off a safety check`;
  if (lower.includes('-k') && ['curl', 'wget'].includes(prog)) return 'insecure transfer';

  const rootAbs = path.resolve(root);
  const state = stateDir ? path.resolve(stateDir) : null;
  const winFlag = (a) => process.platform === 'win32' && /^\/[a-z?]$/i.test(a);
  const targets = [];
  for (const a of args) {
    if (DELETE_PROGRAMS.has(prog) && winFlag(a)) continue;
    const abs = resolveArg(a, rootAbs, home);
    if (!abs) continue;
    targets.push([a, abs]);
    if (under(abs, rootAbs)) continue;
    const norm = slashes(abs).toLowerCase();
    if (SENSITIVE_PATH.some((re) => re.test(norm)) || (state && under(abs, state))) return `"${a}" is a credential or settings location outside the project`;
  }
  if (DELETE_PROGRAMS.has(prog)) {
    for (const [a, abs] of targets) {
      if (a.startsWith('-')) continue;
      if (!under(abs, rootAbs)) return `deleting "${a}" outside the project`;
      if (path.relative(rootAbs, abs) === '' ) return 'deleting the project folder itself';
      if (/^\*(\.\*)?$/.test(path.basename(abs)) && path.relative(rootAbs, path.dirname(abs)) === '') return `deleting "${a}" matches everything in the project`;
    }
  }
  return null;
}

// ---- git hardening ----------------------------------------------------------------------------------------------
// git runs programs named in a repository's own config (fsmonitor, pagers, diff/filter drivers, aliases, ssh
// command...), and an approved build script may have rewritten .git/config. So every git run is started with the
// risky settings forced off, and a repo whose config defines any of them does not get auto-allowed.

const GIT_RISKY_KEY = /^(core\.(fsmonitor|pager|sshcommand|editor|askpass|gitproxy)|pager\.|diff\.|difftool\.|merge\.|filter\.|alias\.|gpg\.|credential\.|include\.|includeif\.|sequence\.editor|interactive\.)/i;

/** First config key that can make git run a program, from `git config --local --includes --list -z` output; else null. */
function gitConfigRisk(listOutput) {
  for (const rec of String(listOutput).split('\0')) {
    const key = rec.split('\n')[0];
    if (key && GIT_RISKY_KEY.test(key)) return key;
  }
  return null;
}

/** argv for a git run with fsmonitor, hooks, pager and external diff/textconv switched off (placed after any user -c). */
function hardenGit(argv, hooksDir) {
  if (normProgram(argv[0]) !== 'git') return argv;
  const { sub } = gitSubcommand(argv);
  const at = argv.indexOf(sub, 1);
  if (sub === undefined || at < 0) return argv;
  const head = argv.slice(0, at);
  const tail = argv.slice(at + 1);
  const extra = ['-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${hooksDir}`, '-c', 'core.pager=cat', '--no-pager'];
  const after = ['log', 'diff', 'show'].includes(sub) ? ['--no-ext-diff', '--no-textconv'] : [];
  return [...head, ...extra, sub, ...after, ...tail];
}

// ---- environment and program lookup ----------------------------------------------------------------------------

const SECRET_NAME = /TOKEN|SECRET|PASSW(?:OR)?D|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CRED/i; // AWS_ACCESS_KEY_ID, *_CREDENTIALS, ...

/** A copy of the environment without tether's tunnel token or anything that looks like a credential. */
function scrubEnv(env = process.env) {
  const out = { ...env };
  delete out.TETHER_TUNNEL_TOKEN;
  delete out.NEON_BRIDGE_TUNNEL_TOKEN;
  delete out.TETHER_SUPERVISOR_TOKEN;
  delete out.TETHER_HUB_TOKEN;
  for (const k of Object.keys(out)) if (SECRET_NAME.test(k)) delete out[k];
  return out;
}

// Windows App Execution Aliases (Microsoft Store Python, winget, wt, ...) are reparse points that stat() cannot follow
// (EACCES), though they start normally. lstat() still sees them, so a link that stat() refuses counts as a program.
const isFile = (p) => {
  try { return fs.statSync(p).isFile(); } catch (e) {
    if (process.platform !== 'win32' || e.code !== 'EACCES') return false;
    try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
  }
};

/**
 * Absolute path of the program, or null. PATH is searched explicitly (and PATHEXT on Windows), so the project
 * folder is never searched implicitly: a file the model wrote there cannot be started by a bare name.
 */
function resolveProgram(prog, cwd, env = process.env, platform = process.platform) {
  const win = platform === 'win32';
  const exts = win ? (env.PATHEXT || env.Pathext || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  const known = win ? ['.exe', '.com', '.cmd', '.bat'] : null;
  const candidates = (base) => {
    if (!win) return [base];
    const ext = path.extname(base).toLowerCase();
    if (known.includes(ext)) return [base];
    return exts.filter((e) => known.includes(e.toLowerCase())).map((e) => base + e);
  };
  const usable = (p) => isFile(p) && (win || (() => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } })());
  if (/[\\/]/.test(prog)) {
    for (const c of candidates(path.resolve(cwd, prog))) if (usable(c)) return c;
    return null;
  }
  const dirs = (env.PATH || env.Path || '').split(path.delimiter).filter((d) => d && path.isAbsolute(d));
  for (const d of dirs) for (const c of candidates(path.join(d, prog))) if (usable(c)) return c;
  return null;
}

const CMD_UNSAFE = /["%^&|<>!\r\n\0]/;

/**
 * How to start a resolved program without a shell. Batch files (.cmd/.bat) cannot be started directly, so they go
 * through `cmd.exe /d /s /c "<prog> <args>"` with every argument in double quotes. That is safe here because inside
 * double quotes cmd.exe only treats % (variable expansion), ! (delayed expansion) and " (the quote itself) specially,
 * and the other metacharacters (& | < > ^) are literal. All of those are refused in arguments below (and the parser
 * already refuses them outside quotes), so no argument can break out of its quotes or expand a variable.
 */
function buildSpawn(file, args, platform = process.platform) {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(file)) {
    for (const a of [file, ...args]) {
      if (CMD_UNSAFE.test(a)) throw new CommandError('A batch file cannot be run with arguments containing " % ^ & | < > or !. Use a different form of the command.');
    }
    const line = [file, ...args].map((a) => `"${a}"`).join(' ');
    return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], options: { windowsVerbatimArguments: true } };
  }
  return { file, args, options: {} };
}

module.exports = {
  CommandError, parseCommand, normProgram, ruleMatches, ruleProblem, isReadOnly, builtinDeny, decide, exactRule, suggestPrefix,
  dangerousPrefix, autoBlockReason, AUTO_BLOCKED, gitConfigRisk, hardenGit, GIT_RISKY_KEY, commandProblems, mergeCommands, scrubEnv, resolveProgram, buildSpawn, quoteToken, parseRule, READ_ONLY, DENY_SUMMARY,
};
