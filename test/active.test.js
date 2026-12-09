'use strict';
require('./_env');
// The active project: the only one Gemini can change. Every other project is read-only, enforced at one gate in
// createTools (tool access classes), so these tests iterate the registry instead of listing tools by hand.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createWorkspace, createRegistry } = require('../lib/workspace');
const { createTools, ACCESS_CLASSES, checkClassified } = require('../lib/tools');
const { loadSettings, resolveProjects, setActive, SETTING_DEFAULTS } = require('../lib/config');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tether-active-'));
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });
function repo(name) {
  const root = path.join(tmp(), name);
  fs.mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 't@example.com');
  git(root, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(root, 'a.txt'), 'alpha\n');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'init');
  return root;
}
function setup(extra = {}) {
  const act = repo('act');
  const ref = repo('ref');
  const file = path.join(tmp(), 'config.json');
  const cfg = { active: 'act', projects: { act, ref }, ...extra };
  fs.writeFileSync(file, JSON.stringify(cfg));
  const settings = loadSettings(['--config', file, '--tunnel', 'none']);
  const registry = createRegistry(settings);
  const ws = createWorkspace({ settings, approve: async () => true, log: () => {}, registry });
  return { act, ref, file, cfg, registry, ws };
}

// Valid arguments for every write tool. A new write tool without an entry here fails the iteration test below.
const WRITE_ARGS = {
  write_file: { path: 'new.txt', content: 'x' },
  edit_file: { path: 'a.txt', old_text: 'alpha', new_text: 'beta' },
  delete_file: { path: 'a.txt' },
  git_create_branch: { name: 'feat/x' },
  git_switch_branch: { name: 'main' },
  git_commit: { message: 'm' },
  git_push: {},
  git_merge: { branch: 'main' },
  run_task: { name: 'hi' },
};

test('every tool is classified read, write or command, and the classes are what the owner decided', () => {
  const { ws } = setup();
  const names = (cls) => ['list_projects', ...ws.list().map((t) => t.name)].filter((n, i, a) => a.indexOf(n) === i && ws.accessOf(n) === cls).sort();
  for (const n of ws.list().map((t) => t.name)) assert.ok(ACCESS_CLASSES.includes(ws.accessOf(n)), `${n} has no access class`);
  assert.deepStrictEqual(names('write'), ['delete_file', 'edit_file', 'git_commit', 'git_create_branch', 'git_merge', 'git_push', 'git_switch_branch', 'run_task', 'write_file']);
  assert.deepStrictEqual(names('command'), ['run_command']);
  assert.deepStrictEqual(names('read'), ['git_branches', 'git_diff', 'git_log', 'git_status', 'list_dir', 'list_projects', 'list_sessions', 'list_tasks', 'load_skill', 'read_file', 'search', 'supervisor_inbox', 'task_status']);
  assert.strictEqual(ws.accessOf('no_such_tool'), undefined);
});

test('an unclassified or inconsistent tool cannot be registered', () => {
  const ok = { name: 'x', access: 'read', annotations: { readOnlyHint: true } };
  assert.doesNotThrow(() => checkClassified([ok]));
  assert.throws(() => checkClassified([{ name: 'x', annotations: { readOnlyHint: true } }]), /no access class/);
  assert.throws(() => checkClassified([{ ...ok, access: 'sometimes' }]), /no access class/);
  assert.throws(() => checkClassified([{ ...ok, write: true }]), /use "access"/);
  assert.throws(() => checkClassified([{ ...ok, access: 'write' }]), /disagrees/, 'a write tool may not claim readOnlyHint');
  assert.throws(() => checkClassified([{ ...ok, annotations: { readOnlyHint: false } }]), /disagrees/, 'a read tool must carry readOnlyHint');
});

test('every write tool is refused on a non-active project, names the fix, and changes nothing', async () => {
  const { ws, ref } = setup();
  const writeTools = ws.list().map((t) => t.name).filter((n) => ws.accessOf(n) === 'write');
  assert.ok(writeTools.length >= 9);
  const headBefore = git(ref, 'rev-parse', 'HEAD');
  for (const name of writeTools) {
    assert.ok(WRITE_ARGS[name], `add test arguments for new write tool ${name}`);
    const r = await ws.call(name, { project: 'ref', ...WRITE_ARGS[name] });
    assert.ok(r.isError, `${name} must be refused on a reference project`);
    assert.match(r.text, /tether use ref/, `${name} refusal must name the fix`);
  }
  assert.strictEqual(fs.readFileSync(path.join(ref, 'a.txt'), 'utf8'), 'alpha\n');
  assert.ok(!fs.existsSync(path.join(ref, 'new.txt')));
  assert.strictEqual(git(ref, 'rev-parse', 'HEAD'), headBefore);
  assert.strictEqual(git(ref, 'branch', '--list').trim(), '* main');
});

test('the same write tools work on the active project', async () => {
  const { ws, act } = setup();
  assert.ok(!(await ws.call('write_file', { project: 'act', ...WRITE_ARGS.write_file })).isError);
  assert.ok(fs.existsSync(path.join(act, 'new.txt')));
  assert.ok(!(await ws.call('git_create_branch', { project: 'act', name: 'feat/x' })).isError);
});

test('run_command on a reference project: only read-only commands run, the rest name the fix', async () => {
  const { ws, ref } = setup();
  const bad = await ws.call('run_command', { project: 'ref', command: 'git commit --allow-empty -m x' });
  assert.ok(bad.isError);
  assert.match(bad.text, /tether use ref/);
  assert.match((await ws.call('run_command', { project: 'ref', command: 'mvn -q test' })).text, /tether use ref/);
  const ok = await ws.call('run_command', { project: 'ref', command: 'git status' });
  assert.ok(!ok.isError, ok.text);
  assert.strictEqual(git(ref, 'rev-list', '--count', 'HEAD').trim(), '1');
});

test('reads, search, git status/diff/log, list_dir and list_projects keep working on a reference project', async () => {
  const { ws, ref } = setup();
  fs.writeFileSync(path.join(ref, 'a.txt'), 'alpha\nchanged\n'); // owner edit, so git_diff has something to show
  const calls = [['read_file', { path: 'a.txt' }, /alpha/], ['list_dir', {}, /a\.txt/], ['search', { query: 'alpha' }, /a\.txt/],
    ['git_status', {}, /a\.txt/], ['git_diff', {}, /changed/], ['git_log', {}, /init/], ['git_branches', {}, /main/], ['list_tasks', {}, /./]];
  for (const [name, args, want] of calls) {
    const r = await ws.call(name, { project: 'ref', ...args });
    assert.ok(!r.isError, `${name}: ${r.text}`);
    assert.match(r.text, want, name);
  }
  assert.match((await ws.call('list_projects', {})).text, /ref \(read-only\)/);
});

test('active: with no "active" key a single project is active; several means none, all read-only', async () => {
  const one = repo('one');
  const two = repo('two');
  const single = resolveProjects({ projects: { one } }, { ...SETTING_DEFAULTS });
  assert.strictEqual(single.active, 'one');
  assert.strictEqual(single.projects[0].readOnly, false);
  const many = resolveProjects({ projects: { one, two } }, { ...SETTING_DEFAULTS });
  assert.strictEqual(many.active, null);
  assert.ok(many.projects.every((p) => p.readOnly && p.inactive));
  // through the tools: nothing can be written, and the message says how to fix it
  const file = path.join(tmp(), 'config.json');
  fs.writeFileSync(file, JSON.stringify({ projects: { one, two } }));
  const settings = loadSettings(['--config', file, '--tunnel', 'none']);
  const registry = createRegistry(settings);
  const ws = createWorkspace({ settings, approve: async () => true, log: () => {}, registry });
  const r = await ws.call('write_file', { project: 'one', path: 'x.txt', content: 'x' });
  assert.ok(r.isError);
  assert.match(r.text, /tether use one/);
  assert.ok(!fs.existsSync(path.join(one, 'x.txt')));
  assert.match(ws.extraInstructions(), /No project is active/);
});

test('active: an unknown name means none and is reported; the match ignores case', () => {
  const one = repo('one');
  const two = repo('two');
  const bad = resolveProjects({ active: 'ghost', projects: { one, two } }, { ...SETTING_DEFAULTS });
  assert.strictEqual(bad.active, null);
  assert.match(bad.errors.join('\n'), /active project "ghost" is not shared/);
  assert.strictEqual(resolveProjects({ active: 'TWO', projects: { one, two } }, { ...SETTING_DEFAULTS }).active, 'two');
});

test('tether use: switching the active project flips both flags on config reload, no restart', async () => {
  const { ws, registry, file, act, ref } = setup();
  assert.ok((await ws.call('write_file', { project: 'ref', ...WRITE_ARGS.write_file })).isError);
  assert.strictEqual(setActive(file, 'REF'), 'ref');
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).active, 'ref');
  registry.refresh();
  assert.ok(!(await ws.call('write_file', { project: 'ref', ...WRITE_ARGS.write_file })).isError);
  assert.ok(fs.existsSync(path.join(ref, 'new.txt')));
  const r = await ws.call('write_file', { project: 'act', ...WRITE_ARGS.write_file });
  assert.ok(r.isError);
  assert.match(r.text, /tether use act/);
  assert.ok(!fs.existsSync(path.join(act, 'new.txt')));
  assert.throws(() => setActive(file, 'ghost'), /No shared project named "ghost"/);
});

test('a start folder or --project flag never changes the stored active project', () => {
  const { file, ref } = setup();
  const before = fs.readFileSync(file, 'utf8');
  resolveProjects(JSON.parse(before), loadSettings(['--config', file, '--tunnel', 'none', '--project', ref]));
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
});

test('the server instructions name the active project and the reference rule', () => {
  const { ws } = setup();
  const text = ws.extraInstructions();
  assert.match(text, /active project is "act"/);
  assert.match(text, /read-only reference/);
});

test('createTools alone: a read-only share refuses write tools (no run_task hole)', async () => {
  const root = repo('solo');
  const tools = createTools({ jail: require('../lib/jail').createJail(root, []), config: { ...SETTING_DEFAULTS, readOnly: true, tasks: {}, getTasks: () => ({ hi: { command: 'node -e 1' } }) }, approve: async () => true, log: () => {} });
  assert.ok((await tools.call('run_task', { name: 'hi' })).unknown);
});

// --- start folder picks the active project (cwd), then the remembered one ---
function folderTree() {
  const base = tmp();
  const mk = (...p) => { const d = path.join(base, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  return { mk, a: mk('a'), b: mk('b'), outside: mk('elsewhere') };
}
const resolveAt = (cfg, cwd, extra = {}) => resolveProjects(cfg, { ...SETTING_DEFAULTS, cwd, startedAt: 1000, ...extra });

test('cwd inside project A, remembered B: A is active, and the banner source says so', () => {
  const { a, b } = folderTree();
  const r = resolveAt({ active: 'b', projects: { a, b } }, path.join(a, 'src'));
  assert.strictEqual(r.active, 'a');
  assert.strictEqual(r.activeSource, 'cwd');
  assert.deepStrictEqual(r.projects.map((p) => [p.name, p.readOnly]), [['a', false], ['b', true]]);
});

test('cwd outside every project: the remembered one; nothing remembered: none', () => {
  const { a, b, outside } = folderTree();
  const r = resolveAt({ active: 'b', projects: { a, b } }, outside);
  assert.deepStrictEqual([r.active, r.activeSource], ['b', 'remembered']);
  const none = resolveAt({ projects: { a, b } }, outside);
  assert.deepStrictEqual([none.active, none.activeSource], [null, null]);
  assert.ok(none.projects.every((p) => p.readOnly));
});

test('nested project folders: the deepest match wins; the match ignores case', () => {
  const { a, mk } = folderTree();
  const inner = mk('a', 'sub', 'inner');
  assert.strictEqual(resolveAt({ projects: { outer: a, inner } }, path.join(inner, 'deep')).active, 'inner');
  assert.strictEqual(resolveAt({ projects: { outer: a, inner } }, path.join(a, 'sub')).active, 'outer');
  if (process.platform === 'win32') assert.strictEqual(resolveAt({ projects: { outer: a, inner } }, inner.toUpperCase()).active, 'inner');
});

test('cwd inside a workspace member: that member is active', () => {
  const { mk, outside } = folderTree();
  const ws = mk('ws');
  const m1 = mk('ws', 'one'); mk('ws', 'two');
  const r = resolveAt({ workspaces: [ws], active: 'two' }, path.join(m1, 'x'));
  assert.deepStrictEqual([r.active, r.activeSource], ['one', 'cwd']);
  assert.strictEqual(resolveAt({ workspaces: [ws], active: 'two' }, outside).active, 'two');
});

test('tether use after start beats the start-folder default live, until restart', async () => {
  const act = repo('act');
  const ref = repo('ref');
  const file = path.join(tmp(), 'config.json');
  fs.writeFileSync(file, JSON.stringify({ projects: { act, ref } }));
  const settings = { ...loadSettings(['--config', file, '--tunnel', 'none']), cwd: act };
  const registry = createRegistry(settings);
  const ws = createWorkspace({ settings, approve: async () => true, log: () => {}, registry });
  assert.deepStrictEqual([registry.current().active, registry.current().activeSource], ['act', 'cwd']);
  assert.ok(!(await ws.call('write_file', { project: 'act', ...WRITE_ARGS.write_file })).isError);
  await new Promise((r) => setTimeout(r, 15));
  setActive(file, 'ref'); // what `tether use ref` does
  registry.refresh();
  assert.deepStrictEqual([registry.current().active, registry.current().activeSource], ['ref', 'remembered']);
  assert.ok((await ws.call('write_file', { project: 'act', path: 'two.txt', content: 'x' })).isError);
  assert.ok(!(await ws.call('write_file', { project: 'ref', ...WRITE_ARGS.write_file })).isError);
  // a restart (new settings, later startedAt) goes back to the start folder
  const restarted = { ...loadSettings(['--config', file, '--tunnel', 'none']), cwd: act, startedAt: Date.now() + 5000 };
  assert.strictEqual(resolveProjects(JSON.parse(fs.readFileSync(file, 'utf8')), restarted).active, 'act');
});

// --- review fixes ---
test('--read-only: tools/list does not advertise write tools', () => {
  const act = repo('act');
  const file = path.join(tmp(), 'config.json');
  fs.writeFileSync(file, JSON.stringify({ projects: { act } }));
  const settings = loadSettings(['--config', file, '--tunnel', 'none', '--read-only']);
  const ws = createWorkspace({ settings, approve: async () => true, log: () => {}, registry: createRegistry(settings) });
  const listed = ws.list().map((t) => t.name);
  assert.ok(listed.includes('read_file'));
  for (const n of Object.keys(WRITE_ARGS)) assert.ok(!listed.includes(n), `${n} must not be advertised`);
});

test('removing "active" from a running config clears it (no fallback to the startup value)', () => {
  const { b, a, outside } = folderTree();
  const file = path.join(tmp(), 'config.json');
  fs.writeFileSync(file, JSON.stringify({ active: 'b', projects: { a, b } }));
  const settings = { ...loadSettings(['--config', file, '--tunnel', 'none']), cwd: outside };
  assert.strictEqual(settings.active, 'b');
  const registry = createRegistry(settings);
  assert.strictEqual(registry.current().active, 'b');
  fs.writeFileSync(file, JSON.stringify({ projects: { a, b } }));
  registry.refresh();
  assert.strictEqual(registry.current().active, null);
  assert.ok(registry.current().projects.every((p) => p.readOnly));
});

test('a reference project nested in the active project cannot be written through the active project', async () => {
  const act = repo('act');
  const nested = path.join(act, 'vendor-ref');
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(nested, 'n.txt'), 'orig\n');
  const file = path.join(tmp(), 'config.json');
  fs.writeFileSync(file, JSON.stringify({ active: 'act', projects: { act, ref: nested } }));
  const settings = loadSettings(['--config', file, '--tunnel', 'none']);
  const ws = createWorkspace({ settings, approve: async () => true, log: () => {}, registry: createRegistry(settings) });
  for (const [name, args] of [['write_file', { path: 'vendor-ref/n.txt', content: 'pwned' }], ['write_file', { path: 'vendor-ref/new.txt', content: 'x' }],
    ['edit_file', { path: 'vendor-ref/n.txt', old_text: 'orig', new_text: 'pwned' }], ['delete_file', { path: 'vendor-ref/n.txt' }],
    ['write_file', { path: 'vendor-ref/../vendor-ref/n.txt', content: 'pwned' }]]) {
    const r = await ws.call(name, { project: 'act', ...args });
    assert.ok(r.isError, `${name} ${args.path}`);
    assert.match(r.text, /tether use ref/);
  }
  assert.strictEqual(fs.readFileSync(path.join(nested, 'n.txt'), 'utf8'), 'orig\n');
  assert.ok(!fs.existsSync(path.join(nested, 'new.txt')));
  assert.ok(!(await ws.call('write_file', { project: 'act', path: 'ok.txt', content: 'x' })).isError, 'the rest of the active project stays writable');
  assert.match((await ws.call('read_file', { project: 'act', path: 'vendor-ref/n.txt' })).text, /orig/, 'reading is still fine');
});

// Gemini web groups tools by their annotations, and a missing destructiveHint means "destructive" in MCP.
// destructiveHint says whether the owner is asked first, from the live approval policy of the active project:
// in auto mode nothing is destructive; in ask mode exactly the tools that prompt the owner are.
const destructiveOf = (ws) => Object.fromEntries(ws.list().map((t) => [t.name, t.annotations.destructiveHint]));
const sandboxOn = process.platform === 'win32';

test('annotations: read tools are read-only and never destructive; write tools are not read-only', () => {
  for (const mode of ['ask', 'auto']) {
    const { ws } = setup({ mode });
    for (const t of ws.list()) {
      const a = t.annotations || {};
      assert.strictEqual(typeof a.destructiveHint, 'boolean', `${t.name}: destructiveHint must be set`);
      if (ws.accessOf(t.name) === 'read') {
        assert.strictEqual(a.readOnlyHint, true, `${t.name}: readOnlyHint`);
        assert.strictEqual(a.destructiveHint, false, `${t.name}: a read tool is never destructive`);
      } else assert.strictEqual(a.readOnlyHint, false, `${t.name}: a write/command tool must not claim readOnlyHint`);
    }
  }
});

test('annotations: auto mode marks nothing destructive (run_command only while the sandbox is on)', () => {
  const d = destructiveOf(setup({ mode: 'auto' }).ws);
  for (const [name, v] of Object.entries(d)) assert.strictEqual(v, name === 'run_command' ? !sandboxOn : false, name);
  const off = destructiveOf(setup({ mode: 'auto', sandbox: 'off' }).ws);
  assert.strictEqual(off.run_command, true, 'without the sandbox run_command asks, so it is destructive');
  assert.strictEqual(off.git_push, false);
});

test('annotations: ask mode marks exactly the tools that prompt the owner', () => {
  const d = destructiveOf(setup({ mode: 'ask' }).ws);
  for (const n of ['git_commit', 'git_push', 'git_merge', 'run_task', 'run_command']) assert.strictEqual(d[n], true, n);
  for (const n of ['write_file', 'edit_file', 'delete_file', 'git_create_branch', 'git_switch_branch']) assert.strictEqual(d[n], false, n);
  const custom = destructiveOf(setup({ mode: 'ask', approvals: { edit: 'ask', push: 'auto' } }).ws);
  assert.strictEqual(custom.write_file, true, 'an approvals override that asks makes the tool destructive');
  assert.strictEqual(custom.git_push, false, 'an approvals override that auto-runs makes it non-destructive');
});

test('annotations follow a live mode change without a restart', () => {
  const { ws, file, cfg, registry } = setup({ mode: 'ask' });
  assert.strictEqual(destructiveOf(ws).git_commit, true);
  fs.writeFileSync(file, JSON.stringify({ ...cfg, mode: 'auto' }));
  registry.refresh();
  assert.strictEqual(destructiveOf(ws).git_commit, false);
});
