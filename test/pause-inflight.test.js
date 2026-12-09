'use strict';
require('./_env');
// Item 3: pause is enforced at the MCP door, but a call that was already past the door (waiting for an approval, or
// running) must not act after the owner paused. Real supervisor, real tools, real child processes.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createJail } = require('../lib/jail');
const { createTools } = require('../lib/tools');
const { createSupervisor } = require('../lib/supervisor');
const { BASE_DENY, SETTING_DEFAULTS: DEFAULTS } = require('../lib/config');

function setup(policy = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-pause-'));
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(root, 'touch.js'), "require('fs').writeFileSync('ran.txt','x')");
  fs.writeFileSync(path.join(root, 'hang.js'), 'setTimeout(()=>{},60000)');
  fs.writeFileSync(path.join(root, 'say.js'), 'console.log(42)');
  const config = { ...DEFAULTS, project: root, deny: [...BASE_DENY], tasks: {}, sandbox: 'off', policy, commands: { allow: [], deny: [] } };
  const supervisor = createSupervisor({ stateFile: path.join(root, '..', `nb-sup-${path.basename(root)}.json`) });
  let release;
  const gateOpen = new Promise((r) => { release = r; });
  const approve = async () => { await gateOpen; return true; };
  const approveCommand = async () => { await gateOpen; return 'once'; };
  const tools = createTools({ jail: createJail(root, config.deny), config, approve, approveCommand, log: () => {}, supervisor });
  return { root, tools, supervisor, release, done: () => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } };
}
const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const node = JSON.stringify(process.execPath);

test('pause while an approval is pending: approving afterwards does not run the command', async () => {
  const e = setup();
  try {
    const marker = path.join(e.root, 'ran.txt');
    const call = e.tools.call('run_command', { command: `${node} touch.js` });
    await tick(200);
    e.supervisor.ownerPause('stop');
    e.release();
    const r = await call;
    assert.ok(r.isError, r.text);
    assert.match(r.text, /Paused by owner/);
    await tick(300);
    assert.ok(!fs.existsSync(marker), 'the command must not have run after the pause');
  } finally { e.done(); }
});

test('pause while a write approval is pending: approving afterwards does not write', async () => {
  const e = setup({ edit: 'ask' });
  try {
    const call = e.tools.call('write_file', { path: 'new.txt', content: 'hello' });
    await tick(200);
    e.supervisor.ownerPause('stop');
    e.release();
    const r = await call;
    assert.ok(r.isError, r.text);
    assert.match(r.text, /Paused by owner/);
    assert.ok(!fs.existsSync(path.join(e.root, 'new.txt')), 'no file may be written after the pause');
  } finally { e.done(); }
});

test('pause while a command is running: it is terminated and its result is withheld', async () => {
  const e = setup({ command: 'auto' });
  e.release();
  try {
    const start = Date.now();
    const call = e.tools.call('run_command', { command: `${node} hang.js`, timeoutSec: 120 });
    await tick(800);
    e.supervisor.ownerPause('stop');
    const r = await call;
    assert.ok(Date.now() - start < 20_000, 'a paused session must not wait out the command');
    assert.ok(r.isError, r.text);
    assert.match(r.text, /Paused by owner/);
    assert.doesNotMatch(r.text, /exited with code/);
  } finally { e.done(); }
});

test('without a pause nothing changes: approved write and command go through', async () => {
  const e = setup({ edit: 'ask' });
  e.release();
  try {
    assert.ok(!(await e.tools.call('write_file', { path: 'ok.txt', content: 'hi' })).isError);
    assert.strictEqual(fs.readFileSync(path.join(e.root, 'ok.txt'), 'utf8'), 'hi');
    const r = await e.tools.call('run_command', { command: `${node} say.js` });
    assert.match(r.text, /exited with code 0/);
    assert.match(r.text, /42/);
  } finally { e.done(); }
});
