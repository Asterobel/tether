'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createJail } = require('../lib/jail');
const { createTools, filterDiff } = require('../lib/tools');
const { BASE_DENY, SETTING_DEFAULTS: DEFAULTS } = require('../lib/config');

function setup(overrides = {}, approveAnswer = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-tools-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src/App.java'), 'class App {\n  int a = 1;\n  int b = 1;\n}\n');
  fs.writeFileSync(path.join(root, 'crlf.txt'), 'one\r\ntwo\r\nthree\r\n');
  fs.writeFileSync(path.join(root, '.env'), 'TOKEN=abc');
  fs.writeFileSync(path.join(root, 'bin.dat'), Buffer.from([1, 0, 2, 3]));
  const config = { ...DEFAULTS, project: root, deny: [...BASE_DENY], tasks: {}, ...overrides };
  const events = [];
  const tools = createTools({ jail: createJail(root, config.deny), config, approve: async () => approveAnswer, log: (...e) => events.push(e) });
  return { root, tools, events };
}

test('read_file numbers lines and pages', async () => {
  const { tools } = setup();
  const r = await tools.call('read_file', { path: 'src/App.java', offset: 2, limit: 2 });
  assert.ok(!r.isError, r.text);
  assert.match(r.text, /lines 2-3 of 5/);
  assert.match(r.text, /^2\t {2}int a = 1;$/m);
});

test('denied, binary and outside files are not readable', async () => {
  const { tools } = setup();
  assert.match((await tools.call('read_file', { path: '.env' })).text, /deny list/);
  assert.match((await tools.call('read_file', { path: 'bin.dat' })).text, /Binary/);
  assert.match((await tools.call('read_file', { path: '../x' })).text, /outside/);
});

test('arguments are checked against the schema', async () => {
  const { tools } = setup();
  assert.match((await tools.call('read_file', {})).text, /Missing argument "path"/);
  assert.match((await tools.call('read_file', { path: 1 })).text, /must be a string/);
  assert.match((await tools.call('read_file', { path: 'a', evil: true })).text, /Unknown argument/);
  assert.match((await tools.call('read_file', { path: 'a', limit: 99999 })).text, /at most/);
  assert.ok((await tools.call('no_such_tool', {})).unknown);
});

test('edit_file needs a unique match, and handles CRLF files', async () => {
  const { root, tools } = setup();
  assert.match((await tools.call('edit_file', { path: 'src/App.java', old_text: '= 1;', new_text: '= 2;' })).text, /occurs 2 times/);
  assert.ok(!(await tools.call('edit_file', { path: 'src/App.java', old_text: 'int a = 1;', new_text: 'int a = $&2;' })).isError);
  assert.match(fs.readFileSync(path.join(root, 'src/App.java'), 'utf8'), /int a = \$&2;/); // replacement is literal
  assert.ok(!(await tools.call('edit_file', { path: 'crlf.txt', old_text: 'one\ntwo', new_text: 'uno\ndos' })).isError);
  assert.strictEqual(fs.readFileSync(path.join(root, 'crlf.txt'), 'utf8'), 'uno\r\ndos\r\nthree\r\n');
  assert.match((await tools.call('edit_file', { path: 'src/App.java', old_text: 'missing', new_text: 'x' })).text, /not found/);
});

test('write_file creates folders, refuses denied paths, honours read-only mode', async () => {
  const { root, tools } = setup();
  assert.ok(!(await tools.call('write_file', { path: 'new/deep/file.txt', content: 'hi' })).isError);
  assert.strictEqual(fs.readFileSync(path.join(root, 'new/deep/file.txt'), 'utf8'), 'hi');
  assert.match((await tools.call('write_file', { path: '.env', content: 'x' })).text, /deny list/);
  assert.match((await tools.call('write_file', { path: '.git/hooks/pre-commit', content: 'x' })).text, /deny list/);
  const ro = setup({ readOnly: true });
  assert.ok((await ro.tools.call('write_file', { path: 'a.txt', content: 'x' })).unknown, 'write tools are hidden in read-only mode');
  assert.ok(!ro.tools.list().some((t) => t.name === 'write_file'));
});

test('search finds literal text and skips denied files', async () => {
  const { tools } = setup();
  const r = await tools.call('search', { query: 'int a' });
  assert.match(r.text, /src\/App\.java:2:/);
  assert.match((await tools.call('search', { query: 'TOKEN' })).text, /No matches/);
  assert.match((await tools.call('search', { query: '(', regex: true })).text, /Bad regular expression/);
  assert.match((await tools.call('search', { query: 'int', glob: '**/*.txt' })).text, /No matches/);
});

test('list_dir hides denied entries', async () => {
  const { tools } = setup();
  const r = await tools.call('list_dir', { depth: 2 });
  assert.match(r.text, /src\/App\.java/);
  assert.doesNotMatch(r.text, /\.env/);
});

test('delete_file deletes files only', async () => {
  const { root, tools } = setup();
  assert.match((await tools.call('delete_file', { path: 'src' })).text, /Only files/);
  assert.ok(!(await tools.call('delete_file', { path: 'crlf.txt' })).isError);
  assert.ok(!fs.existsSync(path.join(root, 'crlf.txt')));
});

test('tasks run only when configured and approved', async () => {
  const none = setup();
  assert.match((await none.tools.call('run_task', { name: 'x' })).text, /Unknown task/);
  const tasks = { hello: { command: 'node -e "console.log(41+1)"' } };
  const yes = setup({ tasks });
  const r = await yes.tools.call('run_task', { name: 'hello' });
  assert.match(r.text, /exited with code 0/);
  assert.match(r.text, /42/);
  assert.match((await yes.tools.call('run_task', { name: 'toString' })).text, /Unknown task/);
  const no = setup({ tasks }, false);
  assert.match((await no.tools.call('run_task', { name: 'hello' })).text, /declined/);
});

test('git tools work and hide denied files', async (t) => {
  const { root, tools } = setup();
  try { execFileSync('git', ['init', '-q'], { cwd: root }); } catch { t.skip('git not available'); return; }
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: root });
  g('add', '-f', '.'); g('commit', '-qm', 'init');
  fs.writeFileSync(path.join(root, 'src/App.java'), 'changed\n');
  fs.writeFileSync(path.join(root, '.env'), 'TOKEN=changed');
  const diff = await tools.call('git_diff', {});
  assert.match(diff.text, /changed/);
  assert.doesNotMatch(diff.text, /TOKEN/);
  const status = await tools.call('git_status', {});
  assert.match(status.text, /src\/App\.java/);
  assert.doesNotMatch(status.text, /\.env/);
  assert.match((await tools.call('git_log', { count: 1 })).text, /init/);
});

test('filterDiff drops whole sections for denied paths', () => {
  const jail = { isDenied: (p) => p === '.env' };
  const diff = 'diff --git a/.env b/.env\n+SECRET\ndiff --git a/a.txt b/a.txt\n+ok';
  assert.strictEqual(filterDiff(diff, jail), 'diff --git a/a.txt b/a.txt\n+ok');
});

test('task approval fails closed: a missing approveTasks setting still asks', async () => {
  const { tools } = setup({ approveTasks: undefined, tasks: { hello: { command: 'node -e "1"' } } }, false);
  assert.match((await tools.call('run_task', { name: 'hello' })).text, /declined/);
});
