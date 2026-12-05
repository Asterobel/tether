'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWorkspace } = require('../lib/workspace');
const { buildProjects, BASE_DENY, DEFAULTS, loadConfig } = require('../lib/config');

function folder(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-ws-'));
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); }
  return root;
}
const project = (name, root, extra = {}) => ({ name, path: root, description: '', deny: [...BASE_DENY], tasks: {}, readOnly: false, ...extra });

function workspace(projects, approve = async () => true) {
  return createWorkspace({ config: { ...DEFAULTS, projects }, approve, log: () => {} });
}

test('one project: "project" is optional', async () => {
  const ws = workspace([project('solo', folder({ 'a.txt': 'alpha' }))]);
  assert.match((await ws.call('read_file', { path: 'a.txt' })).text, /alpha/);
  assert.match((await ws.call('read_file', { project: 'solo', path: 'a.txt' })).text, /alpha/);
  const read = ws.list().find((t) => t.name === 'read_file');
  assert.deepStrictEqual(read.inputSchema.required, ['path']);
});

test('several projects: calls are routed and isolated', async () => {
  const one = folder({ 'a.txt': 'from one' });
  const two = folder({ 'a.txt': 'from two', 'secret.txt': 's' });
  const ws = workspace([project('one', one), project('two', two, { deny: [...BASE_DENY, 'secret.txt'], readOnly: true, description: 'docs' })]);
  assert.match((await ws.call('read_file', { project: 'one', path: 'a.txt' })).text, /from one/);
  assert.match((await ws.call('read_file', { project: 'two', path: 'a.txt' })).text, /from two/);
  assert.match((await ws.call('read_file', { path: 'a.txt' })).text, /Say which project: one, two/);
  assert.match((await ws.call('read_file', { project: 'nope', path: 'a.txt' })).text, /Unknown project/);
  assert.match((await ws.call('read_file', { project: 'two', path: 'secret.txt' })).text, /deny list/);
  // A path cannot climb from one project into another.
  assert.match((await ws.call('read_file', { project: 'one', path: path.relative(one, path.join(two, 'a.txt')) })).text, /outside/);
  // Read-only is per project: writes work in "one", not in "two".
  assert.ok(!(await ws.call('write_file', { project: 'one', path: 'b.txt', content: 'x' })).isError);
  assert.match((await ws.call('write_file', { project: 'two', path: 'b.txt', content: 'x' })).text, /not available for project "two" \(read-only\)/);
  assert.ok(!fs.existsSync(path.join(two, 'b.txt')));
  const read = ws.list().find((t) => t.name === 'read_file');
  assert.deepStrictEqual(read.inputSchema.required, ['project', 'path']);
  const listed = (await ws.call('list_projects', {})).text;
  assert.match(listed, /one\n/);
  assert.match(listed, /two \(read-only\) — docs/);
});

test('tasks belong to their project and share one job queue', async () => {
  const ws = workspace([
    project('a', folder({}), { tasks: { hi: { command: 'node -e "console.log(\'A-ran\')"' } } }),
    project('b', folder({})),
  ]);
  const r = await ws.call('run_task', { project: 'a', name: 'hi' });
  assert.match(r.text, /A-ran/);
  assert.match((await ws.call('run_task', { project: 'b', name: 'hi' })).text, /not available for project "b"/);
  assert.match((await ws.call('task_status', { job_id: 'job1' })).text, /A-ran/);
});

test('config: projects map, shorthand and --project selection', () => {
  const one = folder({});
  const two = folder({});
  const cfg = { ...DEFAULTS, deny: ['global-deny'], projects: { one: { path: one, deny: ['own-deny'], tasks: { t: { command: 'x' } } }, two } };
  const all = buildProjects(cfg);
  assert.deepStrictEqual(all.map((p) => p.name), ['one', 'two']);
  assert.ok(all[0].deny.includes('global-deny') && all[0].deny.includes('own-deny') && all[0].deny.includes('.git'));
  assert.ok(!all[1].deny.includes('own-deny'));
  assert.deepStrictEqual(buildProjects(cfg, ['two']).map((p) => p.name), ['two']);
  assert.deepStrictEqual(buildProjects(cfg, [one]).map((p) => p.name), ['one'], 'a configured folder keeps its name and tasks');
  const adhoc = folder({});
  const picked = buildProjects(cfg, [adhoc]);
  assert.strictEqual(picked[0].path, adhoc);
  assert.deepStrictEqual(picked[0].tasks, {});
  assert.throws(() => buildProjects(cfg, ['missing-name']), /not a configured project/);
  assert.strictEqual(buildProjects({ ...DEFAULTS, project: one, tasks: { t: { command: 'x' } } })[0].tasks.t.command, 'x');
});

test('config file: refuses home folder and duplicate folders', () => {
  const dir = folder({});
  const write = (obj) => { const f = path.join(dir, 'c.json'); fs.writeFileSync(f, JSON.stringify(obj)); return f; };
  assert.throws(() => loadConfig(['--config', write({ projects: { home: os.homedir() } }), '--tunnel', 'none']), /home folder/);
  const p = folder({});
  assert.throws(() => loadConfig(['--config', write({ projects: { a: p, b: p } }), '--tunnel', 'none']), /listed twice/);
  assert.strictEqual(loadConfig(['--config', write({ projects: { a: p } }), '--tunnel', 'none']).projects[0].name, 'a');
});
