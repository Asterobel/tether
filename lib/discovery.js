'use strict';
// Discovery produces a provisional scope. Only applyFolders, called inside editConfig,
// converts a fresh, identical scope into registrations. No manifest is executed.
const fs = require('node:fs');
const path = require('node:path');
const { setImmediate: yieldTurn } = require('node:timers/promises');
const { folderProblem, slug, resolveProjects } = require('./config');

const markers = new Set([
  '.git', 'package.json', 'Cargo.toml', 'pom.xml', 'build.gradle', 'build.gradle.kts',
  'settings.gradle', 'settings.gradle.kts', 'pyproject.toml', 'setup.py', 'go.mod',
  'CMakeLists.txt', 'Makefile', 'project.godot', 'platformio.ini', 'deno.json', 'deno.jsonc',
  'pnpm-workspace.yaml', 'go.work', 'Gemfile', 'composer.json', 'mix.exs', 'pubspec.yaml',
]);
const marker = name => markers.has(name) || /\.(?:sln|csproj|fsproj|vbproj|uproject|rbxlx?|project\.json)$/i.test(name);
const excluded = /^(?:[.]|(?:node_modules|vendor|target|dist|build|out|coverage|__pycache__|venv|\$RECYCLE\.BIN|System Volume Information)$)/i;
const key = p => process.platform === 'win32' ? p.toLowerCase() : p;
const same = (a, b) => key(a) === key(b);
const MAX_ENTRIES = 4096;
const MAX_CHILDREN = 512;

function directory(folder) {
  const st = fs.lstatSync(folder);
  if (!st.isDirectory() || !same(fs.realpathSync.native(folder), folder)) throw new Error('Folder changed or linked: ' + folder);
  const problem = folderProblem(folder);
  if (problem) throw new Error(folder + ': ' + problem);
  return st;
}

function entries(dir, stopAtMarker = false) {
  const result = [];
  const stream = fs.opendirSync(dir);
  try {
    for (let e; (e = stream.readSync());) {
      if (result.length === MAX_ENTRIES) throw new Error('Too many entries to classify. Select a smaller folder.');
      result.push(e);
      if (stopAtMarker && marker(e.name) && (e.isFile() || (e.name === '.git' && e.isDirectory()))) return true;
    }
  } finally { stream.closeSync(); }
  return stopAtMarker ? false : result.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

// Only parse common, static declarations. Dynamic expressions never run.
// A literal path or one trailing /* is supported. No traversal or recursive globs.
function declarations(files, read) {
  const quoted = s => [...s.matchAll(/["']([^"'\r\n]+)["']/g)].map(m => m[1]);
  if (files.has('pnpm-workspace.yaml')) {
    const body = read('pnpm-workspace.yaml').match(/^packages:\s*((?:\s*-\s*[^\r\n]+)+|\[[^\]]*\])/m)?.[1];
    if (body) return { patterns: body.startsWith('[') ? quoted(body) : body.trim().split(/\r?\n/).map(s => s.trim().replace(/^-\s*/, '').replace(/['"]/g, '')), marker: 'package.json' };
  }
  if (files.has('package.json')) {
    let pkg;
    try { pkg = JSON.parse(read('package.json')); } catch { return null; }
    const patterns = pkg?.workspaces?.packages || pkg?.workspaces;
    if (Array.isArray(patterns)) return { patterns, marker: 'package.json' };
  }
  if (files.has('Cargo.toml')) {
    const block = read('Cargo.toml').split(/^\s*\[workspace\]\s*$/m)[1]?.split(/^\s*\[[a-z]/mi)[0];
    const members = block?.match(/^members\s*=\s*(\[[^\]]*\])/m);
    if (members) return { patterns: quoted(members[1]), omit: quoted(block.match(/^exclude\s*=\s*(\[[^\]]*\])/m)?.[1] || ''), marker: 'Cargo.toml' };
  }
  for (const file of ['settings.gradle', 'settings.gradle.kts']) if (files.has(file)) {
    const patterns = read(file).split(/\r?\n/).filter(line => /^\s*include(?:\s|\()/.test(line))
      .flatMap(line => quoted(line.split('//')[0])).map(p => p.replace(/^:/, '').replaceAll(':', '/'));
    if (patterns.length) return { patterns };
  }
  if (files.has('pom.xml')) {
    const xml = read('pom.xml').replace(/<!--[\s\S]*?-->/g, '');
    const modules = xml.match(/<modules>([\s\S]*?)<\/modules>/)?.[1];
    if (modules) return { patterns: [...modules.matchAll(/<module>([^<]+)<\/module>/g)].map(m => m[1].trim()), marker: 'pom.xml' };
  }
  const sln = [...files].find(name => name.endsWith('.sln'));
  if (sln) return { patterns: [...read(sln).matchAll(/^Project\([^)]+\)\s*=\s*"[^"]+",\s*"([^"]+\.(?:cs|fs|vb)proj)"/gm)]
    .map(m => path.posix.dirname(m[1].replaceAll('\\', '/'))) };
  return null;
}

function safeParts(relative) {
  const parts = relative.split('/');
  return parts.length <= 8 && parts.every(p => p && !excluded.test(p) && !/[\\:*?"<>|\x00-\x1f]/.test(p) && !/[ .]$/.test(p)) ? parts : null;
}

function member(root, relative) {
  const parts = safeParts(relative);
  if (!parts) throw new Error('Invalid workspace member');
  for (const part of parts) {
    root = path.join(root, part);
    if (!fs.lstatSync(root).isDirectory()) throw new Error('Workspace member unavailable or linked');
  }
  directory(root);
  return root;
}

function* classify(root) {
  const st = directory(root);
  const item = { path: root, name: path.basename(root), type: 'project', children: [], id: [st.dev, st.ino] };
  const all = entries(root);
  const files = new Set(all.filter(e => e.isFile()).map(e => e.name));
  const stamps = new Map([[root, st.mtimeMs]]);
  const read = name => {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 256 * 1024) throw new Error('Cannot safely inspect ' + file);
    stamps.set(file, stat.mtimeMs);
    return fs.readFileSync(file, 'utf8');
  };
  const decl = declarations(files, read);
  const standalone = all.some(e => marker(e.name) && (e.isFile() || e.isDirectory() && e.name === '.git'));
  const candidates = new Set();
  let budget = MAX_CHILDREN;
  const inspect = function* (pattern, remove) {
    if (typeof pattern !== 'string' || --budget < 0) throw new Error('Unsupported workspace declaration');
    const wildcard = pattern === '*' || pattern.endsWith('/*');
    const parent = wildcard ? pattern.slice(0, -1).replace(/\/$/, '') : pattern;
    if (parent && !safeParts(parent)) return;
    let base = root;
    if (parent) {
      try { base = member(root, parent); } catch { return; }
    }
    if (wildcard) stamps.set(base, fs.statSync(base).mtimeMs);
    for (const e of wildcard ? (base === root ? all : entries(base)) : [null]) {
      if (e && (!e.isDirectory() || excluded.test(e.name))) continue;
      if (--budget < 0) throw new Error('Too many projects to classify. Select smaller folders.');
      yield;
      const relative = e ? (parent ? parent + '/' : '') + e.name : parent;
      if (!relative) continue;
      if (remove) { candidates.delete(relative); continue; }
      let dir;
      try { dir = member(root, relative); } catch { continue; }
      stamps.set(dir, fs.statSync(dir).mtimeMs);
      if (decl?.marker ? fs.lstatSync(path.join(dir, decl.marker), { throwIfNoEntry: false })?.isFile() : entries(dir, true)) candidates.add(relative);
    }
  };
  if (decl || !standalone) {
    for (const pattern of decl?.patterns || ['*']) {
      const remove = typeof pattern === 'string' && pattern.startsWith('!');
      yield* inspect(remove ? pattern.slice(1) : pattern, remove);
    }
    for (const pattern of decl?.omit || []) yield* inspect(pattern, true);
    if (candidates.size >= (decl ? 1 : 2)) {
      item.type = 'workspace';
      item.scope = decl ? 'members' : 'marked';
      item.children = [...candidates].sort();
    }
  }
  return { item, stamps };
}

async function discover(folders, { signal, cache = new Map() } = {}) {
  const result = new Map();
  let count = 0;
  for (const folder of folders) {
    signal?.throwIfAborted();
    const root = path.resolve(folder);
    if (result.has(key(root))) continue;
    const cached = cache.get(root);
    if (cached && [...cached.stamps].every(([file, stamp]) => fs.lstatSync(file, { throwIfNoEntry: false })?.mtimeMs === stamp)) {
      result.set(key(root), cached.item);
      continue;
    }
    const scan = classify(root);
    let next;
    do {
      if (count++ % 8 === 0) await yieldTurn(undefined, { signal });
      signal?.throwIfAborted();
      next = scan.next();
    } while (!next.done);
    cache.set(root, next.value);
    result.set(key(root), next.value.item);
  }
  return [...result.values()];
}

// Reuse the same scanner synchronously at the configuration lock boundary.
function applyFolders(cfg, review) {
  const old = [...Object.values(cfg.projects || {}), ...(cfg.workspaces || [])]
    .map(spec => path.resolve(typeof spec === 'string' ? spec : spec.path));
  if (old.length) {
    const { projects } = resolveProjects(cfg, {});
    for (const project of projects) old.push(fs.realpathSync.native(project.path));
    const active = projects.find(p => !p.inactive);
    if (active && cfg.active === active.name) cfg.activeIdentity = { name: active.name, path: active.path };
  }
  const names = [];
  for (const item of review) {
    const scan = classify(item.path);
    let next;
    do { next = scan.next(); } while (!next.done);
    if (JSON.stringify(next.value.item) !== JSON.stringify(item)) throw new Error('Sharing scope changed. Review folders again.');
    if (old.some(p => same(p, item.path))) continue;
    if (item.type === 'workspace') {
      (cfg.workspaces ||= []).push({ path: item.path, scope: item.scope, ...(item.scope === 'members' && { members: item.children }) });
    } else {
      cfg.projects ||= {};
      const base = slug(item.name);
      let name = base;
      const taken = new Set(Object.keys(cfg.projects).map(s => s.toLowerCase()));
      for (let n = 2; taken.has(name.toLowerCase()); n++) name = base.slice(0, 35) + '-' + n;
      cfg.projects[name] = { path: item.path };
      names.push(name);
    }
    old.push(item.path);
  }
  return names;
}

function workspaceChildren(ws, root) {
  directory(root);
  if (ws.scope === 'members') {
    if (!Array.isArray(ws.members) || ws.members.length > MAX_CHILDREN) throw new Error('Invalid workspace membership');
    return ws.members.map(name => member(root, name));
  }
  if (ws.scope !== 'marked') throw new Error('Unknown workspace scope');
  const dirs = entries(root).filter(e => e.isDirectory() && !excluded.test(e.name));
  if (dirs.length > MAX_CHILDREN) throw new Error('Too many workspace children');
  const result = [];
  for (const e of dirs) {
    let child;
    try { child = member(root, e.name); } catch { continue; }
    if (entries(child, true)) result.push(child);
  }
  return result;
}

module.exports = { discover, applyFolders, workspaceChildren };
