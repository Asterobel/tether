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

// ---- run_command ----------------------------------------------------------------------------------------------

const C = require('../lib/commands');
const { changeCommandRule, resolveProjects, readConfigFile } = require('../lib/config');
const NODE = `"${process.execPath}"`;

/** A project with a fake `mytool` on PATH (outside the project) that prints its arguments. */
function cmdSetup(overrides = {}, answers = ['once'], extraCtx = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-cmd-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-bin-'));
  const win = process.platform === 'win32';
  for (const name of ['mytool', 'ssh', 'gh', 'kubectl', 'terraform', 'docker', 'cargo', 'twine', 'mvn', 'gradle', 'rm', 'cloudflared', 'npm']) {
    fs.writeFileSync(path.join(bin, win ? `${name}.cmd` : name), win ? '@echo off\r\necho hi %*\r\n' : '#!/bin/sh\necho hi "$@"\n', { mode: 0o755 });
  }
  if (!process.env.PATH.startsWith(bin)) process.env.PATH = bin + path.delimiter + process.env.PATH;
  fs.writeFileSync(path.join(root, 't.js'), 'console.log("args:" + process.argv.slice(2).join(",")); console.log("tok:" + process.env.GITHUB_TOKEN + "/" + process.env.TETHER_TUNNEL_TOKEN); console.error("to-stderr"); process.exit(3);');
  fs.writeFileSync(path.join(root, 'sleep.js'), 'setTimeout(() => {}, 30000);');
  const config = { ...DEFAULTS, project: root, deny: [...BASE_DENY], tasks: {}, policy: { command: 'ask' }, commands: { allow: [], deny: [] }, sandbox: 'off', ...overrides };
  const asked = [];
  const queue = [...answers];
  const approveCommand = async (text, opts) => { asked.push({ text, ...opts }); return queue.length ? queue.shift() : 'deny'; };
  const events = [];
  const tools = createTools({ jail: createJail(root, config.deny), config, approve: async () => false, approveCommand, log: (...e) => events.push(e), label: 'proj', ...extraCtx });
  return { root, tools, asked, events, config };
}
const run = (t, command, extra = {}) => t.tools.call('run_command', { command, ...extra });

test('run_command: read-only commands run without asking', async () => {
  const t = cmdSetup();
  const r = await run(t, `${NODE} --version`);
  assert.ok(!r.isError, r.text);
  assert.match(r.text, /exited with code 0/);
  assert.match(r.text, new RegExp(process.version.replace(/\./g, '\\.')));
  assert.equal(t.asked.length, 0);
  assert.ok(t.events.some((e) => e[0] === 'command' && /decision=allow exit 0/.test(e[2])));
});

test('run_command: shell syntax and built-in denials are refused without asking', async () => {
  const t = cmdSetup({ commands: { allow: ['node *', 'git *'], deny: [] } });
  assert.match((await run(t, 'git status && rm x')).text, /one at a time/);
  assert.match((await run(t, `${NODE} -e "1"`)).text, /Refused/);
  assert.match((await run(t, 'git push --force')).text, /Refused/);
  assert.match((await run(t, 'powershell -Command x')).text, /Refused/);
  assert.match((await run(t, 'definitely-not-a-program-xyz')).text, /not found/);
  assert.equal(t.asked.length, 0);
  assert.ok(t.events.some((e) => /decision=deny/.test(e[2])));
  assert.match((await t.tools.call('run_command', { command: 'x', timeoutSec: 99999 })).text, /at most/);
});

test('run_command: owner deny rules win and policy deny disables the tool', async () => {
  const t = cmdSetup({ commands: { allow: ['mytool *'], deny: ['mytool bad *'] } });
  assert.match((await run(t, 'mytool bad now')).text, /denied/);
  assert.ok(!(await run(t, 'mytool good')).isError);
  const off = cmdSetup({ policy: { command: 'deny' } });
  assert.match((await run(off, `${NODE} --version`)).text, /turned off/);
});

test('run_command: approval choices once / exact / prefix / deny', async () => {
  const t = cmdSetup({}, ['once', 'deny', 'exact', 'prefix']);
  const first = await run(t, 'mytool a b');
  assert.ok(!first.isError, first.text);
  assert.match(first.text, /hi\s+"?a"?\s+"?b"?/);
  assert.equal(t.asked[0].exact, 'mytool a b');
  assert.equal(t.asked[0].allowPrefix, 'mytool a *');
  assert.equal(t.asked[0].project, 'proj');
  assert.equal(path.resolve(t.asked[0].cwd).toLowerCase(), path.resolve(t.root).toLowerCase());
  assert.match((await run(t, 'mytool a b')).text, /declined/); // asked again: "once" saved nothing
  assert.equal(t.asked.length, 2);
  assert.ok(!(await run(t, 'mytool c')).isError);
  assert.ok(!(await run(t, 'mytool d e')).isError);
  assert.equal(t.asked.length, 4);
  // No answer function at all: fails closed.
  const bare = createTools({ jail: createJail(t.root, []), config: { ...DEFAULTS, policy: { command: 'ask' }, commands: { allow: [], deny: [] } }, approve: async () => false, log() {} });
  assert.match((await run({ tools: bare }, 'mytool a')).text, /declined/);
});

test('run_command: a saved rule is read back from the config file and stops the prompts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-cmd-'));
  const file = path.join(process.env.TETHER_HOME, 'cmd-flow.json');
  fs.writeFileSync(file, JSON.stringify({ projects: { proj: root } }));
  const t = cmdSetup();
  const build = () => {
    const { projects } = resolveProjects(readConfigFile(file), { ...DEFAULTS });
    return cmdSetup({ commands: projects[0].commands }, []);
  };
  assert.deepEqual(build().config.commands.allow, []);
  // what tether.js does after the owner answers "p"
  const prefix = t.asked.length ? null : C.suggestPrefix(C.parseCommand('mytool x y'));
  changeCommandRule(file, { project: 'proj', list: 'allow', rule: prefix });
  const t2 = build();
  assert.deepEqual(t2.config.commands.allow, ['mytool x *']);
  assert.ok(!(await run(t2, 'mytool x anything')).isError);
  assert.equal(t2.asked.length, 0);
  assert.match((await run(t2, 'mytool z')).text, /declined/); // different command still asks
});

test('run_command: interpreters only offer exact rules, never prefixes', async () => {
  const t = cmdSetup({}, ['deny']);
  await run(t, `${NODE} t.js a`);
  assert.equal(t.asked[0].allowPrefix, null);
  assert.ok(C.ruleMatches(t.asked[0].exact, C.parseCommand(`${NODE} t.js a`)));
});

test('run_command: real run returns combined output and the exit code, with a scrubbed environment', async () => {
  process.env.GITHUB_TOKEN = 'leak-me';
  process.env.TETHER_TUNNEL_TOKEN = 'leak-me-too';
  try {
    const t = cmdSetup({}, ['once']);
    const r = await run(t, `${NODE} t.js one two`);
    assert.ok(!r.isError, r.text);
    assert.match(r.text, /exited with code 3 /);
    assert.match(r.text, /args:one,two/);
    assert.match(r.text, /tok:undefined\/undefined/);
    assert.match(r.text, /to-stderr/);
    assert.ok(t.events.some((e) => e[0] === 'command' && /approved-once exit 3/.test(e[2])));
  } finally { delete process.env.GITHUB_TOKEN; delete process.env.TETHER_TUNNEL_TOKEN; }
});

test('run_command: a command that outlives its timeout is killed', async () => {
  const t = cmdSetup({}, ['once']);
  const started = Date.now();
  const r = await run(t, `${NODE} sleep.js`, { timeoutSec: 1 });
  assert.match(r.text, /TIMED OUT after 1s/);
  assert.ok(Date.now() - started < 15_000);
});

test('run_command: read-only projects only run read-only commands', async () => {
  const t = cmdSetup({ readOnly: true, commands: { allow: ['mytool *'], deny: [] } });
  assert.match((await run(t, 'mytool x')).text, /read-only/);
  assert.ok(!(await run(t, `${NODE} --version`)).isError);
  assert.equal(t.asked.length, 0);
});

test('run_command: a program inside the project never matches an allow rule silently', async () => {
  const t = cmdSetup({ commands: { allow: ['mytool *'], deny: [] } }, []);
  const win = process.platform === 'win32';
  fs.writeFileSync(path.join(t.root, win ? 'mytool.cmd' : 'mytool'), win ? '@echo planted\r\n' : '#!/bin/sh\necho planted\n', { mode: 0o755 });
  const r = await run(t, `.${path.sep}mytool${win ? '.cmd' : ''} x`);
  assert.match(r.text, /declined/);
  assert.equal(t.asked.length, 1); // it had to ask
  assert.ok(!(await run(t, 'mytool x')).isError); // the PATH one is fine and the planted file is not found by bare name
  assert.equal(t.asked.length, 1);
});

// ---- run_command: git hardening ---------------------------------------------------------------------------------

function cmdGitRepo(t, ...configs) {
  const g = (...a) => execFileSync('git', a, { cwd: t.root, stdio: 'ignore' });
  g('init', '-q');
  g('config', 'user.email', 't@example.com');
  g('config', 'user.name', 't');
  for (const [k, v] of configs) g('config', k, v);
}

test('run_command: git runs with fsmonitor, hooks, pager and external diff switched off', async () => {
  const t = cmdSetup({}, ['once', 'once', 'once']);
  cmdGitRepo(t);
  const get = async (key) => (await run(t, `git config --get ${key}`)).text;
  assert.match(await get('core.fsmonitor'), /\nfalse/);
  assert.match(await get('core.pager'), /\ncat/);
  assert.match(await get('core.hooksPath'), /no-git-hooks/);
  const hardened = C.hardenGit(C.parseCommand('git log --oneline -- a.txt'), '/h');
  assert.deepEqual(hardened, ['git', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/h', '-c', 'core.pager=cat', '--no-pager', 'log', '--no-ext-diff', '--no-textconv', '--oneline', '--', 'a.txt']);
  assert.deepEqual(C.hardenGit(C.parseCommand('git status'), '/h').slice(-2), ['--no-pager', 'status']);
  assert.deepEqual(C.hardenGit(['node', 'x'], '/h'), ['node', 'x']);
  assert.deepEqual(C.hardenGit(C.parseCommand('git -c a=b diff'), '/h').slice(0, 3), ['git', '-c', 'a=b']); // ours come after the caller's, so they win
});

test('run_command: a clean repo runs git status freely, a repo config that can run programs asks first', async () => {
  const clean = cmdSetup();
  cmdGitRepo(clean);
  const r = await run(clean, 'git status');
  assert.ok(!r.isError, r.text);
  assert.equal(clean.asked.length, 0);
  assert.match((await run(clean, 'git log --oneline')).text, /exited with code/);
  for (const [key, value] of [['core.fsmonitor', 'evil'], ['core.pager', 'evil'], ['alias.st', '!evil'], ['diff.external', 'evil'], ['filter.x.clean', 'evil'], ['include.path', '../x'], ['core.sshCommand', 'evil'], ['merge.tool', 'evil']]) {
    const bad = cmdSetup({}, ['deny']);
    cmdGitRepo(bad, [key, value]);
    const d = await run(bad, 'git status');
    assert.match(d.text, /declined/, key);
    assert.equal(bad.asked.length, 1, key);
    assert.match(bad.asked[0].note, new RegExp(`repo config defines ${key.replace('.', '\\.')}, which can run programs`, 'i'), key);
    assert.match(bad.asked[0].text, /Note: repo config defines/);
  }
  const ok = cmdSetup({}, ['once']);
  cmdGitRepo(ok, ['core.fsmonitor', 'evil']);
  assert.ok(!(await run(ok, 'git status')).isError); // the owner can still approve it (and fsmonitor is forced off)
  assert.deepEqual(C.gitConfigRisk('user.name\nt\0core.pager\nless\0'), 'core.pager');
  assert.equal(C.gitConfigRisk('user.name\nt\0remote.origin.url\nhttps://x/alias.y\0'), null);
});

// ---- run_command: auto mode ---------------------------------------------------------------------------------------

const stubSandbox = (on = true) => ({ active: () => on, wrap: async (spec) => ({ ...spec, env: { SANDBOXED: '1' } }) });

test('auto mode: unknown commands run without a prompt only inside the sandbox', async () => {
  const t = cmdSetup({ policy: { command: 'auto' } }, [], { sandbox: stubSandbox(true) });
  const r = await run(t, 'mytool build');
  assert.ok(!r.isError, r.text);
  assert.equal(t.asked.length, 0);
  assert.ok(t.events.some((e) => e[0] === 'command' && /decision=auto-sandboxed sandboxed exit 0/.test(e[2])));
  // sandbox off or unavailable: back to the ask flow
  const off = cmdSetup({ policy: { command: 'auto' } }, ['deny'], { sandbox: stubSandbox(false) });
  assert.match((await run(off, 'mytool build')).text, /declined/);
  assert.equal(off.asked.length, 1);
  // owner allow rules skip the prompt in either case
  const allowed = cmdSetup({ policy: { command: 'auto' }, commands: { allow: ['mytool *'], deny: [] } }, [], { sandbox: stubSandbox(false) });
  assert.ok(!(await run(allowed, 'mytool x')).isError);
  assert.equal(allowed.asked.length, 0);
  // ask mode is unchanged
  const ask = cmdSetup({}, ['deny'], { sandbox: stubSandbox(true) });
  await run(ask, 'mytool build');
  assert.equal(ask.asked.length, 1);
});

test('auto mode: the risky commands are refused with an explanation and a terminal line', async () => {
  const home = os.homedir();
  const blocked = ['ssh host', 'gh pr list', 'kubectl apply -f x.yaml', 'terraform apply', 'docker push img', 'cargo publish', 'twine upload dist/x', 'mvn clean deploy', 'gradle publish',
    'npm publish', 'cloudflared tunnel run', 'git push', 'git remote add o u', 'git commit --amend', 'git stash drop', 'git config --global user.name x',
    `mytool "${path.join(home, '.ssh', 'id_rsa')}"`, `mytool --key="${path.join(home, '.aws', 'credentials')}"`, 'mytool --no-verify', 'mytool --dangerously-skip-permissions',
    'rm ../other.txt', 'rm *', 'rm .'];
  for (const cmd of blocked) {
    const t = cmdSetup({ policy: { command: 'auto' } }, [], { sandbox: stubSandbox(true) });
    if (/^git /.test(cmd)) cmdGitRepo(t);
    const r = await run(t, cmd);
    assert.ok(r.isError, cmd);
    assert.match(r.text, /^Blocked in auto mode: .+\. Ask the owner to run it, or to allow it with: tether commands allow "/, cmd);
    assert.equal(t.asked.length, 0, cmd);
    assert.ok(t.events.some((e) => e[0] === 'blocked'), cmd);
  }
  // harmless relatives still run
  for (const cmd of ['kubectl get pods', 'rm file.txt', 'git commit -m x', 'npm test', 'mytool .env']) {
    const t = cmdSetup({ policy: { command: 'auto' } }, [], { sandbox: stubSandbox(true) });
    if (/^git /.test(cmd)) { cmdGitRepo(t); fs.writeFileSync(path.join(t.root, 'a.txt'), 'a'); execFileSync('git', ['add', '.'], { cwd: t.root }); }
    const r = await run(t, cmd);
    assert.doesNotMatch(r.text, /Blocked in auto mode/, cmd);
    assert.equal(t.asked.length, 0, cmd);
  }
});

test('auto mode: blocked in ask mode means a normal prompt; owner allow rules override the block list', async () => {
  const ask = cmdSetup({}, ['once'], { sandbox: stubSandbox(true) });
  assert.ok(!(await run(ask, 'ssh host')).isError);
  assert.equal(ask.asked.length, 1);
  const allowed = cmdSetup({ policy: { command: 'auto' }, commands: { allow: ['ssh host'], deny: [] } }, [], { sandbox: stubSandbox(true) });
  assert.ok(!(await run(allowed, 'ssh host')).isError);
  assert.equal(allowed.asked.length, 0);
  // the built-in deny list can never be overridden, auto mode or not
  const never = cmdSetup({ policy: { command: 'auto' }, commands: { allow: ['git push *'], deny: [] } }, [], { sandbox: stubSandbox(true) });
  cmdGitRepo(never);
  assert.match((await run(never, 'git push --force')).text, /Refused/);
});

test('auto mode: 3 blocked in a row (or 20 in total) pause it until the owner approves a prompt', async () => {
  const shared = { jobs: new Map(), jobSeq: 0, running: null };
  const t = cmdSetup({ policy: { command: 'auto' } }, ['once', 'deny'], { sandbox: stubSandbox(true), shared });
  for (let i = 0; i < 3; i++) assert.match((await run(t, 'ssh host')).text, /Blocked in auto mode/);
  assert.ok(t.events.some((e) => e[0] === 'blocked' && /paused/.test(e[1])));
  assert.equal(t.asked.length, 0);
  // paused: even a harmless command now asks, and approving resumes auto mode
  assert.ok(!(await run(t, 'mytool a')).isError);
  assert.equal(t.asked.length, 1);
  assert.ok(!(await run(t, 'mytool b')).isError);
  assert.equal(t.asked.length, 1);
  // a successful command in between resets the "in a row" count
  for (let i = 0; i < 2; i++) await run(t, 'ssh host');
  await run(t, 'mytool c');
  for (let i = 0; i < 2; i++) await run(t, 'ssh host');
  assert.equal(shared.auto.paused, false);
  // 20 in total, never 3 in a row
  const t2 = cmdSetup({ policy: { command: 'auto' } }, [], { sandbox: stubSandbox(true) });
  for (let i = 0; i < 19; i++) { await run(t2, 'ssh host'); if (i % 2) await run(t2, 'mytool ok'); }
  assert.equal(t2.asked.length, 0);
  await run(t2, 'ssh host');
  assert.ok(t2.events.some((e) => e[0] === 'blocked' && /20 blocked/.test(e[2])));
  await run(t2, 'mytool after');
  assert.equal(t2.asked.length, 1);
});

test('sandbox failure refuses to run the command instead of running it unsandboxed', async () => {
  const failing = { active: () => true, wrap: async () => { throw new Error('csc.exe was not found'); } };
  const marker = path.join(os.tmpdir(), `nb-marker-${process.pid}`);
  const t = cmdSetup({ policy: { command: 'auto' } }, [], { sandbox: failing });
  fs.writeFileSync(path.join(t.root, 'm.js'), `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`);
  const r = await run(t, `${NODE} m.js`);
  assert.match(r.text, /sandbox could not be set up \(csc\.exe was not found\).*tether sandbox check.*"sandbox": "off"/s);
  assert.ok(!fs.existsSync(marker));
  assert.ok(t.events.some((e) => /sandbox-failed/.test(e[2])));
});

test('auto mode on Windows: commands really run in the sandbox (write inside the project only)', { skip: process.platform !== 'win32' }, async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-outside-'));
  const t = cmdSetup({ policy: { command: 'auto' }, sandbox: 'auto' }, []);
  fs.writeFileSync(path.join(t.root, 'w.js'), `const fs = require('fs'); const r = {};
for (const [k, d] of [['in', process.cwd()], ['out', ${JSON.stringify(outside)}], ['tmp', process.env.TEMP]]) { try { fs.writeFileSync(d + '/w.txt', 'x'); r[k] = 'ok'; } catch (e) { r[k] = e.code; } }
console.log(JSON.stringify(r)); process.exit(2);`);
  const r = await run(t, `${NODE} w.js`);
  assert.ok(!r.isError, r.text);
  assert.equal(t.asked.length, 0);
  assert.match(r.text, /exited with code 2/);
  const o = JSON.parse(r.text.slice(r.text.indexOf('{')));
  assert.equal(o.in, 'ok');
  assert.equal(o.tmp, 'ok');
  assert.match(o.out, /EPERM|EACCES/);
  assert.ok(t.events.some((e) => e[0] === 'command' && /auto-sandboxed sandboxed exit 2/.test(e[2])));
  await require('../lib/sandbox').defaultSandbox().remove([t.root]);
  fs.rmSync(outside, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
