'use strict';
require('./_env');
// Report channel: Gemini sends task results back through supervisor_inbox({ report, reply_to }).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const supLib = require('../lib/supervisor');
const { createTools } = require('../lib/tools');
const { createMcp } = require('../lib/mcp');
const { createJail } = require('../lib/jail');
const { SETTING_DEFAULTS } = require('../lib/config');

const tmp = (p = 'tether-rep-') => fs.mkdtempSync(path.join(os.tmpdir(), p));
const tick = () => new Promise((r) => setImmediate(r));
const mk = (extra = {}) => {
  const dir = tmp();
  const actions = [];
  const sup = supLib.createSupervisor({ stateFile: path.join(dir, 'supervisor.json'), getContext: () => ({ sessionId: 'main' }), onAction: (k, d) => actions.push([k, d]), ...extra });
  return { dir, sup, actions };
};

test('stores a report, writes the file under the temp home, counts as an activity action', () => {
  const { dir, sup, actions } = mk();
  sup.addMessage('do x');
  const text = sup.handleInbox({ report: 'all done\nsecond line', reply_to: 'm1' });
  assert.match(text, /report r1 received/);
  const [r] = sup.listReports();
  assert.deepStrictEqual([r.id, r.replyTo, r.size, r.first], ['r1', 'm1', 20, 'all done']);
  const file = path.join(dir, 'reports', 'main', 'r1.md');
  const raw = fs.readFileSync(file, 'utf8');
  assert.match(raw.split('\n')[0], /^# report r1 \| reply_to m1 \| \d{4}-\d\d-\d\dT/);
  assert.ok(raw.endsWith('all done\nsecond line\n'));
  assert.ok(file.startsWith(os.tmpdir()) && !file.startsWith(path.join(os.homedir(), '.tether')));
  assert.deepStrictEqual(actions.at(-1), ['report', 'r1 → m1 (20 chars)']);
  assert.strictEqual(sup.getReport('r1').text, 'all done\nsecond line');
});

test('a restart continues numbering instead of overwriting earlier report files', () => {
  const { dir, sup } = mk();
  sup.addReport('first');
  const again = supLib.createSupervisor({ stateFile: path.join(dir, 'supervisor.json'), getContext: () => ({ sessionId: 'main' }) });
  assert.strictEqual(again.addReport('second').id, 'r2');
  assert.match(fs.readFileSync(path.join(dir, 'reports', 'main', 'r1.md'), 'utf8'), /first/);
});

test('rejects empty and over-limit text; exactly 60000 is accepted', () => {
  const { sup } = mk();
  assert.throws(() => sup.handleInbox({ report: '   ' }), /report is empty/);
  assert.throws(() => sup.handleInbox({ report: 'x'.repeat(60001) }), /exceeds 60000/);
  assert.match(sup.handleInbox({ report: 'x'.repeat(60000) }), /report r1 received/);
  assert.strictEqual(sup.listReports().length, 1);
});

test('memory is capped but the file stays readable; unknown reply_to is stored with a note', () => {
  const { sup } = mk();
  for (let i = 0; i < 105; i++) sup.addReport(`n${i}`);
  assert.strictEqual(sup.listReports().length, 100);
  assert.strictEqual(sup.listReports()[0].id, 'r6');
  assert.strictEqual(sup.getReport('r1').text, 'n0'); // from disk
  const out = sup.handleInbox({ report: 'x', reply_to: 'm99' });
  assert.match(out, /report r106 received.*m99 is not a note or ticket id/);
  assert.strictEqual(sup.getReport('r106').replyTo, 'm99');
});

test('report inside a wait_s call is filed first, then the call waits as usual', async () => {
  const { sup } = mk();
  const p = sup.waitForWork({ report: 'result A', reply_to: 'm1', wait_s: 45 });
  await tick();
  assert.strictEqual(sup.waiterCount(), 1);
  assert.strictEqual(sup.listReports().length, 1, 'filed before waiting');
  sup.addMessage('next task');
  const text = await p;
  assert.match(text, /report r1 received[\s\S]*next task[\s\S]*wait_s 45/);
});

test('while paused a report is accepted and the loop text still says paused', async () => {
  const { sup } = mk();
  sup.ownerPause('lunch');
  const text = await sup.waitForWork({ report: 'late result', wait_s: 45 });
  assert.match(text, /report r1 received/);
  assert.match(text, /\[Paused: stop now/);
  assert.match(sup.handleInbox({ report: 'again' }), /Paused by owner[\s\S]*report r2 received/);
});

test('through MCP: schema has report and reply_to, empty report is a tool error', async () => {
  const { sup } = mk();
  const root = tmp('tether-rep-root-');
  const tools = createTools({ jail: createJail(root, []), config: { ...SETTING_DEFAULTS, tasks: {}, getTasks: () => ({}) }, approve: async () => true, log: () => {}, supervisor: sup });
  const mcp = createMcp({ tools, serverInfo: { name: 't', version: '0' }, supervisor: sup });
  const call = (name, args) => mcp.handle(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }), {});
  const list = await mcp.handle(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), {});
  const t = list.body.result.tools.find((x) => x.name === 'supervisor_inbox');
  assert.strictEqual(t.inputSchema.properties.report.maxLength, 60000);
  assert.ok(t.inputSchema.properties.reply_to);
  assert.match(t.description, /set report to the result/);
  const ok = await call('supervisor_inbox', { report: 'done', reply_to: 'm1', wait_s: 0 });
  assert.match(ok.body.result.content[0].text, /report r1 received/);
  const bad = await call('supervisor_inbox', { report: '  ' });
  assert.strictEqual(bad.body.result.isError, true);
  assert.match(bad.body.result.content[0].text, /report is empty/);
});

function rawReq({ port, method = 'GET', path: reqPath, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let json = null; try { json = JSON.parse(text); } catch {} resolve({ status: res.statusCode, json }); });
    });
    req.on('error', reject);
    req.end();
  });
}

test('HTTP: /reports routes are behind every guard; authorised requests list and fetch', async () => {
  const { sup } = mk();
  const { port, token } = await sup.listen(0);
  try {
    sup.addReport('line one\nline two', undefined);
    const ok = { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}`, [supLib.CUSTOM_HEADER]: supLib.CUSTOM_HEADER_VALUE };
    for (const p of ['/reports', '/reports/r1']) {
      assert.strictEqual((await rawReq({ port, path: p, headers: { Host: ok.Host, [supLib.CUSTOM_HEADER]: supLib.CUSTOM_HEADER_VALUE } })).status, 401, 'no token');
      assert.strictEqual((await rawReq({ port, path: p, headers: { ...ok, Authorization: 'Bearer wrong' } })).status, 401);
      assert.strictEqual((await rawReq({ port, path: p, headers: { Host: ok.Host, Authorization: ok.Authorization } })).status, 403, 'no custom header');
      assert.strictEqual((await rawReq({ port, path: p, headers: { ...ok, Origin: 'https://x.example' } })).status, 403);
      assert.strictEqual((await rawReq({ port, path: p, headers: { ...ok, Host: 'evil.example:80' } })).status, 421);
    }
    const list = await rawReq({ port, path: '/reports?since=0', headers: ok });
    assert.strictEqual(list.status, 200);
    assert.strictEqual(list.json.reports[0].first, 'line one');
    assert.strictEqual((await rawReq({ port, path: '/reports?since=1', headers: ok })).json.reports.length, 0);
    const one = await rawReq({ port, path: '/reports/r1', headers: ok });
    assert.strictEqual(one.json.text, 'line one\nline two');
    assert.strictEqual((await rawReq({ port, path: '/reports/r9', headers: ok })).status, 404);
    assert.strictEqual((await rawReq({ port, method: 'POST', path: '/reports', headers: ok })).status, 404);
  } finally { await sup.close(); }
});

test('CLI formatting source: tether supervise reports|report print list and full text', async () => {
  // Drives the real CLI against a standalone supervisor listening on a descriptor in a throwaway TETHER_HOME.
  const home = tmp('tether-rep-home-');
  const stateFile = path.join(home, 'supervisor.json');
  const sup = supLib.createSupervisor({ stateFile, getContext: () => ({ sessionId: 'main' }) });
  await sup.listen(0);
  try {
    sup.addReport('Tests pass\nall 12 green', 'm4');
    const { execFile } = require('node:child_process');
    const run = (...args) => new Promise((resolve) => execFile(process.execPath, [path.join(__dirname, '..', 'tether.js'), 'supervise', ...args], { env: { ...process.env, TETHER_HOME: home }, encoding: 'utf8', timeout: 30000 }, (e, o, se) => resolve({ code: e ? e.code : 0, out: `${o}${se}` })));
    const list = await run('reports');
    assert.match(list.out, /r1\s+reply_to=m4\s+\S+\s+23 chars\s+Tests pass/);
    assert.match((await run('reports', '--since', '1')).out, /No reports/);
    const one = await run('report', 'r1');
    assert.match(one.out, /Tests pass\nall 12 green/);
    assert.notStrictEqual((await run('report', 'r7')).code, 0);
  } finally { await sup.close(); }
});
