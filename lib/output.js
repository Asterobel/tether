'use strict';
// Deterministic local output summarization, bounded & authority-scoped output storage with sliced retrieval,
// lightweight multi-language structural outlines, and bounded line-level diffs for incremental reads.
// Zero runtime dependencies; zero disk writes; zero background timers.
const crypto = require('node:crypto');

const DEFAULT_MAX_OUTPUT_ENTRIES = 24;
const DEFAULT_MAX_ENTRY_CHARS = 1_000_000;
const DEFAULT_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const DEFAULT_TTL_MS = 15 * 60 * 1000; // 15 minutes; lazy expiration with zero timers
const SHORT_OUTPUT_LINES = 16;
const SHORT_OUTPUT_CHARS = 1200;

function formatBytesCompact(n) {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function truncateTailBytes(text, maxBytes) {
  const buf = Buffer.from(String(text == null ? '' : text), 'utf8');
  if (buf.length <= maxBytes) return { text: String(text == null ? '' : text), bytes: buf.length };
  const sliced = buf.subarray(buf.length - maxBytes).toString('utf8');
  return { text: sliced, bytes: Buffer.byteLength(sliced, 'utf8') };
}

/**
 * Bounded, authority-scoped LRU store for full tool outputs.
 * - Uses unguessable 48-bit random output ids (`out_<12-hex>`) by default.
 * - Tags each record with `scope` (session+project authority) and `meta` (originAction, readOnlyAllowed).
 * - Enforces entry count, per-entry char & byte caps, strict aggregate byte budget, and lazy TTL expiration (no timers).
 */
function createOutputStore({
  maxEntries = DEFAULT_MAX_OUTPUT_ENTRIES,
  maxChars = DEFAULT_MAX_ENTRY_CHARS,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  ttlMs = DEFAULT_TTL_MS,
  now = () => Date.now(),
} = {}) {
  const entries = new Map(); // id -> { id, scope, label, originAction, readOnlyAllowed, text, lines, bytes, lineCount, createdAt, expiresAt }
  let totalBytes = 0;

  function removeKey(key) {
    const old = entries.get(key);
    if (!old) return false;
    entries.delete(key);
    totalBytes = Math.max(0, totalBytes - old.bytes);
    return true;
  }

  function pruneExpired() {
    const ts = now();
    for (const [k, rec] of entries) {
      if (rec.expiresAt <= ts) removeKey(k);
    }
  }

  function put(text, { id = null, scope = 'default', label = '', originAction = 'command', readOnlyAllowed = false } = {}) {
    pruneExpired();
    const raw = String(text == null ? '' : text);
    const charBounded = raw.length > maxChars ? raw.slice(-maxChars) : raw;
    const { text: bounded, bytes } = truncateTailBytes(charBounded, maxTotalBytes);
    const key = id || `out_${crypto.randomBytes(6).toString('hex')}`;
    const lines = bounded ? bounded.split(/\r?\n/) : [];
    const ts = now();
    const rec = {
      id: key,
      scope: String(scope || 'default'),
      label,
      originAction,
      readOnlyAllowed: !!readOnlyAllowed,
      text: bounded,
      lines,
      bytes,
      lineCount: lines.length,
      createdAt: ts,
      expiresAt: ts + ttlMs,
    };
    removeKey(key);
    entries.set(key, rec);
    totalBytes += bytes;
    while (entries.size > maxEntries || (totalBytes > maxTotalBytes && entries.size > 1)) {
      removeKey(entries.keys().next().value);
    }
    return rec;
  }

  function get(id, { scope = null } = {}) {
    pruneExpired();
    const rec = entries.get(String(id || '')) || null;
    if (!rec) return null;
    if (scope !== null && rec.scope !== String(scope)) return null;
    return rec;
  }

  function readSlice(id, { scope = null, offset = 1, limit = 200, tail = 0, query = '' } = {}) {
    const rec = get(id, { scope });
    if (!rec) return null;
    const maxLimit = Math.min(Math.max(1, Number(limit) || 200), 1000);
    if (query) {
      const needle = String(query).toLowerCase();
      const matched = [];
      for (let i = 0; i < rec.lines.length; i++) {
        if (rec.lines[i].toLowerCase().includes(needle)) {
          matched.push(`${i + 1}\t${rec.lines[i].slice(0, 1000)}`);
          if (matched.length >= maxLimit) break;
        }
      }
      const header = `Output ${rec.id}${rec.label ? ` (${rec.label})` : ''}: ${matched.length} matching lines for "${query}" (of ${rec.lineCount} total lines)`;
      return matched.length ? `${header}\n${matched.join('\n')}` : `${header}\nNo matching lines.`;
    }
    const total = rec.lineCount;
    if (!total) return `Output ${rec.id}: (empty)`;
    let from;
    let to;
    if (Number(tail) > 0) {
      const n = Math.min(total, Math.min(Number(tail), 1000));
      from = Math.max(1, total - n + 1);
      to = total;
    } else {
      from = Math.max(1, Math.min(total, Number(offset) || 1));
      to = Math.min(total, from + maxLimit - 1);
    }
    const slice = [];
    for (let i = from; i <= to; i++) {
      const line = rec.lines[i - 1];
      slice.push(`${i}\t${line.length > 2000 ? line.slice(0, 2000) + ' …[line truncated]' : line}`);
    }
    return `Output ${rec.id}${rec.label ? ` (${rec.label})` : ''} (lines ${from}-${to} of ${total}, ${formatBytesCompact(rec.bytes)})\n${slice.join('\n')}`;
  }

  function clearScope(scope) {
    for (const [k, rec] of entries) {
      if (rec.scope === String(scope)) removeKey(k);
    }
  }

  return {
    put,
    get,
    readSlice,
    clearScope,
    pruneExpired,
    get size() { pruneExpired(); return entries.size; },
    get totalBytes() { pruneExpired(); return totalBytes; },
  };
}

/** Parses common test runner summaries deterministically without external dependencies. */
function parseTestSummary(text) {
  const s = String(text || '');
  const ntTests = /(?:^|\n)[ℹi]\s+tests\s+(\d+)/m.exec(s);
  const ntPass = /(?:^|\n)[ℹi]\s+pass\s+(\d+)/m.exec(s);
  const ntFail = /(?:^|\n)[ℹi]\s+fail\s+(\d+)/m.exec(s);
  if (ntTests && ntPass && ntFail) {
    const ntSkip = /(?:^|\n)[ℹi]\s+skipped\s+(\d+)/m.exec(s);
    const ntCancelled = /(?:^|\n)[ℹi]\s+cancelled\s+(\d+)/m.exec(s);
    return {
      runner: 'node:test',
      total: Number(ntTests[1]),
      passed: Number(ntPass[1]),
      failed: Number(ntFail[1]),
      skipped: ntSkip ? Number(ntSkip[1]) : 0,
      cancelled: ntCancelled ? Number(ntCancelled[1]) : 0,
    };
  }
  const cargoMatches = [...s.matchAll(/test result:\s+\w+\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored;/g)];
  if (cargoMatches.length) {
    let passed = 0, failed = 0, skipped = 0;
    for (const m of cargoMatches) { passed += Number(m[1]); failed += Number(m[2]); skipped += Number(m[3]); }
    return { runner: 'cargo', total: passed + failed + skipped, passed, failed, skipped };
  }
  const pyLine = /=+\s+([^=\n]*\b(?:passed|failed|error)\b[^=\n]*)\s+in\s+[\d.]+s\s*=+/i.exec(s);
  if (pyLine) {
    const body = pyLine[1];
    const p = /(\d+)\s+passed/i.exec(body);
    const f = /(\d+)\s+failed/i.exec(body);
    const sk = /(\d+)\s+skipped/i.exec(body);
    const err = /(\d+)\s+error/i.exec(body);
    const passed = p ? Number(p[1]) : 0;
    const failed = (f ? Number(f[1]) : 0) + (err ? Number(err[1]) : 0);
    const skipped = sk ? Number(sk[1]) : 0;
    if (passed + failed + skipped > 0) return { runner: 'pytest', total: passed + failed + skipped, passed, failed, skipped };
  }
  const jestLine = /Tests:\s+([^\n]*\d+\s+total)/i.exec(s);
  if (jestLine) {
    const body = jestLine[1];
    const tot = /(\d+)\s+total/i.exec(body);
    const p = /(\d+)\s+passed/i.exec(body);
    const f = /(\d+)\s+failed/i.exec(body);
    const sk = /(\d+)\s+skipped/i.exec(body);
    return {
      runner: 'jest/vitest',
      total: tot ? Number(tot[1]) : 0,
      passed: p ? Number(p[1]) : 0,
      failed: f ? Number(f[1]) : 0,
      skipped: sk ? Number(sk[1]) : 0,
    };
  }
  const mvnMatches = [...s.matchAll(/Tests run:\s+(\d+),\s+Failures:\s+(\d+),\s+Errors:\s+(\d+),\s+Skipped:\s+(\d+)/g)];
  if (mvnMatches.length) {
    const last = mvnMatches[mvnMatches.length - 1];
    const total = Number(last[1]), failed = Number(last[2]) + Number(last[3]), skipped = Number(last[4]);
    return { runner: 'maven', total, passed: Math.max(0, total - failed - skipped), failed, skipped };
  }
  return null;
}

function dedupeLines(lines, maxLines = 12) {
  const counts = new Map();
  const order = [];
  for (const raw of lines) {
    const clean = raw.trim();
    if (!clean) continue;
    if (!counts.has(clean)) order.push(clean);
    counts.set(clean, (counts.get(clean) || 0) + 1);
  }
  return order.slice(0, maxLines).map((l) => {
    const n = counts.get(l);
    return n > 1 ? `${l} [x${n}]` : l;
  });
}

function extractWarnings(lines) {
  const hits = [];
  for (const line of lines) {
    if (/\b(warn(?:ing)?|deprecated)\b/i.test(line) && !/^[✔✓]\s/.test(line.trim()) && !/0 warnings?/i.test(line)) {
      hits.push(line.slice(0, 300));
    }
  }
  return dedupeLines(hits, 8);
}

function extractFailureDiagnostics(text, maxChars = 12_000) {
  const lines = String(text || '').split(/\r?\n/);
  const failSectionIdx = lines.findIndex((l) => /^✖\s+failing tests:/i.test(l.trim()) || /^FAILURES:?$/i.test(l.trim()) || /^=+ FAILURES =+$/.test(l.trim()));
  if (failSectionIdx >= 0) {
    const tail = lines.slice(failSectionIdx).join('\n');
    return tail.length <= maxChars ? tail : tail.slice(0, maxChars) + `\n… [truncated ${tail.length - maxChars} chars]`;
  }
  const keep = new Set();
  const ERR_RE = /(?:^|\s)(?:✖|FAIL\b|FAILED\b|ERROR\b|Error:|AssertionError|TypeError|ReferenceError|SyntaxError|panicked at|error\[E\d+\]|error TS\d+|npm error|Command failed|Exception|Traceback)/;
  for (let i = 0; i < lines.length; i++) {
    if (ERR_RE.test(lines[i])) {
      for (let j = Math.max(0, i - 1); j <= Math.min(lines.length - 1, i + 6); j++) keep.add(j);
    }
  }
  if (!keep.size) {
    const tail = lines.slice(-80).join('\n');
    return tail.length <= maxChars ? tail : tail.slice(-maxChars);
  }
  const indices = [...keep].sort((a, b) => a - b);
  const out = [];
  let prev = -2;
  let chars = 0;
  for (const idx of indices) {
    if (idx > prev + 1 && out.length) out.push('…');
    const line = lines[idx];
    out.push(line);
    chars += line.length + 1;
    prev = idx;
    if (chars >= maxChars) {
      out.push('… [more failure lines omitted]');
      break;
    }
  }
  return out.join('\n');
}

function summarizeExecution({
  kind = 'Command',
  name = '',
  exitCode = 0,
  timedOut = false,
  durationSec = '0.0',
  timeoutSec = null,
  output = '',
  outputId = '',
  verbose = false,
} = {}) {
  const raw = String(output || '');
  const rawBytes = Buffer.byteLength(raw, 'utf8');
  const lines = raw ? raw.split(/\r?\n/) : [];
  const prefix = kind === 'Task'
    ? `Task "${name}" ${timedOut ? 'TIMED OUT' : `exited with code ${exitCode}`} after ${durationSec}s.`
    : `Command ${timedOut ? `TIMED OUT after ${timeoutSec}s and was killed` : `exited with code ${exitCode}`} (${durationSec}s).`;

  const succeeded = !timedOut && exitCode === 0;
  const summary = parseTestSummary(raw);
  const isShort = lines.length <= SHORT_OUTPUT_LINES && raw.length <= SHORT_OUTPUT_CHARS;

  if (verbose || (!summary && isShort)) {
    const body = raw.length > 8192 ? raw.slice(0, 4096) + '\n… [middle of output omitted] …\n' + raw.slice(-60_000) : raw;
    const clipped = body.length <= 70_000 ? body : body.slice(0, 70_000) + `\n… [truncated ${body.length - 70_000} characters]`;
    return { text: `${prefix}\n\n${clipped}`, summarized: false, rawBytes, savedBytes: 0 };
  }

  const parts = [prefix];
  if (summary) {
    const stats = [`Tests: ${summary.total}`, `Passed: ${summary.passed}`, `Failed: ${summary.failed}`];
    if (summary.skipped) stats.push(`Skipped: ${summary.skipped}`);
    if (summary.cancelled) stats.push(`Cancelled: ${summary.cancelled}`);
    parts.push(stats.join(' | '));
  }

  const warnings = extractWarnings(lines);
  if (succeeded) {
    if (warnings.length) {
      parts.push(`Warnings (${warnings.length}):`);
      for (const w of warnings) parts.push(`  ${w}`);
    }
    if (!summary) {
      const head = lines.slice(0, 6).join('\n');
      const tail = lines.slice(-10).join('\n');
      parts.push('');
      parts.push(head);
      if (lines.length > 16) parts.push(`… [${lines.length - 16} lines summarized] …`);
      if (lines.length > 6) parts.push(tail);
    }
    if (outputId) {
      parts.push(`Full output: ${formatBytesCompact(rawBytes)} (${lines.length} lines) — retrieve with task_status(job_id="${outputId}", offset=1, limit=200) or query="<text>".`);
    }
    const text = parts.join('\n');
    const outBytes = Buffer.byteLength(text, 'utf8');
    return { text, summarized: true, rawBytes, savedBytes: Math.max(0, rawBytes - outBytes) };
  }

  const diag = extractFailureDiagnostics(raw, 12_000);
  if (diag) {
    parts.push('');
    parts.push(diag);
  }
  if (outputId && rawBytes > Buffer.byteLength(diag, 'utf8') + 256) {
    parts.push(`\nFull output: ${formatBytesCompact(rawBytes)} (${lines.length} lines) — retrieve with task_status(job_id="${outputId}", offset=1, limit=200) or query="<text>".`);
  }
  const text = parts.join('\n');
  const outBytes = Buffer.byteLength(text, 'utf8');
  return { text, summarized: rawBytes > outBytes + 128, rawBytes, savedBytes: Math.max(0, rawBytes - outBytes) };
}

function extractOutline(text, relPath = '', maxItems = 200) {
  const lines = String(text || '').split(/\r?\n/);
  const ext = String(relPath || '').toLowerCase().split('.').pop();
  const isMd = ext === 'md' || ext === 'markdown' || ext === 'rst';
  const items = [];
  const PATTERNS = isMd
    ? [/^(#{1,4})\s+(.+)$/]
    : [
      /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/,
      /^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
      /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
      /^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/,
      /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/,
      /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl)\s+([A-Za-z_][\w:<>,\s]*)/,
      /^\s*func\s+(?:\([^)]+\)\s+)?([A-Za-z_]\w*)\s*\(/,
      /^\s*(?:public|private|protected|internal|static|final|override|async|virtual|\s)+(?:class|interface|record|enum|struct|[\w<>[\]]+\s+([A-Za-z_]\w*)\s*\()/,
      /^\s*module\.exports\s*=/,
    ];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw || raw.length > 400) continue;
    for (const re of PATTERNS) {
      if (re.test(raw)) {
        const clean = raw.trim().replace(/\s+\{\s*$/, '').slice(0, 120);
        items.push(`${i + 1}\t${clean}`);
        break;
      }
    }
    if (items.length >= maxItems) {
      items.push(`… [outline capped at ${maxItems} entries; total ${lines.length} lines]`);
      break;
    }
  }
  return items;
}

function buildIncrementalDiff(oldText, newText, { context = 2, maxOutputChars = 24_000 } = {}) {
  const a = String(oldText || '').split(/\r?\n/);
  const b = String(newText || '').split(/\r?\n/);
  let start = 0;
  const minLen = Math.min(a.length, b.length);
  while (start < minLen && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) { endA--; endB--; }
  if (start > endA && start > endB) return '';

  const midA = endA - start + 1;
  const midB = endB - start + 1;
  const hunks = [];
  if (midA * midB <= 300_000 && midA <= 800 && midB <= 800) {
    const dp = Array.from({ length: midA + 1 }, () => new Uint32Array(midB + 1));
    for (let i = midA - 1; i >= 0; i--) {
      for (let j = midB - 1; j >= 0; j--) {
        dp[i][j] = a[start + i] === b[start + j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const ops = [];
    let i = 0, j = 0;
    while (i < midA || j < midB) {
      if (i < midA && j < midB && a[start + i] === b[start + j]) {
        ops.push({ t: '=', oa: start + i + 1, ob: start + j + 1, line: b[start + j] });
        i++; j++;
      } else if (j < midB && (i >= midA || dp[i][j + 1] >= dp[i + 1][j])) {
        ops.push({ t: '+', ob: start + j + 1, line: b[start + j] });
        j++;
      } else {
        ops.push({ t: '-', oa: start + i + 1, line: a[start + i] });
        i++;
      }
    }
    let cur = null;
    for (let k = 0; k < ops.length; k++) {
      const op = ops[k];
      if (op.t !== '=') {
        if (!cur) {
          cur = { lines: [], startB: op.ob || (start + 1) };
          for (let c = Math.max(0, k - context); c < k; c++) {
            if (ops[c].t === '=') cur.lines.push(` ${ops[c].ob}\t${ops[c].line}`);
          }
          if (k === 0) {
            for (let c = Math.max(0, start - context); c < start; c++) cur.lines.push(` ${c + 1}\t${b[c]}`);
          }
        }
        cur.lines.push(op.t === '+' ? `+${op.ob}\t${op.line}` : `-${op.oa}\t${op.line}`);
        cur.tailLeft = context;
      } else if (cur) {
        if (cur.tailLeft > 0) {
          cur.lines.push(` ${op.ob}\t${op.line}`);
          cur.tailLeft--;
        } else {
          hunks.push(cur);
          cur = null;
        }
      }
    }
    if (cur) {
      for (let c = endB + 1; c < Math.min(b.length, endB + 1 + context); c++) {
        cur.lines.push(` ${c + 1}\t${b[c]}`);
      }
      hunks.push(cur);
    }
  } else {
    const lines = [];
    for (let c = Math.max(0, start - context); c < start; c++) lines.push(` ${c + 1}\t${b[c]}`);
    for (let i = start; i <= endA; i++) lines.push(`-${i + 1}\t${a[i]}`);
    for (let j = start; j <= endB; j++) lines.push(`+${j + 1}\t${b[j]}`);
    for (let c = endB + 1; c < Math.min(b.length, endB + 1 + context); c++) lines.push(` ${c + 1}\t${b[c]}`);
    hunks.push({ lines, startB: start + 1 });
  }

  const out = hunks.map((h) => `@@ line ${h.startB} @@\n${h.lines.join('\n')}`).join('\n');
  if (out.length > maxOutputChars || out.length >= newText.length * 0.85) return null;
  return out;
}

module.exports = {
  DEFAULT_MAX_OUTPUT_ENTRIES,
  DEFAULT_MAX_ENTRY_CHARS,
  DEFAULT_MAX_TOTAL_BYTES,
  DEFAULT_TTL_MS,
  createOutputStore,
  parseTestSummary,
  extractWarnings,
  extractFailureDiagnostics,
  summarizeExecution,
  extractOutline,
  buildIncrementalDiff,
  formatBytesCompact,
};
