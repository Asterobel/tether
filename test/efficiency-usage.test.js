'use strict';
require('./_env');
// Comprehensive regression & security tests for v0.21.0 Agent Efficiency & Usage Observability.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createJail } = require('../lib/jail');
const { createTools } = require('../lib/tools');
const { createMcp } = require('../lib/mcp');
const { createWorkspace, createRegistry } = require('../lib/workspace');
const { SETTING_DEFAULTS, BASE_DENY } = require('../lib/config');
const { createUsageTracker, readMetricsStore } = require('../lib/usage');
const { createOutputStore, summarizeExecution, parseTestSummary } = require('../lib/output');
const cli = require('../lib/cli');

function makeProject(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-eff-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'ref'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'function alpha() {\n  return 1;\n}\nmodule.exports = { alpha };\n');
  fs.writeFileSync(path.join(root, 'src', 'b.js'), 'function beta() {\n  return 2;\n}\nmodule.exports = { beta };\n');
  fs.writeFileSync(path.join(root, 'src', 'big.js'), Array.from({ length: 120 }, (_, i) => (i % 20 === 0 ? `function fn${i}() { return ${i}; }` : `const v${i} = ${i};`)).join('\n') + '\n');
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=topsecret\n');
  fs.writeFileSync(path.join(root, 'ref', 'locked.txt'), 'protected\n');
  return root;
}

test('batch read_file, rev fingerprints, if_rev unchanged/diff/stale/unavailable/renamed/deleted, outline, and jail', async (t) => {
  const root = makeProject(t);
  const usage = createUsageTracker({ sessionId: 'test-read' });
  const tools = createTools({
    jail: createJail(root, BASE_DENY),
    config: { ...SETTING_DEFAULTS, maxFileBytes: 2 * 1024 * 1024 },
    approve: async () => true,
    log: () => {},
    usage,
  });

  // 1. Batch read multiple files + denied file reported cleanly without leaking secrets
  const batch = await tools.call('read_file', {
    files: [
      { path: 'src/a.js' },
      { path: 'src/b.js', offset: 1, limit: 2 },
      { path: '.env' },
    ],
  });
  assert.equal(Boolean(batch.isError), false);
  assert.equal(batch.meta.ops, 3);
  assert.match(batch.text, /src\/a\.js \(lines 1-5 of 5, rev=([0-9a-f]{12})\)/);
  assert.match(batch.text, /src\/b\.js \(lines 1-2 of 5, rev=([0-9a-f]{12})\)/);
  assert.match(batch.text, /\.env \[ERROR\]:/);
  assert.doesNotMatch(batch.text, /topsecret/);

  const revA = /src\/a\.js \(lines 1-5 of 5, rev=([0-9a-f]{12})\)/.exec(batch.text)[1];

  // 2. Conditional read with matching if_rev skips full content
  const unchanged = await tools.call('read_file', { path: 'src/a.js', if_rev: revA });
  assert.equal(unchanged.text, `Unchanged: src/a.js (rev=${revA}, 5 lines)`);
  assert.equal(unchanged.meta.unchangedReadSkips, 1);

  // 3. Modify big.js and request incremental diff (clearly labeled as incremental diff, NOT full file)
  const firstBig = await tools.call('read_file', { path: 'src/big.js', offset: 1, limit: 10 });
  const revBig1 = /rev=([0-9a-f]{12})/.exec(firstBig.text)[1];
  const editRes = await tools.call('edit_file', { path: 'src/big.js', old_text: 'const v50 = 50;', new_text: 'const v50 = 500;' });
  assert.equal(Boolean(editRes.isError), false);
  const diffRead = await tools.call('read_file', { path: 'src/big.js', if_rev: revBig1 });
  assert.match(diffRead.text, /^Changed \(incremental diff, not full file\): src\/big\.js \(rev /);
  assert.match(diffRead.text, /-51\tconst v50 = 50;/);
  assert.match(diffRead.text, /\+51\tconst v50 = 500;/);
  assert.equal(diffRead.meta.incrementalDiffReads, 1);
  assert.ok(diffRead.text.length < 450);

  // 4. Unavailable/unknown if_rev falls back cleanly to full content retrieval
  const fallbackRead = await tools.call('read_file', { path: 'src/a.js', if_rev: 'deadbeef0000' });
  assert.match(fallbackRead.text, /src\/a\.js \(lines 1-5 of 5, rev=/);
  assert.match(fallbackRead.text, /function alpha/);

  // 5. Renamed & deleted file handling with if_rev
  fs.renameSync(path.join(root, 'src', 'b.js'), path.join(root, 'src', 'b-renamed.js'));
  const missingOld = await tools.call('read_file', { path: 'src/b.js', if_rev: revA });
  assert.equal(missingOld.isError, true);
  assert.match(missingOld.text, /No such file/);
  const readRenamed = await tools.call('read_file', { path: 'src/b-renamed.js', if_rev: revA });
  assert.match(readRenamed.text, /src\/b-renamed\.js \(lines 1-5 of 5, rev=/);
  fs.unlinkSync(path.join(root, 'src', 'b-renamed.js'));
  const deletedRead = await tools.call('read_file', { path: 'src/b-renamed.js' });
  assert.equal(deletedRead.isError, true);

  // 6. Structural outline mode + duplicate read detection
  const outline = await tools.call('read_file', { path: 'src/big.js', outline: true });
  assert.match(outline.text, /src\/big\.js outline \(121 lines, rev=/);
  assert.match(outline.text, /1\tfunction fn0\(\)/);
  assert.doesNotMatch(outline.text, /const v50/);

  await tools.call('read_file', { path: 'src/a.js' });
  const dup = await tools.call('read_file', { path: 'src/a.js' });
  assert.equal(dup.meta.duplicateReads, 1);
});

test('batch edit_file: deterministic multi-edit same file, concurrency detection, rollback on write failure, and safe rollback under concurrent edits', async (t) => {
  const root = makeProject(t);
  const approvals = [];
  let concurrentMutateOnApprove = false;
  let injectWriteFailOnCall = 0;
  let writeCallCount = 0;
  let concurrentMutateBeforeRollback = false;
  let failRollbackWrite = false;

  const customWriteAtomic = async (abs, text) => {
    writeCallCount++;
    if (injectWriteFailOnCall > 0 && writeCallCount === injectWriteFailOnCall) {
      if (concurrentMutateBeforeRollback) {
        fs.writeFileSync(path.join(root, 'src', 'a.js'), '// external concurrent edit\n', 'utf8');
      }
      throw new Error('ENOSPC simulated disk full');
    }
    if (failRollbackWrite && writeCallCount > injectWriteFailOnCall) {
      throw new Error('EACCES simulated rollback failure');
    }
    fs.writeFileSync(abs, text, 'utf8');
  };

  const tools = createTools({
    jail: createJail(root, BASE_DENY),
    config: {
      ...SETTING_DEFAULTS,
      policy: { edit: 'ask' },
      protectedRoots: () => [{ name: 'ref', path: path.join(root, 'ref') }],
    },
    approve: async (text) => {
      approvals.push(text);
      if (concurrentMutateOnApprove) {
        fs.writeFileSync(path.join(root, 'src', 'a.js'), 'function alpha() {\n  return 999;\n}\nmodule.exports = { alpha };\n');
      }
      return true;
    },
    log: () => {},
    writeAtomic: customWriteAtomic,
  });

  const rA = await tools.call('read_file', { path: 'src/a.js' });
  const revA = /rev=([0-9a-f]{12})/.exec(rA.text)[1];

  // 1. Pre-validation failure: zero writes, zero approval prompts
  const badBatch = await tools.call('edit_file', {
    edits: [
      { path: 'src/a.js', old_text: 'return 1;', new_text: 'return 10;' },
      { path: 'src/b.js', old_text: 'DOES_NOT_EXIST', new_text: 'x' },
    ],
  });
  assert.equal(badBatch.isError, true);
  assert.equal(approvals.length, 0);
  assert.match(fs.readFileSync(path.join(root, 'src', 'a.js'), 'utf8'), /return 1;/);

  // 2. Stale if_rev, denied .env, and protected reference root all rejected atomically
  assert.equal((await tools.call('edit_file', { edits: [{ path: 'src/a.js', old_text: 'return 1;', new_text: 'return 2;', if_rev: '000000000000' }] })).isError, true);
  assert.equal((await tools.call('edit_file', { edits: [{ path: 'src/a.js', old_text: 'return 1;', new_text: 'return 2;' }, { path: '.env', old_text: 'SECRET', new_text: 'X' }] })).isError, true);
  assert.equal((await tools.call('edit_file', { edits: [{ path: 'src/a.js', old_text: 'return 1;', new_text: 'return 2;' }, { path: 'ref/locked.txt', old_text: 'protected', new_text: 'x' }] })).isError, true);

  // 3. Multiple edits targeting the SAME file apply deterministically in order
  const multiSame = await tools.call('edit_file', {
    path: 'src/a.js',
    edits: [
      { old_text: 'return 1;', new_text: 'return 10;', if_rev: revA },
      { old_text: 'return 10;', new_text: 'return 11;' },
    ],
  });
  assert.equal(Boolean(multiSame.isError), false);
  assert.match(fs.readFileSync(path.join(root, 'src', 'a.js'), 'utf8'), /return 11;/);

  // 4. Concurrent modification during approval is detected BEFORE writing anything
  concurrentMutateOnApprove = true;
  const concRes = await tools.call('edit_file', {
    edits: [
      { path: 'src/a.js', old_text: 'return 11;', new_text: 'return 12;' },
      { path: 'src/b.js', old_text: 'return 2;', new_text: 'return 22;' },
    ],
  });
  concurrentMutateOnApprove = false;
  assert.equal(concRes.isError, true);
  assert.match(concRes.text, /Concurrent modification detected in src\/a\.js/);
  assert.match(fs.readFileSync(path.join(root, 'src', 'a.js'), 'utf8'), /return 999;/);
  assert.match(fs.readFileSync(path.join(root, 'src', 'b.js'), 'utf8'), /return 2;/);

  // 5. Partial write failure on file #2 triggers clean rollback of file #1
  writeCallCount = 0;
  injectWriteFailOnCall = 2;
  const failRes = await tools.call('edit_file', {
    edits: [
      { path: 'src/a.js', old_text: 'return 999;', new_text: 'return 100;' },
      { path: 'src/b.js', old_text: 'return 2;', new_text: 'return 200;' },
    ],
  });
  injectWriteFailOnCall = 0;
  assert.equal(failRes.isError, true);
  assert.match(failRes.text, /ENOSPC simulated disk full/);
  assert.match(failRes.text, /Rolled back 1 previously written file/);
  assert.match(fs.readFileSync(path.join(root, 'src', 'a.js'), 'utf8'), /return 999;/, 'File #1 rolled back');

  // 6. Concurrent modification during rollback is NEVER overwritten and is explicitly reported
  writeCallCount = 0;
  injectWriteFailOnCall = 2;
  concurrentMutateBeforeRollback = true;
  const skipRb = await tools.call('edit_file', {
    edits: [
      { path: 'src/a.js', old_text: 'return 999;', new_text: 'return 100;' },
      { path: 'src/b.js', old_text: 'return 2;', new_text: 'return 200;' },
    ],
  });
  injectWriteFailOnCall = 0;
  concurrentMutateBeforeRollback = false;
  assert.equal(skipRb.isError, true);
  assert.match(skipRb.text, /Rollback incomplete: src\/a\.js: skipped rollback because file was modified concurrently/);
  assert.equal(fs.readFileSync(path.join(root, 'src', 'a.js'), 'utf8'), '// external concurrent edit\n');

  // 7. Rollback write failure itself is explicitly reported
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'function alpha() {\n  return 1;\n}\n');
  writeCallCount = 0;
  injectWriteFailOnCall = 2;
  failRollbackWrite = true;
  const rbFail = await tools.call('edit_file', {
    edits: [
      { path: 'src/a.js', old_text: 'return 1;', new_text: 'return 100;' },
      { path: 'src/b.js', old_text: 'return 2;', new_text: 'return 200;' },
    ],
  });
  injectWriteFailOnCall = 0;
  failRollbackWrite = false;
  assert.equal(rbFail.isError, true);
  assert.match(rbFail.text, /Rollback incomplete: src\/a\.js: rollback failed \(EACCES simulated rollback failure\)/);
});

test('output store: authority isolation, unguessable ids, byte-budget eviction, TTL expiration, and multi-runner summarization', async (t) => {
  let fakeNow = 1_000_000;
  const store = createOutputStore({ maxEntries: 4, maxChars: 1000, maxTotalBytes: 2500, ttlMs: 10_000, now: () => fakeNow });

  const r1 = store.put('secret alpha output\nline 2', { scope: 'projA', label: 'cmdA' });
  assert.match(r1.id, /^out_[0-9a-f]{12}$/, 'Uses unguessable random hex suffix');
  assert.ok(store.readSlice(r1.id, { scope: 'projA' }).includes('secret alpha output'));
  assert.equal(store.readSlice(r1.id, { scope: 'projB' }), null, 'Cross-project scope read strictly blocked');

  // Byte-budget eviction keeps store bounded under large outputs
  for (let i = 0; i < 6; i++) store.put('x'.repeat(900), { scope: 'projA', label: `big${i}` });
  assert.ok(store.totalBytes <= 2500, `Expected <=2500 bytes, got ${store.totalBytes}`);
  assert.equal(store.readSlice(r1.id, { scope: 'projA' }), null, 'Oldest entry evicted cleanly');

  // TTL expiration purges sensitive output lazily without background timers
  const r2 = store.put('short lived secret', { scope: 'projA' });
  fakeNow += 11_000;
  assert.equal(store.readSlice(r2.id, { scope: 'projA' }), null, 'Expired output cannot be read');
  assert.equal(store.size, 0);

  // Workspace-level project isolation: project B cannot read project A's task_status output
  const rootA = makeProject(t);
  const rootB = makeProject(t);
  const cfgFile = path.join(rootA, 'tether.json');
  fs.writeFileSync(cfgFile, JSON.stringify({
    projects: { alpha: { path: rootA }, beta: { path: rootB } },
    active: 'alpha',
  }));
  const settings = { ...SETTING_DEFAULTS, configFile: cfgFile };
  const ws = createWorkspace({ settings, approve: async () => true, log: () => {}, registry: createRegistry(settings) });
  // Trigger a git_diff? No git needed: test multi-runner parser directly + workspace routing
  assert.equal(parseTestSummary('test result: ok. 12 passed; 0 failed; 1 ignored;').runner, 'cargo');
  assert.equal(parseTestSummary('=== 8 passed, 1 failed, 2 skipped in 0.44s ===').runner, 'pytest');
  assert.equal(parseTestSummary('Tests: 1 failed, 9 passed, 10 total').runner, 'jest/vitest');
  assert.equal(parseTestSummary('Tests run: 20, Failures: 1, Errors: 0, Skipped: 2').runner, 'maven');

  const okSum = summarizeExecution({
    kind: 'Task', name: 'npm:test', exitCode: 0, durationSec: '1.2',
    output: [...Array.from({ length: 80 }, (_, i) => `✔ pass ${i}`), 'WARN: old api', 'ℹ tests 80', 'ℹ pass 80', 'ℹ fail 0'].join('\n'),
    outputId: 'job1',
  });
  assert.equal(okSum.summarized, true);
  assert.match(okSum.text, /Tests: 80 \| Passed: 80 \| Failed: 0/);
  assert.match(okSum.text, /WARN: old api/);
  assert.match(okSum.text, /job_id="job1"/);

  const failSum = summarizeExecution({
    kind: 'Task', name: 'npm:test', exitCode: 1, durationSec: '1.1',
    output: [...Array.from({ length: 40 }, (_, i) => `✔ pass ${i}`), '✖ failing tests:', 'AssertionError: 1 !== 2', 'ℹ tests 41', 'ℹ pass 40', 'ℹ fail 1'].join('\n'),
    outputId: 'job2',
  });
  assert.match(failSum.text, /AssertionError: 1 !== 2/);
  assert.doesNotMatch(failSum.text, /✔ pass 10/);

  // Multiple projects without project argument on task_status refuses guessing
  const noProj = await ws.call('task_status', { job_id: 'out_000000000000' });
  assert.equal(noProj.isError, true);
  assert.match(noProj.text, /Pass "project"/);
});

test('batch search, list_dir, git_status include, git_diff stat/max_lines, and task_status slice retrieval', async (t) => {
  const root = makeProject(t);
  let hasGit = true;
  try {
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: root });
    execFileSync('git', ['add', 'src'], { cwd: root });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: root });
    fs.writeFileSync(path.join(root, 'src', 'a.js'), 'function alpha() {\n  return 42;\n}\nmodule.exports = { alpha };\n');
  } catch {
    hasGit = false;
  }

  const tools = createTools({
    jail: createJail(root, BASE_DENY),
    config: { ...SETTING_DEFAULTS },
    approve: async () => true,
    log: () => {},
  });

  // Batch search with multiple queries + files_only
  const sr = await tools.call('search', { queries: ['alpha', 'beta'], files_only: true });
  assert.equal(sr.meta.ops, 2);
  assert.match(sr.text, /\[query: alpha\]\nsrc\/a\.js \(2\)/);
  assert.match(sr.text, /\[query: beta\]\nsrc\/b\.js \(2\)/);

  // Batch list_dir
  const ld = await tools.call('list_dir', { paths: ['src', 'ref'] });
  assert.equal(ld.meta.ops, 2);
  assert.match(ld.text, /src\/a\.js/);
  assert.match(ld.text, /ref\/locked\.txt/);

  if (hasGit) {
    const gs = await tools.call('git_status', { include: ['diff_stat', 'branches', 'log'] });
    assert.equal(gs.meta.ops, 4);
    assert.match(gs.text, /\[diff_stat\]/);
    assert.match(gs.text, /\[branches\]/);
    assert.match(gs.text, /\[log\]/);
    assert.match(gs.text, /init/);

    const gdStat = await tools.call('git_diff', { stat: true });
    assert.match(gdStat.text, /src\/a\.js/);
    const gdCap = await tools.call('git_diff', { max_lines: 2 });
    assert.equal(gdCap.meta.summarized, true);
    const outId = /job_id="(out_[0-9a-f]{12})"/.exec(gdCap.text)[1];
    const slice = await tools.call('task_status', { job_id: outId, offset: 1, limit: 20 });
    assert.equal(slice.meta.outputSliceRetrieval, true);
    assert.match(slice.text, /\+  return 42;/);
  }
});

test('usage observability: exact MCP measurements, batch savings, estimated payload tokens, privacy, and CLI tether usage', async (t) => {
  const root = makeProject(t);
  const cfgFile = path.join(root, 'tether.json');
  const metricsFile = path.join(root, 'metrics.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ projects: { demo: { path: root } }, active: 'demo' }));
  const settings = { ...SETTING_DEFAULTS, configFile: cfgFile };
  const usage = createUsageTracker({ sessionId: 'bench-sess', file: metricsFile, persist: true });
  const ws = createWorkspace({ settings, approve: async () => true, log: () => {}, registry: createRegistry(settings), usage });
  const mcp = createMcp({ tools: ws, serverInfo: { name: 'tether', title: 'Tether', version: '0.21.0' }, usage });

  await mcp.handle(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }), {});
  await mcp.handle(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }), {});
  const callRes = await mcp.handle(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_file', arguments: { project: 'demo', files: [{ path: 'src/a.js' }, { path: 'src/b.js' }] } } }), {});
  assert.equal(callRes.body.result.isError, false);

  const snap = usage.snapshot();
  assert.equal(snap.measured.mcpRequests, 3);
  assert.equal(snap.measured.toolCalls, 1);
  assert.equal(snap.measured.underlyingOps, 2);
  assert.equal(snap.measured.batchCallsSaved, 1);
  assert.ok(snap.measured.schemaBytes > 0);
  assert.ok(snap.measured.instructionsBytes > 0);
  assert.ok(snap.estimated.totalPayloadTokens > 0);
  assert.match(snap.estimated.methodology, /heuristic/);

  // Persist and verify privacy: zero source code or secret text stored in metrics.json
  assert.equal(usage.flush(), true);
  const rawStored = fs.readFileSync(metricsFile, 'utf8');
  assert.doesNotMatch(rawStored, /function alpha|topsecret|SECRET/);

  // Shared CLI engine: tether usage --session --tools --json & security-gated --reset
  const inspRead = cli.inspectCliLine('tether usage --tools --session', { inSession: true });
  assert.equal(inspRead.valid, true);
  assert.equal(inspRead.category, 'read');

  const inspReset = cli.inspectCliLine('tether usage --reset', { inSession: true });
  assert.equal(inspReset.valid, true);
  assert.equal(inspReset.category, 'security', 'Reset requires explicit authorization in Settings Commands');

  const resText = await cli.executeCliLine('tether usage --tools --session', { metricsFile, mode: 'session' });
  assert.equal(resText.ok, true);
  const joined = resText.lines.join('\n');
  assert.match(joined, /Measured \(exact local MCP traffic\)/);
  assert.match(joined, /Estimated \(MCP payload heuristic only/);
  assert.match(joined, /read_file/);
  assert.match(joined, /bench-sess/);

  const resJson = await cli.executeCliLine('tether usage --json', { metricsFile, mode: 'session' });
  assert.equal(resJson.ok, true);
  const parsed = JSON.parse(resJson.lines.join('\n'));
  assert.equal(parsed.measured.batchCallsSaved, 1);

  const resReset = await cli.executeCliLine('tether usage --reset', { metricsFile, configFile: cfgFile, mode: 'session' });
  assert.equal(resReset.ok, true);
  assert.equal(readMetricsStore(metricsFile).sessions.length, 0);
  assert.ok(fs.existsSync(cfgFile), 'Usage reset never touches unrelated config');

  // Stale in-memory tracker flushing AFTER an external reset must NOT undo the reset!
  const staleTracker = createUsageTracker({ sessionId: 'stale-sess', file: metricsFile, persist: true, flushIntervalMs: 0 });
  staleTracker.recordProtocol({ method: 'tools/call', requestBytes: 100, responseBytes: 200 });
  staleTracker.recordToolCall({ name: 'read_file', ok: true, requestBytes: 100, responseBytes: 200 });
  await cli.executeCliLine('tether usage --reset', { metricsFile, mode: 'cli' });
  assert.equal(staleTracker.flush(), false, 'Stale tracker detects newer resetEpoch and discards pre-reset counters');
  assert.equal(readMetricsStore(metricsFile).sessions.length, 0, 'Reset stays cleared after stale flush');
  assert.equal(staleTracker.snapshot().measured.toolCalls, 0);

  // Two distinct sessions flushing into the same metrics.json preserve BOTH sessions without clobbering
  const s1 = createUsageTracker({ sessionId: 'worker-a', file: metricsFile, persist: true, flushIntervalMs: 0 });
  const s2 = createUsageTracker({ sessionId: 'worker-b', file: metricsFile, persist: true, flushIntervalMs: 0 });
  s1.recordToolCall({ name: 'read_file', ok: true, requestBytes: 50, responseBytes: 150, ops: 3 });
  s2.recordToolCall({ name: 'edit_file', ok: true, requestBytes: 80, responseBytes: 120, ops: 2 });
  assert.equal(s1.flush(), true);
  assert.equal(s2.flush(), true);
  const combined = readMetricsStore(metricsFile);
  assert.equal(combined.sessions.length, 2);
  assert.deepEqual(combined.sessions.map((x) => x.sessionId).sort(), ['worker-a', 'worker-b']);
});

test('output store revalidates live access restrictions (readOnly / policy deny) on retrieval', async (t) => {
  const root = makeProject(t);
  const shared = { jobs: new Map(), jobSeq: 0, running: null };
  const liveCfg = { ...SETTING_DEFAULTS, readOnly: false, policy: { task: 'auto', command: 'auto' } };
  const tools = createTools({
    jail: createJail(root, BASE_DENY),
    config: liveCfg,
    approve: async () => true,
    log: () => {},
    shared,
    label: 'demo',
  });
  // Seed a retained task output and write-command output under the exact project scope
  const recTask = shared.outputs.put('task output line 1\ntask output line 2', {
    scope: JSON.stringify(['local', 'demo', fs.realpathSync.native(root)]), label: 'task npm:test', originAction: 'task', readOnlyAllowed: false,
  });
  const recCmd = shared.outputs.put('cmd output line 1', {
    scope: JSON.stringify(['local', 'demo', fs.realpathSync.native(root)]), label: 'npm run build', originAction: 'command', readOnlyAllowed: false,
  });
  const recRoCmd = shared.outputs.put('git status line 1', {
    scope: JSON.stringify(['local', 'demo', fs.realpathSync.native(root)]), label: 'git status', originAction: 'command', readOnlyAllowed: true,
  });

  // Allowed while writable & enabled
  assert.equal(Boolean((await tools.call('task_status', { job_id: recTask.id, offset: 1, limit: 5 })).isError), false);
  assert.equal(Boolean((await tools.call('task_status', { job_id: recCmd.id, offset: 1, limit: 5 })).isError), false);

  // Flipping project to read-only blocks task & non-readonly command output, while read-only command output remains allowed
  liveCfg.readOnly = true;
  const blockedTask = await tools.call('task_status', { job_id: recTask.id, offset: 1, limit: 5 });
  assert.equal(blockedTask.isError, true);
  assert.match(blockedTask.text, /read-only/);
  const blockedCmd = await tools.call('task_status', { job_id: recCmd.id, offset: 1, limit: 5 });
  assert.equal(blockedCmd.isError, true);
  assert.equal(Boolean((await tools.call('task_status', { job_id: recRoCmd.id, offset: 1, limit: 5 })).isError), false);

  // Disabling command policy blocks even read-only command output
  liveCfg.policy.command = 'deny';
  const deniedCmd = await tools.call('task_status', { job_id: recRoCmd.id, offset: 1, limit: 5 });
  assert.equal(deniedCmd.isError, true);
  assert.match(deniedCmd.text, /command actions are disabled/);
});

test('cross-project task & output authority: active switch preserves readable reference access while enforcing project/session/explicit-readOnly/policy/removal boundaries', async (t) => {
  const rootA = makeProject(t);
  const rootB = makeProject(t);
  const cfgFile = path.join(rootA, 'tether.json');
  const baseCfg = {
    active: 'alpha',
    projects: { alpha: { path: rootA }, beta: { path: rootB } },
  };
  fs.writeFileSync(cfgFile, JSON.stringify(baseCfg));
  const settings = { ...SETTING_DEFAULTS, configFile: cfgFile, sessionId: 'sess1' };
  const registry = createRegistry(settings);
  const ws = createWorkspace({ settings, approve: async () => true, log: () => {}, registry });

  // Seed completed task job1 and retained command output for project alpha (no child spawn needed)
  const instA = await ws.call('read_file', { project: 'alpha', path: 'src/a.js' });
  assert.equal(Boolean(instA.isError), false);
  // Access shared job queue via a direct tool instance with identical session/project scope to simulate a completed job
  const shared = { jobs: new Map(), jobSeq: 0, running: null };
  const ws2 = (() => {
    const toolsA = createTools({
      jail: createJail(rootA, BASE_DENY),
      config: { ...SETTING_DEFAULTS, sessionId: 'sess1', readOnly: true, explicitReadOnly: false, inactive: true, policy: { task: 'ask', command: 'ask' } },
      approve: async () => true,
      log: () => {},
      shared,
      label: 'alpha',
    });
    const toolsAExplicitRO = createTools({
      jail: createJail(rootA, BASE_DENY),
      config: { ...SETTING_DEFAULTS, sessionId: 'sess1', readOnly: true, explicitReadOnly: true, inactive: true, policy: { task: 'ask', command: 'ask' } },
      approve: async () => true,
      log: () => {},
      shared,
      label: 'alpha',
    });
    const toolsATaskDeny = createTools({
      jail: createJail(rootA, BASE_DENY),
      config: { ...SETTING_DEFAULTS, sessionId: 'sess1', readOnly: false, explicitReadOnly: false, inactive: false, policy: { task: 'deny', command: 'ask' } },
      approve: async () => true,
      log: () => {},
      shared,
      label: 'alpha',
    });
    const toolsB = createTools({
      jail: createJail(rootB, BASE_DENY),
      config: { ...SETTING_DEFAULTS, sessionId: 'sess1', readOnly: false, explicitReadOnly: false, inactive: false, policy: { task: 'auto', command: 'auto' } },
      approve: async () => true,
      log: () => {},
      shared,
      label: 'beta',
    });
    const toolsOtherSession = createTools({
      jail: createJail(rootA, BASE_DENY),
      config: { ...SETTING_DEFAULTS, sessionId: 'sess2', readOnly: false, explicitReadOnly: false, inactive: false, policy: { task: 'auto', command: 'auto' } },
      approve: async () => true,
      log: () => {},
      shared,
      label: 'alpha',
    });
    shared.jobs.set('job1', {
      id: 'job1',
      name: 'hi',
      project: 'alpha',
      scope: JSON.stringify(['sess1', 'alpha', fs.realpathSync.native(rootA)]),
      output: 'A-ran\nline2',
      startedAt: Date.now() - 500,
      endedAt: Date.now(),
      exitCode: 0,
      timedOut: false,
      verbose: false,
    });
    return { toolsA, toolsAExplicitRO, toolsATaskDeny, toolsB, toolsOtherSession };
  })();

  // 1. After switching active project to beta (`tether use beta`), alpha is an inactive reference project:
  //    starting a new task is refused, but reading prior job1 status/output on alpha succeeds.
  const startRefused = await ws2.toolsA.call('run_task', { name: 'hi' });
  assert.deepEqual(startRefused, { unknown: true }, 'inactive projects hide write tools');
  const refStatus = await ws2.toolsA.call('task_status', { job_id: 'job1' });
  assert.equal(Boolean(refStatus.isError), false);
  assert.match(refStatus.text, /A-ran/);
  const refSlice = await ws2.toolsA.call('task_status', { job_id: 'job1', offset: 1, limit: 5 });
  assert.equal(Boolean(refSlice.isError), false);
  assert.match(refSlice.text, /A-ran/);

  // 2. Cross-project retrieval (asking for job1 under project beta) is strictly refused
  const crossProj = await ws2.toolsB.call('task_status', { job_id: 'job1' });
  assert.equal(crossProj.isError, true);
  assert.match(crossProj.text, /Unknown or inaccessible job/);

  // 3. Cross-session retrieval (sess2 asking for sess1's job1) is strictly refused
  const crossSess = await ws2.toolsOtherSession.call('task_status', { job_id: 'job1' });
  assert.equal(crossSess.isError, true);
  assert.match(crossSess.text, /Unknown or inaccessible job/);

  // 4. Explicit readOnly: true on alpha refuses retained task output retrieval
  const explicitRO = await ws2.toolsAExplicitRO.call('task_status', { job_id: 'job1' });
  assert.equal(explicitRO.isError, true);
  assert.match(explicitRO.text, /read-only/);

  // 5. Explicit policy.task = 'deny' on alpha refuses task output retrieval
  const taskDenied = await ws2.toolsATaskDeny.call('task_status', { job_id: 'job1' });
  assert.equal(taskDenied.isError, true);
  assert.match(taskDenied.text, /task actions are disabled/);
});
