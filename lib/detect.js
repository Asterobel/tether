'use strict';
// Build/test task detection, in the spirit of VS Code task providers: look at marker files in the project root and
// offer the usual commands, so any project works without writing task config first. Commands are fixed templates
// (the model only picks a name); names taken from project files are restricted to a safe character set before they
// reach a shell. Every run still needs the owner's approval, and the approval prompt shows what will actually run.
const fs = require('fs');
const path = require('path');

const WIN = process.platform === 'win32';
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,59}$/;

const exists = (root, f) => { try { return fs.existsSync(path.join(root, f)); } catch { return false; } };
const readJson = (root, f) => { try { return JSON.parse(fs.readFileSync(path.join(root, f), 'utf8')); } catch { return null; } };
const readText = (root, f, max = 512 * 1024) => {
  try { const p = path.join(root, f); return fs.statSync(p).size <= max ? fs.readFileSync(p, 'utf8') : ''; } catch { return ''; }
};
const wrapper = (root, unix, win) => (WIN ? (exists(root, win) ? win : null) : (exists(root, unix) ? `./${unix}` : null));

function detectTasks(root) {
  const tasks = {};
  const add = (name, command, description, preview) => { if (SAFE_NAME.test(name) && !tasks[name]) tasks[name] = { command, description, detected: true, ...(preview ? { preview } : {}) }; };

  // JavaScript / TypeScript: package.json scripts, run with the package manager the lockfile implies.
  const pkg = readJson(root, 'package.json');
  if (pkg && pkg.scripts && typeof pkg.scripts === 'object') {
    const pm = exists(root, 'pnpm-lock.yaml') ? 'pnpm' : exists(root, 'yarn.lock') ? 'yarn' : (exists(root, 'bun.lockb') || exists(root, 'bun.lock')) ? 'bun' : 'npm';
    for (const [name, body] of Object.entries(pkg.scripts).slice(0, 40)) {
      if (typeof body !== 'string' || !SAFE_NAME.test(name) || /^(pre|post)/.test(name)) continue;
      add(`${pm}:${name}`, `${pm} run ${name}`, `package.json script: ${body.slice(0, 120)}`, `${name}: ${body}`);
    }
  }
  const deno = readJson(root, 'deno.json') || readJson(root, 'deno.jsonc');
  if (deno && deno.tasks && typeof deno.tasks === 'object') {
    for (const [name, body] of Object.entries(deno.tasks).slice(0, 40)) {
      const text = typeof body === 'string' ? body : body && body.command;
      if (SAFE_NAME.test(name) && typeof text === 'string') add(`deno:${name}`, `deno task ${name}`, `deno.json task: ${text.slice(0, 120)}`, `${name}: ${text}`);
    }
  }

  // JVM
  if (exists(root, 'pom.xml')) {
    const mvn = wrapper(root, 'mvnw', 'mvnw.cmd') || 'mvn';
    add('maven:test', `${mvn} -B -ntp test`, 'Maven: compile and run unit tests');
    add('maven:verify', `${mvn} -B -ntp verify`, 'Maven: full build with tests and checks');
  }
  if (['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'].some((f) => exists(root, f))) {
    const gradle = wrapper(root, 'gradlew', 'gradlew.bat') || 'gradle';
    add('gradle:test', `${gradle} test --console=plain`, 'Gradle: run unit tests');
    add('gradle:build', `${gradle} build --console=plain`, 'Gradle: full build with tests');
  }

  // Rust, Go, .NET
  if (exists(root, 'Cargo.toml')) {
    add('cargo:test', 'cargo test', 'Cargo: run tests');
    add('cargo:build', 'cargo build', 'Cargo: build');
    add('cargo:check', 'cargo check', 'Cargo: type-check without building');
  }
  if (exists(root, 'go.mod')) {
    add('go:test', 'go test ./...', 'Go: run all tests');
    add('go:build', 'go build ./...', 'Go: build all packages');
    add('go:vet', 'go vet ./...', 'Go: static checks');
  }
  let rootEntries = [];
  try { rootEntries = fs.readdirSync(root); } catch {}
  if (rootEntries.some((f) => /\.(sln|slnx|csproj|fsproj|vbproj)$/i.test(f))) {
    add('dotnet:build', 'dotnet build', '.NET: build');
    add('dotnet:test', 'dotnet test', '.NET: run tests');
  }

  // Python
  const pyproject = readText(root, 'pyproject.toml');
  const isPython = pyproject || exists(root, 'setup.py') || exists(root, 'requirements.txt');
  if (isPython && (exists(root, 'pytest.ini') || exists(root, 'conftest.py') || exists(root, 'tests') || exists(root, 'test') || /pytest/.test(pyproject) || exists(root, 'tox.ini'))) {
    add('python:test', exists(root, 'uv.lock') ? 'uv run pytest -q' : exists(root, 'poetry.lock') ? 'poetry run pytest -q' : `${WIN ? 'python' : 'python3'} -m pytest -q`, 'Python: run pytest');
  }

  // PHP
  const composer = readJson(root, 'composer.json');
  if (composer && composer.scripts && typeof composer.scripts === 'object') {
    for (const [name, body] of Object.entries(composer.scripts).slice(0, 40)) {
      if (SAFE_NAME.test(name) && !/^(pre|post)-/.test(name)) add(`composer:${name}`, `composer run-script ${name}`, 'composer.json script', `${name}: ${JSON.stringify(body)}`);
    }
  }

  // Generic: Makefile targets and CMake
  const makefile = ['Makefile', 'makefile', 'GNUmakefile'].find((f) => exists(root, f));
  if (makefile) {
    const targets = new Set();
    for (const m of readText(root, makefile).matchAll(/^([A-Za-z0-9][A-Za-z0-9_.-]*)\s*:(?!=)/gm)) targets.add(m[1]);
    for (const t of [...targets].slice(0, 30)) add(`make:${t}`, `make ${t}`, `Makefile target "${t}"`);
  }
  if (exists(root, 'CMakeLists.txt')) {
    add('cmake:build', 'cmake -S . -B build && cmake --build build', 'CMake: configure and build into ./build');
    add('cmake:test', 'ctest --test-dir build --output-on-failure', 'CMake: run tests (after cmake:build)');
  }
  return tasks;
}

module.exports = { detectTasks, SAFE_NAME };
