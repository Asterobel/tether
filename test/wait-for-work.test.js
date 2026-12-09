'use strict';
require('./_env');
// supervisor_inbox wait_s: one chat turn keeps itself going by long-polling the inbox. Fake clock and timers, so
// nothing here sleeps.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const supLib = require('../lib/supervisor');
const { createActivity } = require('../lib/activity');
const { createTools } = require('../lib/tools');
const { createMcp } = require('../lib/mcp');
const { createJail } = require('../lib/jail');
const { SETTING_DEFAULTS } = require('../lib/config');

/** A manual clock: setTimer records, advance() fires what is due. */
function clock() {
  let t = 1_000_000;
  const timers = new Map();
  let nextId = 1;
  return {
    now: () => t,
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { fn, at: t + ms, ms }); return id; },
    clearTimer: (id) => { timers.delete(id); },
    advance(ms) {
      t += ms;
      for (const [id, x] of [...timers]) if (x.at <= t && timers.has(id)) { timers.delete(id); x.fn(); }
    },
    pending: () => [...timers.values()],
  };
}
const make = (c = clock(), extra = {}) => ({ c, sup: supLib.createSupervisor({ now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, ...extra }) });
const tick = () => new Promise((r) => setImmediate(r));

test('returns at once when a note is already waiting, with the loop rule', async () => {
  const { c, sup } = make();
  sup.addMessage('run the tests');
  const text = await sup.waitForWork({ wait_s: 45 });
  assert.match(text, /run the tests/);
  assert.match(text, /call supervisor_inbox again with wait_s 45/);
  assert.match(text, /Stop only when a note says stop or you are paused/);
  assert.strictEqual(c.pending().length, 0, 'no timer was started');
  assert.strictEqual(sup.waiterCount(), 0);
});

test('blocks on an empty inbox and wakes when a note arrives', async () => {
  const { c, sup } = make();
  const p = sup.waitForWork({ wait_s: 45 });
  await tick();
  assert.strictEqual(sup.waiterCount(), 1);
  assert.strictEqual(c.pending().length, 1);
  sup.addMessage('next task: fix lint');
  const text = await p;
  assert.match(text, /next task: fix lint/);
  assert.strictEqual(sup.waiterCount(), 0);
  assert.strictEqual(c.pending().length, 0, 'the wait timer was cleared');
});

test('an answer to a filed question also wakes a waiter', async () => {
  const { sup } = make();
  const q = sup.askQuestion('which branch?');
  const p = sup.waitForWork({ wait_s: 45 });
  await tick();
  sup.answerQuestion(q.id, 'main');
  assert.match(await p, /main/);
});

test('expires under the cap and says to call again', async () => {
  const { c, sup } = make();
  const p = sup.waitForWork({ wait_s: 999 });
  await tick();
  assert.strictEqual(c.pending()[0].ms, 50_000, 'hard cap is 50 s, under Gemini\'s 60 s');
  c.advance(50_000);
  const text = await p;
  assert.match(text, /No work yet — call supervisor_inbox again with wait_s 45 to keep waiting, or stop if the owner said to stop/);
  assert.strictEqual(sup.waiterCount(), 0);
  assert.strictEqual(sup.takeIdleWait(), true);
  assert.strictEqual(sup.takeIdleWait(), false, 'read once');

  const p2 = sup.waitForWork({ wait_s: 'nonsense' });
  await tick();
  assert.strictEqual(c.pending()[0].ms, 45_000, 'default is 45 s');
  c.advance(45_000);
  await p2;
});

test('pause wakes a waiter and says paused; a call made while paused returns at once', async () => {
  const { c, sup } = make();
  const p = sup.waitForWork({ wait_s: 45 });
  await tick();
  sup.ownerPause('lunch');
  const text = await p;
  assert.match(text, /Paused by owner/);
  assert.match(text, /Paused: stop now and tell the owner/);
  assert.doesNotMatch(text, /No work yet/);
  assert.strictEqual(sup.waiterCount(), 0);
  const again = await sup.waitForWork({ wait_s: 45 });
  assert.match(again, /Paused: stop now/);
  assert.strictEqual(c.pending().length, 0);
});

test('a stop note is returned as a stop instruction and stays until the next ordinary note', async () => {
  const { c, sup } = make();
  const p = sup.waitForWork({ wait_s: 45 });
  await tick();
  sup.addMessage('', 'supervisor', { stop: true });
  const text = await p;
  assert.match(text, /stop note: end the loop/);
  assert.match(text, /STOP: the loop is over\. Do not call supervisor_inbox again/);
  assert.doesNotMatch(text, /wait_s 45/);
  const again = await sup.waitForWork({ wait_s: 45 });
  assert.match(again, /STOP: the loop is over/);
  assert.strictEqual(c.pending().length, 0);
  sup.addMessage('one more thing');
  assert.match(await sup.waitForWork({ wait_s: 45 }), /one more thing[\s\S]*wait_s 45/);
});

test('work queued before a stop note is returned as work; the stop comes on the next call', async () => {
  const { sup } = make();
  sup.addMessage('finish the report');
  sup.addMessage('', 'supervisor', { stop: true });
  const first = await sup.waitForWork({ wait_s: 45 });
  assert.match(first, /finish the report/);
  assert.match(first, /Loop: do this work now/);
  assert.doesNotMatch(first, /STOP: the loop is over/);
  assert.match(await sup.waitForWork({ wait_s: 45 }), /STOP: the loop is over/);
});

test('without wait_s the inbox is read once, as before', async () => {
  const { c, sup } = make();
  assert.strictEqual(sup.handleInbox({}), 'No unread supervisor messages.');
  assert.strictEqual(c.pending().length, 0);
});

test('100 waits leave no waiters, timers or abort listeners behind', async () => {
  const { c, sup } = make();
  let added = 0;
  let removed = 0;
  const makeSignal = () => {
    const ac = new AbortController();
    const s = ac.signal;
    const add = s.addEventListener.bind(s);
    const rem = s.removeEventListener.bind(s);
    s.addEventListener = (...a) => { added++; return add(...a); };
    s.removeEventListener = (...a) => { removed++; return rem(...a); };
    return { ac, signal: s };
  };
  for (let i = 0; i < 100; i++) {
    const { ac, signal } = makeSignal();
    const p = sup.waitForWork({ wait_s: 45 }, { signal });
    await tick();
    if (i % 3 === 0) c.advance(45_000);
    else if (i % 3 === 1) sup.addMessage(`n${i}`);
    else ac.abort();
    await p;
  }
  assert.strictEqual(sup.waiterCount(), 0);
  assert.strictEqual(c.pending().length, 0);
  assert.strictEqual(added, removed, 'every abort listener was removed');
});

test('a client that is already gone never registers a waiter; shutdown releases a live one', async () => {
  const { c, sup } = make();
  const ac = new AbortController();
  ac.abort();
  await sup.waitForWork({ wait_s: 45 }, { signal: ac.signal });
  assert.strictEqual(sup.waiterCount(), 0);
  const p = sup.waitForWork({ wait_s: 45 });
  await tick();
  await sup.close();
  assert.match(await p, /shutting down: stop now/);
  assert.strictEqual(sup.waiterCount(), 0);
  assert.strictEqual(c.pending().length, 0);
});

test('two sessions: a note for one session wakes only that session\'s waiter', async () => {
  const c = clock();
  const a = make(c).sup;
  const b = make(c).sup;
  const pa = a.waitForWork({ wait_s: 45 });
  const pb = b.waitForWork({ wait_s: 45 });
  await tick();
  b.addMessage('for B only');
  const tb = await pb;
  assert.match(tb, /for B only/);
  assert.strictEqual(a.waiterCount(), 1, 'A keeps waiting');
  a.addMessage('for A only');
  const ta = await pa;
  assert.match(ta, /for A only/);
  assert.doesNotMatch(ta, /for B only/);
  assert.doesNotMatch(tb, /for A only/);
});

test('two waiters on one session: one gets the note, the other keeps waiting to its deadline', async () => {
  const { c, sup } = make();
  const p1 = sup.waitForWork({ wait_s: 45 });
  const p2 = sup.waitForWork({ wait_s: 45 });
  await tick();
  sup.addMessage('only once');
  const [r1, r2] = await Promise.all([p1, Promise.race([p2, tick().then(() => 'still waiting')])]);
  const texts = [r1, r2];
  assert.strictEqual(texts.filter((t) => /only once/.test(t)).length, 1, 'delivered exactly once');
  assert.ok(texts.includes('still waiting') || texts.some((t) => /No work yet/.test(t)));
  c.advance(45_000);
  await p2;
  assert.strictEqual(sup.waiterCount(), 0);
});

function mcpWith(sup) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-wait-'));
  const tools = createTools({ jail: createJail(root, []), config: { ...SETTING_DEFAULTS, tasks: {}, getTasks: () => ({}) }, approve: async () => true, log: () => {}, supervisor: sup });
  return createMcp({ tools, serverInfo: { name: 't', version: '0' }, supervisor: sup });
}
const callInbox = (mcp, args, opts) => mcp.handle(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'supervisor_inbox', arguments: args } }), {}, opts);

test('through MCP: description teaches the loop, wait_s works, and a dropped client frees the waiter', async () => {
  const { c, sup } = make();
  const mcp = mcpWith(sup);
  const list = await mcp.handle(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), {});
  const tool = list.body.result.tools.find((x) => x.name === 'supervisor_inbox');
  assert.match(tool.description, /After finishing each task, call supervisor_inbox with wait_s 45 again/);
  assert.match(tool.description, /Stop only when a note says stop/);
  assert.ok(tool.inputSchema.properties.wait_s);

  const ok = callInbox(mcp, { wait_s: 45 });
  await tick();
  sup.addMessage('do the thing');
  const r = await ok;
  assert.match(r.body.result.content[0].text, /do the thing[\s\S]*wait_s 45/);

  const ac = new AbortController();
  const held = callInbox(mcp, { wait_s: 45 }, { signal: ac.signal });
  await tick();
  assert.strictEqual(sup.waiterCount(), 1);
  ac.abort();
  await held;
  assert.strictEqual(sup.waiterCount(), 0);
  assert.strictEqual(c.pending().length, 0);
});

test('HTTP: /message with stop true queues a stop note; the CLI body shape is accepted', async () => {
  const sup = supLib.createSupervisor({});
  const { port, token } = await sup.listen(0);
  try {
    const r = await supLib.requestSupervisor({ port, token }, { method: 'POST', path: '/message', body: { text: '', stop: true } });
    assert.strictEqual(r.status, 201);
    assert.match(await sup.waitForWork({ wait_s: 45 }), /STOP: the loop is over/);
    const empty = await supLib.requestSupervisor({ port, token }, { method: 'POST', path: '/message', body: { text: '' } });
    assert.strictEqual(empty.status, 400, 'an empty ordinary note is still refused');
  } finally { await sup.close(); }
});

test('activity: repeated empty waits are one line that counts up, closed by the next event', () => {
  let t = 0;
  const act = createActivity({ classify: () => 'read', now: () => t });
  const seen = [];
  act.subscribe((e) => seen.push({ ...e }), { live: true });
  for (let i = 0; i < 5; i++) { t += 45_000; act.publish({ name: 'supervisor_inbox', idle: true }); }
  assert.strictEqual(act.recent().length, 0, 'nothing is printed for good yet');
  assert.strictEqual(seen.at(-1).text, 'waiting for supervisor work ×5');
  assert.ok(seen.every((e) => e.open));
  t += 10_000;
  act.publish({ name: 'read_file', project: 'p' });
  const closed = act.recent();
  assert.strictEqual(closed.length, 1);
  assert.strictEqual(closed[0].text, 'waiting for supervisor work ×5');
  assert.strictEqual(closed[0].open, false);
});
