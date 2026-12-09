'use strict';
// Zero-dependency TUI directory navigator for adding projects and workspaces.
// Supports arrow/jk movement, Enter/Right to open, Left/Backspace to go up (including Windows drive roots),
// Space to select, `/` live filtering, viewport scrolling, and inline validation errors.
const fs = require('fs');
const path = require('path');
const { createTerminalIO } = require('./prompt');
const { folderProblem } = require('./config');
const { createBlock, windowList, slideViewport, rowsOf, columnsOf, watchResize } = require('./listview');
const { GLYPHS, createTheme, keybar, listRow, statusGlyph, titleBlock } = require('./ui');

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

  const block = createBlock(out);

  function render() {
    const list = visible();
    const cols = columnsOf(out);
    const meta = [];
    if (filtering) meta.push(`${GLYPHS.search} ${query}_`);
    else if (query) meta.push(`${GLYPHS.search} ${query}`);
    if (notice) meta.push(theme.error(`${GLYPHS.err} ${notice}`));
    else if (readErr && list.length) meta.push(theme.warning(readErr));
    const head = [...titleBlock(title, driveMode ? 'Drives' : dir, cols, theme), ''];
    // Fixed lines: the head, the optional status line, one blank line and the hint line.
    const height = Math.max(3, Math.min(pageSize, rowsOf(out) - 1 - head.length - 2 - (meta.length ? 1 : 0)));
    const win = windowList({ cursor, offset, total: list.length, height });
    cursor = win.cursor; offset = win.offset;
    const lines = [...head];
    if (win.up) lines.push(theme.dim(`  ${GLYPHS.up} ${offset} more`));
    if (!list.length) {
      lines.push(`  ${theme.dim(readErr || 'No folders')}`);
    } else {
      const slice = list.slice(offset, offset + win.items);
      const nameWidth = Math.min(28, Math.max(...slice.map((e) => e.name.length)));
      slice.forEach((entry, idx) => {
        const isShared = !entry.drive && shared.has(normKey(entry.fullPath));
        const tag = [entry.current ? 'current' : '', isShared ? 'shared' : ''].filter(Boolean).join(` ${GLYPHS.sep} `);
        lines.push(listRow({ selected: offset + idx === cursor, status: statusGlyph(isShared ? 'ok' : '', theme), name: entry.name, meta: tag, nameWidth, width: cols, theme }));
      });
    }
    if (win.down) lines.push(theme.dim(`  ${GLYPHS.down} ${list.length - offset - win.items} more`));
    if (meta.length) lines.push(theme.dim(meta.join('   ')));
    lines.push('');
    const ud = `${GLYPHS.up}/${GLYPHS.down}`;
    lines.push(filtering
      ? keybar([['enter', 'apply'], ['esc', 'clear']], { theme, width: cols })
      : driveMode
        ? keybar([[ud, 'navigate'], ['enter', 'open'], ['esc', 'go back']], { theme, width: cols })
        : keybar([[ud, 'navigate'], [GLYPHS.right, 'open'], ['space', 'select'], ['/', 'filter'], ['esc', 'go back']], { theme, width: cols }));
    block.draw(lines);
  }

  loadDir(dir);
  const stopWatching = watchResize(out, render);
  render();

  return new Promise((resolve) => {
    const finish = (result) => {
      restore();
      stopWatching();
      block.clear();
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
