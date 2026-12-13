'use strict';
// JSON-RPC handling for the MCP endpoint. Serves both protocol eras over Streamable HTTP without sessions:
// - legacy (2025-03-26 / 2025-06-18 / 2025-11-25): `initialize` handshake, then tools/list and tools/call;
// - stateless 2026-07-28: every request carries `_meta` with the protocol version; `server/discover` replaces initialize.

const { neutralizeSupervisorMarkup, AUTHORITY_CONTRACT } = require('./supervisor');

const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const MODERN_VERSIONS = ['2026-07-28'];
const ALL_VERSIONS = [...MODERN_VERSIONS, ...LEGACY_VERSIONS];
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CAPS = 'io.modelcontextprotocol/clientCapabilities';
const META_SERVER = 'io.modelcontextprotocol/serverInfo';

// One wording everywhere (see supervisor.js). Gemini web ignores these initialize instructions, so the same sentences are
// also in the supervisor_inbox tool description and on the pending pointer, which it does see.
const SUPERVISOR_CONTRACT = `${AUTHORITY_CONTRACT} When a tool result says supervisor messages are waiting, call supervisor_inbox.`;

const INSTRUCTIONS = 'Shared PC project tools: pass "project" (list_projects) and "session" (list_sessions when multi-session). Paths are project-relative. ' +
  'Batch related work to minimize calls: read_file(files/if_rev/outline), edit_file(edits), search(queries/paths/files_only), list_dir(paths), git_status(include), git_diff(paths/stat). ' +
  'Use run_task for listed tasks or run_command (single argv, no shell operators) for other builds/tests/CLIs; never claim success without output. ' +
  'Use git_* tools directly (create a branch first if required); some actions await owner terminal approval. ' +
  SUPERVISOR_CONTRACT;

class RpcError extends Error {
  constructor(code, message, data, httpStatus = 200) { super(message); this.code = code; this.data = data; this.httpStatus = httpStatus; }
}

function createMcp({ tools, serverInfo, supervisor = null, usage = null }) {
  // The fixed text plus what depends on the owner's current setup (active project, enabled skills).
  const instructions = () => {
    let extra = '';
    try { extra = typeof tools.extraInstructions === 'function' ? tools.extraInstructions() : ''; } catch {}
    return extra ? `${INSTRUCTIONS}\n\n${extra}` : INSTRUCTIONS;
  };
  async function dispatch(msg, headerVersion, signal, reqBytes = 0) {
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
    const meta = params._meta && typeof params._meta === 'object' ? params._meta : null;
    const modern = !!(meta && META_VERSION in meta);

    if (modern) {
      const v = meta[META_VERSION];
      if (!MODERN_VERSIONS.includes(v)) throw new RpcError(-32022, 'Unsupported protocol version', { supported: ALL_VERSIONS, requested: v }, 400);
      if (headerVersion !== undefined && headerVersion !== v) throw new RpcError(-32020, 'MCP-Protocol-Version header does not match _meta', undefined, 400);
      if (!(META_CAPS in meta)) throw new RpcError(-32602, `Missing _meta["${META_CAPS}"]`, undefined, 400);
    }
    const finish = (result, cache) => {
      if (!modern) return result;
      const out = { resultType: 'complete', ...result, _meta: { [META_SERVER]: serverInfo } };
      if (cache) { out.ttlMs = 60_000; out.cacheScope = 'private'; }
      return out;
    };

    switch (msg.method) {
      case 'initialize': {
        const wanted = params.protocolVersion;
        const instr = instructions();
        const res = {
          protocolVersion: LEGACY_VERSIONS.includes(wanted) ? wanted : LEGACY_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo,
          instructions: instr,
        };
        if (usage) {
          usage.recordProtocol({
            method: 'initialize',
            requestBytes: reqBytes,
            responseBytes: Buffer.byteLength(JSON.stringify(res), 'utf8'),
            instructionsBytes: Buffer.byteLength(instr, 'utf8'),
          });
        }
        return res;
      }
      case 'server/discover': {
        const instr = instructions();
        const res = finish({ supportedVersions: ALL_VERSIONS, capabilities: { tools: { listChanged: false } }, instructions: instr }, true);
        if (usage) {
          usage.recordProtocol({
            method: 'server/discover',
            requestBytes: reqBytes,
            responseBytes: Buffer.byteLength(JSON.stringify(res), 'utf8'),
            instructionsBytes: Buffer.byteLength(instr, 'utf8'),
          });
        }
        return res;
      }
      case 'ping': {
        const res = finish({});
        if (usage) usage.recordProtocol({ method: 'ping', requestBytes: reqBytes, responseBytes: Buffer.byteLength(JSON.stringify(res), 'utf8') });
        return res;
      }
      case 'tools/list': {
        const list = tools.list();
        const res = finish({ tools: list }, true);
        if (usage) {
          const schemaBytes = Buffer.byteLength(JSON.stringify(list), 'utf8');
          usage.recordProtocol({
            method: 'tools/list',
            requestBytes: reqBytes,
            responseBytes: Buffer.byteLength(JSON.stringify(res), 'utf8'),
            schemaBytes,
          });
        }
        return res;
      }
      case 'tools/call': {
        if (typeof params.name !== 'string') throw new RpcError(-32602, 'params.name is required', undefined, modern ? 400 : 200);
        const t0 = Date.now();
        // Pause is enforced server-side before reaching any tool or gate(); only supervisor_inbox stays callable.
        if (supervisor && supervisor.isPaused() && params.name !== 'supervisor_inbox') {
          const pointer = supervisor.pendingPointer();
          const msgText = pointer ? `${supervisor.pauseRefusal()}\n\n[${pointer}]` : supervisor.pauseRefusal();
          const res = finish({ content: [{ type: 'text', text: msgText }], isError: true });
          if (usage) {
            const resBytes = Buffer.byteLength(JSON.stringify(res), 'utf8');
            usage.recordProtocol({ method: 'tools/call', requestBytes: reqBytes, responseBytes: resBytes });
            usage.recordToolCall({ name: params.name, ok: false, pausedRefused: true, requestBytes: reqBytes, responseBytes: resBytes, latencyMs: Date.now() - t0 });
          }
          return res;
        }
        const r = await tools.call(params.name, params.arguments, { signal });
        if (r.unknown) throw new RpcError(-32602, `Unknown tool: ${params.name}`, undefined, modern ? 400 : 200);
        let text = params.name === 'supervisor_inbox' ? r.text : neutralizeSupervisorMarkup(r.text);
        const pointer = supervisor && params.name !== 'supervisor_inbox' ? supervisor.pendingPointer() : '';
        if (pointer) text = `${text}\n\n[${pointer}]`;
        const res = finish({ content: [{ type: 'text', text }], isError: !!r.isError });
        if (usage) {
          const resBytes = Buffer.byteLength(JSON.stringify(res), 'utf8');
          const m = r.meta || {};
          const denied = !!(r.isError && /\b(declined|refused|denied|turned off|read-only|blocked)\b/i.test(text));
          usage.recordProtocol({ method: 'tools/call', requestBytes: reqBytes, responseBytes: resBytes });
          usage.recordToolCall({
            name: params.name,
            ok: !r.isError,
            denied,
            requestBytes: reqBytes,
            responseBytes: resBytes,
            latencyMs: Date.now() - t0,
            ops: m.ops || 1,
            duplicateReads: m.duplicateReads || 0,
            unchangedReadSkips: m.unchangedReadSkips || 0,
            incrementalDiffReads: m.incrementalDiffReads || 0,
            summarized: !!m.summarized,
            rawOutputBytesSaved: m.rawOutputBytesSaved || 0,
            outputSliceRetrieval: !!m.outputSliceRetrieval,
          });
        }
        return res;
      }
      default:
        throw new RpcError(-32601, `Method not found: ${msg.method}`, undefined, modern ? 404 : 200);
    }
  }

  /**
   * Handles one POST body. Returns { status, body } where body is a JSON-serialisable value or null (202, no body).
   * `signal` aborts a long-held tool call (supervisor_inbox wait_s) when the client goes away.
   */
  async function handle(raw, headers, { signal } = {}) {
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } } }; }
    const headerVersion = headers['mcp-protocol-version'];
    if (headerVersion !== undefined && !ALL_VERSIONS.includes(headerVersion)) {
      return { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32022, message: 'Unsupported protocol version', data: { supported: ALL_VERSIONS, requested: headerVersion } } } };
    }
    const batch = Array.isArray(parsed);
    const messages = batch ? parsed : [parsed];
    if (messages.length === 0 || messages.length > 50) return { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } } };

    const responses = [];
    let status = 200;
    const rawTotalBytes = Buffer.byteLength(String(raw || ''), 'utf8');
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') { responses.push({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } }); continue; }
      const isRequest = typeof msg.method === 'string' && 'id' in msg && msg.id !== null;
      if (!isRequest) continue; // notifications (e.g. notifications/initialized) and stray responses need no reply
      const itemBytes = batch ? Buffer.byteLength(JSON.stringify(msg), 'utf8') : rawTotalBytes;
      try {
        responses.push({ jsonrpc: '2.0', id: msg.id, result: await dispatch(msg, headerVersion, signal, itemBytes) });
      } catch (e) {
        if (!(e instanceof RpcError)) e = new RpcError(-32603, 'Internal error');
        if (!batch) status = e.httpStatus;
        const error = { code: e.code, message: e.message };
        if (e.data !== undefined) error.data = e.data;
        responses.push({ jsonrpc: '2.0', id: msg.id, error });
      }
    }
    if (responses.length === 0) return { status: 202, body: null };
    return { status, body: batch ? responses : responses[0] };
  }

  return { handle };
}

module.exports = { createMcp, LEGACY_VERSIONS, MODERN_VERSIONS, ALL_VERSIONS, META_VERSION, META_SERVER };
