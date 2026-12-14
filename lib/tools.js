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
const { SkillError, OFF_TEXT: SKILLS_OFF_TEXT } = require('./skills');
const { AUTHORITY_CONTRACT } = require('./supervisor');
const { createOutputStore, summarizeExecution, extractOutline, buildIncrementalDiff, formatBytesCompact } = require('./output');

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
const MAX_REV_CACHE = 64;
const MAX_REV_BYTES = 256 * 1024;

const clip = (s, max = MAX_OUTPUT) => (s.length <= max ? s : s.slice(0, max) + `\n… [truncated ${s.length - max} characters]`);
const shortRev = (text) => crypto.createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 12);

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

/** Checks arguments against JSON schemas used here (required keys, primitive types, object arrays, bounds, no extras). */
function checkArgs(schema, args) {
  const props = schema.properties || {};
  for (const key of schema.required || []) if (!(key in args)) return `Missing argument "${key}"`;
  for (const [key, value] of Object.entries(args)) {
    const spec = props[key];
    if (!spec) return `Unknown argument "${key}"`;
    if (spec.type === 'string') {
      if (typeof value !== 'string') return `"${key}" must be a string`;
      if (spec.enum && !spec.enum.includes(value)) return `"${key}" must be one of: ${spec.enum.join(', ')}`;
    }
    if (spec.type === 'boolean' && typeof value !== 'boolean') return `"${key}" must be true or false`;
    if (spec.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) return `"${key}" must be a number`;
      if (spec.minimum !== undefined && value < spec.minimum) return `"${key}" must be at least ${spec.minimum}`;
      if (spec.maximum !== undefined && value > spec.maximum) return `"${key}" must be at most ${spec.maximum}`;
    }
    if (spec.type === 'array') {
      if (!Array.isArray(value)) return `"${key}" must be a list`;
      if (spec.minItems !== undefined && value.length < spec.minItems) return `"${key}" must have at least ${spec.minItems} item(s)`;
      if (spec.maxItems !== undefined && value.length > spec.maxItems) return `"${key}" has too many items`;
      if (spec.items && spec.items.type === 'string') {
        if (!value.every((v) => typeof v === 'string')) return `"${key}" must be a list of strings`;
        if (spec.items.enum && !value.every((v) => spec.items.enum.includes(v))) return `"${key}" items must be one of: ${spec.items.enum.join(', ')}`;
      } else if (spec.items && spec.items.type === 'object') {
        for (let i = 0; i < value.length; i++) {
          const item = value[i];
          if (!item || typeof item !== 'object' || Array.isArray(item)) return `"${key}[${i}]" must be an object`;
          const err = checkArgs(spec.items, item);
          if (err) return `${key}[${i}]: ${err}`;
        }
      }
      continue;
    }
    if (spec.type === 'integer') {
      if (!Number.isInteger(value)) return `"${key}" must be an integer`;
      if (spec.minimum !== undefined && value < spec.minimum) return `"${key}" must be at least ${spec.minimum}`;
      if (spec.maximum !== undefined && value > spec.maximum) return `"${key}" must be at most ${spec.maximum}`;
    }
    if (spec.maxLength !== undefined && typeof value === 'string' && value.length > spec.maxLength) return `"${key}" is too long`;
    if (spec.minLength !== undefined && typeof value === 'string' && value.length < spec.minLength) return `"${key}" is too short`;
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
  const { jail, config, approve, log, usage = null } = ctx;
  const writeFileAtomic = typeof ctx.writeAtomic === 'function' ? ctx.writeAtomic : writeAtomic;
  const sessionScope = ctx.sessionScope || config.sessionId || config.session || 'local';
  const outputScope = JSON.stringify([sessionScope, ctx.label || '', jail?.root]);
  const sandbox = ctx.sandbox || require('./sandbox').defaultSandbox();
  const rawApprove = approve;
  const trackedApprove = async (text) => {
    const ok = await rawApprove(text);
    if (usage) usage.recordApproval({ granted: !!ok });
    return ok;
  };
  const rawApproveCommand = ctx.approveCommand || (async (text) => ((await rawApprove(text)) ? 'once' : 'deny'));
  const approveCommand = async (text, meta) => {
    const ans = await rawApproveCommand(text, meta);
    if (usage) usage.recordApproval({ granted: ans === 'once' || ans === 'exact' || ans === 'prefix' });
    return ans;
  };
  const label = ctx.label ? `[${ctx.label}] ` : '';
  // Shared across projects: one task at a time, job ids unique bridge-wide, bounded output & revision caches.
  const shared = ctx.shared || { jobs: new Map(), jobSeq: 0, running: null };
  const jobs = shared.jobs;
  const outputs = shared.outputs || (shared.outputs = createOutputStore());
  const revCache = shared.revCache || (shared.revCache = new Map()); // `${abs}:${rev}` -> text
  const lastRead = shared.lastRead || (shared.lastRead = new Map()); // abs -> { rev, from, to }
  const auto = shared.auto || (shared.auto = { row: 0, total: 0, paused: false });

  function cacheRev(abs, rev, text) {
    if (text.length > MAX_REV_BYTES) return;
    const key = `${abs}:${rev}`;
    revCache.delete(key);
    revCache.set(key, text);
    while (revCache.size > MAX_REV_CACHE) revCache.delete(revCache.keys().next().value);
  }

  const resolve = (p) => {
    try { return jail.resolve(p); } catch (e) { if (e instanceof JailError) throw new ToolError(e.message); throw e; }
  };
  async function checkBranchName(name) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(name) || name.includes('..') || name.endsWith('/') || name.endsWith('.lock')) {
      throw new ToolError('Branch names use letters, digits and . _ / - (e.g. feature/thing), and cannot start with "-" or contain ".."');
    }
    try { await git(jail.root, ['check-ref-format', '--branch', name]); } catch { throw new ToolError(`"${name}" is not a valid branch name`); }
  }
  const policyFor = (action) => {
    const p = config.policy && config.policy[action];
    if (p) return p;
    if (action === 'task' && config.approveTasks === false) return 'auto';
    return action === 'edit' || action === 'branch' ? 'auto' : 'ask';
  };
  const pausedNow = () => !!(ctx.supervisor && ctx.supervisor.isPaused());
  function assertNotPaused() {
    if (pausedNow()) throw new ToolError(`${ctx.supervisor.pauseRefusal()} Nothing was changed by this call.`);
  }
  async function gate(action, text) {
    assertNotPaused();
    const p = policyFor(action);
    if (p === 'deny') throw new ToolError(`The owner has turned off "${action}" actions for this project.`);
    if (p === 'ask' && !(await trackedApprove(`${label}${text}`))) throw new ToolError('The owner declined this (or did not answer in time).');
    assertNotPaused();
  }
  const tasksNow = () => (typeof config.getTasks === 'function' ? config.getTasks() : config.tasks || {});
  const readOnlyText = () => `${ctx.label ? `Project "${ctx.label}"` : 'This share'} is read-only${config.readOnlyFix ? `: ${config.readOnlyFix}` : ''}`;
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

  function finishJob(job, { verbose = false } = {}) {
    const secs = ((job.endedAt - job.startedAt) / 1000).toFixed(1);
    outputs.put(job.output, { id: job.id, scope: job.scope || outputScope, label: `task ${job.name}`, originAction: 'task', readOnlyAllowed: false });
    const res = summarizeExecution({
      kind: 'Task',
      name: job.name,
      exitCode: job.exitCode,
      timedOut: job.timedOut,
      durationSec: secs,
      output: job.output,
      outputId: job.id,
      verbose: verbose || !!job.verbose,
    });
    return {
      text: res.text,
      meta: { summarized: res.summarized, rawOutputBytesSaved: res.savedBytes },
    };
  }

  async function waitJob(job, ms, opts = {}) {
    if (job.endedAt) return finishJob(job, opts);
    let timer;
    await Promise.race([job.done, new Promise((r) => { timer = setTimeout(r, ms); })]);
    clearTimeout(timer);
    if (job.endedAt) return finishJob(job, opts);
    return {
      text: `Task "${job.name}" is still running (job ${job.id}, ${Math.round((Date.now() - job.startedAt) / 1000)}s so far). Call task_status with job_id "${job.id}" to wait for it.`,
      meta: {},
    };
  }

  async function readSingleFile({ path: p, offset = 1, limit = MAX_READ_LINES, if_rev, outline = false }) {
    const { abs, rel } = resolve(p);
    const text = await readText(abs, config.maxFileBytes);
    const rev = shortRev(text);
    const lines = text.split(/\r?\n/);
    cacheRev(abs, rev, text);

    if (if_rev) {
      if (if_rev === rev) {
        return {
          text: `Unchanged: ${rel} (rev=${rev}, ${lines.length} lines)`,
          meta: { unchangedReadSkips: 1 },
        };
      }
      const oldText = revCache.get(`${abs}:${if_rev}`);
      if (oldText !== undefined) {
        const diff = buildIncrementalDiff(oldText, text);
        if (diff !== null) {
          return {
            text: clip(`Changed (incremental diff, not full file): ${rel} (rev ${if_rev} -> ${rev}, ${lines.length} lines)\n${diff}`),
            meta: { incrementalDiffReads: 1 },
          };
        }
      }
    }

    if (outline) {
      const items = extractOutline(text, rel);
      const body = items.length ? items.join('\n') : '(no top-level declarations detected; read by line range)';
      return {
        text: clip(`${rel} outline (${lines.length} lines, rev=${rev})\n${body}`),
        meta: {},
      };
    }

    const from = Math.max(1, offset);
    const to = Math.min(lines.length, from + Math.min(limit, MAX_READ_LINES) - 1);
    const prev = lastRead.get(abs);
    const duplicate = !!(prev && prev.rev === rev && prev.from === from && prev.to === to && !if_rev);
    lastRead.set(abs, { rev, from, to });
    if (lastRead.size > 128) lastRead.delete(lastRead.keys().next().value);

    const body = [];
    for (let i = from; i <= to; i++) body.push(`${i}\t${lines[i - 1].length > 4000 ? lines[i - 1].slice(0, 4000) + ' …[line truncated]' : lines[i - 1]}`);
    return {
      text: clip(`${rel} (lines ${from}-${to} of ${lines.length}, rev=${rev})\n${body.join('\n')}`),
      meta: { duplicateReads: duplicate ? 1 : 0 },
    };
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

  const READ_ITEM_SCHEMA = {
    type: 'object',
    required: ['path'],
    properties: {
      path: { type: 'string' },
      offset: { type: 'integer', minimum: 1 },
      limit: { type: 'integer', minimum: 1, maximum: MAX_READ_LINES },
      if_rev: { type: 'string', maxLength: 64 },
      outline: { type: 'boolean' },
    },
    additionalProperties: false,
  };

  const EDIT_ITEM_SCHEMA = {
    type: 'object',
    required: ['old_text', 'new_text'],
    properties: {
      path: { type: 'string' },
      old_text: { type: 'string', minLength: 1 },
      new_text: { type: 'string' },
      replace_all: { type: 'boolean' },
      if_rev: { type: 'string', maxLength: 64 },
    },
    additionalProperties: false,
  };

  const tools = [
    {
      name: 'list_dir',
      description: 'List files/folders under path (or batch with "paths"). Skips generated dirs; hides denied paths.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Folder relative to root (default ".")' },
          paths: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 10, description: 'Batch: multiple folders' },
          depth: { type: 'integer', minimum: 1, maximum: 4, description: 'Levels to descend (default 1)' },
        },
        additionalProperties: false,
      },
      annotations: { title: 'List folder', readOnlyHint: true, openWorldHint: false },
      access: 'read',
      async run({ path: p = '.', paths, depth = 1 }) {
        const listTargets = Array.isArray(paths) && paths.length ? paths : [p];
        const d = Math.min(Math.max(depth, 1), 4);
        const sections = [];
        for (const target of listTargets) {
          const { abs, rel } = resolve(target);
          const lines = [];
          await walk(abs, d, async (a, r, e, skipped) => {
            if (lines.length >= 2000) { lines.push('… [listing truncated at 2000 entries]'); return false; }
            if (e.isDirectory()) lines.push(skipped ? `${r}/  (generated; not expanded)` : `${r}/`);
            else { const st = await fsp.stat(a).catch(() => null); lines.push(`${r}  (${st ? st.size : '?'} bytes)`); }
          });
          sections.push(`${rel}/\n${lines.join('\n') || '(empty)'}`);
        }
        return { text: clip(sections.join('\n\n')), meta: { ops: listTargets.length } };
      },
    },
    {
      name: 'read_file',
      description: 'Read text file(s) with line numbers and rev hash. Pass "files" to batch multiple files/ranges, "if_rev" to skip unchanged or get diffs, or "outline": true for symbols.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          offset: { type: 'integer', minimum: 1, description: 'First line (1-based)' },
          limit: { type: 'integer', minimum: 1, maximum: MAX_READ_LINES, description: `Max lines (default ${MAX_READ_LINES})` },
          if_rev: { type: 'string', maxLength: 64, description: 'Prior rev hash: skips unchanged or returns diff' },
          outline: { type: 'boolean', description: 'Return symbol/heading outline with line numbers' },
          files: { type: 'array', items: READ_ITEM_SCHEMA, minItems: 1, maxItems: 20, description: 'Batch read multiple files/ranges' },
        },
        additionalProperties: false,
      },
      annotations: { title: 'Read file', readOnlyHint: true, openWorldHint: false },
      access: 'read',
      async run({ path: p, offset, limit, if_rev, outline, files }) {
        if (files !== undefined) {
          if (p !== undefined || offset !== undefined || limit !== undefined || if_rev !== undefined || outline !== undefined) {
            throw new ToolError('Pass either "path" (single file) or "files" (batch), not both');
          }
          if (!Array.isArray(files) || files.length === 0) {
            throw new ToolError('"files" must contain at least 1 item');
          }
        } else {
          if (!p) throw new ToolError('Missing argument "path" (or pass "files" for batch read)');
          return readSingleFile({
            path: p,
            offset: offset === undefined ? 1 : offset,
            limit: limit === undefined ? MAX_READ_LINES : limit,
            if_rev,
            outline: !!outline,
          });
        }
        const chunks = [];
        let errors = 0;
        let duplicateReads = 0;
        let unchangedReadSkips = 0;
        let incrementalDiffReads = 0;
        for (const item of files) {
          try {
            const r = await readSingleFile(item);
            chunks.push(r.text);
            duplicateReads += r.meta?.duplicateReads || 0;
            unchangedReadSkips += r.meta?.unchangedReadSkips || 0;
            incrementalDiffReads += r.meta?.incrementalDiffReads || 0;
          } catch (e) {
            errors++;
            const msg = e instanceof ToolError ? e.message : (e && e.code === 'ENOENT' ? 'No such file or folder' : String(e && e.message || e));
            chunks.push(`${item.path} [ERROR]: ${msg}`);
          }
        }
        const meta = { ops: files.length, duplicateReads, unchangedReadSkips, incrementalDiffReads };
        if (errors === files.length) return { isError: true, text: clip(chunks.join('\n\n')), meta };
        return { text: clip(chunks.join('\n\n')), meta };
      },
    },
    {
      name: 'search',
      description: 'Search text/regex in files (.gitignore skipped). Supports batch "queries"/"paths", "files_only", and "context" lines.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', maxLength: 500 },
          queries: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 500 }, minItems: 1, maxItems: 10, description: 'Batch: multiple queries' },
          path: { type: 'string', description: 'Folder or file (default ".")' },
          paths: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 10, description: 'Batch: multiple folders/files' },
          glob: { type: 'string', description: 'Relative path glob, e.g. "**/*.java"' },
          regex: { type: 'boolean' },
          case_sensitive: { type: 'boolean' },
          files_only: { type: 'boolean', description: 'Return only matching paths and hit counts' },
          context: { type: 'integer', minimum: 0, maximum: 3, description: 'Surrounding context lines (0-3)' },
          max_results: { type: 'integer', minimum: 1, maximum: 1000 },
        },
        additionalProperties: false,
      },
      annotations: { title: 'Search files', readOnlyHint: true, openWorldHint: false },
      access: 'read',
      async run({ query, queries, path: p = '.', paths, glob, regex = false, case_sensitive = false, files_only = false, context = 0, max_results = 200 }) {
        const qList = Array.isArray(queries) && queries.length ? queries : (query ? [query] : []);
        if (!qList.length) throw new ToolError('query is empty');
        const regexes = qList.map((q) => {
          try { return { q, re: new RegExp(regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), case_sensitive ? '' : 'i') }; }
          catch (e) { throw new ToolError(`Bad regular expression: ${e.message}`); }
        });
        const globRe = glob ? require('./jail').globToRegExp(glob) : null;
        const pList = Array.isArray(paths) && paths.length ? paths : [p];
        const resolvedPaths = pList.map((tp) => resolve(tp));
        const multiQuery = regexes.length > 1;
        const hitsByQuery = regexes.map(() => []);
        const fileCountsByQuery = regexes.map(() => new Map());
        let totalHits = 0;
        let scanned = 0;
        const deadline = Date.now() + 15_000;
        const seenFiles = new Set();

        const scan = async (a, r) => {
          if (seenFiles.has(a)) return;
          seenFiles.add(a);
          if (globRe && !globRe.test(r)) return;
          if (++scanned > 50_000 || Date.now() > deadline) return false;
          const st = await fsp.stat(a).catch(() => null);
          if (!st || st.size > 2 * 1024 * 1024) return;
          const buf = await fsp.readFile(a).catch(() => null);
          if (!buf || looksBinary(buf)) return;
          const lines = buf.toString('utf8').split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i].length > 2000 ? lines[i].slice(0, 2000) : lines[i];
            for (let qi = 0; qi < regexes.length; qi++) {
              if (!regexes[qi].re.test(line)) continue;
              if (files_only) {
                const map = fileCountsByQuery[qi];
                map.set(r, (map.get(r) || 0) + 1);
                if (map.size >= max_results && !multiQuery) return false;
              } else {
                if (context > 0) {
                  const block = [];
                  for (let c = Math.max(0, i - context); c <= Math.min(lines.length - 1, i + context); c++) {
                    const mark = c === i ? ':' : '-';
                    block.push(`${r}:${c + 1}${mark} ${lines[c].trim().slice(0, 300)}`);
                  }
                  hitsByQuery[qi].push(block.join('\n'));
                } else {
                  hitsByQuery[qi].push(`${r}:${i + 1}: ${line.trim().slice(0, 300)}`);
                }
                if (++totalHits >= max_results) return false;
              }
            }
          }
        };

        for (const { abs } of resolvedPaths) {
          const st = await fsp.stat(abs);
          if (st.isFile()) {
            if ((await scan(abs, jail.toRel(abs))) === false) break;
          } else {
            const files = await gitFiles(jail, abs);
            if (files) {
              let stop = false;
              for (const r of files) {
                if (jail.isDenied(r)) continue;
                const a = path.join(jail.root, ...r.split('/'));
                const lst = await fsp.lstat(a).catch(() => null);
                if (!lst || !lst.isFile()) continue;
                if ((await scan(a, r)) === false) { stop = true; break; }
              }
              if (stop) break;
            } else {
              const res = await walk(abs, 64, async (a, r, e, skipped) => (skipped ? undefined : e.isFile() ? scan(a, r) : undefined));
              if (res === false) break;
            }
          }
        }

        const ops = Math.max(1, regexes.length * resolvedPaths.length);
        const note = totalHits >= max_results ? `\n… [stopped at ${max_results} results]` : Date.now() > deadline ? '\n… [stopped: 15 s time limit]' : '';
        if (files_only) {
          if (!multiQuery) {
            const entries = [...fileCountsByQuery[0].entries()];
            return { text: entries.length ? clip(entries.map(([f, n]) => `${f} (${n})`).join('\n') + note) : 'No matches.', meta: { ops } };
          }
          const blocks = regexes.map(({ q }, qi) => {
            const entries = [...fileCountsByQuery[qi].entries()];
            return `[query: ${q}]\n${entries.length ? entries.map(([f, n]) => `${f} (${n})`).join('\n') : 'No matches.'}`;
          });
          return { text: clip(blocks.join('\n\n') + note), meta: { ops } };
        }
        if (!multiQuery) {
          return { text: hitsByQuery[0].length ? clip(hitsByQuery[0].join('\n') + note) : 'No matches.', meta: { ops } };
        }
        const blocks = regexes.map(({ q }, qi) => `[query: ${q}]\n${hitsByQuery[qi].length ? hitsByQuery[qi].join('\n') : 'No matches.'}`);
        return { text: clip(blocks.join('\n\n') + note), meta: { ops } };
      },
    },
    {
      name: 'write_file',
      action: 'edit', // approval action (lib/policy.js); also drives destructiveHint
      description: 'Create or overwrite a text file (creates parent folders).',
      inputSchema: { type: 'object', required: ['path', 'content'], properties: { path: { type: 'string' }, content: { type: 'string' } }, additionalProperties: false },
      annotations: { title: 'Write file', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      access: 'write',
      async run({ path: p, content }) {
        writable();
        const { abs, rel } = resolveForWrite(p);
        const bytes = Buffer.byteLength(content, 'utf8');
        await gate('edit', `Write ${rel} (${bytes} bytes)`);
        if (bytes > config.maxFileBytes) throw new ToolError(`Content is over the ${config.maxFileBytes}-byte limit`);
        const existed = fs.existsSync(abs);
        if (existed && !fs.statSync(abs).isFile()) throw new ToolError('Path is a folder');
        assertNotPaused();
        await writeFileAtomic(abs, content);
        const rev = shortRev(content);
        cacheRev(abs, rev, content);
        log('write', label + rel, `${bytes} bytes`);
        return { text: `${existed ? 'Overwrote' : 'Created'} ${rel} (${bytes} bytes, rev=${rev}).`, meta: { ops: 1 } };
      },
    },
    {
      name: 'edit_file',
      action: 'edit', // approval action (lib/policy.js); also drives destructiveHint
      description: 'Replace exact text in one or more files (LF/CRLF matched; pre-validated with safe rollback on partial write failure). Pass "edits" to batch related edits/files; optional "if_rev" rejects stale content.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          old_text: { type: 'string', minLength: 1 },
          new_text: { type: 'string' },
          replace_all: { type: 'boolean' },
          if_rev: { type: 'string', maxLength: 64, description: 'Expected file rev hash (refuses if stale)' },
          edits: { type: 'array', items: EDIT_ITEM_SCHEMA, minItems: 1, maxItems: 30, description: 'Batch atomic edits (each may specify path)' },
        },
        additionalProperties: false,
      },
      annotations: { title: 'Edit file', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      access: 'write',
      async run({ path: p, old_text, new_text, replace_all = false, if_rev, edits }) {
        writable();
        const batchMode = Array.isArray(edits) && edits.length > 0;
        const items = batchMode
          ? edits
          : (() => {
            if (!p) throw new ToolError('Missing argument "path"');
            if (old_text === undefined) throw new ToolError('Missing argument "old_text"');
            if (new_text === undefined) throw new ToolError('Missing argument "new_text"');
            return [{ path: p, old_text, new_text, replace_all, if_rev }];
          })();

        // Phase 1: Validate every affected path, stale rev, and replacement in memory before writing anything.
        const staged = new Map(); // abs -> { abs, rel, origText, origRev, curText, count }
        const countStr = (t, s) => t.split(s).length - 1;
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const targetPath = item.path || p;
          if (!targetPath) throw new ToolError(`edits[${i}]: missing "path"`);
          const { abs, rel } = resolveForWrite(targetPath);
          let entry = staged.get(abs);
          if (!entry) {
            const origText = await readText(abs, config.maxFileBytes);
            entry = { abs, rel, origText, origRev: shortRev(origText), curText: origText, count: 0 };
            staged.set(abs, entry);
          }
          const expectedRev = item.if_rev || (!item.path ? if_rev : undefined);
          if (expectedRev && expectedRev !== entry.origRev) {
            throw new ToolError(`${batchMode ? `edits[${i}] (${rel}): ` : ''}stale revision (expected rev=${expectedRev}, actual rev=${entry.origRev}). Re-read before editing.`);
          }
          let oldT = item.old_text;
          let newT = item.new_text;
          let n = countStr(entry.curText, oldT);
          if (n === 0 && entry.curText.includes('\r\n') && !oldT.includes('\r\n')) {
            oldT = oldT.replace(/\n/g, '\r\n');
            newT = newT.replace(/\r?\n/g, '\r\n');
            n = countStr(entry.curText, oldT);
          }
          if (n === 0) throw new ToolError(`${batchMode ? `edits[${i}] (${rel}): ` : ''}old_text was not found in the file`);
          if (n > 1 && !item.replace_all) throw new ToolError(`${batchMode ? `edits[${i}] (${rel}): ` : ''}old_text occurs ${n} times; add surrounding context or set replace_all`);
          const next = item.replace_all ? entry.curText.split(oldT).join(newT) : entry.curText.replace(oldT, () => newT);
          if (Buffer.byteLength(next, 'utf8') > config.maxFileBytes) throw new ToolError(`${batchMode ? `edits[${i}] (${rel}): ` : ''}Result would exceed the file size limit`);
          entry.curText = next;
          entry.count += n;
        }

        // Phase 2: Authorize the exact set of validated files & replacements.
        const targets = [...staged.values()];
        const totalReplacements = targets.reduce((sum, e) => sum + e.count, 0);
        const gateText = targets.length === 1
          ? `Edit ${targets[0].rel} (${totalReplacements} replacement${totalReplacements > 1 ? 's' : ''})`
          : `Edit ${targets.length} files (${totalReplacements} replacements): ${targets.slice(0, 8).map((e) => `${e.rel} (${e.count})`).join(', ')}${targets.length > 8 ? ', …' : ''}`;
        await gate('edit', gateText);

        // Phase 3: Best-effort multi-file apply (not OS-level cross-file snapshot atomicity):
        // Re-verify path/junction safety and revision immediately before each file write, and apply per-file atomic rename.
        // On partial write failure, restore previously written files only if they were not modified concurrently.
        for (const entry of targets) {
          const rechecked = resolveForWrite(entry.rel);
          if (rechecked.abs !== entry.abs) {
            throw new ToolError(`Path target changed for ${entry.rel} before write. Nothing was written; re-read before editing.`);
          }
          const currentOnDisk = await readText(rechecked.abs, config.maxFileBytes);
          const currentRev = shortRev(currentOnDisk);
          if (currentRev !== entry.origRev) {
            throw new ToolError(`Concurrent modification detected in ${entry.rel} before write (expected rev=${entry.origRev}, actual rev=${currentRev}). Nothing was written; re-read before editing.`);
          }
        }
        const written = [];
        try {
          for (const entry of targets) {
            assertNotPaused();
            const livePath = resolveForWrite(entry.rel);
            if (livePath.abs !== entry.abs) {
              throw new ToolError(`Path target changed for ${entry.rel} immediately before write`);
            }
            const preWriteText = await readText(livePath.abs, config.maxFileBytes);
            const preWriteRev = shortRev(preWriteText);
            if (preWriteRev !== entry.origRev) {
              throw new ToolError(`Concurrent modification detected in ${entry.rel} immediately before write (expected rev=${entry.origRev}, actual rev=${preWriteRev})`);
            }
            await writeFileAtomic(livePath.abs, entry.curText);
            entry.writtenRev = shortRev(entry.curText);
            written.push(entry);
          }
        } catch (err) {
          const rollbackIssues = [];
          for (const prev of written.reverse()) {
            try {
              const rbPath = resolveForWrite(prev.rel);
              if (rbPath.abs !== prev.abs) {
                rollbackIssues.push(`${prev.rel}: skipped rollback because path target changed`);
                continue;
              }
              const nowText = await readText(rbPath.abs, config.maxFileBytes);
              if (shortRev(nowText) !== prev.writtenRev) {
                rollbackIssues.push(`${prev.rel}: skipped rollback because file was modified concurrently`);
                continue;
              }
              await writeFileAtomic(rbPath.abs, prev.origText);
            } catch (rbErr) {
              rollbackIssues.push(`${prev.rel}: rollback failed (${rbErr && rbErr.message ? rbErr.message : rbErr})`);
            }
          }
          const baseMsg = err instanceof ToolError ? err.message : `Write failed: ${err && err.message ? err.message : err}`;
          if (rollbackIssues.length) {
            throw new ToolError(`${baseMsg}. Rollback incomplete: ${rollbackIssues.join('; ')}`);
          }
          if (written.length) {
            throw new ToolError(`${baseMsg}. Rolled back ${written.length} previously written file${written.length > 1 ? 's' : ''}.`);
          }
          throw err;
        }

        const summaries = [];
        for (const entry of targets) {
          const newRev = shortRev(entry.curText);
          cacheRev(entry.abs, newRev, entry.curText);
          log('edit', label + entry.rel, `${entry.count} replacement${entry.count > 1 ? 's' : ''}`);
          summaries.push(`${entry.rel}: ${entry.count} replacement${entry.count > 1 ? 's' : ''} (rev=${newRev})`);
        }
        const text = targets.length === 1
          ? `Edited ${summaries[0]}.`
          : `Edited ${targets.length} files (${items.length} ops, ${totalReplacements} replacements):\n${summaries.map((s) => `- ${s}`).join('\n')}`;
        return { text, meta: { ops: items.length } };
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
        return { text: `Deleted ${rel}.`, meta: { ops: 1 } };
      },
    },
    {
      name: 'git_status',
      description: 'Show branch and changed files. Pass "include" (["diff_stat","branches","log"]) to inspect git state in one call. Read-only.',
      inputSchema: {
        type: 'object',
        properties: {
          include: { type: 'array', items: { type: 'string', enum: ['diff_stat', 'branches', 'log'] }, maxItems: 3, description: 'Batch extra git views in one call' },
        },
        additionalProperties: false,
      },
      annotations: { title: 'Git status', readOnlyHint: true, openWorldHint: false },
      access: 'read',
      async run({ include = [] }) {
        const out = await git(jail.root, ['status', '--porcelain=v1', '--branch', '--untracked-files=all']);
        const statusText = out.split('\n').filter((l) => l.startsWith('##') || !l.trim() ? true : !jail.isDenied(l.slice(3).replace(/^.* -> /, '').replace(/^"|"$/g, ''))).join('\n').trim() || 'Clean.';
        if (!include || !include.length) return { text: statusText, meta: { ops: 1 } };
        const parts = [statusText];
        const uniq = [...new Set(include)];
        for (const extra of uniq) {
          if (extra === 'diff_stat') {
            const stat = (await git(jail.root, ['diff', '--stat', '--no-ext-diff', '--no-textconv', '--no-color'])).trim();
            parts.push(`[diff_stat]\n${stat || 'No unstaged changes.'}`);
          } else if (extra === 'branches') {
            const current = (await git(jail.root, ['branch', '--show-current'])).trim();
            const all = (await git(jail.root, ['branch', '--list', '--format=%(refname:short)'])).split('\n').filter(Boolean);
            parts.push(`[branches]\n${all.length ? all.map((b) => `${b === current ? '* ' : '  '}${b}`).join('\n') : 'No branches.'}`);
          } else if (extra === 'log') {
            const lg = (await git(jail.root, ['log', '-10', '--format=%h %ad %s', '--date=short'])).trim();
            parts.push(`[log]\n${lg || 'No commits.'}`);
          }
        }
        return { text: clip(parts.join('\n\n')), meta: { ops: 1 + uniq.length } };
      },
    },
    {
      name: 'git_diff',
      description: 'Show uncommitted diff (supports "paths" batch, "stat": true summary, "staged", "context", and "max_lines"). Read-only.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 20, description: 'Batch: diff multiple paths' },
          staged: { type: 'boolean' },
          stat: { type: 'boolean', description: 'Return compact --stat summary instead of full hunks' },
          context: { type: 'integer', minimum: 0, maximum: 5, description: 'Unified context lines (default 3)' },
          max_lines: { type: 'integer', minimum: 1, maximum: 2000, description: 'Cap lines returned (full diff stays retrievable)' },
        },
        additionalProperties: false,
      },
      annotations: { title: 'Git diff', readOnlyHint: true, openWorldHint: false },
      access: 'read',
      async run({ path: p, paths, staged = false, stat = false, context, max_lines }) {
        const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-color'];
        if (staged) args.push('--cached');
        if (stat) args.push('--stat');
        if (context !== undefined && !stat) args.push(`-U${context}`);
        const rels = Array.isArray(paths) && paths.length
          ? paths.map((tp) => resolve(tp).rel)
          : (p ? [resolve(p).rel] : []);
        if (rels.length) args.push('--', ...rels);
        const raw = await git(jail.root, args);
        const filtered = stat
          ? raw.split('\n').filter((l) => { const m = /^\s*(\S+)\s+\|/.exec(l); return !m || !jail.isDenied(m[1]); }).join('\n').trim()
          : filterDiff(raw, jail);
        if (!filtered) return { text: 'No changes.', meta: { ops: Math.max(1, rels.length) } };
        if (max_lines) {
          const lines = filtered.split(/\r?\n/);
          if (lines.length > max_lines) {
            const stored = outputs.put(filtered, { scope: outputScope, label: 'git_diff', originAction: 'diff', readOnlyAllowed: true });
            const head = lines.slice(0, max_lines).join('\n');
            const msg = `${head}\n… [${lines.length - max_lines} more lines; full diff ${formatBytesCompact(stored.bytes)} via task_status(job_id="${stored.id}", offset=${max_lines + 1}, limit=200)]`;
            return {
              text: clip(msg),
              meta: {
                ops: Math.max(1, rels.length),
                summarized: true,
                rawOutputBytesSaved: Math.max(0, stored.bytes - Buffer.byteLength(msg, 'utf8')),
              },
            };
          }
        }
        return { text: clip(filtered), meta: { ops: Math.max(1, rels.length) } };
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
        return { text: (await git(jail.root, args)).trim() || 'No commits.', meta: { ops: 1 } };
      },
    },
    {
      name: 'git_branches',
      description: 'List local branches and current checkout. Read-only.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { title: 'Git branches', readOnlyHint: true, openWorldHint: false },
      access: 'read',
      async run() {
        const current = (await git(jail.root, ['branch', '--show-current'])).trim();
        const all = (await git(jail.root, ['branch', '--list', '--format=%(refname:short)'])).split('\n').filter(Boolean);
        return { text: all.length ? all.map((b) => `${b === current ? '* ' : '  '}${b}`).join('\n') : (current ? `* ${current} (no commits yet)` : 'No branches.'), meta: { ops: 1 } };
      },
    },
    {
      name: 'git_create_branch',
      action: 'branch', // approval action (lib/policy.js); also drives destructiveHint
      description: 'Create and switch to a new branch from HEAD (keeps uncommitted changes). Does not commit/push.',
      inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string', maxLength: 100, description: 'e.g. feat/thing' } }, additionalProperties: false },
      annotations: { title: 'Create branch', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      access: 'write',
      async run({ name }) {
        writable();
        await checkBranchName(name);
        if ((await git(jail.root, ['branch', '--show-current'])).trim() === name) return { text: `Already on branch "${name}"; nothing to do. Continue working here.`, meta: { ops: 1 } };
        if ((await git(jail.root, ['branch', '--list', '--format=%(refname:short)', name])).trim() === name) {
          throw new ToolError(`Branch "${name}" already exists. Use git_switch_branch to switch to it.`);
        }
        await gate('branch', `Create and switch to branch ${name}`);
        await git(jail.root, ['switch', '--no-guess', '-c', name]);
        log('git', label + `created branch ${name}`, '');
        return { text: `Created branch "${name}" and switched to it.`, meta: { ops: 1 } };
      },
    },
    {
      name: 'git_switch_branch',
      action: 'branch', // approval action (lib/policy.js); also drives destructiveHint
      description: 'Switch to an existing local branch (refuses if uncommitted changes would be overwritten).',
      inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string', maxLength: 100 } }, additionalProperties: false },
      annotations: { title: 'Switch branch', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      access: 'write',
      async run({ name }) {
        writable();
        await checkBranchName(name);
        const exists = (await git(jail.root, ['branch', '--list', '--format=%(refname:short)', name])).trim() === name;
        if (!exists) throw new ToolError(`No local branch "${name}". Use git_create_branch to make it.`);
        await gate('branch', `Switch to branch ${name}`);
        await git(jail.root, ['switch', '--no-guess', name]);
        log('git', label + `switched to ${name}`, '');
        return { text: `Switched to branch "${name}".`, meta: { ops: 1 } };
      },
    },
    {
      name: 'git_commit',
      action: 'commit', // approval action (lib/policy.js); also drives destructiveHint
      description: 'Commit changes on current branch (omitting "paths" commits all visible non-denied changes). Does not push.',
      inputSchema: { type: 'object', required: ['message'], properties: { message: { type: 'string', minLength: 1, maxLength: 5000 }, paths: { type: 'array', items: { type: 'string' }, maxItems: 500, description: 'Specific paths (default: all visible)' } }, additionalProperties: false },
      annotations: { title: 'Commit', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      access: 'write',
      async run({ message, paths }) {
        writable();
        if (!message.trim()) throw new ToolError('message is empty');
        let files;
        if (paths && paths.length) {
          files = paths.map((p) => { const r = resolveForWrite(p).rel; if (r === '.') throw new ToolError('Pass specific paths, or omit "paths" to commit all visible changes'); return r; });
        } else {
          const out = await git(jail.root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
          const entries = out.split('\0');
          files = [];
          for (let i = 0; i < entries.length; i++) {
            const e = entries[i];
            if (e.length < 4) continue;
            const code = e.slice(0, 2);
            files.push(e.slice(3));
            if (code[0] === 'R' || code[0] === 'C') files.push(entries[++i]);
          }
          files = [...new Set(files.filter(Boolean))].filter((f) => !jail.isDenied(f));
        }
        if (!files.length) throw new ToolError('Nothing to commit.');
        await gate('commit', `Commit ${files.length} file${files.length > 1 ? 's' : ''}: "${message.split('\n')[0].slice(0, 120)}"\n  ${files.slice(0, 10).join(', ')}${files.length > 10 ? ', …' : ''}`);
        assertNotPaused();
        await git(jail.root, ['add', '--all', '--', ...files]);
        assertNotPaused();
        await git(jail.root, ['commit', '--only', '-m', message, '--', ...files]);
        const head = (await git(jail.root, ['log', '-1', '--format=%h %an: %s'])).trim();
        log('git', label + `commit ${head}`, `${files.length} file${files.length > 1 ? 's' : ''}`);
        return { text: `Committed ${files.length} file${files.length > 1 ? 's' : ''}: ${head}`, meta: { ops: 1 } };
      },
    },
    {
      name: 'git_push',
      action: 'push', // approval action (lib/policy.js); also drives destructiveHint
      description: 'Push a branch (default: current) to a remote (default: origin). Never force-pushes.',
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
        return { text: `Pushed ${name} to ${remote}.\n${out.trim().split('\n').filter((l) => !/^(To |Done)/.test(l)).join('\n')}`.trim(), meta: { ops: 1 } };
      },
    },
    {
      name: 'git_merge',
      action: 'merge', // approval action (lib/policy.js); also drives destructiveHint
      description: 'Merge a branch into current branch. Auto-aborts and lists conflicts if any occur.',
      inputSchema: { type: 'object', required: ['branch'], properties: { branch: { type: 'string', maxLength: 200, description: 'Branch or ref to merge' }, message: { type: 'string', maxLength: 5000 } }, additionalProperties: false },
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
          return { text: out.trim() || `Merged ${branch}.`, meta: { ops: 1 } };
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
      description: 'List configured and auto-detected build/test tasks (run via run_task; use run_command for others).',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { title: 'List tasks', readOnlyHint: true, openWorldHint: false },
      access: 'read',
      async run() {
        const tasks = tasksNow();
        const names = Object.keys(tasks);
        if (!names.length) return { text: 'No tasks found for this project. Use run_command to run builds, tests or scripts directly.', meta: { ops: 1 } };
        return {
          text: names.map((n) => `${n}: ${tasks[n].description || tasks[n].command}${tasks[n].detected ? '' : ' (configured by owner)'}`).join('\n') +
            (policyFor('task') === 'ask' ? '\n\nEvery run must be approved by the owner in their terminal.' : policyFor('task') === 'deny' ? '\n\nThe owner has turned off running tasks for this project.' : ''),
          meta: { ops: 1 },
        };
      },
    },
    {
      name: 'run_task',
      action: 'task', // approval action (lib/policy.js); also drives destructiveHint
      description: 'Run a listed task and return compact results (failures include diagnostics; full output retrievable via task_status). Set verbose=true for raw output.',
      inputSchema: {
        type: 'object',
        required: ['name'],
        properties: {
          name: { type: 'string' },
          verbose: { type: 'boolean', description: 'Return unsummarized output' },
        },
        additionalProperties: false,
      },
      annotations: { title: 'Run task', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      access: 'write', // runs project code: refused on read-only (non-active) projects
      async run({ name, verbose = false }) {
        const tasks = tasksNow();
        const task = Object.prototype.hasOwnProperty.call(tasks, name) ? tasks[name] : null;
        if (!task) throw new ToolError(`Unknown task "${name}". Call list_tasks.`);
        if (shared.running) throw new ToolError(`Task "${shared.running.name}" (job ${shared.running.id}) is still running`);
        if (policyFor('task') === 'deny') throw new ToolError('The owner has turned off running tasks for this project.');
        if (policyFor('task') === 'ask') {
          let changed = '';
          try {
            const files = (await git(jail.root, ['status', '--porcelain=v1', '--untracked-files=all'])).split('\n').filter(Boolean);
            changed = files.length ? `\n  Uncommitted changes (${files.length} file${files.length > 1 ? 's' : ''}): ${files.slice(0, 8).map((l) => l.slice(3)).join(', ')}${files.length > 8 ? ', …' : ''}` : '\n  No uncommitted changes.';
          } catch {}
          const script = task.preview ? `\n  Runs project script → ${task.preview.slice(0, 300)}` : '';
          if (!(await trackedApprove(`${label}Run task "${name}": ${task.command}${script}${changed}`))) throw new ToolError('The owner declined this run (or did not answer in time).');
        }
        assertNotPaused();
        const cwd = task.cwd ? resolve(task.cwd).abs : jail.root;
        const job = { id: `job${++shared.jobSeq}`, name, project: ctx.label || '', scope: outputScope, output: '', startedAt: Date.now(), endedAt: 0, exitCode: null, timedOut: false, verbose: !!verbose };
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
        return waitJob(job, TASK_WAIT_MS, { verbose });
      },
    },
    {
      name: 'run_command',
      action: 'command', // approval action (lib/policy.js); also drives destructiveHint
      description: 'Run one non-shell command (program + args; no &&, |, ;, >, $(), backticks). Returns compact results with retrievable full output via task_status.',
      inputSchema: {
        type: 'object',
        required: ['command'],
        properties: {
          command: { type: 'string', maxLength: 4000, description: 'Program and args, e.g. mvn -q test' },
          timeoutSec: { type: 'integer', minimum: 1, maximum: 1800, description: 'Kill timeout in seconds (default 300)' },
          verbose: { type: 'boolean', description: 'Return unsummarized output' },
        },
        additionalProperties: false,
      },
      annotations: { title: 'Run command', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      access: 'command',
      async run({ command, timeoutSec = 300, verbose = false }, { signal } = {}) {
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
          const inside = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
          if (inside) refuse('read-only', 'Programs inside the project folder cannot run in a read-only project.');
        }
        let note = '';
        if (decision === 'allow' && cmds.normProgram(argv[0]) === 'git') {
          const key = await gitRisk();
          if (key) { decision = 'ask'; note = `repo config defines ${key}, which can run programs`; }
        }
        try { fs.mkdirSync(NO_HOOKS_DIR, { recursive: true }); } catch {}
        const runArgv = cmds.hardenGit(argv, NO_HOOKS_DIR);
        let spawnSpec;
        try { spawnSpec = cmds.buildSpawn(program, runArgv.slice(1)); } catch (e) { if (e instanceof cmds.CommandError) refuse('invalid', e.message); throw e; }
        const sandboxed = sandbox.active(config);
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
        const stored = output.length > 1200 ? outputs.put(output, { scope: outputScope, label: shown.slice(0, 60), originAction: 'command', readOnlyAllowed: cmds.isReadOnly(argv) }) : null;
        const res = summarizeExecution({
          kind: 'Command',
          name: shown,
          exitCode: code,
          timedOut,
          durationSec: secs,
          timeoutSec,
          output,
          outputId: stored ? stored.id : '',
          verbose,
        });
        return {
          text: res.text,
          meta: { ops: 1, summarized: res.summarized, rawOutputBytesSaved: res.savedBytes },
        };
      },
    },
    {
      name: 'load_skill',
      global: true, // not tied to a project
      description: 'Read owner-enabled skills. Call without "name" to list enabled skills; pass "name" (and optional "file") to load guidance.',
      inputSchema: { type: 'object', properties: { name: { type: 'string', maxLength: 64, description: 'Omit to list enabled skills' }, file: { type: 'string', maxLength: 300, description: 'File inside skill folder' } }, additionalProperties: false },
      annotations: { title: 'Load skill', readOnlyHint: true, openWorldHint: false },
      access: 'read',
      async run({ name, file }) {
        if (!ctx.skills) throw new ToolError('No skills are available.');
        if (!ctx.skills.isOn()) throw new ToolError(SKILLS_OFF_TEXT);
        if (name === undefined || name === '') {
          if (file !== undefined) throw new ToolError('Pass "name" together with "file".');
          return { text: ctx.skills.instructionsBlock() || 'No skills are enabled. The owner can enable one with: tether skills enable <name>', meta: { ops: 1 } };
        }
        try { return { text: clip(ctx.skills.load({ name, file, maxBytes: config.maxFileBytes })), meta: { ops: 1 } }; }
        catch (e) { if (e instanceof SkillError) throw new ToolError(e.message); throw e; }
      },
    },
    {
      name: 'supervisor_inbox',
      global: true, // registered unconditionally so schema never shifts when supervision is toggled
      description: `Read unread supervisor notes, ack ids, or file an async "question". To keep working through queued tasks, pass wait_s 45. After finishing each task, call supervisor_inbox with wait_s 45 again; in that same call, set report to the result (supervisor cannot see chat) and reply_to to the note id (e.g. "m3"). Stop only when a note says stop or the result says paused. ${AUTHORITY_CONTRACT}`,
      inputSchema: {
        type: 'object',
        properties: {
          wait_s: { type: 'number', minimum: 0, description: 'Wait up to 45s (cap 50s) when empty' },
          question: { type: 'string', maxLength: 4000, description: 'Async question for supervisor' },
          ack: { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'Message/question ids to ack' },
          report: { type: 'string', maxLength: 60000, description: 'Finished task report for supervisor' },
          reply_to: { type: 'string', maxLength: 40, description: 'Note id this report answers, e.g. "m3"' },
        },
        additionalProperties: false,
      },
      annotations: { title: 'Supervisor inbox', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      access: 'read',
      async run({ question, ack, wait_s, report, reply_to }, { signal } = {}) {
        if (!ctx.supervisor) return { text: 'Supervision is disabled for this session.', meta: { ops: 1 } };
        if (report !== undefined && !String(report).trim()) throw new ToolError('report is empty: nothing was sent. Put the task result in "report".');
        if (report !== undefined && String(report).trim().length > 60000) throw new ToolError('report exceeds 60000 characters: nothing was sent. Send a shorter summary.');
        if (wait_s !== undefined) return { text: clip(await ctx.supervisor.waitForWork({ question, ack, report, reply_to, wait_s }, { maxChars: MAX_OUTPUT, signal })), meta: { ops: 1 } };
        return { text: clip(ctx.supervisor.handleInbox({ question, ack, report, reply_to }, { maxChars: MAX_OUTPUT })), meta: { ops: 1 } };
      },
    },
    {
      name: 'task_status',
      description: 'Wait (up to 45s) for a running task OR retrieve slices/searches of stored task/command/diff output by job_id (e.g. job1 or out_<hex>).',
      inputSchema: {
        type: 'object',
        required: ['job_id'],
        properties: {
          job_id: { type: 'string', description: 'Task job id (job1) or output id (out1)' },
          offset: { type: 'integer', minimum: 1, description: '1-based start line for output slice' },
          limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'Max lines to return (default 200)' },
          tail: { type: 'integer', minimum: 1, maximum: 1000, description: 'Return last N lines' },
          query: { type: 'string', maxLength: 200, description: 'Filter output lines matching substring' },
        },
        additionalProperties: false,
      },
      annotations: { title: 'Task status', readOnlyHint: true, openWorldHint: false },
      access: 'read',
      async run({ job_id, offset, limit, tail, query }) {
        const wantsSlice = offset !== undefined || limit !== undefined || tail !== undefined || (query !== undefined && query !== '');
        const isExplicitReadOnly = config.explicitReadOnly === true ||
          (config.readOnly && !(config.inactive && config.explicitReadOnly === false));
        const checkOutputAuthority = (rec) => {
          if (!rec) return;
          if (rec.originAction === 'task') {
            if (isExplicitReadOnly) throw new ToolError(`Output "${rec.id}" is unavailable because ${readOnlyText()}.`);
            if (policyFor('task') === 'deny') throw new ToolError(`Output "${rec.id}" is unavailable because task actions are disabled for this project.`);
          } else if (rec.originAction === 'command') {
            if (policyFor('command') === 'deny') throw new ToolError(`Output "${rec.id}" is unavailable because command actions are disabled for this project.`);
            if (isExplicitReadOnly && !rec.readOnlyAllowed) throw new ToolError(`Output "${rec.id}" is unavailable because ${readOnlyText()}.`);
          }
        };
        const job = jobs.get(job_id);
        if (job) {
          if (job.scope !== outputScope) throw new ToolError(`Unknown or inaccessible job "${job_id}"`);
          checkOutputAuthority({ id: job.id, originAction: 'task', readOnlyAllowed: false });
          if (wantsSlice && job.endedAt) {
            if (!outputs.get(job.id, { scope: outputScope })) outputs.put(job.output, { id: job.id, scope: job.scope || outputScope, label: `task ${job.name}`, originAction: 'task', readOnlyAllowed: false });
            const slice = outputs.readSlice(job.id, { scope: job.scope || outputScope, offset, limit, tail, query });
            if (slice === null) throw new ToolError(`Output "${job_id}" has expired or been evicted.`);
            return { text: clip(slice), meta: { ops: 1, outputSliceRetrieval: true } };
          }
          return waitJob(job, TASK_WAIT_MS);
        }
        const rec = outputs.get(job_id, { scope: outputScope });
        if (!rec) throw new ToolError(`Unknown or expired job/output "${job_id}"`);
        checkOutputAuthority(rec);
        const slice = outputs.readSlice(job_id, { scope: outputScope, offset, limit, tail, query });
        if (slice !== null) return { text: clip(slice), meta: { ops: 1, outputSliceRetrieval: true } };
        throw new ToolError(`Unknown or expired job/output "${job_id}"`);
      },
    },
  ];

  checkClassified(tools);
  const visible = () => tools.filter((t) => !(t.access === 'write' && config.readOnly));
  const byName = new Map(tools.map((t) => [t.name, t]));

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
        const out = await tool.run(args || {}, { signal });
        if (typeof out === 'string') return { text: out };
        return out;
      } catch (e) {
        if (e instanceof ToolError) return { isError: true, text: e.message };
        if (e && e.code === 'ENOENT') return { isError: true, text: 'No such file or folder' };
        return { isError: true, text: `Internal error: ${e && e.message}` };
      }
    },
  };
}

module.exports = { createTools, filterDiff, ACCESS_CLASSES, checkClassified };
