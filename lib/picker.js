'use strict';
// Zero-dependency TUI directory navigator for adding projects and workspaces.
// Supports arrow/jk movement, Enter/Right to open, Left/Backspace to go up (including Windows drive roots),
// Space to select, `/` live filtering, viewport scrolling, and inline validation errors.
const fs = require('fs');
const path = require('path');
const { createTerminalIO } = require('./prompt');
const { folderProblem } = require('./config');
const { GLYPHS, fit, createTheme, keybar } = require('./ui');

const ESC = '\x1b[';
const SKIP = new Set(['node_modules', '$RECYCLE.BIN', 'System Volume Information']);
const normKey = (p) => {
  const r = path.resolve(p);
  return process.platform === 'win32' || process.platform === 'darwin' ? r.toLowerCase() : r;
};

function detectWindowsDrives() {
  if (process.platform !== 'win32') return [];
  const drives = [];
  for (let c = 65; c <= 90; c++) {
    const root = `${String.fromCharCode(c)}:\\`;
    try { if (fs.existsSync(root)) drives.push(root); } catch {}
  }
  return drives;
}

function listSubdirs(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { dirs: [], error: 'Unreadable folder' };
  }
  const dirs = [];
  for (const e of entries) {
    if (e.name.startsWith('.') || SKIP.has(e.name)) continue;
    let isDir = e.isDirectory();
    if (!isDir && e.isSymbolicLink()) {
      try { isDir = fs.statSync(path.join(dir, e.name)).isDirectory(); } catch {}
    }
    if (isDir) dirs.push({ name: e.name, fullPath: path.join(dir, e.name) });
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return { dirs, error: '' };
}

/** Entries matching a live filter; the "current folder" row always stays. Case-insensitive substring. */
function filterEntries(entries, query) {
  if (!query) return entries;
  const q = query.toLowerCase();
  return entries.filter((e) => e.current || e.name.toLowerCase().includes(q));
}

/** Sliding window: keeps `cursor` inside [offset, offset + rows). Returns { cursor, offset } (cursor clamped to the list). */
function slideViewport({ cursor, offset, total, rows }) {
  let cur = Math.min(Math.max(0, cursor), Math.max(0, total - 1));
  let off = Math.max(0, offset);
  if (cur < off) off = cur;
  if (cur >= off + rows) off = cur - rows + 1;
  return { cursor: cur, offset: off };
}

/** Drive-root entries for the "parent of a drive root" view (Windows only; `list` is injectable for tests). */
function driveEntries(list = detectWindowsDrives) {
  return list().map((d) => ({ drive: true, name: d, fullPath: d }));
}

/**
 * The picker only chooses a path. It goes through the SAME validator as a typed path (folderProblem by default):
 * returns '' when allowed, else the one-line reason shown inline.
 */
function checkChoice(target, validate = folderProblem) {
  try { return (typeof validate === 'function' && validate(target)) || ''; } catch (e) { return e.message || 'not allowed'; }
}

/**
 * Interactive folder picker. Resolves to the chosen folder path, or null if cancelled.
 * Pass an existing `io` (from createTerminalIO) to run as an inline overlay without fighting over raw mode.
 */
function chooseFolder({
  startDir = process.cwd(),
  title = 'Add folder',
  sharedPaths = [],
  validate = folderProblem,
  io = null,
  input = process.stdin,
  output = process.stdout,
  pageSize = 12,
  listDrives = detectWindowsDrives,
  color = undefined,
} = {}) {
  const ownIO = !io;
  const term = io || createTerminalIO({ input, output, color });
  const out = term.output || output;
  const theme = term.theme || createTheme(color);
  const shared = new Set((sharedPaths || []).filter(Boolean).map(normKey));

  let dir = path.resolve(startDir);
  if (!fs.existsSync(dir)) dir = process.cwd();
  let driveMode = false;
  let allEntries = [];
  let readErr = '';
  let notice = '';
  let query = '';
  let filtering = false;
  let cursor = 0;
  let offset = 0;
  let drawn = 0;

  function loadDir(targetDir, highlightName = null) {
    driveMode = false;
    dir = path.resolve(targetDir);
    const { dirs, error } = listSubdirs(dir);
    readErr = error;
    allEntries = [{ current: true, name: '.', fullPath: dir }, ...dirs];
    query = '';
    filtering = false;
    notice = '';
    if (highlightName) {
      const idx = allEntries.findIndex((e) => !e.current && e.name.toLowerCase() === highlightName.toLowerCase());
      cursor = idx >= 0 ? idx : 0;
    } else {
      cursor = 0;
    }
    offset = 0;
  }

  function loadDrives(highlightRoot = null) {
    const drives = listDrives();
    if (!drives.length) return false;
    driveMode = true;
    readErr = '';
    allEntries = drives.map((d) => ({ drive: true, name: d, fullPath: d }));
    query = '';
    filtering = false;
    notice = '';
    const idx = highlightRoot ? allEntries.findIndex((e) => e.fullPath.toLowerCase() === highlightRoot.toLowerCase()) : 0;
    cursor = idx >= 0 ? idx : 0;
    offset = 0;
    return true;
  }

  function visible() { return filterEntries(allEntries, query); }

  function clampViewport(list) {
    const maxRows = Math.max(4, Math.min(pageSize, (out.rows || 24) - 8));
    ({ cursor, offset } = slideViewport({ cursor, offset, total: list.length, rows: maxRows }));
    return maxRows;
  }

  function clear() {
    if (drawn) {
      out.write(`${ESC}${drawn}A${ESC}0J`);
      drawn = 0;
    }
  }

  function render() {
    clear();
    const list = visible();
    const maxRows = clampViewport(list);
    const cols = out.columns || 100;
    const lines = [];

    lines.push(fit(`  ${theme.bold(title)}`, cols));
    lines.push(fit(`  ${theme.dim(driveMode ? 'Drives' : dir)}`, cols));
    lines.push('');

    if (!list.length) {
      lines.push(fit(`    ${theme.dim(readErr || 'No folders')}`, cols));
    } else {
      const slice = list.slice(offset, offset + maxRows);
      const nameCol = Math.min(34, Math.max(16, ...slice.map((e) => e.name.length + 2)));
      slice.forEach((entry, idx) => {
        const active = offset + idx === cursor;
        const isShared = !entry.drive && shared.has(normKey(entry.fullPath));
        const tag = entry.current
          ? theme.dim(isShared ? `current  ${GLYPHS.ok} shared` : 'current')
          : isShared ? theme.green(`${GLYPHS.ok} shared`) : '';
        const icon = entry.drive ? '' : `${GLYPHS.caret} `;
        const padded = entry.name.padEnd(nameCol);
        const row = active
          ? `  ${theme.cyan(`${GLYPHS.arrow} ${icon}${padded}`)}${tag}`
          : `    ${theme.dim(icon)}${padded}${tag}`;
        lines.push(fit(row, cols));
      });
    }

    lines.push('');
    const meta = [];
    if (list.length > maxRows) meta.push(`${offset + 1}-${Math.min(offset + maxRows, list.length)} of ${list.length}`);
    if (filtering) meta.push(`/ ${query}_`);
    else if (query) meta.push(`/ ${query}`);
    if (notice) meta.push(theme.red(`${GLYPHS.err} ${notice}`));
    else if (readErr && list.length) meta.push(theme.yellow(readErr));
    if (meta.length) lines.push(fit(`  ${theme.dim(meta.join('   '))}`, cols));

    const bar = filtering
      ? keybar([['enter', 'apply'], ['esc', 'clear']], { indent: 2, theme })
      : driveMode
        ? keybar([['↑↓', 'move'], ['enter', 'open'], ['esc', 'cancel']], { indent: 2, theme })
        : keybar([['↑↓', 'move'], ['→', 'open'], ['←', 'up'], ['space', 'select'], ['/', 'filter'], ['esc', 'cancel']], { indent: 2, theme });
    lines.push(fit(bar, cols));

    out.write(lines.join('\n') + '\n');
    drawn = lines.length;
  }

  loadDir(dir);
  render();

  return new Promise((resolve) => {
    const finish = (result) => {
      restore();
      clear();
      if (ownIO) term.close();
      resolve(result);
    };

    const trySelect = (targetPath) => {
      const problem = checkChoice(targetPath, validate);
      if (problem) {
        notice = problem;
        render();
        return;
      }
      finish(targetPath);
    };

    const restore = term.setHandler((str, key = {}) => {
      const list = visible();

      if (filtering) {
        if (key.name === 'escape') { query = ''; filtering = false; cursor = 0; offset = 0; render(); return; }
        if (key.name === 'return' || key.name === 'enter') { filtering = false; render(); return; }
        if (key.name === 'backspace') { query = query.slice(0, -1); cursor = 0; offset = 0; render(); return; }
        if (!key.ctrl && !key.meta && str && !/[\x00-\x1f\x7f]/.test(str)) {
          query += str;
          cursor = 0;
          offset = 0;
          render();
        }
        return;
      }

      if (key.name === 'escape' || str === 'q') {
        if (query) { query = ''; cursor = 0; offset = 0; render(); return; }
        finish(null);
        return;
      }
      if (str === '/' && !driveMode) {
        filtering = true;
        notice = '';
        render();
        return;
      }
      if (key.name === 'up' || str === 'k') {
        if (list.length) cursor = (cursor + list.length - 1) % list.length;
        notice = '';
        render();
        return;
      }
      if (key.name === 'down' || str === 'j' || key.name === 'tab') {
        if (list.length) cursor = (cursor + 1) % list.length;
        notice = '';
        render();
        return;
      }
      if (key.name === 'left' || key.name === 'backspace') {
        if (driveMode) return;
        const parent = path.dirname(dir);
        if (parent === dir) {
          loadDrives(dir);
        } else {
          loadDir(parent, path.basename(dir));
        }
        render();
        return;
      }
      if (key.name === 'right') {
        const item = list[cursor];
        if (!item) return;
        if (item.current) return;
        loadDir(item.fullPath);
        render();
        return;
      }
      if (key.name === 'return' || key.name === 'enter') {
        const item = list[cursor];
        if (!item) return;
        if (item.current) { trySelect(item.fullPath); return; }
        loadDir(item.fullPath);
        render();
        return;
      }
      if (key.name === 'space' || str === ' ' || str === 's') {
        if (driveMode) return;
        const item = list[cursor];
        trySelect(item ? item.fullPath : dir);
      }
    });
  });
}

module.exports = { chooseFolder, listSubdirs, detectWindowsDrives, filterEntries, slideViewport, driveEntries, checkChoice };
