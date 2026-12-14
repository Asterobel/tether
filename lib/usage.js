'use strict';
// Lightweight, privacy-preserving local usage observability for Tether.
// - Measures exact MCP requests, tool invocations, underlying batched operations, exact UTF-8 payload bytes,
//   execution latency, duplicate reads, unchanged skips, incremental diffs, output summarization savings, and approvals.
// - Clearly separates exact Tether MCP measurements from heuristic MCP payload token estimates and optional
//   externally recorded local provider telemetry (e.g. ~/.codex/sessions).
// - Safe concurrent persistence via exclusive lockfile + atomic temp-rename + monotonic resetEpoch so resets
//   can never be undone by a stale in-memory snapshot flush.
// - Zero runtime dependencies; zero per-request disk writes; zero background timers; zero source/prompt/token retention.
const fs = require('node:fs');
const { rmSync } = require('./winfs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { STATE_DIR } = require('./config');

const DEFAULT_METRICS_FILE = path.join(STATE_DIR, 'metrics.json');
const MAX_SESSIONS = 12;
const MAX_TOOLS = 64;
const BYTES_PER_TOKEN_ESTIMATE = 3.8; // calibrated heuristic for JSON + source code MCP payloads (explicitly labeled as estimate)
const LAZY_FLUSH_INTERVAL_MS = 30_000; // throttled persistence only on activity (zero timers, zero per-request writes)
const LOCK_STALE_MS = 10_000;

/** Fast, zero-dependency heuristic token estimate for MCP payloads (NOT exact provider billing/reasoning tokens). */
function estimateTokensFromBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return 0;
  return Math.ceil(n / BYTES_PER_TOKEN_ESTIMATE);
}

function emptyCounters() {
  return {
    mcpRequests: 0,
    byMethod: {},
    toolCalls: 0,
    underlyingOps: 0,
    batchCallsSaved: 0,
    succeeded: 0,
    failed: 0,
    denied: 0,
    pausedRefused: 0,
    requestBytes: 0,
    responseBytes: 0,
    schemaBytes: 0,
    instructionsBytes: 0,
    totalLatencyMs: 0,
    maxLatencyMs: 0,
    duplicateReads: 0,
    unchangedReadSkips: 0,
    incrementalDiffReads: 0,
    summarizedResponses: 0,
    rawOutputBytesSaved: 0,
    outputSliceRetrievals: 0,
    approvalsRequested: 0,
    approvalsGranted: 0,
    approvalsDenied: 0,
  };
}

function emptyToolStat() {
  return {
    calls: 0,
    ops: 0,
    batchCallsSaved: 0,
    succeeded: 0,
    failed: 0,
    denied: 0,
    requestBytes: 0,
    responseBytes: 0,
    totalLatencyMs: 0,
    maxLatencyMs: 0,
    duplicateReads: 0,
    unchangedReadSkips: 0,
    incrementalDiffReads: 0,
    summarizedResponses: 0,
    rawOutputBytesSaved: 0,
  };
}

/** Acquires a short-lived exclusive lockfile around read-modify-write persistence to prevent cross-process clobbering. */
function withMetricsLock(file, fn) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lockFile = `${file}.lock`;
  const deadline = Date.now() + 1500;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockFile, 'wx', 0o600);
      fs.writeFileSync(fd, `${process.pid}\n${Date.now()}\n`);
      break;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(lockFile);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          rmSync(lockFile, { force: true });
          continue;
        }
      } catch {}
      if (Date.now() >= deadline) throw new Error('Timed out waiting for local usage metrics lock');
      // Short synchronous backoff using Atomics.wait (zero CPU spin)
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15); } catch {}
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { rmSync(lockFile, { force: true }); } catch {}
  }
}

function readMetricsStore(file = DEFAULT_METRICS_FILE) {
  try {
    if (!fs.existsSync(file)) return { version: 1, resetEpoch: 0, updatedAt: 0, sessions: [] };
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && Array.isArray(parsed.sessions)) {
      return {
        version: 1,
        resetEpoch: Number(parsed.resetEpoch) || 0,
        updatedAt: Number(parsed.updatedAt) || 0,
        sessions: parsed.sessions,
      };
    }
  } catch {}
  return { version: 1, resetEpoch: 0, updatedAt: 0, sessions: [] };
}

function writeMetricsStore(file = DEFAULT_METRICS_FILE, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Resets persisted local usage metrics atomically under lock and increments `resetEpoch`.
 * Running sessions see the higher `resetEpoch` on their next flush and discard stale pre-reset counters
 * instead of resurrecting cleared metrics. Never touches config or unrelated files.
 */
function resetMetricsStore(file = DEFAULT_METRICS_FILE) {
  return withMetricsLock(file, () => {
    const prev = readMetricsStore(file);
    const nextEpoch = Math.max((prev.resetEpoch || 0) + 1, Date.now());
    const cleared = { version: 1, resetEpoch: nextEpoch, updatedAt: Date.now(), sessions: [] };
    writeMetricsStore(file, cleared);
    return cleared;
  });
}

function createUsageTracker({ sessionId = 'default', file = DEFAULT_METRICS_FILE, persist = false, flushIntervalMs = LAZY_FLUSH_INTERVAL_MS } = {}) {
  const instanceId = crypto.randomBytes(4).toString('hex');
  let startedAt = Date.now();
  let totals = emptyCounters();
  let tools = Object.create(null);
  let dirty = false;
  let lastFlushAt = startedAt;
  let knownResetEpoch = persist && file ? (readMetricsStore(file).resetEpoch || 0) : 0;

  function reset(newEpoch = null) {
    startedAt = Date.now();
    totals = emptyCounters();
    tools = Object.create(null);
    dirty = false;
    if (newEpoch !== null && Number.isFinite(Number(newEpoch))) {
      knownResetEpoch = Math.max(knownResetEpoch, Number(newEpoch));
    } else if (persist && file) {
      knownResetEpoch = Math.max(knownResetEpoch, readMetricsStore(file).resetEpoch || 0);
    }
  }

  const ensureTool = (name) => {
    const key = String(name || 'unknown').slice(0, 60);
    if (!tools[key]) {
      const keys = Object.keys(tools);
      if (keys.length >= MAX_TOOLS) delete tools[keys[0]];
      tools[key] = emptyToolStat();
    }
    return tools[key];
  };

  function maybeLazyFlush() {
    if (!persist || !dirty || !file || flushIntervalMs <= 0) return;
    const now = Date.now();
    if (now - lastFlushAt >= flushIntervalMs) flush();
  }

  function recordProtocol({ method = 'unknown', requestBytes = 0, responseBytes = 0, instructionsBytes = 0, schemaBytes = 0 } = {}) {
    const m = String(method || 'unknown').slice(0, 48);
    totals.mcpRequests++;
    totals.byMethod[m] = (totals.byMethod[m] || 0) + 1;
    totals.requestBytes += Math.max(0, Number(requestBytes) || 0);
    totals.responseBytes += Math.max(0, Number(responseBytes) || 0);
    if (instructionsBytes > 0) totals.instructionsBytes = Math.max(totals.instructionsBytes, instructionsBytes);
    if (schemaBytes > 0) totals.schemaBytes = Math.max(totals.schemaBytes, schemaBytes);
    dirty = true;
    maybeLazyFlush();
  }

  function recordToolCall({
    name = 'unknown',
    ok = true,
    denied = false,
    pausedRefused = false,
    requestBytes = 0,
    responseBytes = 0,
    latencyMs = 0,
    ops = 1,
    duplicateReads = 0,
    unchangedReadSkips = 0,
    incrementalDiffReads = 0,
    summarized = false,
    rawOutputBytesSaved = 0,
    outputSliceRetrieval = false,
  } = {}) {
    const t = ensureTool(name);
    const opCount = Math.max(1, Number(ops) || 1);
    const savedCalls = Math.max(0, opCount - 1);
    const reqB = Math.max(0, Number(requestBytes) || 0);
    const resB = Math.max(0, Number(responseBytes) || 0);
    const ms = Math.max(0, Number(latencyMs) || 0);

    totals.toolCalls++;
    totals.underlyingOps += opCount;
    totals.batchCallsSaved += savedCalls;
    if (ok) totals.succeeded++;
    else totals.failed++;
    if (denied) totals.denied++;
    if (pausedRefused) totals.pausedRefused++;
    totals.totalLatencyMs += ms;
    if (ms > totals.maxLatencyMs) totals.maxLatencyMs = ms;
    totals.duplicateReads += Math.max(0, Number(duplicateReads) || 0);
    totals.unchangedReadSkips += Math.max(0, Number(unchangedReadSkips) || 0);
    totals.incrementalDiffReads += Math.max(0, Number(incrementalDiffReads) || 0);
    if (summarized) totals.summarizedResponses++;
    totals.rawOutputBytesSaved += Math.max(0, Number(rawOutputBytesSaved) || 0);
    if (outputSliceRetrieval) totals.outputSliceRetrievals++;

    t.calls++;
    t.ops += opCount;
    t.batchCallsSaved += savedCalls;
    if (ok) t.succeeded++;
    else t.failed++;
    if (denied) t.denied++;
    t.requestBytes += reqB;
    t.responseBytes += resB;
    t.totalLatencyMs += ms;
    if (ms > t.maxLatencyMs) t.maxLatencyMs = ms;
    t.duplicateReads += Math.max(0, Number(duplicateReads) || 0);
    t.unchangedReadSkips += Math.max(0, Number(unchangedReadSkips) || 0);
    t.incrementalDiffReads += Math.max(0, Number(incrementalDiffReads) || 0);
    if (summarized) t.summarizedResponses++;
    t.rawOutputBytesSaved += Math.max(0, Number(rawOutputBytesSaved) || 0);
    dirty = true;
    maybeLazyFlush();
  }

  function recordApproval({ granted = false } = {}) {
    totals.approvalsRequested++;
    if (granted) totals.approvalsGranted++;
    else totals.approvalsDenied++;
    dirty = true;
  }

  function snapshot() {
    const toolEntries = {};
    for (const [k, v] of Object.entries(tools)) {
      toolEntries[k] = {
        ...v,
        avgLatencyMs: v.calls ? Number((v.totalLatencyMs / v.calls).toFixed(2)) : 0,
        estRequestTokens: estimateTokensFromBytes(v.requestBytes),
        estResponseTokens: estimateTokensFromBytes(v.responseBytes),
      };
    }
    return {
      instanceId,
      sessionId,
      startedAt,
      updatedAt: Date.now(),
      measured: {
        ...totals,
        byMethod: { ...totals.byMethod },
        avgLatencyMs: totals.toolCalls ? Number((totals.totalLatencyMs / totals.toolCalls).toFixed(2)) : 0,
      },
      estimated: {
        methodology: `heuristic UTF-8 bytes / ${BYTES_PER_TOKEN_ESTIMATE} (MCP payloads only; excludes hidden provider reasoning/context tokens)`,
        requestTokens: estimateTokensFromBytes(totals.requestBytes),
        responseTokens: estimateTokensFromBytes(totals.responseBytes),
        totalPayloadTokens: estimateTokensFromBytes(totals.requestBytes + totals.responseBytes),
        schemaTokens: estimateTokensFromBytes(totals.schemaBytes),
        instructionsTokens: estimateTokensFromBytes(totals.instructionsBytes),
        outputTokensSaved: estimateTokensFromBytes(totals.rawOutputBytesSaved),
      },
      tools: toolEntries,
    };
  }

  function flush() {
    if (!persist || !dirty || !file) return false;
    try {
      return withMetricsLock(file, () => {
        const store = readMetricsStore(file);
        // If an external reset occurred after our epoch, discard stale pre-reset counters instead of undoing the reset!
        if ((store.resetEpoch || 0) > knownResetEpoch) {
          reset(store.resetEpoch);
          lastFlushAt = Date.now();
          return false;
        }
        const snap = snapshot();
        const idx = store.sessions.findIndex((s) => (s.instanceId && s.instanceId === instanceId) || (s.sessionId === sessionId && s.startedAt === startedAt));
        if (idx >= 0) store.sessions[idx] = snap;
        else store.sessions.push(snap);
        if (store.sessions.length > MAX_SESSIONS) store.sessions = store.sessions.slice(-MAX_SESSIONS);
        store.updatedAt = Date.now();
        writeMetricsStore(file, store);
        dirty = false;
        lastFlushAt = Date.now();
        return true;
      });
    } catch {
      return false;
    }
  }

  return {
    recordProtocol,
    recordToolCall,
    recordApproval,
    snapshot,
    flush,
    reset,
    get instanceId() { return instanceId; },
    get dirty() { return dirty; },
  };
}

/** Aggregates all persisted sessions into one combined usage summary. */
function aggregateMetrics(store) {
  const sessions = Array.isArray(store?.sessions) ? store.sessions : [];
  const totals = emptyCounters();
  const tools = Object.create(null);

  for (const s of sessions) {
    const m = s.measured || {};
    totals.mcpRequests += m.mcpRequests || 0;
    for (const [k, v] of Object.entries(m.byMethod || {})) totals.byMethod[k] = (totals.byMethod[k] || 0) + (v || 0);
    for (const f of [
      'toolCalls', 'underlyingOps', 'batchCallsSaved', 'succeeded', 'failed', 'denied', 'pausedRefused',
      'requestBytes', 'responseBytes', 'totalLatencyMs', 'duplicateReads', 'unchangedReadSkips',
      'incrementalDiffReads', 'summarizedResponses', 'rawOutputBytesSaved', 'outputSliceRetrievals',
      'approvalsRequested', 'approvalsGranted', 'approvalsDenied',
    ]) {
      totals[f] += m[f] || 0;
    }
    totals.schemaBytes = Math.max(totals.schemaBytes, m.schemaBytes || 0);
    totals.instructionsBytes = Math.max(totals.instructionsBytes, m.instructionsBytes || 0);
    totals.maxLatencyMs = Math.max(totals.maxLatencyMs, m.maxLatencyMs || 0);

    for (const [name, ts] of Object.entries(s.tools || {})) {
      const cur = tools[name] || (tools[name] = emptyToolStat());
      for (const f of [
        'calls', 'ops', 'batchCallsSaved', 'succeeded', 'failed', 'denied',
        'requestBytes', 'responseBytes', 'totalLatencyMs', 'duplicateReads',
        'unchangedReadSkips', 'incrementalDiffReads', 'summarizedResponses', 'rawOutputBytesSaved',
      ]) {
        cur[f] += ts[f] || 0;
      }
      cur.maxLatencyMs = Math.max(cur.maxLatencyMs, ts.maxLatencyMs || 0);
    }
  }

  for (const ts of Object.values(tools)) {
    ts.avgLatencyMs = ts.calls ? Number((ts.totalLatencyMs / ts.calls).toFixed(2)) : 0;
    ts.estRequestTokens = estimateTokensFromBytes(ts.requestBytes);
    ts.estResponseTokens = estimateTokensFromBytes(ts.responseBytes);
  }

  return {
    sessionCount: sessions.length,
    sessions,
    measured: {
      ...totals,
      avgLatencyMs: totals.toolCalls ? Number((totals.totalLatencyMs / totals.toolCalls).toFixed(2)) : 0,
    },
    estimated: {
      methodology: `heuristic UTF-8 bytes / ${BYTES_PER_TOKEN_ESTIMATE} (MCP payloads only; NOT provider billing or hidden reasoning tokens)`,
      requestTokens: estimateTokensFromBytes(totals.requestBytes),
      responseTokens: estimateTokensFromBytes(totals.responseBytes),
      totalPayloadTokens: estimateTokensFromBytes(totals.requestBytes + totals.responseBytes),
      schemaTokens: estimateTokensFromBytes(totals.schemaBytes),
      instructionsTokens: estimateTokensFromBytes(totals.instructionsBytes),
      outputTokensSaved: estimateTokensFromBytes(totals.rawOutputBytesSaved),
    },
    tools,
  };
}

/**
 * Optional, strictly read-only inspection of locally stored Codex session token summaries (~/.codex/sessions).
 * Never reads prompts or code; only aggregates numeric `total_token_usage` / `token_count` counters if present.
 */
function readLocalProviderTelemetry({ codexDir = path.join(os.homedir(), '.codex', 'sessions'), maxFiles = 10 } = {}) {
  try {
    if (!fs.existsSync(codexDir)) return null;
    const files = [];
    const walk = (dir, depth = 0) => {
      if (depth > 4 || files.length >= maxFiles * 3) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full, depth + 1);
        else if (e.isFile() && e.name.endsWith('.jsonl')) {
          try { files.push({ full, mtime: fs.statSync(full).mtimeMs }); } catch {}
        }
      }
    };
    walk(codexDir);
    if (!files.length) return null;
    files.sort((a, b) => b.mtime - a.mtime);
    let inputTokens = 0, outputTokens = 0, cachedTokens = 0, sessionsRead = 0;
    for (const f of files.slice(0, maxFiles)) {
      let text;
      try { text = fs.readFileSync(f.full, 'utf8'); } catch { continue; }
      let lastUsage = null;
      for (const line of text.split(/\r?\n/)) {
        if (!line || !line.includes('token')) continue;
        try {
          const obj = JSON.parse(line);
          const u = obj?.payload?.info?.total_token_usage || obj?.info?.total_token_usage || obj?.total_token_usage;
          if (u && typeof u.input_tokens === 'number') lastUsage = u;
        } catch {}
      }
      if (lastUsage) {
        sessionsRead++;
        inputTokens += Number(lastUsage.input_tokens) || 0;
        outputTokens += Number(lastUsage.output_tokens) || 0;
        cachedTokens += Number(lastUsage.cached_input_tokens) || 0;
      }
    }
    if (!sessionsRead) return null;
    return {
      source: 'codex-local-sessions',
      sessionsSampled: sessionsRead,
      inputTokens,
      outputTokens,
      cachedInputTokens: cachedTokens,
      note: 'Externally recorded local Codex telemetry (separate from Tether MCP payload estimates).',
    };
  } catch {
    return null;
  }
}

function fmtBytes(b) {
  const n = Number(b) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function formatUsageReport(agg, { showSessions = false, showTools = false, providerTelemetry = null } = {}) {
  const m = agg.measured;
  const e = agg.estimated;
  const lines = [];
  lines.push('Tether Local MCP Usage');
  lines.push('  Measured (exact local MCP traffic):');
  lines.push(`    Sessions recorded:   ${agg.sessionCount}`);
  lines.push(`    MCP requests:        ${m.mcpRequests}`);
  lines.push(`    Tool calls:          ${m.toolCalls} (${m.succeeded} ok, ${m.failed} failed, ${m.denied} denied)`);
  lines.push(`    Underlying ops:      ${m.underlyingOps} (${m.batchCallsSaved} tool calls saved via batching)`);
  lines.push(`    Payload bytes:       ${fmtBytes(m.requestBytes)} in / ${fmtBytes(m.responseBytes)} out`);
  lines.push(`    Latency:             avg ${m.avgLatencyMs} ms, max ${m.maxLatencyMs} ms`);
  if (m.schemaBytes || m.instructionsBytes) {
    lines.push(`    Protocol overhead:   schema ${fmtBytes(m.schemaBytes)}, instructions ${fmtBytes(m.instructionsBytes)}`);
  }
  lines.push(`    Context efficiency:  ${m.unchangedReadSkips} unchanged skips, ${m.incrementalDiffReads} diff reads, ${m.duplicateReads} duplicate reads`);
  lines.push(`    Output compaction:   ${m.summarizedResponses} summarized (${fmtBytes(m.rawOutputBytesSaved)} saved), ${m.outputSliceRetrievals} slice reads`);
  if (m.approvalsRequested) {
    lines.push(`    Server approvals:    ${m.approvalsRequested} requested (${m.approvalsGranted} granted, ${m.approvalsDenied} denied)`);
  }
  lines.push('  Estimated (MCP payload heuristic only; NOT provider billing or hidden reasoning tokens):');
  lines.push(`    Payload tokens est:  ~${e.requestTokens} in / ~${e.responseTokens} out (~${e.totalPayloadTokens} total)`);
  if (e.schemaTokens || e.instructionsTokens) {
    lines.push(`    Overhead tokens est: ~${e.schemaTokens} schema, ~${e.instructionsTokens} instructions`);
  }
  if (e.outputTokensSaved) {
    lines.push(`    Saved tokens est:    ~${e.outputTokensSaved} from output summarization`);
  }

  if (showTools) {
    const entries = Object.entries(agg.tools).sort((a, b) => (b[1].responseBytes + b[1].requestBytes) - (a[1].responseBytes + a[1].requestBytes));
    lines.push('');
    lines.push('  Per-tool breakdown:');
    if (!entries.length) {
      lines.push('    (no tool calls recorded yet)');
    } else {
      for (const [name, st] of entries) {
        const opsTag = st.ops > st.calls ? ` (${st.ops} ops)` : '';
        lines.push(`    ${name.padEnd(20)} calls=${String(st.calls).padEnd(4)}${opsTag.padEnd(10)} err=${String(st.failed).padEnd(3)} avg=${String(st.avgLatencyMs).padEnd(6)}ms  bytes=${fmtBytes(st.requestBytes)}/${fmtBytes(st.responseBytes)}  est=~${st.estRequestTokens}/${st.estResponseTokens} tok`);
      }
    }
  }

  if (showSessions) {
    lines.push('');
    lines.push('  Recorded sessions:');
    if (!agg.sessions.length) {
      lines.push('    (no sessions recorded yet)');
    } else {
      for (const s of agg.sessions) {
        const sm = s.measured || {};
        const se = s.estimated || {};
        lines.push(`    ${String(s.sessionId).padEnd(18)} req=${sm.mcpRequests || 0} calls=${sm.toolCalls || 0} ops=${sm.underlyingOps || 0} saved=${sm.batchCallsSaved || 0} bytes=${fmtBytes((sm.requestBytes || 0) + (sm.responseBytes || 0))} est=~${se.totalPayloadTokens || 0} tok`);
      }
    }
  }

  if (providerTelemetry) {
    lines.push('');
    lines.push('  External Provider Telemetry (optional local records, separate from MCP estimates):');
    lines.push(`    Source:              ${providerTelemetry.source} (${providerTelemetry.sessionsSampled} recent sessions)`);
    lines.push(`    Reported tokens:     ${providerTelemetry.inputTokens} input (${providerTelemetry.cachedInputTokens} cached), ${providerTelemetry.outputTokens} output`);
  }
  return lines;
}

module.exports = {
  DEFAULT_METRICS_FILE,
  BYTES_PER_TOKEN_ESTIMATE,
  LAZY_FLUSH_INTERVAL_MS,
  estimateTokensFromBytes,
  createUsageTracker,
  readMetricsStore,
  writeMetricsStore,
  resetMetricsStore,
  aggregateMetrics,
  readLocalProviderTelemetry,
  formatUsageReport,
};
