'use strict';
// The tools exposed to the model. There is deliberately no free-form shell and no network fetch. Git work goes through
// fixed tools (branch, commit, push, merge; never forced, hooks disabled); builds/tests run only as approved tasks.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { JailError } = require('./jail');
const cmds = require('./commands');
const { SandboxError } = require('./sandbox');
const { SkillError } = require('./skills');
const { AUTHORITY_CONTRACT } = require('./supervisor');

// Every tool declares one access class; createTools refuses to build a registry with a missing or inconsistent one,
// so a new tool cannot skip classification:
//   read     changes nothing, so it works on every project (including read-only reference projects)
//   write    changes files, git state or runs project code: refused on a read-only project
//   command  run_command: allowed on a read-only project only for read-only argv (checked in the tool)
const ACCESS_CLASSES = ['read', 'write', 'command'];
function checkClassified(tools) {
  for (const t of tools) {
    if (!ACCESS_CLASSES.includes(t.access)) throw new Error(`Tool ${t.name} has no access class (${ACCESS_CLASSES.join('|')})`);
    if ('write' in t) throw new Error(`Tool ${t.name}: use "access", not "write"`);
    const hinted = t.annotations && t.annotations.readOnlyHint === true;
    if ((t.access === 'read') !== hinted) throw new Error(`Tool ${t.name}: access "${t.access}" disagrees with its readOnlyHint`);
  }
}

class ToolError extends Error {}

// Generated or vendored folders: listed but not expanded, and not searched unless git tracks files in them.
const SKIP_DIRS = new Set(['.git', 'node_modules', 'target', '.gradle', '__pycache__', '.venv', 'venv', '.tox', '.mypy_cache',
  '.pytest_cache', '.next', '.nuxt', '.svelte-kit', '.turbo', '.parcel-cache', '.cache', 'bower_components', '.terraform']);
const MAX_READ_LINES = 2000;
const MAX_OUTPUT = 200 * 1024;
const TASK_WAIT_MS = 45_000;

const clip = (s, max = MAX_OUTPUT) => (s.length <= max ? s : s.slice(0, max) + `\n… [truncated ${s.length - max} characters]`);

function looksBinary(buf) {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

async function readText(abs, maxBytes) {
  const st = await fsp.stat(abs);
  if (!st.isFile()) throw new ToolError('Not a file');
  if (st.size > maxBytes) throw new ToolError(`File is ${st.size} bytes, over the ${maxBytes}-byte limit`);
  const buf = await fsp.readFile(abs);
  if (looksBinary(buf)) throw new ToolError('Binary file; not shown');
  return buf.toString('utf8');
}

async function writeAtomic(abs, text) {
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tether-${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, text, 'utf8');
  try { await fsp.rename(tmp, abs); } catch (e) { await fsp.rm(tmp, { force: true }); throw e; }
}

// Git hooks never run from the bridge: hooksPath points at an empty folder outside every project. Otherwise a
// branch switch could execute hook scripts the model wrote (e.g. via a repo-local core.hooksPath) without approval.
const NO_HOOKS_DIR = path.join(require('./config').STATE_DIR, 'no-git-hooks');

function git(root, args, timeoutMs = 20_000) {
  try { fs.mkdirSync(NO_HOOKS_DIR, { recursive: true }); } catch {}
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', '-c', `core.hooksPath=${NO_HOOKS_DIR}`, '--no-pager', ...args], {
      cwd: root, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true, shell: false,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    }, (err, stdout, stderr) => {
      if (err && typeof err.code !== 'number') return reject(new ToolError(`git failed: ${err.message}`));
      if (err) return reject(new ToolError(`git exited ${err.code}: ${stderr.trim()}`));
      resolve(stdout);
    });
  });
}

/** Drops per-file sections of a unified diff whose path is on the deny list. */
function filterDiff(diff, jail) {
  const out = [];
  let keep = true;
  for (const line of diff.split('\n')) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (m) keep = !jail.isDenied(m[1]) && !jail.isDenied(m[2]);
    if (keep) out.push(line);
  }
  return out.join('\n');
}

/** Checks arguments against the flat JSON schemas used here (required keys, primitive types, bounds, no extras). */
function checkArgs(schema, args) {
  const props = schema.properties || {};
  for (const key of schema.required || []) if (!(key in args)) return `Missing argument "${key}"`;
  for (const [key, value] of Object.entries(args)) {
    const spec = props[key];
    if (!spec) return `Unknown argument "${key}"`;
    if (spec.type === 'string' && typeof value !== 'string') return `"${key}" must be a string`;
    if (spec.type === 'boolean' && typeof value !== 'boolean') return `"${key}" must be true or false`;
    if (spec.type === 'array') {
      if (!Array.isArray(value)) return `"${key}" must be a list`;
      if (spec.maxItems !== undefined && value.length > spec.maxItems) return `"${key}" has too many items`;
      if (spec.items && spec.items.type === 'string' && !value.every((v) => typeof v === 'string')) return `"${key}" must be a list of strings`;
      continue;
    }
    if (spec.type === 'integer') {
      if (!Number.isInteger(value)) return `"${key}" must be an integer`;
      if (spec.minimum !== undefined && value < spec.minimum) return `"${key}" must be at least ${spec.minimum}`;
      if (spec.maximum !== undefined && value > spec.maximum) return `"${key}" must be at most ${spec.maximum}`;
    }
    if (spec.maxLength !== undefined && value.length > spec.maxLength) return `"${key}" is too long`;
    if (spec.minLength !== undefined && value.length < spec.minLength) return `"${key}" is too short`;
  }
  return null;
}

function killTree(child) {
  if (child.exitCode !== null) return;
  if (process.platform === 'win32') execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
}

/** Files under `abs` that git tracks or would track (respects .gitignore), project-relative; null if not a git repo. */
async function gitFiles(jail, abs) {
  try {
    const rel = path.relative(jail.root, abs).split(path.sep).join('/') || '.';
    const out = await git(jail.root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', rel]);
    return [...new Set(out.split('\0').filter(Boolean))].slice(0, 100_000);
  } catch { return null; }
}

function createTools(ctx) {
  const { jail, config, approve, log } = ctx;
  // Multi-choice approval for commands. Without one, fall back to a yes/no question ("always allow" is not offered).
  const sandbox = ctx.sandbox || require('./sandbox').defaultSandbox();
  const approveCommand = ctx.approveCommand || (async (text) => ((await approve(text)) ? 'once' : 'deny'));
  const label = ctx.label ? `[${ctx.label}] ` : '';
  // Shared across projects: one task at a time, job ids unique bridge-wide.
  const shared = ctx.shared || { jobs: new Map(), jobSeq: 0, running: null };
  const jobs = shared.jobs;
  // Auto-mode bookkeeping for run_command, shared by every project of this tether run.
  const auto = shared.auto || (shared.auto = { row: 0, total: 0, paused: false });

  const resolve = (p) => {
    try { return jail.resolve(p); } catch (e) { if (e instanceof JailError) throw new ToolError(e.message); throw e; }
  };
  async function checkBranchName(name) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(name) || name.includes('..') || name.endsWith('/') || name.endsWith('.lock')) {
      throw new ToolError('Branch names use letters, digits and . _ / - (e.g. feature/thing), and cannot start with "-" or contain ".."');
    }
    try { await git(jail.root, ['check-ref-format', '--branch', name]); } catch { throw new ToolError(`"${name}" is not a valid branch name`); }
  }
  // Approval gate per action (see lib/policy.js). Missing policy means "ask" for anything beyond edits and branches.
  const policyFor = (action) => {
    const p = config.policy && config.policy[action];
    if (p) return p;
    if (action === 'task' && config.approveTasks === false) return 'auto';
    return action === 'edit' || action === 'branch' ? 'auto' : 'ask';
  };
  // The MCP layer refuses new calls while paused, but a call can already be past that door: waiting for an approval
  // (which can take minutes) or about to write. Pause is re-checked after every approval and right before each side
  // effect, so an approval given after the owner paused does nothing.
  const pausedNow = () => !!(ctx.supervisor && ctx.supervisor.isPaused());
  function assertNotPaused() {
    if (pausedNow()) throw new ToolError(`${ctx.supervisor.pauseRefusal()} Nothing was changed by this call.`);
  }
  async function gate(action, text) {
    assertNotPaused();
    const p = policyFor(action);
    if (p === 'deny') throw new ToolError(`The owner has turned off "${action}" actions for this project.`);
    if (p === 'ask' && !(await approve(`${label}${text}`))) throw new ToolError('The owner declined this (or did not answer in time).');
    assertNotPaused();
  }
  const tasksNow = () => (typeof config.getTasks === 'function' ? config.getTasks() : config.tasks || {});
  // `config.readOnlyFix` is set for a reference project (not the active one) and names the way out.
  const readOnlyText = () => `${ctx.label ? `Project "${ctx.label}"` : 'This share'} is read-only${config.readOnlyFix ? `: ${config.readOnlyFix}` : ''}`;
  // Writes through this project must not reach a read-only reference project nested inside it.
  const resolveForWrite = (p) => {
    const r = resolve(p);
    const real = (x) => { try { return fs.realpathSync.native(x); } catch { return x; } };
    for (const q of (typeof config.protectedRoots === 'function' ? config.protectedRoots() : [])) {
      const rel = path.relative(real(q.path), r.abs);
      if (rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))) {
        throw new ToolError(`"${r.rel}" belongs to the read-only reference project "${q.name}": run \`tether use ${q.name}\` in the tether window to make it the active project`);
      }
    }
    return r;
  };
  const writable = () => { if (config.readOnly) throw new ToolError(readOnlyText()); };

  async function walk(dirAbs, depth, visit) {
    let entries;
    try { entries = await fsp.readdir(dirAbs, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const abs = path.join(dirAbs, e.name);
      const rel = jail.toRel(abs);
      if (jail.isDenied(rel)) continue;
      if (e.isSymbolicLink()) continue; // never follow links while walking
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) { if ((await visit(abs, rel, e, true)) === false) return false; continue; }
        if ((await visit(abs, rel, e)) === false) return false;
        if (depth > 1 && (await walk(abs, depth - 1, visit)) === false) return false;
      } else if (e.isFile()) {
        if ((await visit(abs, rel, e)) === false) return false;
      }
    }
  }

  function finishJob(job) {
    const secs = ((job.endedAt - job.startedAt) / 1000).toFixed(1);
    const head = job.output.length > 8192 ? job.output.slice(0, 4096) + '\n… [middle of output omitted] …\n' + job.output.slice(-60_000) : job.output;
    return `Task "${job.name}" ${job.timedOut ? 'TIMED OUT' : `exited with code ${job.exitCode}`} after ${secs}s.\n\n${clip(head, 70_000)}`;
  }

  async function waitJob(job, ms) {
    if (job.endedAt) return finishJob(job);
    let timer;
    await Promise.race([job.done, new Promise((r) => { timer = setTimeout(r, ms); })]);
    clearTimeout(timer);
    if (job.endedAt) return finishJob(job);
    return `Task "${job.name}" is still running (job ${job.id}, ${Math.round((Date.now() - job.startedAt) / 1000)}s so far). Call task_status with job_id "${job.id}" to wait for it.`;
  }

  /** First key in the repo's own config that makes git run a program, or null (also null when this is not a git repo). */
  async function gitRisk() {
    for (const flag of ['--local', '--worktree']) {
      try {
        const k = cmds.gitConfigRisk(await git(jail.root, ['config', flag, '--includes', '-z', '--list']));
        if (k) return k;
      } catch {}
    }
    return null;
  }

  const tools = [
    {
      name: 'list_dir',
      description: 'List files and folders under a project path. Generated folders (node_modules, target, .venv, …) are shown but not expanded; denied paths are hidden.',
      inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Folder relative to the project root (default ".")' }, depth: { type: 'integer', minimum: 1, maximum: 4, description: 'How many levels to descend (default 1)' } }, additionalProperties: false },
      annotations: { title: 'List folder', readOnlyHint: true, openWorldHint: false },
      access: 'read',
      async run({ path: p = '.', depth = 1 }) {
        const { abs, rel } = resolve(p);
        const lines = [];
        await walk(abs, Math.min(Math.max(depth, 1), 4), async (a, r, e, skipped) => {
          if (lines.length >= 2000) { lines.push('… [listing truncated at 2000 entries]'); return false; }
          if (e.isDirectory()) lines.push(skipped ? `${r}/  (generated; not expanded)` : `${r}/`);
          else { const st = await fsp.stat(a).catch(() => null); lines.push(`${r}  (${st ? st.size : '?'} bytes)`); }
        });
        return `${rel}/\n${lines.join('\n') || '(empty)'}`;
      },
    },
    {
      name: 'read_file',
      description: 'Read a text file. Output lines are prefixed with "<line number><TAB>"; that prefix is not part of the file. Use offset/limit to page through long files.',
      inputSchema: { type: 'object', required: ['path'], properties: { path: { type: 'string' }, offset: { type: 'integer', minimum: 1, description: 'First line (1-based, default 1)' }, limit: { type: 'integer', minimum: 1, maximum: MAX_READ_LINES, description: `Number of lines (default ${MAX_READ_LINES})` } }, additionalProperties: false },
      annotations: { title: 'Read file', readOnlyHint: true, openWorldHint: false },
      access: 'read',
      async run({ path: p, offset = 1, limit = MAX_READ_LINES }) {
        const { abs, rel } = resolve(p);
        const text = await readText(abs, config.maxFileBytes);
        const lines = text.split(/\r?\n/);
        const from = Math.max(1, offset);
        const to = Math.min(lines.length, from + Math.min(limit, MAX_READ_LINES) - 1);
        const body = [];
        for (let i = from; i <= to; i++) body.push(`${i}\t${lines[i - 1].length > 4000 ? lines[i - 1].slice(0, 4000) + ' …[line truncated]' : lines[i - 1]}`);
        return clip(`${rel} (lines ${from}-${to} of ${lines.length})\n${body.join('\n')}`);
      },
    },
    {
      name: 'search',
      description: 'Search file contents under a path. Literal text by default; set regex=true for a JavaScript regular expression. In git repositories, files ignored by .gitignore are skipped. Returns "path:line: text".',
      inputSchema: { type: 'object', required: ['query'], properties: { query: { type: 'string', maxLength: 500 }, path: { type: 'string', description: 'Folder or file (default ".")' }, glob: { type: 'string', description: 'Only files whose relative path matches, e.g. "**/*.java"' }, regex: { type: 'boolean' }, case_sensitive: { type: 'boolean' }, max_results: { type: 'integer', minimum: 1, maximum: 1000 } }, additionalProperties: false },
      annotations: { title: 'Search files', readOnlyHint: true, openWorldHint: false },
      access: 'read',
      async run({ query, path: p = '.', glob, regex = false, case_sensitive = false, max_results = 200 }) {
        if (!query) throw new ToolError('query is empty');
        let re;
        try { re = new RegExp(regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), case_sensitive ? '' : 'i'); }
        catch (e) { throw new ToolError(`Bad regular expression: ${e.message}`); }
        const globRe = glob ? require('./jail').globToRegExp(glob) : null;
        const { abs } = resolve(p);
        const hits = [];
        let scanned = 0;
        const deadline = Date.now() + 15_000;
        const scan = async (a, r) => {
          if (globRe && !globRe.test(r)) return;
          if (++scanned > 50_000 || Date.now() > deadline) return false;
          const st = await fsp.stat(a).catch(() => null);
          if (!st || st.size > 2 * 1024 * 1024) return;
          const buf = await fsp.readFile(a).catch(() => null);
          if (!buf || looksBinary(buf)) return;
          const lines = buf.toString('utf8').split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i].length > 2000 ? lines[i].slice(0, 2000) : lines[i];
            if (re.test(line)) {
              hits.push(`${r}:${i + 1}: ${line.trim().slice(0, 300)}`);
              if (hits.length >= max_results) return false;
            }
          }
        };
        const st = await fsp.stat(abs);
        if (st.isFile()) await scan(abs, jail.toRel(abs));
        else {
          const files = await gitFiles(jail, abs);
          if (files) {
            for (const r of files) {
              if (jail.isDenied(r)) continue;
              const a = path.join(jail.root, ...r.split('/'));
              const lst = await fsp.lstat(a).catch(() => null);
              if (!lst || !lst.isFile()) continue; // skips symlinks and deleted files
              if ((await scan(a, r)) === false) break;
            }
          } else await walk(abs, 64, async (a, r, e, skipped) => (skipped ? undefined : e.isFile() ? scan(a, r) : undefined));
        }
        const note = hits.length >= max_results ? `\n… [stopped at ${max_results} results]` : Date.now() > deadline ? '\n… [stopped: 15 s time limit]' : '';
        return hits.length ? clip(hits.join('\n') + note) : 'No matches.';
      },
    },
    {
      name: 'write_file',
      action: 'edit', // approval action (lib/policy.js); also drives destructiveHint
      description: 'Create or overwrite a text file with the given content (folders are created as needed).',
      inputSchema: { type: 'object', required: ['path', 'content'], properties: { path: { type: 'string' }, content: { type: 'string' } }, additionalProperties: false },
      annotations: { title: 'Write file', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      access: 'write',
      async run({ path: p, content }) {
        writable();
        const { abs, rel } = resolveForWrite(p);
        await gate('edit', `Write ${rel} (${Buffer.byteLength(content, 'utf8')} bytes)`);
        if (Buffer.byteLength(content, 'utf8') > config.maxFileBytes) throw new ToolError(`Content is over the ${config.maxFileBytes}-byte limit`);
        const existed = fs.existsSync(abs);
        if (existed && !fs.statSync(abs).isFile()) throw new ToolError('Path is a folder');
        assertNotPaused();
        await writeAtomic(abs, content);
        log('write', label + rel, `${Buffer.byteLength(content, 'utf8')} bytes`);
        return `${existed ? 'Overwrote' : 'Created'} ${rel} (${Buffer.byteLength(content, 'utf8')} bytes).`;
      },
    },
    {
      name: 'edit_file',
      action: 'edit', // approval action (lib/policy.js); also drives destructiveHint
      description: 'Replace exact text in a file. old_text must match exactly once unless replace_all is true. Line endings are matched either way (LF or CRLF).',
      inputSchema: { type: 'object', required: ['path', 'old_text', 'new_text'], properties: { path: { type: 'string' }, old_text: { type: 'string', minLength: 1 }, new_text: { type: 'string' }, replace_all: { type: 'boolean' } }, additionalProperties: false },
      annotations: { title: 'Edit file', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      access: 'write',
      async run({ path: p, old_text, new_text, replace_all = false }) {
        writable();
        const { abs, rel } = resolveForWrite(p);
        const text = await readText(abs, config.maxFileBytes);
        let oldT = old_text, newT = new_text;
        const count = (t, s) => t.split(s).length - 1;
        let n = count(text, oldT);
        if (n === 0 && text.includes('\r\n') && !oldT.includes('\r\n')) {
          oldT = oldT.replace(/\n/g, '\r\n'); newT = newT.replace(/\r?\n/g, '\r\n'); n = count(text, oldT);
        }
        if (n === 0) throw new ToolError('old_text was not found in the file');
        if (n > 1 && !replace_all) throw new ToolError(`old_text occurs ${n} times; add surrounding context or set replace_all`);
        await gate('edit', `Edit ${rel} (${n} replacement${n > 1 ? 's' : ''})`);
        const next = replace_all ? text.split(oldT).join(newT) : text.replace(oldT, () => newT);
        if (Buffer.byteLength(next, 'utf8') > config.maxFileBytes) throw new ToolError('Result would exceed the file size limit');
        assertNotPaused();
        await writeAtomic(abs, next);
        log('edit', label + rel, `${n} replacement${n > 1 ? 's' : ''}`);
        return `Edited ${rel}: ${n} replacement${n > 1 ? 's' : ''}.`;
      },
    },
    {
      name: 'delete_file',
      action: 'edit', // approval action (lib/policy.js); also drives destructiveHint
      description: 'Delete one file (not folders).',
      inputSchema: { type: 'object', required: ['path'], properties: { path: { type: 'string' } }, additionalProperties: false },
      annotations: { title: 'Delete file', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      access: 'write',
      async run({ path: p }) {
        writable();
        const { abs, rel } = resolveForWrite(p);
        const st = await fsp.lstat(abs).catch(() => null);
        if (!st) throw new ToolError('No such file');
        if (!st.isFile()) throw new ToolError('Only files can be deleted');
        await gate('edit', `Delete ${rel}`);
        assertNotPaused();
        await fsp.unlink(abs);
        log('delete', label + rel, '');
        return `Deleted ${rel}.`;
      },
    },
    {
      name: 'git_status',
      description: 'Show the current branch and changed files (git status). Read-only.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { title: 'Git status', readOnlyHint: true, openWorldHint: false },
      access: 'read',
      async run() {
        const out = await git(jail.root, ['status', '--porcelain=v1', '--branch', '--untracked-files=all']);
        return out.split('\n').filter((l) => l.startsWith('##') || !l.trim() ? true : !jail.isDenied(l.slice(3).replace(/^.* -> /, '').replace(/^"|"$/g, ''))).join('\n').trim() || 'Clean.';
      },
    },
    {
      name: 'git_diff',
      description: 'Show uncommitted changes as a unified diff, optionally for one path and/or only staged changes. Read-only.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' }, staged: { type: 'boolean' } }, additionalProperties: false },
      annotations: { title: 'Git diff', readOnlyHint: true, openWorldHint: false },
      access: 'read',
      async run({ path: p, staged = false }) {
        const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-color'];
        if (staged) args.push('--cached');
        if (p) args.push('--', resolve(p).rel);
        return clip(filterDiff(await git(jail.root, args), jail)) || 'No changes.';
      },
    },
    {
      name: 'git_log',
      description: 'Show recent commits (hash, date, subject), optionally for one path. Read-only.',
      inputSchema: { type: 'object', properties: { count: { type: 'integer', minimum: 1, maximum: 100 }, path: { type: 'string' } }, additionalProperties: false },
      annotations: { title: 'Git log', readOnlyHint: true, openWorldHint: false },
      access: 'read',
      async run({ count = 20, path: p }) {
        const args = ['log', `-${Math.min(Math.max(count, 1), 100)}`, '--format=%h %ad %s', '--date=short'];
        if (p) args.push('--', resolve(p).rel);
        return (await git(jail.root, args)).trim() || 'No commits.';
      },
    },
    {
      name: 'git_branches',
      description: 'List local branches and show which one is checked out. Read-only.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { title: 'Git branches', readOnlyHint: true, openWorldHint: false },
      access: 'read',
      async run() {
        const current = (await git(jail.root, ['branch', '--show-current'])).trim();
        const all = (await git(jail.root, ['branch', '--list', '--format=%(refname:short)'])).split('\n').filter(Boolean);
        return all.length ? all.map((b) => `${b === current ? '* ' : '  '}${b}`).join('\n') : (current ? `* ${current} (no commits yet)` : 'No branches.');
      },
    },
    {
      name: 'git_create_branch',
      action: 'branch', // approval action (lib/policy.js); also drives destructiveHint
      description: 'Create a new branch from the current commit and switch to it. Uncommitted changes come along to the new branch. Use this before editing when work must not happen on main. Does not commit or push.',
      inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string', maxLength: 100, description: 'e.g. perf/storage-engine-v2' } }, additionalProperties: false },
      annotations: { title: 'Create branch', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      access: 'write',
      async run({ name }) {
        writable();
        await checkBranchName(name);
        if ((await git(jail.root, ['branch', '--show-current'])).trim() === name) return `Already on branch "${name}"; nothing to do. Continue working here.`;
        if ((await git(jail.root, ['branch', '--list', '--format=%(refname:short)', name])).trim() === name) {
          throw new ToolError(`Branch "${name}" already exists. Use git_switch_branch to switch to it.`);
        }
        await gate('branch', `Create and switch to branch ${name}`);
        await git(jail.root, ['switch', '--no-guess', '-c', name]);
        log('git', label + `created branch ${name}`, '');
        return `Created branch "${name}" and switched to it.`;
      },
    },
    {
      name: 'git_switch_branch',
      action: 'branch', // approval action (lib/policy.js); also drives destructiveHint
      description: 'Switch to an existing local branch. Refuses (and changes nothing) if uncommitted changes would be overwritten. Does not discard changes, commit or push.',
      inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string', maxLength: 100 } }, additionalProperties: false },
      annotations: { title: 'Switch branch', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      access: 'write',
      async run({ name }) {
        writable();
        await checkBranchName(name);
        const exists = (await git(jail.root, ['branch', '--list', '--format=%(refname:short)', name])).trim() === name;
        if (!exists) throw new ToolError(`No local branch "${name}". Use git_create_branch to make it.`);
        await gate('branch', `Switch to branch ${name}`);
        await git(jail.root, ['switch', '--no-guess', name]); // no --force/--discard-changes: git refuses if work would be lost
        log('git', label + `switched to ${name}`, '');
        return `Switched to branch "${name}".`;
      },
    },
    {
      name: 'git_commit',
      action: 'commit', // approval action (lib/policy.js); also drives destructiveHint
      description: 'Commit changes on the current branch with the owner\'s git identity. By default commits every changed file you can see (files on the deny list are never included); pass "paths" to commit only some. Does not push.',
      inputSchema: { type: 'object', required: ['message'], properties: { message: { type: 'string', minLength: 1, maxLength: 5000 }, paths: { type: 'array', items: { type: 'string' }, maxItems: 500, description: 'Files or folders to commit (default: all visible changes)' } }, additionalProperties: false },
      annotations: { title: 'Commit', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      access: 'write',
      async run({ message, paths }) {
        writable();
        if (!message.trim()) throw new ToolError('message is empty');
        let files;
        if (paths && paths.length) {
          files = paths.map((p) => { const r = resolveForWrite(p).rel; if (r === '.') throw new ToolError('Pass specific paths, or omit "paths" to commit all visible changes'); return r; });
        } else {
          // Changed and untracked files, minus anything denied. Paths come from git (NUL-separated, so spaces are safe).
          const out = await git(jail.root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
          const entries = out.split('\0');
          files = [];
          for (let i = 0; i < entries.length; i++) {
            const e = entries[i];
            if (e.length < 4) continue;
            const code = e.slice(0, 2);
            files.push(e.slice(3));
            if (code[0] === 'R' || code[0] === 'C') files.push(entries[++i]); // rename/copy: the source path follows
          }
          files = [...new Set(files.filter(Boolean))].filter((f) => !jail.isDenied(f));
        }
        if (!files.length) throw new ToolError('Nothing to commit.');
        await gate('commit', `Commit ${files.length} file${files.length > 1 ? 's' : ''}: "${message.split('\n')[0].slice(0, 120)}"\n  ${files.slice(0, 10).join(', ')}${files.length > 10 ? ', …' : ''}`);
        assertNotPaused();
        await git(jail.root, ['add', '--all', '--', ...files]);
        // --only commits exactly these paths, so anything else already staged (e.g. a denied file) stays out.
        assertNotPaused();
        await git(jail.root, ['commit', '--only', '-m', message, '--', ...files]);
        const head = (await git(jail.root, ['log', '-1', '--format=%h %an: %s'])).trim();
        log('git', label + `commit ${head}`, `${files.length} file${files.length > 1 ? 's' : ''}`);
        return `Committed ${files.length} file${files.length > 1 ? 's' : ''}: ${head}`;
      },
    },
    {
      name: 'git_push',
      action: 'push', // approval action (lib/policy.js); also drives destructiveHint
      description: 'Push a branch (default: the current one) to a remote (default: origin), setting upstream if needed. Never force-pushes; if the remote has newer commits, pull them in first (e.g. merge) and push again.',
      inputSchema: { type: 'object', properties: { branch: { type: 'string', maxLength: 100 }, remote: { type: 'string', maxLength: 100 } }, additionalProperties: false },
      annotations: { title: 'Push', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      access: 'write',
      async run({ branch, remote = 'origin' }) {
        writable();
        const remotes = (await git(jail.root, ['remote'])).split('\n').filter(Boolean);
        if (!remotes.includes(remote)) throw new ToolError(`No remote "${remote}". Remotes: ${remotes.join(', ') || 'none'}`);
        const name = branch || (await git(jail.root, ['branch', '--show-current'])).trim();
        if (!name) throw new ToolError('Not on a branch (detached HEAD); pass "branch"');
        await checkBranchName(name);
        await gate('push', `Push branch ${name} to ${remote}`);
        assertNotPaused();
        const out = await git(jail.root, ['push', '--porcelain', '--set-upstream', remote, `refs/heads/${name}:refs/heads/${name}`], 120_000);
        log('git', label + `pushed ${name} → ${remote}`, '');
        return `Pushed ${name} to ${remote}.\n${out.trim().split('\n').filter((l) => !/^(To |Done)/.test(l)).join('\n')}`.trim();
      },
    },
    {
      name: 'git_merge',
      action: 'merge', // approval action (lib/policy.js); also drives destructiveHint
      description: 'Merge another branch into the current branch. If there are conflicts, the merge is undone automatically and the conflicting files are listed, so nothing is left half-merged.',
      inputSchema: { type: 'object', required: ['branch'], properties: { branch: { type: 'string', maxLength: 200, description: 'Branch to merge in, e.g. feature/x or origin/main' }, message: { type: 'string', maxLength: 5000 } }, additionalProperties: false },
      annotations: { title: 'Merge', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      access: 'write',
      async run({ branch, message }) {
        writable();
        if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(branch) || branch.includes('..')) throw new ToolError('Invalid branch name');
        try { await git(jail.root, ['rev-parse', '--verify', '--quiet', `${branch}^{commit}`]); } catch { throw new ToolError(`No branch or ref "${branch}"`); }
        const current = (await git(jail.root, ['branch', '--show-current'])).trim() || 'HEAD';
        await gate('merge', `Merge ${branch} into ${current}`);
        assertNotPaused();
        const args = ['merge', '--no-edit'];
        if (message) args.push('-m', message);
        args.push(branch);
        try {
          const out = await git(jail.root, args, 120_000);
          log('git', label + `merged ${branch}`, '');
          return out.trim() || `Merged ${branch}.`;
        } catch (e) {
          let conflicts = '';
          try { conflicts = (await git(jail.root, ['diff', '--name-only', '--diff-filter=U'])).trim(); } catch {}
          try { await git(jail.root, ['merge', '--abort']); } catch {}
          if (conflicts) throw new ToolError(`Merge of ${branch} had conflicts and was undone (nothing changed). Conflicting files:\n${conflicts}\nResolve by editing those files on a branch, or merge in smaller steps.`);
          throw new ToolError(`Merge failed and was undone: ${e.message}`);
        }
      },
    },
    {
      name: 'list_tasks',
      description: 'List the build/test tasks for this project: ones the owner configured plus ones detected from project files (package.json scripts, Maven, Gradle, Cargo, Go, .NET, pytest, Makefile, …). Run one with run_task. Commands that are not listed here can still run through run_command.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { title: 'List tasks', readOnlyHint: true, openWorldHint: false },
      access: 'read',
      async run() {
        const tasks = tasksNow();
        const names = Object.keys(tasks);
        if (!names.length) return 'No tasks found for this project. Use run_command to run builds, tests or scripts directly.';
        return names.map((n) => `${n}: ${tasks[n].description || tasks[n].command}${tasks[n].detected ? '' : ' (configured by owner)'}`).join('\n') +
          (policyFor('task') === 'ask' ? '\n\nEvery run must be approved by the owner in their terminal.' : policyFor('task') === 'deny' ? '\n\nThe owner has turned off running tasks for this project.' : '');
      },
    },
    {
      name: 'run_task',
      action: 'task', // approval action (lib/policy.js); also drives destructiveHint
      description: 'Run one owner-defined task (see list_tasks) in the project folder and return its exit code and output. The owner approves each run in their terminal. Long tasks return a job id; poll it with task_status.',
      inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } }, additionalProperties: false },
      annotations: { title: 'Run task', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      access: 'write', // runs project code: refused on read-only (non-active) projects
      async run({ name }) {
        const tasks = tasksNow();
        const task = Object.prototype.hasOwnProperty.call(tasks, name) ? tasks[name] : null;
        if (!task) throw new ToolError(`Unknown task "${name}". Call list_tasks.`);
        if (shared.running) throw new ToolError(`Task "${shared.running.name}" (job ${shared.running.id}) is still running`);
        if (policyFor('task') === 'deny') throw new ToolError('The owner has turned off running tasks for this project.');
        if (policyFor('task') === 'ask') {
          // Builds execute project code the model may have changed, so show the owner what changed before they allow it.
          let changed = '';
          try {
            const files = (await git(jail.root, ['status', '--porcelain=v1', '--untracked-files=all'])).split('\n').filter(Boolean);
            changed = files.length ? `\n  Uncommitted changes (${files.length} file${files.length > 1 ? 's' : ''}): ${files.slice(0, 8).map((l) => l.slice(3)).join(', ')}${files.length > 8 ? ', …' : ''}` : '\n  No uncommitted changes.';
          } catch {}
          // Detected script tasks run text from project files the model can edit, so show that text too.
          const script = task.preview ? `\n  Runs project script → ${task.preview.slice(0, 300)}` : '';
          if (!(await approve(`${label}Run task "${name}": ${task.command}${script}${changed}`))) throw new ToolError('The owner declined this run (or did not answer in time).');
        }
        assertNotPaused();
        const cwd = task.cwd ? resolve(task.cwd).abs : jail.root;
        const job = { id: `job${++shared.jobSeq}`, name, output: '', startedAt: Date.now(), endedAt: 0, exitCode: null, timedOut: false };
        // The command text is owner-written config, never model input, so a shell is acceptable here.
        const child = spawn(task.command, { cwd, shell: true, windowsHide: true, detached: process.platform !== 'win32', env: process.env });
        const add = (d) => { job.output += d.toString('utf8'); if (job.output.length > 2_000_000) job.output = job.output.slice(-1_000_000); };
        child.stdout.on('data', add);
        child.stderr.on('data', add);
        const timer = setTimeout(() => { job.timedOut = true; killTree(child); }, (task.timeoutSec || 900) * 1000);
        job.done = new Promise((r) => child.on('close', (code) => { clearTimeout(timer); job.exitCode = code; job.endedAt = Date.now(); shared.running = null; log('task', label + name, job.timedOut ? 'timed out' : `exit ${code}`); r(); }));
        child.on('error', (e) => add(`\n[failed to start: ${e.message}]\n`));
        shared.running = job;
        jobs.set(job.id, job);
        if (jobs.size > 20) jobs.delete(jobs.keys().next().value);
        log('task', label + name, 'started');
        return waitJob(job, TASK_WAIT_MS);
      },
    },
    {
      name: 'run_command',
      action: 'command', // approval action (lib/policy.js); also drives destructiveHint
      description: 'Run one command in the project folder and return its output and exit code. Not a shell: give a program and arguments only (no &&, |, ;, >, $(), backticks; run commands one at a time). Prefer the file, search and git tools; use this for builds, scripts and CLIs they cannot cover. Read-only commands like "git status" run at once; anything else waits for the owner to approve it in their terminal.',
      inputSchema: { type: 'object', required: ['command'], properties: { command: { type: 'string', maxLength: 4000, description: 'Program and arguments, e.g. mvn -q test' }, timeoutSec: { type: 'integer', minimum: 1, maximum: 1800, description: 'Seconds before it is killed (default 300)' } }, additionalProperties: false },
      annotations: { title: 'Run command', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      access: 'command', // read-only argv only on read-only projects (checked in run)
      async run({ command, timeoutSec = 300 }, { signal } = {}) {
        const shown = command.length > 300 ? command.slice(0, 300) + '…' : command;
        const refuse = (decision, msg) => { log('command', label + shown, `decision=${decision}`); throw new ToolError(msg); };
        let argv;
        try { argv = cmds.parseCommand(command); } catch (e) { if (e instanceof cmds.CommandError) refuse('invalid', e.message); throw e; }
        if (policyFor('command') === 'deny') refuse('disabled', 'The owner has turned off running commands for this project.');
        const rules = config.commands || { allow: [], deny: [] };
        let decision = cmds.decide(argv, rules);
        if (decision === 'deny') {
          const why = cmds.builtinDeny(argv);
          refuse('deny', why ? `Refused: ${why}. This can never be run through tether.` : 'Refused: the owner has denied this command.');
        }
        if (config.readOnly && !cmds.isReadOnly(argv)) refuse('read-only', `${readOnlyText()}. Only read-only commands (e.g. git status, git log, git diff) can run.`);
        const cwd = jail.root;
        const program = cmds.resolveProgram(argv[0], cwd, process.env);
        if (!program) refuse('not-found', `Program "${argv[0]}" was not found on PATH. Give its name as installed, or a full path. Shell built-ins such as dir or echo are not programs.`);
        // A rule must not be satisfied by a file inside the project (the model can write files there): it needs approval.
        if (decision === 'allow' && !config.readOnly) {
          let real = program;
          try { real = fs.realpathSync.native(program); } catch {}
          const rel = path.relative(jail.root, real);
          const inside = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
          if (inside || cmds.normProgram(real) !== cmds.normProgram(argv[0])) decision = 'ask';
        } else if (decision === 'allow') {
          let real = program;
          try { real = fs.realpathSync.native(program); } catch {}
          const rel = path.relative(jail.root, real);
          if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) refuse('read-only', 'Programs inside the project folder cannot run in a read-only project.');
        }
        // git runs programs named in the repo's own config. Auto-allowing it is only safe while that config is clean.
        let note = '';
        if (decision === 'allow' && cmds.normProgram(argv[0]) === 'git') {
          const key = await gitRisk();
          if (key) { decision = 'ask'; note = `repo config defines ${key}, which can run programs`; }
        }
        // Hooks, fsmonitor, pagers and external diff/textconv helpers are switched off for every git run.
        try { fs.mkdirSync(NO_HOOKS_DIR, { recursive: true }); } catch {}
        const runArgv = cmds.hardenGit(argv, NO_HOOKS_DIR);
        let spawnSpec;
        try { spawnSpec = cmds.buildSpawn(program, runArgv.slice(1)); } catch (e) { if (e instanceof cmds.CommandError) refuse('invalid', e.message); throw e; }
        const sandboxed = sandbox.active(config);
        // Auto mode: no prompt, but only inside the sandbox, and never for the risky commands (see AUTO_BLOCKED).
        if (decision === 'ask' && policyFor('command') === 'auto' && sandboxed && !auto.paused && !note) {
          const why = cmds.autoBlockReason(argv, { root: jail.root, stateDir: require('./config').STATE_DIR });
          if (why) {
            auto.row++; auto.total++;
            log('blocked', label + shown, why);
            if (auto.row >= 3 || auto.total >= 20) {
              auto.paused = true;
              log('blocked', 'auto mode for commands is paused', `${auto.row >= 3 ? '3 blocked in a row' : '20 blocked this run'}; commands will ask until you approve one`);
            }
            refuse('auto-blocked', `Blocked in auto mode: ${why}. Ask the owner to run it, or to allow it with: tether commands allow "${cmds.exactRule(argv)}"`);
          }
          auto.row = 0;
          decision = 'auto-sandboxed';
        }
        if (decision === 'ask') {
          const exact = cmds.exactRule(argv);
          const prefix = cmds.suggestPrefix(argv);
          const allowPrefix = prefix && !cmds.dangerousPrefix(prefix) ? prefix : null;
          const text = `${label}Run command: ${shown}${note ? `\n  Note: ${note}` : ''}`;
          const answer = await approveCommand(text, { allowPrefix, exact, command: shown, project: ctx.label || null, cwd, note });
          if (answer !== 'once' && answer !== 'exact' && answer !== 'prefix') refuse('declined', 'The owner declined this command (or did not answer in time).');
          decision = answer === 'once' ? 'approved-once' : `approved-${answer}`;
          if (auto.paused) { auto.paused = false; auto.row = 0; auto.total = 0; log('command', 'auto mode for commands resumed', ''); }
        }
        if (pausedNow()) refuse('paused', `${ctx.supervisor.pauseRefusal()} The command was not run.`);
        let sandboxEnv = {};
        if (sandboxed) {
          try {
            const wrapped = await sandbox.wrap(spawnSpec, cwd, config);
            spawnSpec = wrapped; sandboxEnv = wrapped.env || {};
          } catch (e) {
            refuse('sandbox-failed', `The sandbox could not be set up (${e instanceof SandboxError || e instanceof Error ? e.message : e}), so the command was not run. The owner can run "tether sandbox check" to diagnose it, or set "sandbox": "off" in the tether config to run commands without it.`);
          }
        }
        if (pausedNow()) refuse('paused', `${ctx.supervisor.pauseRefusal()} The command was not run.`);
        if (signal && signal.aborted) refuse('canceled', 'The request was canceled; the command was not run.');
        const started = Date.now();
        let output = '';
        let timedOut = false;
        let pausedKill = false;
        let abortedKill = false;
        const add = (d) => { output += d.toString('utf8'); if (output.length > 2_000_000) output = output.slice(-1_000_000); };
        const code = await new Promise((resolveRun) => {
          const child = spawn(spawnSpec.file, spawnSpec.args, {
            cwd, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...cmds.scrubEnv(process.env), GIT_TERMINAL_PROMPT: '0', ...sandboxEnv }, ...spawnSpec.options,
          });
          const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutSec * 1000);
          // A pause during the run ends the command: killed, and its output is not handed back (see below).
          const watch = ctx.supervisor ? setInterval(() => { if (pausedNow() && !pausedKill) { pausedKill = true; killTree(child); } }, 200) : null;
          if (watch && watch.unref) watch.unref();
          const onAbort = () => { if (!abortedKill) { abortedKill = true; killTree(child); } };
          if (signal) {
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
          }
          const cleanup = () => {
            clearTimeout(timer);
            clearInterval(watch);
            if (signal) signal.removeEventListener('abort', onAbort);
          };
          child.stdout.on('data', add);
          child.stderr.on('data', add);
          child.on('error', (e) => { add(`\n[failed to start: ${e.message}]\n`); cleanup(); resolveRun(-1); });
          child.on('close', (c) => { cleanup(); resolveRun(c); });
        });
        const secs = ((Date.now() - started) / 1000).toFixed(1);
        if (pausedKill || pausedNow()) {
          log('command', label + shown, `decision=${decision} stopped by pause`);
          throw new ToolError(`${ctx.supervisor.pauseRefusal()} The command was stopped and its output was withheld; it may have partly run, so check the project before continuing.`);
        }
        if (abortedKill || (signal && signal.aborted)) {
          log('command', label + shown, `decision=${decision} stopped by cancel`);
          throw new ToolError('The request was canceled while the command was running; the command was stopped and its output was withheld.');
        }
        if (sandboxed && code === 125 && output.startsWith('tether-sandbox:')) {
          log('command', label + shown, `decision=${decision} sandbox-failed`);
          throw new ToolError(`The sandbox could not start the command (${output.trim().slice(0, 400)}). Nothing was run. The owner can run "tether sandbox check", or set "sandbox": "off" in the tether config.`);
        }
        log('command', label + shown, `decision=${decision}${sandboxed ? ' sandboxed' : ''} ${timedOut ? 'timed out' : `exit ${code}`}`);
        const body = output.length > 8192 ? output.slice(0, 4096) + '\n… [middle of output omitted] …\n' + output.slice(-60_000) : output;
        return `Command ${timedOut ? `TIMED OUT after ${timeoutSec}s and was killed` : `exited with code ${code}`} (${secs}s).\n\n${clip(body, 70_000)}`;
      },
    },
    {
      name: 'load_skill',
      global: true, // not tied to a project
      description: 'Skills the owner enabled (guidance text). Call without "name" to list them with one-line descriptions; call with "name" to read that skill\'s SKILL.md, and add "file" (relative to the skill folder) for a file it refers to. Skills that are not enabled cannot be loaded.',
      inputSchema: { type: 'object', properties: { name: { type: 'string', maxLength: 64, description: 'Omit to list the enabled skills' }, file: { type: 'string', maxLength: 300, description: 'A file inside the skill folder' } }, additionalProperties: false },
      annotations: { title: 'Load skill', readOnlyHint: true, openWorldHint: false },
      access: 'read',
      async run({ name, file }) {
        if (!ctx.skills) throw new ToolError('No skills are available.');
        if (name === undefined || name === '') {
          if (file !== undefined) throw new ToolError('Pass "name" together with "file".');
          return ctx.skills.instructionsBlock() || 'No skills are enabled. The owner can enable one with: tether skills enable <name>';
        }
        try { return clip(ctx.skills.load({ name, file, maxBytes: config.maxFileBytes })); }
        catch (e) { if (e instanceof SkillError) throw new ToolError(e.message); throw e; }
      },
    },
    {
      name: 'supervisor_inbox',
      global: true, // registered unconditionally so schema never shifts when supervision is toggled
      description: `Read unread notes from the local supervisor, acknowledge note ids you have already been shown with "ack", or file an asynchronous "question" (returns a ticket id; the answer arrives on a later call). To keep working through queued tasks in one turn, pass wait_s 45: the call returns at once if a note is waiting, otherwise waits up to 45 seconds for one. After finishing each task, call supervisor_inbox with wait_s 45 again. In that same call, set report to the result of the task you just finished (the supervisor cannot see your chat answer, only this) and reply_to to the id of the note it answers, for example "m3". Stop only when a note says stop or the result says you are paused. ${AUTHORITY_CONTRACT}`,
      inputSchema: {
        type: 'object',
        properties: {
          wait_s: { type: 'number', minimum: 0, description: 'Seconds to wait for new work when the inbox is empty. Use 45 (values above 50 are cut to 50). Omit to just read once.' },
          question: { type: 'string', maxLength: 4000, description: 'Optional question to file asynchronously for the supervisor' },
          ack: { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'Optional list of message/question ids to acknowledge' },
          report: { type: 'string', maxLength: 60000, description: 'Result of the task you just finished, sent back to the supervisor (it cannot see your chat). Send it in the same call that waits for the next task.' },
          reply_to: { type: 'string', maxLength: 40, description: 'Optional id of the supervisor note this report answers, e.g. "m3"' },
        },
        additionalProperties: false,
      },
      annotations: { title: 'Supervisor inbox', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      access: 'read',
      async run({ question, ack, wait_s, report, reply_to }, { signal } = {}) {
        if (!ctx.supervisor) return 'Supervision is disabled for this session.';
        if (report !== undefined && !String(report).trim()) throw new ToolError('report is empty: nothing was sent. Put the task result in "report".');
        if (report !== undefined && String(report).trim().length > 60000) throw new ToolError('report exceeds 60000 characters: nothing was sent. Send a shorter summary.');
        if (wait_s !== undefined) return clip(await ctx.supervisor.waitForWork({ question, ack, report, reply_to, wait_s }, { maxChars: MAX_OUTPUT, signal }));
        // Only what fits the reply is marked delivered (and so becomes ackable); the rest stays unread.
        return clip(ctx.supervisor.handleInbox({ question, ack, report, reply_to }, { maxChars: MAX_OUTPUT }));
      },
    },
    {
      name: 'task_status',
      description: 'Wait (up to 45 s) for a running task started by run_task and return its result.',
      inputSchema: { type: 'object', required: ['job_id'], properties: { job_id: { type: 'string' } }, additionalProperties: false },
      annotations: { title: 'Task status', readOnlyHint: true, openWorldHint: false },
      access: 'read',
      async run({ job_id }) {
        const job = jobs.get(job_id);
        if (!job) throw new ToolError(`Unknown job "${job_id}"`);
        return waitJob(job, TASK_WAIT_MS);
      },
    },
  ];

  checkClassified(tools);
  // The one gate: on a read-only project every tool that is not class "read" or "command" is invisible and refused.
  // ("command" tools check their own arguments.)
  const visible = () => tools.filter((t) => !(t.access === 'write' && config.readOnly));
  const byName = new Map(tools.map((t) => [t.name, t]));

  // Whether calling this tool makes the owner approve first, from the live policy. run_command only runs unasked while
  // the sandbox is on; "deny" counts as asking (the call is refused), so it is never advertised as harmless.
  function asksOwner(name) {
    const tool = byName.get(name);
    if (!tool || !tool.action) return false;
    const p = policyFor(tool.action);
    if (tool.action === 'command') return !(p === 'auto' && sandbox.active(config));
    return p !== 'auto';
  }

  return {
    all: () => tools,
    asksOwner,
    tasks: tasksNow,
    list: () => visible().map(({ name, description, inputSchema, annotations }) => ({ name, title: annotations.title, description, inputSchema, annotations })),
    async call(name, args, { signal } = {}) {
      const tool = byName.get(name);
      if (!tool || !visible().includes(tool)) return { unknown: true };
      if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) return { isError: true, text: 'arguments must be an object' };
      const problem = checkArgs(tool.inputSchema, args || {});
      if (problem) return { isError: true, text: problem };
      try {
        return { text: await tool.run(args || {}, { signal }) };
      } catch (e) {
        if (e instanceof ToolError) return { isError: true, text: e.message };
        if (e && e.code === 'ENOENT') return { isError: true, text: 'No such file or folder' };
        return { isError: true, text: `Internal error: ${e && e.message}` };
      }
    },
  };
}

module.exports = { createTools, filterDiff, ACCESS_CLASSES, checkClassified };
