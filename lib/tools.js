'use strict';
// The tools exposed to the model. There is deliberately no free-form shell, no network fetch and no git write:
// builds/tests run only as owner-defined tasks, each approved in the local terminal.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { JailError } = require('./jail');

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
  const tmp = `${abs}.neon-bridge-${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, text, 'utf8');
  try { await fsp.rename(tmp, abs); } catch (e) { await fsp.rm(tmp, { force: true }); throw e; }
}

function git(root, args) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off', '--no-pager', ...args], {
      cwd: root, timeout: 20_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, shell: false,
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
  const label = ctx.label ? `[${ctx.label}] ` : '';
  // Shared across projects: one task at a time, job ids unique bridge-wide.
  const shared = ctx.shared || { jobs: new Map(), jobSeq: 0, running: null };
  const jobs = shared.jobs;

  const resolve = (p) => {
    try { return jail.resolve(p); } catch (e) { if (e instanceof JailError) throw new ToolError(e.message); throw e; }
  };
  const tasksNow = () => (typeof config.getTasks === 'function' ? config.getTasks() : config.tasks || {});
  const writable = () => { if (config.readOnly) throw new ToolError(`${ctx.label ? `Project "${ctx.label}"` : 'The bridge'} is read-only`); };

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

  const tools = [
    {
      name: 'list_dir',
      description: 'List files and folders under a project path. Generated folders (node_modules, target, .venv, …) are shown but not expanded; denied paths are hidden.',
      inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Folder relative to the project root (default ".")' }, depth: { type: 'integer', minimum: 1, maximum: 4, description: 'How many levels to descend (default 1)' } }, additionalProperties: false },
      annotations: { title: 'List folder', readOnlyHint: true, openWorldHint: false },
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
      description: 'Create or overwrite a text file with the given content (folders are created as needed).',
      inputSchema: { type: 'object', required: ['path', 'content'], properties: { path: { type: 'string' }, content: { type: 'string' } }, additionalProperties: false },
      annotations: { title: 'Write file', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      write: true,
      async run({ path: p, content }) {
        writable();
        const { abs, rel } = resolve(p);
        if (Buffer.byteLength(content, 'utf8') > config.maxFileBytes) throw new ToolError(`Content is over the ${config.maxFileBytes}-byte limit`);
        const existed = fs.existsSync(abs);
        if (existed && !fs.statSync(abs).isFile()) throw new ToolError('Path is a folder');
        await writeAtomic(abs, content);
        log('write', label + rel, `${Buffer.byteLength(content, 'utf8')} bytes`);
        return `${existed ? 'Overwrote' : 'Created'} ${rel} (${Buffer.byteLength(content, 'utf8')} bytes).`;
      },
    },
    {
      name: 'edit_file',
      description: 'Replace exact text in a file. old_text must match exactly once unless replace_all is true. Line endings are matched either way (LF or CRLF).',
      inputSchema: { type: 'object', required: ['path', 'old_text', 'new_text'], properties: { path: { type: 'string' }, old_text: { type: 'string', minLength: 1 }, new_text: { type: 'string' }, replace_all: { type: 'boolean' } }, additionalProperties: false },
      annotations: { title: 'Edit file', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      write: true,
      async run({ path: p, old_text, new_text, replace_all = false }) {
        writable();
        const { abs, rel } = resolve(p);
        const text = await readText(abs, config.maxFileBytes);
        let oldT = old_text, newT = new_text;
        const count = (t, s) => t.split(s).length - 1;
        let n = count(text, oldT);
        if (n === 0 && text.includes('\r\n') && !oldT.includes('\r\n')) {
          oldT = oldT.replace(/\n/g, '\r\n'); newT = newT.replace(/\r?\n/g, '\r\n'); n = count(text, oldT);
        }
        if (n === 0) throw new ToolError('old_text was not found in the file');
        if (n > 1 && !replace_all) throw new ToolError(`old_text occurs ${n} times; add surrounding context or set replace_all`);
        const next = replace_all ? text.split(oldT).join(newT) : text.replace(oldT, () => newT);
        if (Buffer.byteLength(next, 'utf8') > config.maxFileBytes) throw new ToolError('Result would exceed the file size limit');
        await writeAtomic(abs, next);
        log('edit', label + rel, `${n} replacement${n > 1 ? 's' : ''}`);
        return `Edited ${rel}: ${n} replacement${n > 1 ? 's' : ''}.`;
      },
    },
    {
      name: 'delete_file',
      description: 'Delete one file (not folders).',
      inputSchema: { type: 'object', required: ['path'], properties: { path: { type: 'string' } }, additionalProperties: false },
      annotations: { title: 'Delete file', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      write: true,
      async run({ path: p }) {
        writable();
        const { abs, rel } = resolve(p);
        const st = await fsp.lstat(abs).catch(() => null);
        if (!st) throw new ToolError('No such file');
        if (!st.isFile()) throw new ToolError('Only files can be deleted');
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
      async run({ count = 20, path: p }) {
        const args = ['log', `-${Math.min(Math.max(count, 1), 100)}`, '--format=%h %ad %s', '--date=short'];
        if (p) args.push('--', resolve(p).rel);
        return (await git(jail.root, args)).trim() || 'No commits.';
      },
    },
    {
      name: 'list_tasks',
      description: 'List the build/test tasks for this project: ones the owner configured plus ones detected from project files (package.json scripts, Maven, Gradle, Cargo, Go, .NET, pytest, Makefile, …). Run one with run_task.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { title: 'List tasks', readOnlyHint: true, openWorldHint: false },
      async run() {
        const tasks = tasksNow();
        const names = Object.keys(tasks);
        if (!names.length) return 'No tasks found for this project. Ask the owner to add one to the bridge config, or to run commands and paste the output.';
        return names.map((n) => `${n}: ${tasks[n].description || tasks[n].command}${tasks[n].detected ? '' : ' (configured by owner)'}`).join('\n') +
          (config.approveTasks !== false ? '\n\nEvery run must be approved by the owner in their terminal.' : '');
      },
    },
    {
      name: 'run_task',
      description: 'Run one owner-defined task (see list_tasks) in the project folder and return its exit code and output. The owner approves each run in their terminal. Long tasks return a job id; poll it with task_status.',
      inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } }, additionalProperties: false },
      annotations: { title: 'Run task', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      async run({ name }) {
        const tasks = tasksNow();
        const task = Object.prototype.hasOwnProperty.call(tasks, name) ? tasks[name] : null;
        if (!task) throw new ToolError(`Unknown task "${name}". Call list_tasks.`);
        if (shared.running) throw new ToolError(`Task "${shared.running.name}" (job ${shared.running.id}) is still running`);
        if (config.approveTasks !== false) {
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
      name: 'task_status',
      description: 'Wait (up to 45 s) for a running task started by run_task and return its result.',
      inputSchema: { type: 'object', required: ['job_id'], properties: { job_id: { type: 'string' } }, additionalProperties: false },
      annotations: { title: 'Task status', readOnlyHint: true, openWorldHint: false },
      async run({ job_id }) {
        const job = jobs.get(job_id);
        if (!job) throw new ToolError(`Unknown job "${job_id}"`);
        return waitJob(job, TASK_WAIT_MS);
      },
    },
  ];

  const visible = () => tools.filter((t) => !(t.write && config.readOnly));
  const byName = new Map(tools.map((t) => [t.name, t]));

  return {
    all: () => tools,
    tasks: tasksNow,
    list: () => visible().map(({ name, description, inputSchema, annotations }) => ({ name, title: annotations.title, description, inputSchema, annotations })),
    async call(name, args) {
      const tool = byName.get(name);
      if (!tool || !visible().includes(tool)) return { unknown: true };
      if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) return { isError: true, text: 'arguments must be an object' };
      const problem = checkArgs(tool.inputSchema, args || {});
      if (problem) return { isError: true, text: problem };
      try {
        return { text: await tool.run(args || {}) };
      } catch (e) {
        if (e instanceof ToolError) return { isError: true, text: e.message };
        if (e && e.code === 'ENOENT') return { isError: true, text: 'No such file or folder' };
        return { isError: true, text: `Internal error: ${e && e.message}` };
      }
    },
  };
}

module.exports = { createTools, filterDiff };
