'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { discover, applyFolders } = require('../lib/discovery');
const { resolveProjects, setActive } = require('../lib/config');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'projects-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const at = (...parts) => path.join(root, ...parts);
  const file = (name, text = '') => {
    fs.mkdirSync(path.dirname(at(name)), { recursive: true });
    fs.writeFileSync(at(name), text);
  };
  return { root, at, file };
}

test('standalone evidence wins over nested repositories and generated content', async t => {
  const { root, file } = fixture(t);
  file('src/code'); file('node_modules/thing/package.json'); file('tests/demo');
  assert.equal((await discover([root]))[0].type, 'project');
  file('工具/.git/config'); file('client/.git', 'gitdir: ../.worktrees/client');
  assert.deepEqual((await discover([root]))[0].children.sort(), ['client', '工具']);
  file('.git/config');
  assert.equal((await discover([root]))[0].type, 'project');
});

test('review has no authority until applied; marker policy only admits eligible future children', async t => {
  const { root, file, at } = fixture(t);
  file('one/game.rbxlx'); file('two/pyproject.toml'); file('docs/example');
  const review = await discover([root, root]);
  assert.equal(review.length, 1);
  const cfg = { projects: { pinned: { path: at('one'), readOnly: true } }, active: 'pinned' };
  applyFolders(cfg, review);
  file('three/Cargo.toml');
  const state = resolveProjects(cfg, {});
  assert.deepEqual(state.projects.map(p => p.name).sort(), ['pinned', 'three', 'two']);
  assert.ok(state.projects.every(p => p.readOnly));
  assert.equal(state.projects[1].workspace, root);
});

for (const [manifest, text, marker] of [
  ['package.json', '{"workspaces":{"packages":["apps/*"]}}', 'package.json'],
  ['pnpm-workspace.yaml', "packages:\n  - 'apps/*'\n", 'package.json'],
  ['Cargo.toml', '[workspace]\nmembers = ["apps/*"]', 'Cargo.toml'],
  ['settings.gradle.kts', 'include(":apps:one", ":apps:two")', 'build.gradle'],
  ['pom.xml', '<project><modules><module>apps/one</module><module>apps/two</module></modules></project>', 'pom.xml'],
  ['sample.sln', 'Project("{}") = "one", "apps\\one\\one.csproj", "{}"\nProject("{}") = "two", "apps\\two\\one.csproj", "{}"', 'one.csproj'],
]) test('declared membership is bounded and pinned for ' + manifest, async t => {
  const { root, file } = fixture(t);
  file(manifest, text); file('.git/config');
  file('apps/one/' + marker); file('apps/two/' + marker); file('other/' + marker);
  const cfg = {};
  const review = await discover([root]);
  assert.deepEqual(review[0].children, ['apps/one', 'apps/two']);
  applyFolders(cfg, review);
  file('apps/added/' + marker);
  const state = resolveProjects(cfg, {});
  assert.deepEqual(state.projects.map(p => p.name), ['one', 'two']);
  file(manifest, 'invalid');
  assert.throws(() => applyFolders({}, review), /changed/);
});

test('declared escapes and replaced junctions cannot grant access', async t => {
  const { at, file } = fixture(t);
  file('parent/package.json', '{"workspaces":["../outside","local"]}');
  file('outside/package.json'); file('parent/local/package.json');
  const review = await discover([at('parent')]);
  assert.deepEqual(review[0].children, ['local']);
  const cfg = {};
  applyFolders(cfg, review);
  fs.renameSync(at('parent/local'), at('old'));
  fs.symlinkSync(at('outside'), at('parent/local'), 'junction');
  assert.throws(() => applyFolders({}, review), /changed/);
  assert.deepEqual(resolveProjects(cfg, {}).projects, []);
});

test('abort prevents a partially discovered selection from returning', async t => {
  const { root, file } = fixture(t);
  for (let i = 0; i < 100; i++) file(i + '/go.mod');
  const controller = new AbortController();
  const result = discover([root], { signal: controller.signal });
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
});

test('a colliding slug cannot inherit active write access or pass stale selection', async t => {
  const { file, at } = fixture(t);
  file('work/app!/go.mod'); file('work/two/go.mod');
  const cfg = {};
  applyFolders(cfg, await discover([at('work')]));
  file('config.json', JSON.stringify(cfg));
  setActive(at('config.json'), 'app', at('work/app!'));
  file('work/app/go.mod');
  const changed = resolveProjects(JSON.parse(fs.readFileSync(at('config.json'), 'utf8')), {});
  assert.ok(changed.projects.every(p => p.readOnly || p.path === at('work/app!')));
  assert.throws(() => setActive(at('config.json'), 'app', at('work/app!')), /changed/);
});

test('reselecting an authorized child does not override the workspace read-only policy', async t => {
  const { file, at } = fixture(t);
  file('work/one/package.json'); file('work/two/go.mod');
  const cfg = { active: 'one', workspaces: [{path: at('work'), readOnly: true}] };
  applyFolders(cfg, await discover([at('work/one')]));
  assert.ok(resolveProjects(cfg, {}).projects.every(p => p.readOnly));
});
