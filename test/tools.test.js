'use strict';
require('./_env');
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

// Git identity for commits made by the tools (git() inherits process.env).
function gitRepo(t, overrides, approveAnswer = true) {
  Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
  const s = setup(overrides, approveAnswer);
  try { execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: s.root }); } catch { t.skip('git not available'); return null; }
  s.g = (...a) => execFileSync('git', a, { cwd: s.root, encoding: 'utf8' });
  s.g('add', 'src', 'crlf.txt'); s.g('commit', '-qm', 'init');
  return s;
}

test('branch tools create, list and switch branches', async (t) => {
  const s = gitRepo(t); if (!s) return;
  assert.match((await s.tools.call('git_create_branch', { name: 'perf/storage-engine-v2' })).text, /Created/);
  assert.match((await s.tools.call('git_branches', {})).text, /\* perf\/storage-engine-v2/);
  assert.match((await s.tools.call('git_create_branch', { name: 'perf/storage-engine-v2' })).text, /Already on branch/);
  assert.match((await s.tools.call('git_switch_branch', { name: 'main' })).text, /Switched/);
  assert.equal(s.g('branch', '--show-current').trim(), 'main');
  assert.match((await s.tools.call('git_create_branch', { name: 'perf/storage-engine-v2' })).text, /already exists.*git_switch_branch/);
  for (const bad of ['-f', 'a..b', 'x/', 'has space', 'x.lock']) assert.ok((await s.tools.call('git_create_branch', { name: bad })).isError, bad);
  assert.match((await s.tools.call('git_switch_branch', { name: 'nope' })).text, /No local branch/);
});

test('git_commit commits visible changes only and never runs hooks', async (t) => {
  const s = gitRepo(t, { policy: { commit: 'auto' } }); if (!s) return;
  // A hook that would fail the commit, both in .git/hooks and via a repo-local core.hooksPath.
  fs.mkdirSync(path.join(s.root, 'evil'));
  for (const dir of [path.join(s.root, '.git/hooks'), path.join(s.root, 'evil')]) fs.writeFileSync(path.join(dir, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  s.g('config', 'core.hooksPath', 'evil');
  fs.writeFileSync(path.join(s.root, 'src/App.java'), 'changed\n');
  fs.writeFileSync(path.join(s.root, 'src/New file.txt'), 'new\n');
  const r = await s.tools.call('git_commit', { message: 'Change app' });
  assert.ok(!r.isError, r.text);
  const files = s.g('show', '--name-only', '--format=', 'HEAD');
  assert.match(files, /src\/App\.java/);
  assert.match(files, /src\/New file\.txt/);
  assert.doesNotMatch(files, /\.env/);
  assert.match(s.g('status', '--porcelain'), /\.env/); // denied file left untouched
  assert.match((await s.tools.call('git_commit', { message: 'again' })).text, /Nothing to commit/);
});

test('git_push pushes the branch and never forces', async (t) => {
  const s = gitRepo(t, { policy: { push: 'auto', branch: 'auto' } }); if (!s) return;
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-remote-'));
  execFileSync('git', ['init', '-q', '--bare', remote]);
  s.g('remote', 'add', 'origin', remote);
  await s.tools.call('git_create_branch', { name: 'feature/x' });
  const r = await s.tools.call('git_push', {});
  assert.ok(!r.isError, r.text);
  assert.match(execFileSync('git', ['branch', '--list'], { cwd: remote, encoding: 'utf8' }), /feature\/x/);
  assert.match((await s.tools.call('git_push', { remote: 'nope' })).text, /No remote/);
  // Rewrite history locally: a non-forced push must be refused.
  s.g('commit', '-q', '--amend', '-m', 'rewritten');
  assert.ok((await s.tools.call('git_push', {})).isError);
});

test('git_merge merges, and undoes a conflicted merge', async (t) => {
  const s = gitRepo(t, { policy: { merge: 'auto', branch: 'auto' } }); if (!s) return;
  s.g('switch', '-q', '-c', 'side');
  fs.writeFileSync(path.join(s.root, 'crlf.txt'), 'side\n'); s.g('commit', '-qam', 'side');
  s.g('switch', '-q', 'main');
  fs.writeFileSync(path.join(s.root, 'src/App.java'), 'main\n'); s.g('commit', '-qam', 'main');
  assert.ok(!(await s.tools.call('git_merge', { branch: 'side' })).isError);
  assert.equal(fs.readFileSync(path.join(s.root, 'crlf.txt'), 'utf8').replace(/\r/g, ''), 'side\n'); // autocrlf on Windows
  s.g('switch', '-q', 'side');
  fs.writeFileSync(path.join(s.root, 'src/App.java'), 'conflict\n'); s.g('commit', '-qam', 'c');
  s.g('switch', '-q', 'main');
  const r = await s.tools.call('git_merge', { branch: 'side' });
  assert.ok(r.isError);
  assert.match(r.text, /conflicts and was undone[\s\S]*src\/App\.java/);
  assert.ok(!fs.existsSync(path.join(s.root, '.git/MERGE_HEAD')), 'merge left in progress');
  assert.equal(s.g('status', '--porcelain', '--untracked-files=no'), '');
});

test('approval policy: ask prompts, auto runs, deny refuses', async (t) => {
  const asked = gitRepo(t, { policy: { commit: 'ask' } }, false); if (!asked) return;
  fs.writeFileSync(path.join(asked.root, 'src/App.java'), 'x\n');
  assert.match((await asked.tools.call('git_commit', { message: 'm' })).text, /declined/);
  const denied = gitRepo(t, { policy: { edit: 'deny' } });
  assert.match((await denied.tools.call('write_file', { path: 'a.txt', content: 'a' })).text, /turned off "edit"/);
  assert.ok(!fs.existsSync(path.join(denied.root, 'a.txt')));
  // No policy at all (older callers): commits ask, edits do not.
  const legacy = gitRepo(t, {}, false);
  assert.ok(!(await legacy.tools.call('write_file', { path: 'a.txt', content: 'a' })).isError);
  assert.match((await legacy.tools.call('git_commit', { message: 'm' })).text, /declined/);
});
