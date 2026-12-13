require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { runDraft } = require('../lib/setup-draft');
const { editConfig, readConfigFile } = require('../lib/config');

test('late code retirement cannot cancel a newer approval in another worker', async t => {
  const { createHub, rotateApprovalCode } = require('../lib/hub');
  let code = 'OLD00-FAKE0';
  let rotations = 0;
  const hub = createHub({
    getApprovalCode: () => code,
    onRotateCode() { rotations++; return code = 'NEW00-FAKE0'; },
  });
  t.after(() => hub.close());
  const desc = await hub.listen();
  const result = await Promise.all([rotateApprovalCode(desc, code), rotateApprovalCode(desc, code)]);
  assert.deepEqual(result.sort(), ['NEW00-FAKE0', null]);
  assert.equal(rotations, 1);
});

test('Skills keeps focus through real Enter and Space, Tab reaches Done, Esc discards edits', async t => {
  const { PassThrough } = require('node:stream');
  const { createTerminalIO } = require('../lib/prompt');
  const { chooseSkills } = require('../lib/setup');
  const input = new PassThrough(), output = new PassThrough();
  Object.assign(output, { columns: 90, rows: 16, tetherFullscreen: true });
  output.resume();
  const io = createTerminalIO({ input, output, color: true, fullscreen: () => true });
  t.after(() => io.close());
  const draft = {};
  const found = ['first', 'second', 'third'].map(name => ({ name, description: name + ' example' }));
  const key = async seq => { input.write(seq); await new Promise(resolve => setImmediate(resolve)); };
  const selected = () => output.tetherFrame.find(l => l.includes('\x1b[48;5;23m'));
  const edit = chooseSkills({ draft, io, found });
  await key('\x1b[B');
  await key('\r');
  assert.match(selected(), /Clear All/);
  await key('\x1b[B');
  await key('\x1b[B');
  await key(' ');
  assert.match(selected(), /\[ \] second/);
  assert.equal(draft.skills, undefined);
  await key('\t');
  assert.match(selected(), /Done/);
  await key('\r');
  assert.equal(await edit, 0);
  assert.deepEqual(draft.skills, ['first', 'third']);
  const again = chooseSkills({ draft, io, found });
  await key('\x1b[B');
  await key('\r');
  await key('\x1b');
  assert.equal(await again, -1);
  assert.deepEqual(draft.skills, ['first', 'third']);
});

test('setup commits reviewed skills only at Finish Setup', async t => {
  const deps = fixture(t, [0, 'Skills', 'Select All', -2, 'Resume Setup', '[x] second', 'Done', (title, items) => {
    assert.equal(title, 'Review Setup');
    assert.equal(fs.existsSync(deps.configFile), false);
    assert.equal(items.find(i => i.label === 'Skills').detail[0], '1 Enabled');
    return items.findIndex(i => i.label === 'Finish Setup');
  }]);
  deps.availableSkills = () => ['first', 'second'].map(name => ({ name, description: '' }));
  assert.equal(await runDraft(deps), true);
  assert.deepEqual(readConfigFile(deps.configFile).skills, ['first']);
});

function fixture(t, keys) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-draft-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'config.json');
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  let lastDraft;
  const deps = {
    configFile,
    io: {
      choose: async (title, items, opts) => {
        const key = keys.shift();
        if (typeof key === 'function') return key(title, items, opts);
        if (typeof key === 'number') return key;
        const idx = items.findIndex(i => i.label === key);
        assert.notEqual(idx, -1, title + ' missing ' + key + ' ' + items[0].detail);
        return idx;
      }
    },
    browser: async ({ draft }) => {
      if (lastDraft) assert.equal(lastDraft, draft);
      lastDraft = draft;
      return draft.selected = [project];
    },
    reviewFolders: async () => [{ name: 'project', path: project, type: 'project' }],
    chooseProject: async () => null,
    applyFolders: cfg => { cfg.projects = { project: { path: project } }; },
    configure: async tunnel => ({ tunnel })
  };
  return deps;
}

test('Back revisits provisional sharing, Q defaults to resume and discard writes nothing', async t => {
  const deps = fixture(t, [-1, -2, (title, items, opts) => {
    assert.equal(title, 'Cancel Setup');
    assert.equal(items[opts.initial].label, 'Resume Setup');
    return -1;
  }, -2, 'Discard and Exit']);
  let count = 0;
  const review = deps.reviewFolders;
  deps.reviewFolders = () => ++count === 2 ? null : review();
  assert.equal(await runDraft(deps), false);
  assert.equal(count, 3);
  assert.equal(fs.existsSync(deps.configFile), false);
});

test('review edits tunnel without redoing sharing and commits once on Finish', async t => {
  const deps = fixture(t, [0, 'Tunnel', 2, 'Finish Setup']);
  let count = 0;
  const review = deps.reviewFolders;
  deps.reviewFolders = () => { count++; return review(); };
  assert.equal(await runDraft(deps), true);
  assert.equal(count, 1);
  const cfg = readConfigFile(deps.configFile);
  assert.equal(cfg.tunnel, 'tailscale');
  assert.equal(cfg.active, 'project');
  assert.equal(cfg.mode, 'ask');
});

test('concurrent changes refuse stale commitment and preserve existing state', async t => {
  const deps = fixture(t, [0, 'Finish Setup', 'Cancel Setup', 'Discard and Exit']);
  deps.configure = async tunnel => {
    editConfig(deps.configFile, cfg => { cfg.mode = 'auto'; });
    return { tunnel };
  };
  assert.equal(await runDraft(deps), false);
  assert.deepEqual(readConfigFile(deps.configFile), { mode: 'auto' });
});

test('late operation results are discarded on Esc or Q and input is restored', async () => {
  const { setupOperation } = require('../lib/setup');
  for (const key of ['q', 'escape']) {
    let handler, signal, complete;
    const io = {
      output: { columns: 80, rows: 18, write() {} },
      setHandler(fn) { handler = fn; return () => { handler = null; }; }
    };
    const promise = setupOperation(io, 'Waiting', s => {
      signal = s;
      return new Promise(resolve => { complete = resolve; });
    }, { back: 'back', cancel: 'cancel' });
    handler('q', { name: 'paste' });
    assert.equal(signal.aborted, false);
    handler(key, { name: key });
    assert.equal(signal.aborted, true);
    complete('obsolete');
    await assert.rejects(promise, e => e === (key === 'q' ? 'cancel' : 'back'));
    assert.equal(handler, null);
  }
});

test('setup renders narrow Controls and scrolls to Finish', () => {
  const { choiceFrame } = require('../lib/prompt');
  const { createTheme } = require('../lib/ui');
  const { cellWidth } = require('../lib/frame');
  for (const [cols, rows] of [[30, 7], [40, 10], [60, 24], [90, 8], [135, 18]]) {
    const lines = choiceFrame({ title: 'Review Setup', items: ['Folders', 'Active Project', 'Tunnel', 'Approval Mode', 'Finish Setup'].map(label => ({ label })),
      index: 4, rows, cols, theme: createTheme(false), setup: true });
    assert.ok(lines.length <= rows);
    assert.ok(lines.every(l => cellWidth(l) === cols - 1));
    assert.match(lines.join('\n'), /Finish Setup/);
    assert.match(lines.join('\n'), /Esc Back\s+Q Cancel Setup/);
  }
});

test('cloud login is isolated and a declined creation leaves existing credentials alone', async t => {
  const { configureTunnel, CF_DIR } = require('../lib/setup');
  fs.mkdirSync(CF_DIR, { recursive: true });
  const existing = path.join(CF_DIR, 'previous.json');
  fs.writeFileSync(existing, '{}');
  t.after(() => fs.rmSync(existing, { force: true }));
  const original = { tunnel: 'cloudflare', publicUrl: 'https://previous.example.com',
    cloudflareTunnel: { id: 'previous', credentialsFile: existing } };
  const back = Symbol('Back');
  const calls = [];
  let attempt;
  const parameters = {
    original, back, cancel: Symbol('Cancel'), open: null,
    io: {
      output: { columns: 80, rows: 18, write() {} },
      setHandler() { return () => {}; },
      editText: async () => 'fixture.example.com',
    },
    menu: async title => title === 'Cloudflare Tunnel' ? 1 : 0,
    run: async (_, args, opts) => {
      calls.push(args);
      if (args.includes('login')) {
        attempt = opts.env.USERPROFILE;
        assert.equal(path.dirname(attempt), CF_DIR);
        assert.equal(opts.env.HOME, attempt);
        fs.mkdirSync(path.join(attempt, '.cloudflared'));
        fs.writeFileSync(path.join(attempt, '.cloudflared', 'cert.pem'), 'fake');
      }
      return { code: 0, stdout: '', stderr: '' };
    }
  };
  await assert.rejects(configureTunnel('cloudflare', parameters), e => e === back);
  assert.deepEqual(calls, [['--version'], ['tunnel', 'login']]);
  assert.equal(fs.existsSync(attempt), false);
  assert.equal(fs.readFileSync(existing, 'utf8'), '{}');
});

test('retry repeats only the failed operation', async t => {
  const deps = fixture(t, [0, 'Finish Setup', 'Retry']);
  let attempts = 0;
  deps.configure = async tunnel => {
    if (++attempts === 1) throw new Error('unavailable');
    return { tunnel };
  };
  assert.equal(await runDraft(deps), true);
  assert.equal(attempts, 2);
  assert.equal(readConfigFile(deps.configFile).tunnel, 'quick');
});
