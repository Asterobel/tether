'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { detectTasks } = require('../lib/detect');

function folder(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-detect-'));
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); }
  return root;
}

test('no marker files: no tasks, and no assumptions about layout', () => {
  assert.deepStrictEqual(detectTasks(folder({ 'notes/readme.md': '#' })), {});
});

test('package manager follows the lockfile; unsafe script names are dropped', () => {
  const t = detectTasks(folder({ 'package.json': JSON.stringify({ scripts: { test: 'vitest', 'x && evil': 'x', prebuild: 'x', build: 'tsc' } }), 'pnpm-lock.yaml': '' }));
  assert.deepStrictEqual(Object.keys(t).sort(), ['pnpm:build', 'pnpm:test']);
  assert.strictEqual(t['pnpm:test'].command, 'pnpm run test');
  assert.match(t['pnpm:test'].preview, /vitest/);
});

test('JVM, Rust, Go, .NET, Python, Make and CMake projects are recognised', () => {
  const wrapper = process.platform === 'win32' ? { 'mvnw.cmd': '' } : { mvnw: '' };
  const t = detectTasks(folder({
    'pom.xml': '<project/>', ...wrapper, 'build.gradle.kts': '', 'Cargo.toml': '', 'go.mod': 'module x', 'App.csproj': '<Project/>',
    'pyproject.toml': '[tool.pytest.ini_options]', 'uv.lock': '', 'Makefile': 'all: build\nbuild:\n\techo hi\nVAR := 1\n', 'CMakeLists.txt': '',
  }));
  assert.match(t['maven:test'].command, process.platform === 'win32' ? /^mvnw\.cmd -B/ : /^\.\/mvnw -B/);
  for (const name of ['gradle:test', 'cargo:test', 'go:test', 'dotnet:test', 'python:test', 'make:all', 'make:build', 'cmake:build']) assert.ok(t[name], name);
  assert.strictEqual(t['python:test'].command, 'uv run pytest -q');
  assert.ok(!t['make:VAR'], 'variable assignments are not targets');
});
