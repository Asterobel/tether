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
const { rmSync } = require('./winfs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');

class SandboxError extends Error {}

const SID_RE = /^S-1-5-21-\d{1,10}-\d{1,10}-\d{1,10}-\d{1,10}$/;
const SOURCE = path.join(__dirname, 'sandbox', 'TetherSandbox.cs');
const LAUNCHER_ERROR = 125;
const ACL_VERSION = 4; // v4: every logon-type SID (INTERACTIVE, BATCH, SERVICE, NETWORK, REMOTE INTERACTIVE) deny-only in the token + a Member_of_Any XA ACE on stateDir (v3 used INTERACTIVE alone); no LABEL_SECURITY_INFORMATION on projects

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
      try { rmSync(out, { force: true }); } catch {}
      throw new SandboxError(`Compiling the sandbox launcher failed: ${(r.stdout + r.stderr).trim().split('\n').slice(0, 6).join(' | ') || (r.error && r.error.message)}`);
    }
    rmSync(exe, { force: true });
    fs.renameSync(out, exe);
    const fresh = load();
    fresh.exe = { name, sha256: sha256(fs.readFileSync(exe)) };
    save(fresh);
    for (const f of fs.readdirSync(binDir)) if (/^tether-sandbox-[0-9a-f]{12}\.exe$/.test(f) && f !== name) { try { rmSync(path.join(binDir, f), { force: true }); } catch {} }
    return exe;
  }

  async function acl(exe, verb, sid, target) {
    const args = verb === 'unprotect' ? ['unprotect', '--path', target] : [verb, '--cap', sid, '--path', target];
    const r = await run(exe, args);
    if (r.code !== 0) throw new SandboxError(`Could not ${verb} sandbox access on ${target}: ${(r.stderr || r.stdout || (r.error && r.error.message) || '').trim()}`);
  }

  function stateDescriptorFiles() {
    const out = [];
    try {
      for (const name of fs.readdirSync(stateDir)) {
        if (!/^(supervisor(?:-[^/\\]+)?|hub)\.json$/i.test(name)) continue;
        const p = path.join(stateDir, name);
        try { if (fs.statSync(p).isFile()) out.push(p); } catch {}
      }
    } catch {}
    return out;
  }

  /**
   * Gives this node process a DACL that only SYSTEM and an INTERACTIVE owner token can open. A sandboxed command is the
   * same user at Medium integrity, and a write-restricted token does not restrict reads, so without this it could
   * OpenProcess(PROCESS_VM_READ) on tether and scrape every token out of memory. Idempotent; a failure is not
   * remembered, so the next call retries (and run_command stays refused meanwhile).
   */
  async function protectSelf() {
    if (!supported()) return;
    if (!selfProtection) {
      selfProtection = (async () => {
        const exe = await compile();
        const r = await run(exe, ['protect-process', '--pid', String(process.pid)], { timeout: 20_000 });
        if (r.code !== 0) throw new SandboxError(`Could not protect the tether process from sandboxed commands: ${(r.stderr || r.stdout || (r.error && r.error.message) || '').trim()}`);
      })();
    }
    try { await selfProtection; } catch (e) { selfProtection = null; throw e; }
  }

  /**
   * Synchronous stamp for a new descriptor temp file (see supervisor.writePrivateJson): applies the same deny-read DACL
   * the sandbox puts on ~/.tether to `file`. Returns false when no project has been sandboxed yet (nothing to deny).
   * Throws when the stamp cannot be applied.
   */
  function descriptorProtector() {
    return (file) => {
      if (!supported()) return false;
      const state = load();
      const sids = [...new Set(Object.values(state.projects).map((e) => e && e.sid).filter((s) => SID_RE.test(s)))];
      if (!sids.length) return false;
      const exe = state.exe && path.join(binDir, state.exe.name);
      if (!exe || !fs.existsSync(exe)) throw new SandboxError('The sandbox launcher is missing, so the private descriptor cannot be protected.');
      try {
        execFileSync(exe, ['deny-read', '--cap', sids.join(','), '--path', path.resolve(file)], { windowsHide: true, stdio: 'pipe', timeout: 20_000 });
      } catch (e) {
        throw new SandboxError(`Could not protect ${path.basename(file)} from sandboxed commands: ${String((e.stderr || e.message || '')).trim()}`);
      }
      return true;
    };
  }

  async function ensureInner(root, { readOnly = false, extra = [] } = {}) {
    await protectSelf(); // before any sandboxed child can exist
    const exe = await compile();
    const key = normalizeRoot(root);
    const state = load();
    let entry = state.projects[key];
    if (!entry || !SID_RE.test(entry.sid)) entry = state.projects[key] = { sid: newCapSid(), id: crypto.randomBytes(6).toString('hex'), root: path.resolve(root), granted: [], protected: [], aclVersion: ACL_VERSION };
    if (entry.aclVersion !== ACL_VERSION) {
      // Re-apply grants and stateDir deny-read when upgrading from an older launcher ACL scheme.
      entry.granted = [];
      entry.protected = [];
      entry.aclVersion = ACL_VERSION;
    }
    entry.granted = Array.isArray(entry.granted) ? entry.granted : [];
    entry.protected = Array.isArray(entry.protected) ? entry.protected : [];
    const tmp = path.join(tmpRoot, entry.id);
    fs.mkdirSync(tmp, { recursive: true });
    save(state); // before any ACL is written, so `tether sandbox remove` can always undo it
    // Block sandboxed commands from reading ~/.tether (supervisor.json, config.json, oauth.json, hub.json)
    // using a Protected DACL with capability-SID deny ACEs + S-1-5-4 Conditional Allow ACE (XA).
    // Applied before granting `tmp` so `tmp`'s protected DACL stays writable inside ~/.tether/sandbox-tmp/.
    const allSids = [...new Set(Object.values(state.projects).map((e) => e && e.sid).filter((s) => SID_RE.test(s)))];
    const sidList = allSids.length ? allSids.join(',') : entry.sid;
    const stateKey = normalizeRoot(stateDir);
    if (!entry.protected.includes(stateKey)) {
      await acl(exe, 'deny-read', sidList, path.resolve(stateDir));
      entry.protected.push(stateKey);
      save(state);
    }
    // Private descriptor files (`supervisor*.json`, `hub.json`) use `/inheritance:r`, so also stamp them directly
    // whenever present to guarantee the capability-SID deny ACE and S-1-5-4 Conditional Allow ACE.
    for (const p of stateDescriptorFiles()) {
      await acl(exe, 'deny-read', sidList, p);
    }
    const tmpKey = normalizeRoot(tmp);
    if (!entry.granted.includes(tmpKey)) {
      await acl(exe, 'grant-tmp', entry.sid, tmp);
      entry.granted.push(tmpKey);
      save(state);
    }
    const want = [...(readOnly ? [] : [path.resolve(root)]), ...extra.map((p) => path.resolve(p)).filter((p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } })];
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
    const stateKey = normalizeRoot(stateDir);
    for (const key of keys) {
      const entry = state.projects[key];
      if (!entry) continue;
      const tmpDir = path.join(tmpRoot, entry.id);
      const tmpKey = normalizeRoot(tmpDir);
      const targets = [...(entry.protected || []), ...(entry.granted || [])].filter((t) => {
        const k = normalizeRoot(t);
        return k !== stateKey && k !== tmpKey;
      });
      const problems = [];
      for (const t of targets) {
        if (!fs.existsSync(t)) continue;
        try { await acl(exe, 'revoke', entry.sid, t); } catch (e) { problems.push(e.message); }
      }
      if (problems.length) throw new SandboxError(`${problems.join('; ')} (nothing was forgotten; fix this and run the command again)`);
      rmSync(tmpDir, { recursive: true, force: true });
      delete state.projects[key];
      save(state);
      removed.push(entry.root || key);
    }
    // The settings folder stays protected permanently, even when the last project is removed: other tether processes
    // sharing it may be running sandboxed commands, and the protection is owner-only (it only denies sandbox tokens),
    // so it costs nothing. Re-applied for the remaining projects so the list of denied capability SIDs stays current.
    const remaining = Object.values(state.projects).map((e) => e && e.sid).filter((s) => SID_RE.test(s));
    if (exe && fs.existsSync(stateDir) && remaining.length) {
      const sidList = [...new Set(remaining)].join(',');
      await acl(exe, 'deny-read', sidList, path.resolve(stateDir));
      for (const p of stateDescriptorFiles()) await acl(exe, 'deny-read', sidList, p);
    }
    return removed;
  }

  /** Proves the sandbox works: allowed write succeeds, ungranted write is denied, stateDir read is denied, exit codes pass through. */
  async function check({ log = () => {} } = {}) {
    const steps = [];
    const step = (ok, text) => { steps.push({ ok, text }); log(`${ok ? 'ok  ' : 'FAIL'} ${text}`); return ok; };
    if (!supported()) { step(false, 'the sandbox is only available on Windows'); return { ok: false, steps }; }
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-sandbox-check-'));
    const granted = path.join(base, 'granted');
    const other = path.join(base, 'ungranted');
    const secretDir = path.join(base, 'secret-state');
    const secretTmp = path.join(secretDir, 'sandbox-tmp', 'chk');
    fs.mkdirSync(granted); fs.mkdirSync(other); fs.mkdirSync(secretTmp, { recursive: true });
    fs.writeFileSync(path.join(secretDir, 'supervisor.json'), '{"token":"check-only"}\n');
    const sid = newCapSid();
    let exe = null;
    let ok = false;
    try {
      exe = await compile();
      step(true, `launcher built: ${exe}`);
      await acl(exe, 'deny-read', sid, secretDir);
      step(true, `denied sandbox read access on ${secretDir}`);
      await acl(exe, 'grant-tmp', sid, secretTmp);
      await acl(exe, 'grant', sid, granted);
      step(true, `granted write access to ${granted}`);
      const parentOk = fs.readFileSync(path.join(secretDir, 'supervisor.json'), 'utf8').includes('check-only');
      const pStep = step(parentOk, 'owner process can still read protected state folder');
      const script = path.join(granted, 'check.js');
      fs.writeFileSync(script, [
        'const fs = require("fs"); const path = require("path");',
        'const w = (d) => { try { fs.writeFileSync(path.join(d, "f.txt"), "x"); return "ok"; } catch (e) { return e.code; } };',
        'const r = (f) => { try { fs.readFileSync(f, "utf8"); return "ok"; } catch (e) { return e.code; } };',
        'console.log("granted=" + w(process.argv[2]) + " other=" + w(process.argv[3]) + " secret=" + r(process.argv[4]) + " tmp=" + w(process.argv[5]));',
        'process.exit(5);',
      ].join('\n'));
      const r = await run(exe, ['--cap', sid, '--cwd', granted, '--app', process.execPath, '--', process.execPath, script, granted, other, path.join(secretDir, 'supervisor.json'), secretTmp]);
      const m = /granted=(\w+) other=(\w+) secret=(\w+) tmp=(\w+)/.exec(r.stdout);
      if (!m) step(false, `the sandboxed test program did not run: ${(r.stderr || r.stdout || (r.error && r.error.message)).trim()}`);
      else {
        const a = step(m[1] === 'ok', `write inside the granted folder: ${m[1]}`);
        const b = step(m[2] === 'EPERM' || m[2] === 'EACCES', `write to an ungranted folder is refused: ${m[2]}`);
        const d = step(m[3] === 'EPERM' || m[3] === 'EACCES', `read of protected state folder is refused: ${m[3]}`);
        const e = step(m[4] === 'ok', `write inside private sandbox temp folder: ${m[4]}`);
        const c = step(r.code === 5, `exit code passes through: ${r.code}`);
        ok = pStep && a && b && d && e && c;
      }
    } catch (e) {
      step(false, e.message);
    } finally {
      try { if (exe) await acl(exe, 'revoke', sid, granted); } catch {}
      try { if (exe) await acl(exe, 'unprotect', null, secretDir); } catch {}
      try { rmSync(base, { recursive: true, force: true }); } catch {}
    }
    return { ok, steps };
  }

  /**
   * Read-only sandbox readiness inspection (never spawns processes or writes to disk).
   * Accurately distinguishes: unsupported, disabled, launcher built & verified against current source,
   * launcher not yet built (with csc.exe available), or launcher unavailable (missing source or csc.exe).
   */
  function inspect(settings = {}) {
    const isSupported = supported();
    const isEnabled = active(settings);
    if (!isSupported) {
      return {
        supported: false, enabled: false, sourceExists: fs.existsSync(SOURCE),
        compilerAvailable: false, launcherBuilt: false, launcherPath: null,
        status: 'unsupported', reason: 'Unsupported (Windows only)',
      };
    }
    const sourceExists = fs.existsSync(SOURCE);
    const compilerAvailable = !!findCsc();
    let launcherBuilt = false;
    let launcherPath = null;
    if (sourceExists) {
      try {
        const source = fs.readFileSync(SOURCE);
        const name = `tether-sandbox-${sha256(source).slice(0, 12)}.exe`;
        launcherPath = path.join(binDir, name);
        const state = load();
        if (fs.existsSync(launcherPath) && state.exe && state.exe.name === name) {
          launcherBuilt = state.exe.sha256 === sha256(fs.readFileSync(launcherPath));
        }
      } catch {}
    }
    if (!isEnabled) {
      return {
        supported: true, enabled: false, sourceExists, compilerAvailable, launcherBuilt, launcherPath,
        status: 'disabled', reason: 'Disabled in config (sandbox: off)',
      };
    }
    if (launcherBuilt) {
      return {
        supported: true, enabled: true, sourceExists, compilerAvailable, launcherBuilt: true, launcherPath,
        status: 'launcher-ready', reason: 'Launcher available (run `tether sandbox check` to verify enforcement)',
      };
    }
    if (!sourceExists) {
      return {
        supported: true, enabled: true, sourceExists: false, compilerAvailable, launcherBuilt: false, launcherPath: null,
        status: 'unavailable', reason: 'Launcher unavailable (lib/sandbox/TetherSandbox.cs missing)',
      };
    }
    if (!compilerAvailable) {
      return {
        supported: true, enabled: true, sourceExists: true, compilerAvailable: false, launcherBuilt: false, launcherPath,
        status: 'unavailable', reason: 'Launcher unavailable (.NET Framework csc.exe not found)',
      };
    }
    return {
      supported: true, enabled: true, sourceExists: true, compilerAvailable: true, launcherBuilt: false, launcherPath,
      status: 'needs-build', reason: 'Enabled (launcher builds on first command; csc.exe available)',
    };
  }

  return { supported, active, inspect, compile, ensure, wrap, remove, check, load, statePath, protectSelf, descriptorProtector };
}

let selfProtection = null; // per process, shared by every sandbox instance

let shared = null;
/** The sandbox for tether's real settings folder (created lazily so tests can set TETHER_HOME first). */
function defaultSandbox() {
  if (!shared) shared = createSandbox({ stateDir: require('./config').STATE_DIR });
  return shared;
}

module.exports = { createSandbox, defaultSandbox, newCapSid, normalizeRoot, findCsc, SandboxError, SID_RE, LAUNCHER_ERROR };
