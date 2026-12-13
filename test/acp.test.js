'use strict';
require('./_env');
// ACP v1 stdio server (lib/acp.js) tested against a REAL loopback supervisor listener + custom compliant backends.
// Verifies:
// - strict Google Terms compliance: built-in local backend NEVER posts/relays chat prompts into Gemini web
// - local session control over real loopback supervisor: session/list, /status, /reports, /reports r1, /pause, /resume, /session
// - disconnect / restart auto-recovery
// - pluggable compliant backend adapter: custom models/modes, multi-turn conversation, live tool_call streaming,
//   AbortSignal cancellation, error containment, and malformed JSON-RPC error codes.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const acp = require('../lib/acp');
const { createActivity } = require('../lib/activity');
const supervisorLib = require('../lib/supervisor');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startHarness(opts = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const messages = [];
  let buf = '';
  output.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) messages.push(JSON.parse(line));
    }
  });
  const srv = acp.createAcpServer({ input, output, ...opts });
  srv.start();
  let nextId = 1;
  const send = (obj) => input.write(`${JSON.stringify(obj)}\n`);
  const rpc = async (method, params = {}, timeoutMs = 10_000) => {
    const id = nextId++;
    send({ jsonrpc: '2.0', id, method, params });
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const idx = messages.findIndex((m) => m.id === id);
      if (idx >= 0) return messages.splice(idx, 1)[0];
      await sleep(10);
    }
    assert.fail(`Timeout waiting for RPC reply to ${method} (id=${id})`);
  };
  const updates = () => messages.filter((m) => m.method === 'session/update').map((m) => m.params.update);
  const clearUpdates = () => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].method === 'session/update') messages.splice(i, 1);
    }
  };
  return { srv, input, output, send, rpc, messages, updates, clearUpdates };
}

async function startRealSupervisor(stateDir, sessionId = 'tether', project = 'tether') {
  const activity = createActivity();
  const supFile = path.join(stateDir, 'supervisor.json');
  const sup = supervisorLib.createSupervisor({
    stateFile: null,
    activity: { recent: activity.recent, subscribe: activity.subscribe },
    getContext: () => ({ active: project, sessionId }),
    onAction: (action, detail, fullText) => {
      activity.publish({ kind: 'log', logKind: 'super', name: `${action} ${detail}`, detail: fullText || '' });
    },
  });
  try {
    const { port, token } = await sup.listen(0);
    fs.writeFileSync(supFile, JSON.stringify({ port, token, pid: process.pid, sessionId, active: project, startedAt: Date.now() }));
  } catch (e) {
    await sup.close();
    throw e;
  }
  return { sup, activity, supFile };
}

test('ACP unit helpers: extractPromptText, toolKindOf, honest local model & mode metadata', () => {
  assert.strictEqual(acp.extractPromptText([
    { type: 'text', text: 'Explain auth' },
    { type: 'resource', resource: { uri: 'file:///a.js', text: 'const x = 1;' } },
  ]), 'Explain auth\n\n[resource (file:///a.js)]\nconst x = 1;');
  assert.strictEqual(acp.toolKindOf('read_file'), 'read');
  assert.strictEqual(acp.toolKindOf('search'), 'search');
  assert.strictEqual(acp.toolKindOf('edit_file'), 'edit');
  assert.strictEqual(acp.toolKindOf('run_command'), 'execute');
  assert.deepStrictEqual(acp.AVAILABLE_MODELS.map((m) => m.modelId), ['tether-local']);
  assert.deepStrictEqual(acp.AVAILABLE_MODES.map((m) => m.id), ['control']);
  // Static check: no Gemini web relay code or Gemini CLI requirement remains in lib/acp.js
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'acp.js'), 'utf8');
  assert.doesNotMatch(src, /experimental-web-relay|\/message|\/answer|allowWebRelay|gemini --acp/);
});

test('ACP local control plane over real loopback supervisor: never relays prompts to Gemini web; /status, /reports, /pause, /resume, /session work', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-acp-local-'));
  const { sup } = await startRealSupervisor(stateDir, 'demo', 'my-app');
  const h = startHarness({ stateDir });
  try {
    const init = await h.rpc('initialize', { protocolVersion: 1, clientCapabilities: {} });
    assert.strictEqual(init.result.protocolVersion, 1);
    assert.strictEqual(init.result.agentInfo.name, 'tether-acp');
    assert.deepStrictEqual(init.result.authMethods, []);

    const listed = await h.rpc('session/list');
    assert.strictEqual(listed.result.sessions.length, 1);
    assert.strictEqual(listed.result.sessions[0].sessionId, 'demo');

    const created = await h.rpc('session/new', { cwd: stateDir, mcpServers: [] });
    const sid = created.result.sessionId;
    assert.ok(sid.startsWith('tether_'));
    assert.strictEqual(created.result.models.currentModelId, 'tether-local');
    assert.strictEqual(created.result.modes.currentModeId, 'control');
    await sleep(30);
    assert.ok(h.updates().some((u) => u.sessionUpdate === 'available_commands_update'));
    h.clearUpdates();

    // Ordinary chat prompt MUST NOT queue anything into supervisor_inbox
    const chatRes = await h.rpc('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'Hello Neon' }] });
    assert.strictEqual(chatRes.result.stopReason, 'end_turn');
    const chatText = h.updates().map((u) => u.content && u.content.text).join('\n');
    assert.match(chatText, /does not relay T3 Code chat prompts into Gemini web/i);
    assert.match(chatText, /tether mcp-stdio/);
    assert.strictEqual(sup.statusSnapshot().unread, 0, 'zero messages queued to Gemini web');
    h.clearUpdates();

    // File a report locally via supervisor to test /reports and /reports r1
    sup.handleInbox({ report: 'Build passed: 42/42 tests green.' });

    for (const [cmd, re] of [
      ['/status', /Tether session: demo \(active project: my-app\)/],
      ['/pause hold on', /Paused \(supervisor\): hold on\./],
      ['/resume', /Resumed\./],
      ['/reports', /r1\s+reply_to=-\s+\d+ chars\s+Build passed/],
      ['/reports r1', /Build passed: 42\/42 tests green\./],
      ['/session', /Open sessions: demo \(my-app\)/],
    ]) {
      const r = await h.rpc('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: cmd }] });
      assert.strictEqual(r.result.stopReason, 'end_turn');
      const text = h.updates().filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content.text).join('\n');
      assert.match(text, re, `slash command ${cmd}`);
      h.clearUpdates();
    }

    // Malformed JSON and unknown method return proper JSON-RPC errors without crashing server
    h.input.write('{bad json\n');
    await sleep(30);
    assert.ok(h.messages.some((m) => m.error && m.error.code === -32700));
    const unk = await h.rpc('session/nonexistent', {});
    assert.strictEqual(unk.error.code, -32601);
  } finally {
    h.srv.close();
    await sup.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('ACP gracefully handles disconnected supervisor and automatically reconnects when Tether starts', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-acp-rec-'));
  const h = startHarness({ stateDir });
  let supObj = null;
  try {
    await h.rpc('initialize', { protocolVersion: 1 });
    const sid = (await h.rpc('session/new', { cwd: stateDir })).result.sessionId;
    h.clearUpdates();

    // 1. No running Tether yet -> clear guidance, no crash
    const r0 = await h.rpc('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: '/status' }] });
    assert.strictEqual(r0.result.stopReason, 'end_turn');
    assert.match(h.updates().map((u) => u.content && u.content.text).join('\n'), /No running Tether session found/);
    h.clearUpdates();

    // 2. Tether starts later -> /status reconnects automatically on the very next turn
    supObj = await startRealSupervisor(stateDir, 'restarted', 'tether');
    const r1 = await h.rpc('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: '/status' }] });
    assert.strictEqual(r1.result.stopReason, 'end_turn');
    assert.match(h.updates().map((u) => u.content && u.content.text).join('\n'), /Tether session: restarted \(active project: tether\)/);
  } finally {
    h.srv.close();
    if (supObj) await supObj.sup.close();
    fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('ACP pluggable compliant backend adapter: custom models/modes, multi-turn conversation, tool streaming, and AbortSignal cancellation', async () => {
  const history = [];
  const customBackend = {
    name: 'official-gemini-api-adapter',
    models: [{ modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', description: 'Official API backend' }],
    modes: [{ id: 'orchestrator', name: 'Orchestrator', description: 'Direct + delegated execution' }],
    discover: async () => [{ sessionId: 'ext-1', project: 'demo', cwd: process.cwd(), descriptor: { port: 1, token: 't' } }],
    resolve: async () => ({ sessionId: 'ext-1', project: 'demo', cwd: process.cwd(), descriptor: { port: 1, token: 't' } }),
    request: async () => ({ status: 200, json: {} }),
    runTurn: async ({ text, signal, sendText, sendToolCall }) => {
      if (text === 'slow') {
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 5000);
          signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
        });
        return { stopReason: signal.aborted ? 'cancelled' : 'end_turn' };
      }
      history.push(text);
      sendToolCall({ id: 'tc1', name: 'read_file', target: 'README.md', status: 'completed' });
      sendText(`Turn ${history.length}: ${text}`);
      return { stopReason: 'end_turn' };
    },
  };
  const h = startHarness({ backend: customBackend });
  try {
    await h.rpc('initialize', { protocolVersion: 1 });
    const created = await h.rpc('session/new', { cwd: process.cwd() });
    const sid = created.result.sessionId;
    assert.strictEqual(created.result.models.currentModelId, 'gemini-2.5-pro');
    assert.strictEqual(created.result.modes.currentModeId, 'orchestrator');
    h.clearUpdates();

    // Multi-turn with live tool_call
    const r1 = await h.rpc('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'inspect' }] });
    assert.strictEqual(r1.result.stopReason, 'end_turn');
    assert.ok(h.updates().some((u) => u.sessionUpdate === 'tool_call' && u.title === 'read_file README.md' && u.kind === 'read'));
    assert.ok(h.updates().some((u) => u.sessionUpdate === 'agent_message_chunk' && u.content.text === 'Turn 1: inspect'));
    h.clearUpdates();

    // Cancellation via session/cancel aborts backend cleanly
    const slowTurn = h.rpc('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'slow' }] });
    await sleep(30);
    h.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: sid } });
    const rCancel = await slowTurn;
    assert.strictEqual(rCancel.result.stopReason, 'cancelled');
    assert.ok(h.updates().some((u) => u.sessionUpdate === 'agent_thought_chunk' && /cancelled/i.test(u.content.text)));
  } finally {
    h.srv.close();
  }
});
