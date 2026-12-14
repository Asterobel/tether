'use strict';
// Deterministic MCP agent-efficiency benchmark comparing published v0.20.1 (d6f2f12) against current v0.21.0.
// Uses alternating multi-run execution (default 5 runs per revision) to compare equivalent workloads:
// - Protocol overhead (initialize instructions + tools/list serialized schema)
// - 12 multi-step realistic workflows + ordinary single-operation regression workload
// - Exact MCP requests, tool invocations, underlying operations, UTF-8 request/response/total bytes,
//   heuristic payload token estimates, median & range execution latency, and strict content correctness.
// Generates both human-readable report and optional JSON artifact from the SAME measured runs.
// Exits nonzero if any workload fails correctness or if baseline and candidate revisions are invalid.
//
// Usage:
//   node scripts/bench-mcp.js [--base d6f2f12] [--runs 5] [--json-out bench-mcp.json] [--json]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { performance } = require('node:perf_hooks');

const ROOT = path.resolve(__dirname, '..');
function argVal(flag, fallback = null) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const BASE_REF = argVal('--base', 'd6f2f12');
const RUNS = Math.max(1, Math.min(15, Number(argVal('--runs', '5')) || 5));
const JSON_ONLY = process.argv.includes('--json');
const JSON_OUT_PATH = argVal('--json-out', null);
const BYTES_PER_TOKEN = 3.8;
const estTok = (b) => Math.ceil(b / BYTES_PER_TOKEN);

function alternatingOrder(runs) {
  const order = [];
  for (let i = 0; i < runs; i++) {
    if (i % 2 === 0) order.push('base', 'current');
    else order.push('current', 'base');
  }
  return order;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function makeFixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-mcp-bench-'));
  for (const sub of ['src', 'lib', 'docs', 'tests']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  const files = {
    'src/engine.js': Array.from({ length: 140 }, (_, i) => (i % 20 === 0 ? `function step${i}(ctx) { return ctx.count + ${i}; }` : `const k${i} = ${i};`)).join('\n') + '\n',
    'src/router.js': Array.from({ length: 90 }, (_, i) => (i === 40 ? 'function routeRequest(req) { return handleLegacy(req); }' : `// router line ${i}`)).join('\n') + '\n',
    'src/cache.js': Array.from({ length: 80 }, (_, i) => (i === 25 ? 'function cacheLookup(key) { return store.get(key); }' : `// cache line ${i}`)).join('\n') + '\n',
    'lib/format.js': 'function fmtTitle(s) { return s.trim(); }\nfunction fmtBytes(n) { return `${n} B`; }\nmodule.exports = { fmtTitle, fmtBytes };\n',
    'lib/policy.js': 'const DEFAULT_MODE = "ask";\nfunction resolveMode(m) { return m || DEFAULT_MODE; }\nmodule.exports = { DEFAULT_MODE, resolveMode };\n',
    'lib/config.js': 'const VERSION = "0.21.0";\nfunction loadCfg() { return { VERSION }; }\nmodule.exports = { VERSION, loadCfg };\n',
    'docs/NOTES.md': '# Architecture\n## Routing\nDetails about routeRequest.\n## Caching\nDetails about cacheLookup.\n',
    'tests/unit.test.js': 'const assert = require("node:assert");\nassert.strictEqual(1 + 1, 2);\n',
  };
  for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), body, 'utf8');

  const passScript = path.join(dir, 'run-pass-tests.js');
  fs.writeFileSync(passScript, [
    'for (let i = 1; i <= 486; i++) console.log(`✔ test case #${i} verified deterministic invariant (${(i % 7) + 1}.${i % 9}ms)`);',
    'console.log("WARN: deprecated flag --legacy-foo");',
    'console.log("ℹ tests 486");',
    'console.log("ℹ pass 483");',
    'console.log("ℹ fail 0");',
    'console.log("ℹ skipped 3");',
  ].join('\n'), 'utf8');

  const failScript = path.join(dir, 'run-fail-tests.js');
  fs.writeFileSync(failScript, [
    'for (let i = 1; i <= 200; i++) console.log(`✔ passing baseline test #${i} (1.4ms)`);',
    'console.log("✖ router handles stale revision (4.2ms)");',
    'console.log("ℹ tests 201");',
    'console.log("ℹ pass 200");',
    'console.log("ℹ fail 1");',
    'console.log("✖ failing tests:");',
    'console.log("test at tests/router.test.js:42:1");',
    'console.log("AssertionError: expected status 409 to equal 200");',
    'process.exit(1);',
  ].join('\n'), 'utf8');

  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'bench-fixture',
    version: '1.0.0',
    scripts: {
      test: `node "${passScript.replace(/\\/g, '/')}"`,
      'test:fail': `node "${failScript.replace(/\\/g, '/')}"`,
    },
  }, null, 2));

  cp.execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  cp.execFileSync('git', ['config', 'user.email', 'bench@example.com'], { cwd: dir });
  cp.execFileSync('git', ['config', 'user.name', 'Bench'], { cwd: dir });
  cp.execFileSync('git', ['add', '.'], { cwd: dir });
  cp.execFileSync('git', ['commit', '-q', '-m', 'initial fixture'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'src', 'router.js'), fs.readFileSync(path.join(dir, 'src', 'router.js'), 'utf8').replace('handleLegacy(req)', 'handleModern(req)'), 'utf8');

  const cfgFile = path.join(dir, '.tether-bench.json');
  fs.writeFileSync(cfgFile, JSON.stringify({
    projects: {
      demo: { path: dir, description: 'Benchmark fixture' },
      ref: { path: path.join(dir, 'docs'), description: 'Reference docs' },
    },
    active: 'demo',
    policy: { edit: 'auto', task: 'auto', branch: 'auto', command: 'auto', commit: 'ask', push: 'ask', merge: 'ask' },
  }, null, 2));
  return { dir, cfgFile };
}

function createHarness(codeRoot, fixture) {
  const { createWorkspace, createRegistry } = require(path.join(codeRoot, 'lib', 'workspace'));
  const { createMcp } = require(path.join(codeRoot, 'lib', 'mcp'));
  const { SETTING_DEFAULTS } = require(path.join(codeRoot, 'lib', 'config'));
  const settings = { ...SETTING_DEFAULTS, configFile: fixture.cfgFile, sandbox: 'off' };
  const registry = createRegistry(settings);
  const ws = createWorkspace({ settings, approve: async () => true, log: () => {}, registry, requireSession: true });
  const mcp = createMcp({ tools: ws, serverInfo: { name: 'tether', title: 'Tether', version: 'bench' } });

  let reqId = 0;
  async function rpc(method, params = {}) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: ++reqId, method, params });
    const reqBytes = Buffer.byteLength(body, 'utf8');
    const t0 = performance.now();
    const out = await mcp.handle(body, {});
    const ms = performance.now() - t0;
    const resStr = JSON.stringify(out.body);
    const resBytes = Buffer.byteLength(resStr, 'utf8');
    return { reqBytes, resBytes, ms, result: out.body.result, error: out.body.error };
  }

  async function runWorkload(name, ops, fn) {
    let requests = 0, toolCalls = 0, reqBytes = 0, resBytes = 0, totalMs = 0, ok = true;
    const errors = [];
    const call = async (toolName, args) => {
      const r = await rpc('tools/call', { name: toolName, arguments: { session: 's1', project: 'demo', ...args } });
      requests++;
      toolCalls++;
      reqBytes += r.reqBytes;
      resBytes += r.resBytes;
      totalMs += r.ms;
      const text = r.result?.content?.[0]?.text || '';
      if (r.error || (r.result && r.result.isError)) {
        ok = false;
        errors.push(`${toolName}: ${r.error ? r.error.message : text.slice(0, 120)}`);
      }
      return text;
    };
    const callGlobal = async (toolName, args = {}) => {
      const r = await rpc('tools/call', { name: toolName, arguments: { session: 's1', ...args } });
      requests++;
      toolCalls++;
      reqBytes += r.reqBytes;
      resBytes += r.resBytes;
      totalMs += r.ms;
      const text = r.result?.content?.[0]?.text || '';
      if (r.error || (r.result && r.result.isError)) {
        ok = false;
        errors.push(`${toolName}: ${r.error ? r.error.message : text.slice(0, 120)}`);
      }
      return text;
    };
    const expect = (cond, msg) => {
      if (!cond) {
        ok = false;
        errors.push(`verify failed: ${msg}`);
      }
    };
    await fn({ call, callGlobal, expect });
    const totalBytes = reqBytes + resBytes;
    return {
      name,
      requests,
      toolCalls,
      ops,
      reqBytes,
      resBytes,
      totalBytes,
      estTokens: estTok(totalBytes),
      latencyMs: Number(totalMs.toFixed(2)),
      ok,
      errors,
    };
  }

  return { rpc, runWorkload };
}

async function runSingleSuite(codeRoot, label, opt) {
  const fixture = makeFixtureRepo();
  try {
    const h = createHarness(codeRoot, fixture);
    const init = await h.rpc('initialize', { protocolVersion: '2025-11-25' });
    const list = await h.rpc('tools/list', {});
    const instrText = init.result.instructions || '';
    const tools = list.result.tools || [];
    const overhead = {
      toolCount: tools.length,
      initBytes: init.resBytes,
      instructionsBytes: Buffer.byteLength(instrText, 'utf8'),
      instructionsEstTokens: estTok(Buffer.byteLength(instrText, 'utf8')),
      toolsListBytes: list.resBytes,
      toolsListEstTokens: estTok(list.resBytes),
    };

    const workloads = [];

    let firstRead;
    // 1. Reading multiple source files (6 files)
    const sixFiles = ['src/engine.js', 'src/router.js', 'src/cache.js', 'lib/format.js', 'lib/policy.js', 'lib/config.js'];
    workloads.push(await h.runWorkload('1. Read 6 source files', 6, async ({ call, expect }) => {
      let combined = '';
      if (opt) combined = await call('read_file', { files: sixFiles.map((p) => ({ path: p })) });
      else for (const p of sixFiles) combined += '\n' + await call('read_file', { path: p });
      firstRead = combined;
      for (const token of ['function step0', 'routeRequest', 'cacheLookup', 'fmtTitle', 'DEFAULT_MODE', 'loadCfg']) {
        expect(combined.includes(token), `missing ${token}`);
      }
    }));

    // 2. Reading multiple targeted ranges (4 ranges)
    const ranges = [
      { path: 'src/engine.js', offset: 1, limit: 25 },
      { path: 'src/engine.js', offset: 80, limit: 25 },
      { path: 'src/router.js', offset: 35, limit: 15 },
      { path: 'src/cache.js', offset: 20, limit: 15 },
    ];
    workloads.push(await h.runWorkload('2. Read 4 targeted ranges', 4, async ({ call, expect }) => {
      let combined = '';
      if (opt) combined = await call('read_file', { files: ranges });
      else for (const r of ranges) combined += '\n' + await call('read_file', r);
      for (const token of ['step0', 'step80', 'routeRequest', 'cacheLookup']) {
        expect(combined.includes(token), `missing ${token}`);
      }
    }));

    // 3. Investigate multi-file bug (search + outline/read + targeted lines)
    workloads.push(await h.runWorkload('3. Multi-file bug investigation', 5, async ({ call, expect }) => {
      let combined = '';
      if (opt) {
        combined += await call('search', { queries: ['routeRequest', 'cacheLookup'], files_only: true });
        combined += '\n' + await call('read_file', { files: [{ path: 'src/engine.js', outline: true }, { path: 'src/router.js', offset: 38, limit: 8 }, { path: 'src/cache.js', offset: 22, limit: 8 }] });
      } else {
        combined += await call('search', { query: 'routeRequest' });
        combined += '\n' + await call('search', { query: 'cacheLookup' });
        combined += '\n' + await call('read_file', { path: 'src/engine.js' });
        combined += '\n' + await call('read_file', { path: 'src/router.js', offset: 38, limit: 8 });
        combined += '\n' + await call('read_file', { path: 'src/cache.js', offset: 22, limit: 8 });
      }
      for (const token of ['src/router.js', 'src/cache.js', 'step100', 'handleModern', 'store.get']) {
        expect(combined.includes(token), `missing ${token}`);
      }
    }));

    // 4. Applying related file modifications (4 edits across 3 files)
    const editOps = [
      { path: 'lib/format.js', old_text: 's.trim()', new_text: 'String(s).trim()' },
      { path: 'lib/format.js', old_text: '`${n} B`', new_text: '`${Math.round(n)} B`' },
      { path: 'lib/policy.js', old_text: 'DEFAULT_MODE = "ask"', new_text: 'DEFAULT_MODE = "auto"' },
      { path: 'lib/config.js', old_text: 'VERSION = "0.21.0"', new_text: 'VERSION = "0.21.1"' },
    ];
    workloads.push(await h.runWorkload('4. Apply 4 edits across 3 files', 4, async ({ call, expect }) => {
      if (opt) await call('edit_file', { edits: editOps });
      else for (const e of editOps) await call('edit_file', e);
      expect(fs.readFileSync(path.join(fixture.dir, 'lib/format.js'), 'utf8').includes('Math.round(n)'), 'format.js edited');
      expect(fs.readFileSync(path.join(fixture.dir, 'lib/policy.js'), 'utf8').includes('"auto"'), 'policy.js edited');
      expect(fs.readFileSync(path.join(fixture.dir, 'lib/config.js'), 'utf8').includes('0.21.1'), 'config.js edited');
    }));

    // 5. Retrieve unchanged + changed source content (re-checking 2 files after 1-line change)
    let revEngine = '', revRouter = '';
    if (opt) {
      const txt = firstRead;
      revEngine = /src\/engine\.js \([^)]*rev=([0-9a-f]{12})/.exec(txt)[1];
      revRouter = /src\/router\.js \([^)]*rev=([0-9a-f]{12})/.exec(txt)[1];
    }
    fs.writeFileSync(path.join(fixture.dir, 'src', 'engine.js'), fs.readFileSync(path.join(fixture.dir, 'src', 'engine.js'), 'utf8').replace('const k50 = 50;', 'const k50 = 500;'), 'utf8');
    workloads.push(await h.runWorkload('5. Re-read unchanged + 1-line changed file', 2, async ({ call, expect }) => {
      let combined = '';
      if (opt) {
        combined = await call('read_file', { files: [{ path: 'src/router.js', if_rev: revRouter }, { path: 'src/engine.js', if_rev: revEngine }] });
        expect(combined.includes('Unchanged: src/router.js'), 'unchanged skip');
        expect(combined.includes('Changed (incremental diff, not full file): src/engine.js'), 'incremental diff header');
        expect(combined.includes('const k50 = 500;'), 'new line present');
      } else {
        combined = await call('read_file', { path: 'src/router.js' }) + '\n' + await call('read_file', { path: 'src/engine.js' });
        expect(combined.includes('const k50 = 500;'), 'new line present');
      }
    }));

    // 6. Search multiple symbols/locations
    workloads.push(await h.runWorkload('6. Search 4 symbols across repo', 4, async ({ call, expect }) => {
      let combined = '';
      if (opt) combined = await call('search', { queries: ['fmtTitle', 'resolveMode', 'loadCfg', 'handleModern'], files_only: true });
      else for (const q of ['fmtTitle', 'resolveMode', 'loadCfg', 'handleModern']) combined += '\n' + await call('search', { query: q });
      for (const f of ['lib/format.js', 'lib/policy.js', 'lib/config.js', 'src/router.js']) expect(combined.includes(f), `missing ${f}`);
    }));

    // 7. List multiple directories (4 dirs)
    workloads.push(await h.runWorkload('7. List 4 directories', 4, async ({ call, expect }) => {
      let combined = '';
      if (opt) combined = await call('list_dir', { paths: ['src', 'lib', 'docs', 'tests'] });
      else for (const p of ['src', 'lib', 'docs', 'tests']) combined += '\n' + await call('list_dir', { path: p });
      for (const f of ['src/engine.js', 'lib/config.js', 'docs/NOTES.md', 'tests/unit.test.js']) expect(combined.includes(f), `missing ${f}`);
    }));

    // 8. Review Git state (status + diff stat + branches + log)
    workloads.push(await h.runWorkload('8. Review Git state (status/diff/branches/log)', 4, async ({ call, expect }) => {
      let combined = '';
      if (opt) combined = await call('git_status', { include: ['diff_stat', 'branches', 'log'] });
      else {
        combined += await call('git_status', {});
        combined += '\n' + await call('git_diff', {});
        combined += '\n' + await call('git_branches', {});
        combined += '\n' + await call('git_log', { count: 10 });
      }
      for (const token of ['src/router.js', 'main', 'initial fixture']) expect(combined.includes(token), `missing ${token}`);
    }));

    // 9. Run successful 486-test suite
    let passOutputId = '', originalOutput = '';
    workloads.push(await h.runWorkload('9. Run passing 486-test suite', 1, async ({ call, expect }) => {
      const txt = await call('run_task', { name: 'npm:test' });
      originalOutput = txt;
      expect(txt.includes('exited with code 0'), 'exit code 0');
      expect(txt.includes('WARN: deprecated flag --legacy-foo'), 'warning preserved');
      const m = /job_id="([^"]+)"/.exec(txt);
      if (m) passOutputId = m[1];
      if (opt) expect(Boolean(passOutputId), 'retrievable output id present');
    }));

    // 10. Run failing 201-test suite & inspect diagnostics
    workloads.push(await h.runWorkload('10. Run failing 201-test suite', 1, async ({ call, expect }) => {
      const txt = await call('run_task', { name: 'npm:test:fail' });
      expect(txt.includes('exited with code 1'), 'exit code 1');
      expect(txt.includes('AssertionError: expected status 409 to equal 200'), 'failure diagnostic preserved');
    }));

    // Reuse the baseline response. Only fetch a line missing from the summary.
    workloads.push(await h.runWorkload('11. Inspect specific line in retained output', 1, async ({ call, expect }) => {
      const line = 'test case #213 verified deterministic invariant';
      const txt = originalOutput.includes(line) ? originalOutput
        : await call('task_status', { job_id: passOutputId, query: 'test case #213 ' });
      expect(txt.includes(line), 'specific passing test retrieved');
    }));

    // 12. Resume interrupted implementation task
    workloads.push(await h.runWorkload('12. Resume interrupted task', 5, async ({ call, callGlobal, expect }) => {
      let combined = '';
      if (opt) {
        combined += await callGlobal('list_projects', { active_only: true });
        combined += '\n' + await call('git_status', { include: ['diff_stat', 'log'] });
        combined += '\n' + await call('read_file', { files: [{ path: 'docs/NOTES.md' }, { path: 'src/router.js', if_rev: revRouter }] });
      } else {
        combined += await callGlobal('list_projects', {});
        combined += '\n' + await call('git_status', {});
        combined += '\n' + await call('git_diff', {});
        combined += '\n' + await call('git_log', { count: 10 });
        combined += '\n' + await call('read_file', { path: 'docs/NOTES.md' });
        combined += '\n' + await call('read_file', { path: 'src/router.js' });
      }
      for (const token of ['demo', 'initial fixture', 'Architecture']) expect(combined.includes(token), `missing ${token}`);
    }));

    // 13. Ordinary single-operation workloads (regression check)
    workloads.push(await h.runWorkload('13. Single-op baseline (read + search + edit + list_dir)', 4, async ({ call, expect }) => {
      const r1 = await call('read_file', { path: 'lib/config.js' });
      const r2 = await call('search', { query: 'loadCfg', path: 'lib' });
      await call('edit_file', { path: 'lib/config.js', old_text: 'loadCfg()', new_text: 'loadCfg(opts)' });
      const r4 = await call('list_dir', { path: 'lib' });
      expect(r1.includes('loadCfg'), 'read ok');
      expect(r2.includes('lib/config.js'), 'search ok');
      expect(fs.readFileSync(path.join(fixture.dir, 'lib/config.js'), 'utf8').includes('loadCfg(opts)'), 'edit ok');
      expect(r4.includes('lib/format.js'), 'list_dir ok');
    }));

    const totals = workloads.reduce((acc, w) => {
      acc.requests += w.requests;
      acc.toolCalls += w.toolCalls;
      acc.ops += w.ops;
      acc.reqBytes += w.reqBytes;
      acc.resBytes += w.resBytes;
      acc.totalBytes += w.totalBytes;
      acc.estTokens += w.estTokens;
      acc.latencyMs += w.latencyMs;
      acc.allOk = acc.allOk && w.ok;
      return acc;
    }, { requests: 2, toolCalls: 0, ops: 0, reqBytes: init.reqBytes + list.reqBytes,
      resBytes: init.resBytes + list.resBytes, latencyMs: init.ms + list.ms,
      totalBytes: 0, estTokens: 0, allOk: true });
    totals.totalBytes = totals.reqBytes + totals.resBytes;
    totals.estTokens = estTok(totals.totalBytes);
    totals.latencyMs = Number(totals.latencyMs.toFixed(2));
    return { label, overhead, workloads, totals };
  } finally {
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
}

function summarizeRuns(runList) {
  const first = runList[0];
  const workloads = first.workloads.map((w0, idx) => {
    const items = runList.map((r) => r.workloads[idx]);
    const latencies = items.map((x) => x.latencyMs);
    const totalBytesList = items.map((x) => x.totalBytes);
    const reqBytesList = items.map((x) => x.reqBytes);
    const resBytesList = items.map((x) => x.resBytes);
    const allOk = items.every((x) => x.ok);
    const errors = items.flatMap((x) => x.errors || []);
    return {
      name: w0.name,
      requests: w0.requests,
      toolCalls: w0.toolCalls,
      ops: w0.ops,
      reqBytes: Math.round(median(reqBytesList)),
      resBytes: Math.round(median(resBytesList)),
      totalBytes: Math.round(median(totalBytesList)),
      estTokens: estTok(Math.round(median(totalBytesList))),
      latencyMs: Number(median(latencies).toFixed(2)),
      latencyMinMs: Math.min(...latencies),
      latencyMaxMs: Math.max(...latencies),
      ok: allOk,
      errors,
    };
  });
  const totalLatencies = runList.map((r) => r.totals.latencyMs);
  const totals = {
    requests: first.totals.requests,
    toolCalls: first.totals.toolCalls,
    ops: first.totals.ops,
    reqBytes: Math.round(median(runList.map((r) => r.totals.reqBytes))),
    resBytes: Math.round(median(runList.map((r) => r.totals.resBytes))),
    totalBytes: Math.round(median(runList.map((r) => r.totals.totalBytes))),
    estTokens: estTok(Math.round(median(runList.map((r) => r.totals.totalBytes)))),
    latencyMs: Number(median(totalLatencies).toFixed(2)),
    latencyMinMs: Math.min(...totalLatencies),
    latencyMaxMs: Math.max(...totalLatencies),
    allOk: runList.every((r) => r.totals.allOk),
  };
  return {
    label: first.label,
    runs: runList.length,
    overhead: first.overhead,
    workloads,
    totals,
  };
}

function pctDelta(before, after) {
  if (!before) return 'n/a';
  const d = ((after - before) / before) * 100;
  return `${d >= 0 ? '+' : ''}${d.toFixed(1)}%`;
}

async function main() {
  const baseWorktree = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-base-ref-'));
  let added = false;
  try {
    cp.execFileSync('git', ['worktree', 'add', '--detach', baseWorktree, BASE_REF], { cwd: ROOT, stdio: 'pipe' });
    added = true;
    const baseFull = cp.execFileSync('git', ['rev-parse', 'HEAD'], { cwd: baseWorktree, encoding: 'utf8' }).trim();
    const curFull = cp.execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
    const dirty = cp.execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).trim().length > 0;
    const baseRev = baseFull.slice(0, 7);
    const curRev = curFull.slice(0, 7) + (dirty ? '+wt' : '');

    if (baseFull === curFull && !dirty) {
      throw new Error(`Baseline (${baseRev}) and candidate (${curRev}) point to the exact same clean commit; nothing to compare.`);
    }

    const order = alternatingOrder(RUNS);
    const rawRuns = { base: [], current: [] };
    for (const side of order) {
      if (side === 'base') rawRuns.base.push(await runSingleSuite(baseWorktree, `v0.20.1 (${baseRev})`, false));
      else rawRuns.current.push(await runSingleSuite(ROOT, `v0.21.0 (${curRev})`, true));
    }

    const base = summarizeRuns(rawRuns.base);
    const cur = summarizeRuns(rawRuns.current);
    const report = {
      methodology: `Alternating ${RUNS}-run comparison (UTF-8 bytes / ${BYTES_PER_TOKEN} heuristic for MCP payload tokens only; excludes hidden provider reasoning/context tokens)`,
      order,
      baseRef: BASE_REF,
      baseRev,
      baseFull,
      curRev,
      curFull,
      dirty,
      base,
      cur,
      rawRuns,
    };

    if (JSON_OUT_PATH) {
      fs.mkdirSync(path.dirname(path.resolve(JSON_OUT_PATH)), { recursive: true });
      fs.writeFileSync(path.resolve(JSON_OUT_PATH), JSON.stringify(report, null, 2) + '\n', 'utf8');
    }

    if (JSON_ONLY) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`\nTether MCP Efficiency Benchmark (${RUNS} alternating runs): ${base.label} vs ${cur.label}`);
      console.log(`Order: ${order.join(', ')}\n`);
      console.log('Protocol Overhead (initialize + tools/list):');
      console.log(`  Tool count:          ${base.overhead.toolCount} -> ${cur.overhead.toolCount}`);
      console.log(`  Instructions bytes:  ${base.overhead.instructionsBytes} B (~${base.overhead.instructionsEstTokens} tok) -> ${cur.overhead.instructionsBytes} B (~${cur.overhead.instructionsEstTokens} tok) [${pctDelta(base.overhead.instructionsBytes, cur.overhead.instructionsBytes)}]`);
      console.log(`  tools/list bytes:    ${base.overhead.toolsListBytes} B (~${base.overhead.toolsListEstTokens} tok) -> ${cur.overhead.toolsListBytes} B (~${cur.overhead.toolsListEstTokens} tok) [${pctDelta(base.overhead.toolsListBytes, cur.overhead.toolsListBytes)}]`);
      console.log('');
      console.log('Workload Comparison (median across runs):');
      for (let i = 0; i < cur.workloads.length; i++) {
        const b = base.workloads[i];
        const c = cur.workloads[i];
        console.log(`  ${c.name}`);
        console.log(`    Requests/Calls: ${b.requests}/${b.toolCalls} -> ${c.requests}/${c.toolCalls} (${pctDelta(b.requests, c.requests)}) | Underlying Ops: ${c.ops}`);
        console.log(`    Payload Bytes:  ${b.totalBytes} B (${b.reqBytes} in / ${b.resBytes} out) -> ${c.totalBytes} B (${c.reqBytes} in / ${c.resBytes} out) (${pctDelta(b.totalBytes, c.totalBytes)})`);
        console.log(`    Est Tokens:     ~${b.estTokens} -> ~${c.estTokens} (${pctDelta(b.estTokens, c.estTokens)}) | Latency: ${b.latencyMs}ms [${b.latencyMinMs}-${b.latencyMaxMs}] -> ${c.latencyMs}ms [${c.latencyMinMs}-${c.latencyMaxMs}] | ok=${b.ok}/${c.ok}`);
        if (!b.ok || !c.ok) {
          console.error(`    FAILURES: base=${JSON.stringify(b.errors)} current=${JSON.stringify(c.errors)}`);
        }
      }
      console.log('');
      console.log('Aggregate across 13 workloads including initialize and tools/list (ops are logical workload units):');
      console.log(`  MCP requests:        ${base.totals.requests} -> ${cur.totals.requests} (${pctDelta(base.totals.requests, cur.totals.requests)})`);
      console.log(`  Tool invocations:    ${base.totals.toolCalls} -> ${cur.totals.toolCalls} (${pctDelta(base.totals.toolCalls, cur.totals.toolCalls)})`);
      console.log(`  Underlying ops:      ${base.totals.ops} -> ${cur.totals.ops}`);
      console.log(`  Request bytes:       ${base.totals.reqBytes} B -> ${cur.totals.reqBytes} B (${pctDelta(base.totals.reqBytes, cur.totals.reqBytes)})`);
      console.log(`  Response bytes:      ${base.totals.resBytes} B -> ${cur.totals.resBytes} B (${pctDelta(base.totals.resBytes, cur.totals.resBytes)})`);
      console.log(`  Total payload bytes: ${base.totals.totalBytes} B -> ${cur.totals.totalBytes} B (${pctDelta(base.totals.totalBytes, cur.totals.totalBytes)})`);
      console.log(`  Est payload tokens:  ~${base.totals.estTokens} -> ~${cur.totals.estTokens} (${pctDelta(base.totals.estTokens, cur.totals.estTokens)})`);
      console.log(`  Median latency:      ${base.totals.latencyMs} ms [${base.totals.latencyMinMs}-${base.totals.latencyMaxMs}] -> ${cur.totals.latencyMs} ms [${cur.totals.latencyMinMs}-${cur.totals.latencyMaxMs}] (${pctDelta(base.totals.latencyMs, cur.totals.latencyMs)})`);
      console.log(`  All workloads ok:    base=${base.totals.allOk}, current=${cur.totals.allOk}`);
      if (JSON_OUT_PATH) console.log(`  JSON saved to:       ${path.resolve(JSON_OUT_PATH)}`);
    }

    if (!base.totals.allOk || !cur.totals.allOk) {
      console.error('Benchmark correctness verification failed.');
      process.exitCode = 1;
    }
  } finally {
    if (added) {
      try { cp.execFileSync('git', ['worktree', 'remove', '--force', baseWorktree], { cwd: ROOT, stdio: 'pipe' }); } catch {}
    }
    try { fs.rmSync(baseWorktree, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
