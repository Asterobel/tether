'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const { chooseProject, renderProjects, reviewFolders } = require('../lib/projects');
const { cellWidth } = require('../lib/frame');
const { createTheme } = require('../lib/ui');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const projects = [
  { name: 'app', workspace: '/code', path: '/code/app', inactive: false },
  { name: 'second', workspace: '/other', path: '/other/second', inactive: true, readOnly: true },
  { name: 'solo', path: '/solo', inactive: true, readOnly: true },
];
function terminal() {
  let handler;
  let text;
  return {
    output: { columns: 80, rows: 24, write(s) { text = s; } },
    setHandler(fn) { handler = fn; return () => { handler = null; }; },
    press(name, str = '') { handler(str, { name }); },
    frame() { return text; },
  };
}

test('Projects enters workspaces and restores root selection. Search jumps across workspaces', async () => {
  const io = terminal();
  const result = chooseProject({ io, projects });
  assert.match(io.frame(), /Enter Open/);
  assert.doesNotMatch(io.frame(), /Continue|Search ─|Drives|Add Folders/);
  io.press('down'); io.press('return');
  assert.match(io.frame(), /Projects \/ other/);
  assert.match(io.frame(), /Enter Switch/);
  io.press('escape'); io.press('return');
  assert.match(io.frame(), /Projects \/ other/);
  io.press('slash', '/'); io.press('paste', 'app');
  assert.match(io.frame(), /Search ─/);
  assert.match(io.frame(), /Workspace\s+code/);
  io.press('escape');
  assert.match(io.frame(), /Projects \/ other/);
  io.press('slash', '/'); io.press('paste', 'app'); io.press('return');
  assert.equal(await result, projects[0]);
});

test('provisional selector has no commit and Q during search never cancels', async () => {
  const io = terminal();
  const result = chooseProject({ io, projects, setup: true });
  io.press('slash', '/'); io.press('q', 'q'); io.press('escape');
  io.press('down'); io.press('down');
  assert.match(io.frame(), /Enter Select/);
  io.press('return');
  assert.equal(await result, projects[2]);
});

test('review and project rendering bounded across widths and styles', () => {
  for (const [cols, rows] of [[30, 7], [40, 10], [60, 24], [80, 24], [90, 8], [120, 18], [135, 18], [160, 40], [200, 48]]) {
    for (const enabled of [true, false]) for (const iconStyle of ['standard', 'ascii', 'nerd']) {
      for (const state of [{}, { query: 'app' }, { review: [{ path: '/code', name: 'code', type: 'workspace', scope: 'marked', children: ['one', 'two'] }] }]) {
        const lines = renderProjects({ projects, cols, rows, iconStyle, theme: createTheme(enabled), ...state });
        assert.equal(lines.length, rows);
        for (const line of lines) assert.equal(cellWidth(line), cols - 1, line);
      }
    }
  }
});

test('escaped discovery cannot complete after cancellation', async t => {
  const io = terminal();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = reviewFolders({ io, folders: [root], setup: true });
  io.press('escape');
  assert.equal(await result, null);
  await new Promise(resolve => setImmediate(resolve));
  assert.doesNotMatch(io.frame(), /Continue/);
});

test('review folders Tab -> Enter confirms sharing without writing config', async t => {
  const io = terminal();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-ok-'));
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"demo"}');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = reviewFolders({ io, folders: [root], setup: true, iconStyle: 'auto' });
  await new Promise(resolve => setImmediate(resolve));
  io.press('tab', '\t');
  assert.match(io.frame(), /Enter Continue/);
  io.press('return', '\r');
  const grants = await result;
  assert.ok(Array.isArray(grants) && grants.length === 1);
  assert.equal(grants[0].path, path.resolve(root));
});
