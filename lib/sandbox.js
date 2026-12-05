'use strict';
// Windows sandbox for run_command. The mechanism (a write-restricted token with a per-project capability SID, a private
// desktop, a kill-on-close job object) is ported from the "unelevated" Windows sandbox of OpenAI Codex
// (Apache-2.0, https://github.com/openai/codex, codex-rs/windows-sandbox-rs, commit
// dba4920b862478979ea97a4cc77b9e0a4fd8b0af; see NOTICE). The launcher itself is lib/sandbox/TetherSandbox.cs, compiled on
// first use with the C# compiler that ships with Windows.
//
// What it does: the child can write only where the project's capability SID has been granted access (the project folder
// and a private temp folder); reads are not restricted and the network is not restricted.
//
// State lives in <stateDir>/sandbox.json: { version, exe: { name, sha256 }, projects: { <normalized root>: { sid, id, ... } } }.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

class SandboxError extends Error {}

const SID_RE = /^S-1-5-21-\d{1,10}-\d{1,10}-\d{1,10}-\d{1,10}$/;
const SOURCE = path.join(__dirname, 'sandbox', 'TetherSandbox.cs');
const LAUNCHER_ERROR = 125;

/** A random per-project capability SID: S-1-5-21-a-b-c-d (never matches a real account). */
function newCapSid(rand = crypto.randomBytes) {
  const part = () => rand(4).readUInt32BE(0);
  return `S-1-5-21-${part()}-${part()}-${part()}-${part()}`;
}

/** Key for a project folder: absolute, symlinks resolved, case-folded on Windows. */
function normalizeRoot(root) {
  let p = path.resolve(root);
  try { p = fs.realpathSync.native(p); } catch {}
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function findCsc() {
  const win = process.env.windir || process.env.SystemRoot || 'C:\\Windows';
  for (const dir of ['Framework64', 'Framework']) {
    const p = path.join(win, 'Microsoft.NET', dir, 'v4.0.30319', 'csc.exe');
    if (fs.existsSync(p)) return p;
  }
  return null;
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const run = (file, args, opts = {}) => new Promise((resolve) => {
  execFile(file, args, { windowsHide: true, timeout: 120_000, maxBuffer: 4 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
    resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err });
  });
});

function createSandbox({ stateDir, platform = process.platform } = {}) {
  const statePath = path.join(stateDir, 'sandbox.json');
  const binDir = path.join(stateDir, 'bin');
  const tmpRoot = path.join(stateDir, 'sandbox-tmp');
  const inflight = new Map();

  const supported = () => platform === 'win32';
  /** True when run_command children run in the sandbox for these settings. */
  const active = (settings = {}) => supported() && settings.sandbox !== 'off';

  function load() {
    try {
      const s = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (s && typeof s === 'object' && s.projects && typeof s.projects === 'object') return s;
    } catch {}
    return { version: 1, exe: null, projects: {} };
  }
  function save(state) {
    fs.mkdirSync(stateDir, { recursive: true });
    const tmp = `${statePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, statePath);
  }

  /** Path of the launcher built from the current source; compiles it when missing or when its recorded hash differs. */
  async function compile() {
    if (!supported()) throw new SandboxError('The sandbox is only available on Windows.');
    const source = fs.readFileSync(SOURCE);
    const name = `tether-sandbox-${sha256(source).slice(0, 12)}.exe`;
    const exe = path.join(binDir, name);
    const state = load();
    if (fs.existsSync(exe) && state.exe && state.exe.name === name && state.exe.sha256 === sha256(fs.readFileSync(exe))) return exe;
    const csc = findCsc();
    if (!csc) throw new SandboxError('The .NET Framework C# compiler (csc.exe) was not found, so the sandbox launcher cannot be built.');
    fs.mkdirSync(binDir, { recursive: true });
    const out = path.join(binDir, `build-${process.pid}-${crypto.randomBytes(3).toString('hex')}.exe`);
    const r = await run(csc, ['/nologo', '/optimize+', '/target:exe', `/out:${out}`, SOURCE], { cwd: binDir, env: { ...process.env, TMP: binDir, TEMP: binDir } });
    if (r.code !== 0 || !fs.existsSync(out)) {
      try { fs.rmSync(out, { force: true }); } catch {}
      throw new SandboxError(`Compiling the sandbox launcher failed: ${(r.stdout + r.stderr).trim().split('\n').slice(0, 6).join(' | ') || (r.error && r.error.message)}`);
    }
    fs.rmSync(exe, { force: true });
    fs.renameSync(out, exe);
    const fresh = load();
    fresh.exe = { name, sha256: sha256(fs.readFileSync(exe)) };
    save(fresh);
    for (const f of fs.readdirSync(binDir)) if (/^tether-sandbox-[0-9a-f]{12}\.exe$/.test(f) && f !== name) { try { fs.rmSync(path.join(binDir, f), { force: true }); } catch {} }
    return exe;
  }

  async function acl(exe, verb, sid, target) {
    const r = await run(exe, [verb, '--cap', sid, '--path', target]);
    if (r.code !== 0) throw new SandboxError(`Could not ${verb} sandbox access on ${target}: ${(r.stderr || r.stdout || (r.error && r.error.message) || '').trim()}`);
  }

  async function ensureInner(root, { readOnly = false, extra = [] } = {}) {
    const exe = await compile();
    const key = normalizeRoot(root);
    const state = load();
    let entry = state.projects[key];
    if (!entry || !SID_RE.test(entry.sid)) entry = state.projects[key] = { sid: newCapSid(), id: crypto.randomBytes(6).toString('hex'), root: path.resolve(root), granted: [], protected: [] };
    entry.granted = Array.isArray(entry.granted) ? entry.granted : [];
    entry.protected = Array.isArray(entry.protected) ? entry.protected : [];
    const tmp = path.join(tmpRoot, entry.id);
    fs.mkdirSync(tmp, { recursive: true });
    save(state); // before any ACL is written, so `tether sandbox remove` can always undo it
    const want = [tmp, ...(readOnly ? [] : [path.resolve(root)]), ...extra.map((p) => path.resolve(p)).filter((p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } })];
    for (const dir of want) {
      const k = normalizeRoot(dir);
      if (entry.granted.includes(k)) continue;
      await acl(exe, 'grant', entry.sid, dir);
      entry.granted.push(k);
      save(state);
    }
    // The model must not be able to rewrite what git runs: no writes to .git/config or .git/hooks from a command.
    if (!readOnly) {
      for (const p of [path.join(root, '.git', 'config'), path.join(root, '.git', 'hooks')]) {
        const k = normalizeRoot(p);
        if (entry.protected.includes(k) || !fs.existsSync(p)) continue;
        await acl(exe, 'deny', entry.sid, p);
        entry.protected.push(k);
        save(state);
      }
    }
    return { exe, sid: entry.sid, id: entry.id, tmp };
  }

  /** Sets up (once) and returns { exe, sid, tmp } for a project. Concurrent calls for one project share the work. */
  function ensure(root, opts = {}) {
    if (!supported()) return Promise.reject(new SandboxError('The sandbox is only available on Windows.'));
    const key = normalizeRoot(root) + (opts.readOnly ? ':ro' : '');
    if (!inflight.has(key)) inflight.set(key, ensureInner(root, opts).finally(() => inflight.delete(key)));
    return inflight.get(key);
  }

  /**
   * Turns a spawn spec { file, args, options } (from commands.buildSpawn) into one that runs it in the sandbox:
   * { file, args, options, env } where env holds the TEMP/TMP overrides.
   */
  async function wrap(spec, root, settings = {}) {
    const info = await ensure(root, { readOnly: !!settings.readOnly, extra: settings.sandboxWritable || [] });
    const base = ['--cap', info.sid, '--cwd', path.resolve(root), '--app', spec.file];
    let args;
    if (spec.options && spec.options.windowsVerbatimArguments) {
      // .cmd/.bat: spec is cmd.exe /d /s /c "<quoted line>". Pass the exact command line through.
      args = [...base, '--verbatim', `"${spec.file}" ${spec.args.join(' ')}`];
    } else {
      args = [...base, '--', spec.file, ...spec.args];
    }
    return { file: info.exe, args, options: {}, env: { TEMP: info.tmp, TMP: info.tmp } };
  }

  /** Revokes the ACEs, deletes the sandbox temp folders and forgets the SIDs. `roots` null = every project. */
  async function remove(roots = null) {
    const state = load();
    const keys = roots ? roots.map(normalizeRoot) : Object.keys(state.projects);
    const removed = [];
    let exe = null;
    if (supported() && keys.some((k) => state.projects[k])) exe = await compile();
    for (const key of keys) {
      const entry = state.projects[key];
      if (!entry) continue;
      const targets = [...(entry.protected || []), ...(entry.granted || [])];
      const problems = [];
      for (const t of targets) {
        if (!fs.existsSync(t)) continue;
        try { await acl(exe, 'revoke', entry.sid, t); } catch (e) { problems.push(e.message); }
      }
      if (problems.length) throw new SandboxError(`${problems.join('; ')} (nothing was forgotten; fix this and run the command again)`);
      fs.rmSync(path.join(tmpRoot, entry.id), { recursive: true, force: true });
      delete state.projects[key];
      save(state);
      removed.push(entry.root || key);
    }
    return removed;
  }

  /** Proves the sandbox works: allowed write succeeds, write to an ungranted folder is denied, exit codes pass through. */
  async function check({ log = () => {} } = {}) {
    const steps = [];
    const step = (ok, text) => { steps.push({ ok, text }); log(`${ok ? 'ok  ' : 'FAIL'} ${text}`); return ok; };
    if (!supported()) { step(false, 'the sandbox is only available on Windows'); return { ok: false, steps }; }
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-sandbox-check-'));
    const granted = path.join(base, 'granted');
    const other = path.join(base, 'ungranted');
    fs.mkdirSync(granted); fs.mkdirSync(other);
    const sid = newCapSid();
    let exe = null;
    let ok = false;
    try {
      exe = await compile();
      step(true, `launcher built: ${exe}`);
      await acl(exe, 'grant', sid, granted);
      step(true, `granted write access to ${granted}`);
      const script = path.join(granted, 'check.js');
      fs.writeFileSync(script, [
        'const fs = require("fs"); const path = require("path");',
        'const t = (d) => { try { fs.writeFileSync(path.join(d, "f.txt"), "x"); return "ok"; } catch (e) { return e.code; } };',
        'console.log("granted=" + t(process.argv[2]) + " other=" + t(process.argv[3]));',
        'process.exit(5);',
      ].join('\n'));
      const r = await run(exe, ['--cap', sid, '--cwd', granted, '--app', process.execPath, '--', process.execPath, script, granted, other]);
      const m = /granted=(\w+) other=(\w+)/.exec(r.stdout);
      if (!m) step(false, `the sandboxed test program did not run: ${(r.stderr || r.stdout || (r.error && r.error.message)).trim()}`);
      else {
        const a = step(m[1] === 'ok', `write inside the granted folder: ${m[1]}`);
        const b = step(m[2] === 'EPERM' || m[2] === 'EACCES', `write to an ungranted folder is refused: ${m[2]}`);
        const c = step(r.code === 5, `exit code passes through: ${r.code}`);
        ok = a && b && c;
      }
    } catch (e) {
      step(false, e.message);
    } finally {
      try { if (exe) await acl(exe, 'revoke', sid, granted); } catch {}
      try { fs.rmSync(base, { recursive: true, force: true }); } catch {}
    }
    return { ok, steps };
  }

  return { supported, active, compile, ensure, wrap, remove, check, load, statePath };
}

let shared = null;
/** The sandbox for tether's real settings folder (created lazily so tests can set TETHER_HOME first). */
function defaultSandbox() {
  if (!shared) shared = createSandbox({ stateDir: require('./config').STATE_DIR });
  return shared;
}

module.exports = { createSandbox, defaultSandbox, newCapSid, normalizeRoot, findCsc, SandboxError, SID_RE, LAUNCHER_ERROR };
