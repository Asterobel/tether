'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createWorkspace, createRegistry } = require('../lib/workspace');
const { loadSettings, resolveProjects, SETTING_DEFAULTS } = require('../lib/config');

function folder(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-ws-'));
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); }
  return root;
}
function configFile(obj) {
  const f = path.join(folder(), 'config.json');
  fs.writeFileSync(f, JSON.stringify(obj));
  return f;
}
function workspace(cfgObj, { approve = async () => true, flags = [] } = {}) {
  const file = configFile(cfgObj);
  const settings = loadSettings(['--config', file, '--tunnel', 'none', ...flags]);
  const registry = createRegistry(settings);
  return { ws: createWorkspace({ settings, approve, log: () => {}, registry }), registry, file, settings };
}

test('one project: "project" is optional', async () => {
  const { ws } = workspace({ projects: { solo: folder({ 'a.txt': 'alpha', 'b.txt': 'beta' }) } });
  assert.match((await ws.call('read_file', { path: 'a.txt' })).text, /alpha/);
  assert.match((await ws.call('read_file', { project: 'solo', path: 'a.txt' })).text, /alpha/);
  assert.match((await ws.call('read_file', { files: [{ path: 'a.txt' }, { path: 'b.txt' }] })).text, /alpha[\s\S]*beta/);
  // read_file accepts either "path" or "files" (no oneOf/anyOf for Gemini schema compatibility), while write_file keeps required path+content
  const readSchema = ws.list().find((t) => t.name === 'read_file').inputSchema;
  assert.strictEqual(readSchema.required, undefined);
  assert.strictEqual(readSchema.oneOf, undefined);
  assert.strictEqual(readSchema.anyOf, undefined);
  assert.deepStrictEqual(readSchema.properties.files.items.required, ['path']);
  assert.deepStrictEqual(ws.list().find((t) => t.name === 'write_file').inputSchema.required, ['path', 'content']);
  assert.deepStrictEqual(ws.list().find((t) => t.name === 'delete_file').inputSchema.required, ['path']);
  assert.deepStrictEqual(ws.list().find((t) => t.name === 'task_status').inputSchema.required, ['job_id']);
});

test('read_file schema & runtime guards: neither, ambiguous both, empty batch, and per-item isolation', async () => {
  const one = folder({ 'a.txt': 'from one', '.env': 'SECRET=1' });
  const two = folder({ 'b.txt': 'from two' });
  const { ws } = workspace({ active: 'one', projects: { one, two: { path: two, readOnly: true } } });

  // Neither path nor files is rejected
  const neither = await ws.call('read_file', { project: 'one' });
  assert.strictEqual(neither.isError, true);
  assert.match(neither.text, /Missing argument "path"/);

  // Ambiguous request with both path and files is rejected explicitly and deterministically
  const both = await ws.call('read_file', { project: 'one', path: 'a.txt', files: [{ path: 'a.txt' }] });
  assert.strictEqual(both.isError, true);
  assert.match(both.text, /not both/);

  // Top-level single-file options paired with files are also rejected
  const mixed = await ws.call('read_file', { project: 'one', offset: 2, files: [{ path: 'a.txt' }] });
  assert.strictEqual(mixed.isError, true);
  assert.match(mixed.text, /not both/);

  // Empty batch is rejected
  const empty = await ws.call('read_file', { project: 'one', files: [] });
  assert.strictEqual(empty.isError, true);
  assert.match(empty.text, /at least 1 item/);

  // Every batched item independently enforces deny list and project jail containment
  const batch = await ws.call('read_file', {
    project: 'one',
    files: [
      { path: 'a.txt' },
      { path: '.env' },
      { path: path.relative(one, path.join(two, 'b.txt')) },
    ],
  });
  assert.strictEqual(Boolean(batch.isError), false);
  assert.match(batch.text, /from one/);
  assert.match(batch.text, /\.env \[ERROR\]:.*deny list/);
  assert.match(batch.text, /b\.txt \[ERROR\]:.*outside/);
  assert.doesNotMatch(batch.text, /SECRET|from two/);
});

test('several projects: calls are routed and isolated, read-only is per project', async () => {
  const one = folder({ 'a.txt': 'from one' });
  const two = folder({ 'a.txt': 'from two', 'secret.txt': 's' });
  const { ws } = workspace({ active: 'one', projects: { one, two: { path: two, deny: ['secret.txt'], readOnly: true, description: 'docs' } } });
  assert.match((await ws.call('read_file', { project: 'one', path: 'a.txt' })).text, /from one/);
  assert.match((await ws.call('read_file', { project: 'TWO', path: 'a.txt' })).text, /from two/, 'names match case-insensitively');
  assert.match((await ws.call('read_file', { path: 'a.txt' })).text, /Say which project: one, two/);
  assert.match((await ws.call('read_file', { project: 'nope', path: 'a.txt' })).text, /Unknown project/);
  assert.match((await ws.call('read_file', { project: 'two', path: 'secret.txt' })).text, /deny list/);
  assert.match((await ws.call('read_file', { project: 'one', path: path.relative(one, path.join(two, 'a.txt')) })).text, /outside/);
  assert.ok(!(await ws.call('write_file', { project: 'one', path: 'b.txt', content: 'x' })).isError);
  assert.match((await ws.call('write_file', { project: 'two', path: 'b.txt', content: 'x' })).text, /not available for project "two" \(read-only\)/);
  assert.ok(!fs.existsSync(path.join(two, 'b.txt')));
  assert.deepStrictEqual(ws.list().find((t) => t.name === 'read_file').inputSchema.required, ['project']);
  assert.deepStrictEqual(ws.list().find((t) => t.name === 'write_file').inputSchema.required, ['project', 'path', 'content']);
  assert.deepStrictEqual(ws.list().find((t) => t.name === 'delete_file').inputSchema.required, ['project', 'path']);
  const listed = (await ws.call('list_projects', {})).text;
  assert.match(listed, /two \(read-only\) — docs/);
  assert.doesNotMatch(listed, new RegExp(path.basename(one)), 'absolute folders are not revealed to the model');
});

test('projects added to the config file appear without a restart', async () => {
  const { ws, registry, file } = workspace({ projects: { first: folder({ 'a.txt': '1' }) } });
  const later = folder({ 'b.txt': 'later' });
  fs.writeFileSync(file, JSON.stringify({ projects: { first: folder(), second: later } }));
  registry.refresh();
  assert.match((await ws.call('read_file', { project: 'second', path: 'b.txt' })).text, /later/);
});

test('workspaces share every subfolder, including new ones; explicit projects keep their settings', async () => {
  const parent = folder({ 'alpha/a.txt': 'A', 'beta/b.txt': 'B', '.hidden/x.txt': 'x', 'node_modules/m.js': 'm', 'loose.txt': 'not a project' });
  const { ws, registry } = workspace({ workspaces: [parent], projects: { 'beta-ro': { path: path.join(parent, 'beta'), readOnly: true } } });
  const names = () => registry.refresh().projects.map((p) => p.name).sort();
  assert.deepStrictEqual(names(), ['alpha', 'beta-ro']);
  fs.mkdirSync(path.join(parent, 'gamma'));
  fs.writeFileSync(path.join(parent, 'gamma/g.txt'), 'G');
  assert.deepStrictEqual(names(), ['alpha', 'beta-ro', 'gamma']);
  assert.match((await ws.call('read_file', { project: 'gamma', path: 'g.txt' })).text, /G/);
  assert.match((await ws.call('write_file', { project: 'beta-ro', path: 'n.txt', content: 'x' })).text, /read-only/);
});

test('detected tasks: package.json scripts appear and need approval; configured tasks win', async () => {
  const root = folder({ 'package.json': JSON.stringify({ scripts: { hello: 'node -e "console.log(\'from-script\')"', 'bad name; rm -rf': 'x', pretest: 'x' } }) });
  const prompts = [];
  const { ws } = workspace({ projects: { app: { path: root, tasks: { custom: 'node -e "console.log(1)"' } } } }, { approve: async (t) => { prompts.push(t); return true; } });
  const listed = (await ws.call('list_tasks', { project: 'app' })).text;
  assert.match(listed, /npm:hello/);
  assert.match(listed, /custom: .*\(configured by owner\)/);
  assert.doesNotMatch(listed, /bad name|pretest/);
  const r = await ws.call('run_task', { project: 'app', name: 'npm:hello' });
  assert.match(r.text, /from-script/);
  assert.match(prompts[0], /Runs project script → hello: node -e/, 'approval shows the script body');
  const off = workspace({ projects: { app: { path: root, autoTasks: false } } }).ws;
  assert.match((await off.call('list_tasks', {})).text, /No tasks found/);
});

test('CLI and share read-only restrictions survive every active project transition', (t) => {
  const parent = folder({ 'alpha/file': '', 'beta/file': '' });
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  for (const source of ['projects', 'workspaces']) {
    for (const readOnly of [false, true]) {
      for (const cli of [false, true]) {
        for (const active of ['alpha', 'beta']) {
          const cfg = source === 'projects'
            ? { active, projects: { alpha: { path: path.join(parent, 'alpha'), readOnly }, beta: path.join(parent, 'beta') } }
            : { active, workspaces: [{ path: parent, readOnly }] };
          const { registry } = workspace(cfg, { flags: cli ? ['--read-only'] : [] });
          const p = registry.current().projects.find(x => x.name === 'alpha');
          assert.strictEqual(p.explicitReadOnly, cli || readOnly);
          assert.strictEqual(p.inactive, active !== 'alpha');
          assert.strictEqual(p.readOnly, cli || readOnly || active !== 'alpha');
        }
      }
    }
  }
});

test('tasks share one job queue across projects', async () => {
  const cfg = { active: 'a', projects: { a: { path: folder(), tasks: { hi: 'node -e "console.log(\'A-ran\')"' } }, b: folder() } };
  const { ws, registry, file } = workspace(cfg);
  assert.match((await ws.call('run_task', { project: 'a', name: 'hi' })).text, /A-ran/);
  fs.writeFileSync(file, JSON.stringify({ ...cfg, active: 'b' })); // `tether use b`: b is now the one that can run tasks
  registry.refresh();
  assert.match((await ws.call('run_task', { project: 'b', name: 'hi' })).text, /Unknown task/);
  assert.match((await ws.call('task_status', { job_id: 'job1' })).text, /A-ran/);
  assert.strictEqual((await ws.call('task_status', { project: 'b', job_id: 'job1' })).isError, true, 'cross-project job lookup refused');
  fs.writeFileSync(file, JSON.stringify({ active: 'b', projects: { a: folder(), b: cfg.projects.b } }));
  registry.refresh();
  assert.strictEqual((await ws.call('task_status', { job_id: 'job1' })).isError, true, 'replacement root cannot inherit job output');
  fs.writeFileSync(file, JSON.stringify({ active: 'b', projects: { a: { ...cfg.projects.a, readOnly: true }, b: cfg.projects.b } }));
  registry.refresh();
  assert.strictEqual((await ws.call('task_status', { job_id: 'job1' })).isError, true, 'explicit read-only blocks task output');
  fs.writeFileSync(file, JSON.stringify({ active: 'b', projects: { b: cfg.projects.b } }));
  registry.refresh();
  assert.strictEqual((await ws.call('task_status', { job_id: 'job1' })).isError, true, 'removed project blocks task output');
});

test('no projects yet: the model is told how to ask for one', async () => {
  const { ws } = workspace({});
  assert.match((await ws.call('list_projects', {})).text, /tether add/);
  assert.match((await ws.call('read_file', { path: 'x' })).text, /tether add/);
});

test('config: bad entries are skipped and reported, never fatal', () => {
  const ok = folder();
  const { projects, errors } = resolveProjects({
    projects: { good: ok, 'bad name!': ok, missing: path.join(ok, 'nope'), home: os.homedir(), dup: ok, notask: { path: folder(), tasks: { 'x y': 'z' } } },
    workspaces: [path.join(ok, 'not-here')],
  }, { ...SETTING_DEFAULTS });
  assert.deepStrictEqual(projects.map((p) => p.name).sort(), ['good', 'notask']);
  const text = errors.join('\n');
  for (const want of [/bad name!/, /missing.*not found/, /home folder/, /dup.*already shared/, /task name "x y"/, /workspace .*not found/]) assert.match(text, want);
});

test('config: --project picks by name or folder, or shares a folder ad hoc', () => {
  const one = folder();
  const adhoc = folder();
  const file = configFile({ projects: { one } });
  const pick = (...items) => resolveProjects(JSON.parse(fs.readFileSync(file, 'utf8')), loadSettings(['--config', file, ...items.flatMap((i) => ['--project', i])])).projects;
  assert.deepStrictEqual(pick('one').map((p) => p.name), ['one']);
  assert.deepStrictEqual(pick(one).map((p) => p.name), ['one']);
  const picked = pick(adhoc);
  assert.strictEqual(picked.length, 1);
  assert.strictEqual(picked[0].path, path.resolve(adhoc));
  assert.deepStrictEqual(picked[0].tasks, {});
});
