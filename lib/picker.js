'use strict';
// One browser for setup, Settings and the single-path CLI. Draft paths grant no access.
const fs = require('node:fs');
const path = require('node:path');
const { createTerminalIO } = require('./prompt');
const { folderProblem } = require('./config');
const { createBlock, windowList, slideViewport, rowsOf, columnsOf, watchResize } = require('./listview');
const { GLYPHS, createTheme, makeGlyphs, plain } = require('./ui');
const { renderPanel, controlBar, hstack, cellWidth, padCell, clipCell, alignLR, outerWidth } = require('./frame');
const { iconFor } = require('./file-icons');

const SKIP = new Set(['node_modules', '$RECYCLE.BIN', 'System Volume Information']);
const SORT_KEYS = ['name', 'size'];
const clean = s => String(s).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '?');
function pathTail(p, width) {
  const safe = clean(p);
  if (cellWidth(safe) <= width) return safe;
  const tail = [...safe].slice(-Math.max(1, width - cellWidth(GLYPHS.ellipsis)));
  while (tail.length && cellWidth(GLYPHS.ellipsis + tail.join('')) > width) tail.shift();
  return GLYPHS.ellipsis + tail.join('');
}
const normKey = (p) => {
  const r = path.resolve(p);
  return process.platform === 'win32' || process.platform === 'darwin' ? r.toLowerCase() : r;
};

function detectWindowsDrives() {
  if (process.platform !== 'win32') {
    const roots = ['/'];
    for (const base of ['/Volumes', '/mnt', '/media', '/run/media']) {
      try {
        for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
          if (entry.isDirectory()) roots.push(path.join(base, entry.name));
        }
      } catch { /* optional mount point */ }
    }
    return roots;
  }
  const drives = [];
  for (let c = 65; c <= 90; c++) {
    const root = `${String.fromCharCode(c)}:\\`;
    try { if (fs.existsSync(root)) drives.push(root); } catch {}
  }
  return drives;
}

/** Human-readable byte size: "0 B", "127 B", "1.58 KB", "30.98 MB". */
function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let n = bytes / 1024;
  let u = 0;
  while (n >= 1024 && u < units.length - 1) { n /= 1024; u++; }
  return `${n >= 100 ? n.toFixed(0) : n.toFixed(2)} ${units[u]}`;
}

function listSubdirs(dir) {
  const { entries, error } = listEntries(dir, { includeFiles: false });
  return { dirs: entries.map(({ name, fullPath }) => ({ name, fullPath })), error };
}

function listEntries(dir, { showHidden = false, includeFiles = true } = {}) {
  let raw;
  try { raw = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return { entries: [], error: 'Unreadable folder' }; }
  const entries = [];
  for (const e of raw) {
    if (!showHidden && (e.name.startsWith('.') || SKIP.has(e.name))) continue;
    const isDir = e.isDirectory() && !e.isSymbolicLink();
    if (!includeFiles && !isDir) continue;
    const fullPath = path.join(dir, e.name);
    // Cache a file's size only when it enters the viewport or size sorting needs it.
    let size = e.isFile() ? undefined : null;
    entries.push({
      name: e.name, fullPath, isDir, isLink: e.isSymbolicLink(),
      get size() {
        if (size === undefined) {
          try { size = fs.lstatSync(fullPath).size; } catch { size = null; }
        }
        return size;
      },
    });
  }
  return { entries: sortEntries(entries), error: '' };
}

/** Sorts filesystem entries, keeping `.` (current) first and directories grouped above files. */
function sortEntries(entries, { by = 'name', desc = false } = {}) {
  const dirMul = desc ? -1 : 1;
  return entries.slice().sort((a, b) => {
    if (a.current && !b.current) return -1;
    if (!a.current && b.current) return 1;
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    let cmp = 0;
    if (by === 'size') cmp = (a.size || 0) - (b.size || 0);
    if (cmp === 0) cmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    return cmp * dirMul;
  });
}

/** Entries matching a live filter; the "current folder" row always stays. Case-insensitive substring. */
function filterEntries(entries, query) {
  if (!query) return entries;
  const q = query.toLowerCase();
  return entries.filter((e) => e.current || e.name.toLowerCase().includes(q));
}

/** Drive-root entries for the "parent of a drive root" view (`list` is injectable for tests). */
function driveEntries(list = detectWindowsDrives) {
  return list().map((d) => ({ drive: true, isDir: true, name: d, fullPath: d, size: null }));
}

/**
 * The picker only chooses a path. It goes through the SAME validator as a typed path (folderProblem by default):
 * returns '' when allowed, else the one-line reason shown inline.
 */
function checkChoice(target, validate = folderProblem) {
  try { return validate(target) || ''; } catch (e) { return e.message || 'not allowed'; }
}

function chooseFolder(options) {
  return chooseFolders({ ...options, single: true });
}

function chooseFolders({
  startDir = process.cwd(), draft = {}, sharedPaths = [], validate = folderProblem, setup = false,
  single = false, canBack = false, title = 'Add folder', io, input = process.stdin, output = process.stdout,
  pageSize = Infinity, listDrives = detectWindowsDrives, readDirectory = listEntries,
  pathApi = path, color, iconStyle = 'standard',
} = {}) {
  const term = io || createTerminalIO({ input, output, color });
  const out = term.output || output;
  const theme = term.theme || createTheme(color);
  const g = iconStyle === 'ascii' ? makeGlyphs(true) : GLYPHS;
  const shared = new Set(sharedPaths.filter(Boolean).map(normKey));
  const selected = draft.selected ??= [];
  const history = draft.history ??= new Map();
  const mounts = listDrives();
  const mountKeys = new Set(mounts.map(normKey));
  const problem = p => mountKeys.has(normKey(p)) ? 'Cannot share a whole drive.' : checkChoice(p, validate);
  const rootOf = dir => mounts.reduce((root, mount) => {
    const rel = pathApi.relative(mount, dir);
    return !pathApi.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + pathApi.sep) && mount.length > root.length ? mount : root;
  }, pathApi.parse(dir).root);
  let dir = pathApi.resolve(draft.dir || startDir);
  let { cursor = 0, offset = 0, sortBy = 'name', desc = false, showHidden = false, driveMode = false } = draft;
  let focus = 'browser', option = 0, selection = 0, selectionOffset = 0;
  let query = '', filtering = false, previous, entries, list, notice = '', error = '', hit, lastClick;

  function remember() {
    if (!driveMode) history.set(rootOf(dir), { dir, cursor, offset });
    Object.assign(draft, { dir, cursor, offset, sortBy, desc, showHidden, driveMode });
  }

  function reload(keep) {
    const result = driveMode ? { entries: driveEntries(() => mounts), error: '' } : readDirectory(dir, { showHidden });
    error = result.error;
    entries = result.entries;
    if (!driveMode) {
      if (sortBy !== 'name' || desc) entries = sortEntries(entries, { by: sortBy, desc });
      entries.unshift({ current: true, name: '.', isDir: true, fullPath: dir });
    }
    list = filterEntries(entries, query);
    if (keep) cursor = Math.max(0, list.findIndex(e => normKey(e.fullPath) === normKey(keep)));
    lastClick = null;
  }

  function navigate(target, keep, drive = false) {
    remember();
    driveMode = !target;
    const saved = drive && history.get(target);
    if (target) dir = saved?.dir || pathApi.resolve(target);
    cursor = saved?.cursor || 0;
    offset = saved?.offset || 0;
    query = '';
    filtering = false;
    focus = 'browser';
    reload(keep);
  }

  function controls() {
    const ud = g.up + g.down, lr = g.left + g.right;
    if (filtering) return [[ud, 'Navigate'], ['Enter', 'Apply'], ['Esc', 'Clear', 1]];
    const back = query && focus === 'browser' ? [['Esc', 'Clear', 1]]
      : setup ? [['Esc', canBack ? 'Back' : 'Cancel', 1], ['Q', 'Cancel Setup', 1]] : [['Esc', 'Back', 1]];
    const keys = {
      browser: [[ud, 'Navigate'], [lr, 'Browse'], ['Enter', driveMode ? 'Open' : 'Select', 2], ['Tab', 'Focus', 2], ['/', 'Search']],
      selection: [[ud, 'Navigate'], ['Enter', 'Remove', 2], ['Tab', 'Focus', 2]],
      continue: [['Enter', 'Continue', 2], ['Tab', 'Focus']],
      toolbar: [[lr, 'Navigate'], ['Enter', 'Select', 2], ['Tab', 'Browser']],
    };
    return [...keys[focus], ...back];
  }

  function row(text, width, active) {
    const padded = padCell(text, width);
    // A color reset inside a selected row must restore the background through its last cell.
    return active ? theme.selected(theme.enabled ? padded.replaceAll('\x1b[0m', '\x1b[39;22m') : plain(padded)) : padded;
  }

  function toolbar(width) {
    const labels = mounts.map(m => iconFor({ drive: true }, iconStyle) + ' ' + clean(m));
    labels.push((sortBy === 'name' ? 'Name' : 'Size') + ' ' + (desc ? g.down : g.up), 'Hidden ' + (showHidden ? 'On' : 'Off'));
    const active = mounts.indexOf(rootOf(dir));
    const target = focus === 'toolbar' ? option : Math.max(0, active);
    let first = 0;
    while (first < target && cellWidth(labels.slice(first, target + 1).join('   ')) > width) first++;
    let text = '';
    for (let i = first; i < labels.length; i++) {
      const gap = i === first ? 0 : 3;
      const remaining = width - cellWidth(text) - gap;
      if (remaining <= 0 || (i > first && cellWidth(labels[i]) > remaining)) break;
      const value = clipCell(labels[i], remaining);
      const x = 3 + cellWidth(text) + gap;
      hit.options.push({ x, end: x + cellWidth(value), i });
      text += ' '.repeat(gap) + (focus === 'toolbar' && i === option ? theme.selected(value)
        : i === active && !driveMode ? theme.accent(value) : value);
    }
    return text;
  }

  function render() {
    const width = outerWidth(columnsOf(out));
    const rows = rowsOf(out) - (out.tetherFullscreen ? 0 : 1);
    const searching = filtering || !!query;
    const compact = rows < (searching ? 13 : width < 51 && setup ? 12 : 10);
    const multiLine = setup && !filtering && width < 54 && rows >= 7;
    const split = width >= 51 && !single;
    const showSelection = !single && (split || focus === 'selection' || focus === 'continue');
    const side = split ? Math.max(19, Math.min(40, Math.floor(width * .35))) : width;
    const main = split ? width - side - 1 : width;
    const height = Math.max(3, rows - (compact ? 2 : 6) - (searching ? compact ? 1 : 3 : 0) - Number(multiLine));
    const header = height >= 5;
    const capacity = Math.max(1, Math.min(pageSize, height - 2 - Number(header)));
    const win = capacity >= 3 ? windowList({ cursor, offset, total: list.length, height: capacity })
      : { ...slideViewport({ cursor, offset, total: list.length, rows: capacity }), items: Math.min(list.length, capacity), up: 0, down: 0 };
    ({ cursor, offset } = win);
    hit = { options: [], main, height, win, top: compact ? 1 : 3, split };
    const drives = toolbar(width - 4);
    const lines = compact ? ['  ' + drives] : renderPanel({ title: 'Drives', lines: [drives], theme, width });
    const body = [], w = main - 4;
    if (header) body.push(theme.dim(alignLR('Name', 'Size', w)));
    if (win.up) body.push(theme.dim(g.up + ' ' + offset + ' more'));
    hit.first = lines.length + body.length + 2;
    if (!list.length) body.push(theme.dim('No matches'));
    const selectedKeys = new Set(selected.map(normKey));
    for (let i = offset; i < offset + win.items; i++) {
      const e = list[i], key = normKey(e.fullPath);
      const marked = selectedKeys.has(key) || shared.has(key);
      const connector = i === list.length - 1 ? g.treeEnd : g.treeMid;
      const prefix = (marked ? theme.green(g.ok) : ' ') + ' ' + (w >= 20 ? theme.dim(connector + g.hline) + ' ' : '');
      const name = clean(e.name) + (e.isDir && !e.drive ? '/' : '');
      const label = prefix + iconFor(e, iconStyle, theme) + ' ' + (marked ? theme.green(name) : e.isDir ? theme.cyan(name) : name);
      body.push(row(alignLR(label, shared.has(key) ? 'Shared' : formatSize(e.size), w), w, focus === 'browser' && cursor === i));
    }
    if (win.down) body.push(theme.dim(g.down + ' ' + (list.length - offset - win.items) + ' more'));
    const count = driveMode ? mounts.length : entries.length - 1;
    const location = driveMode ? 'Drives (' + count + ')' : single ? title : pathTail(dir + ' (' + count + ')', main - 5);
    const browser = renderPanel({ title: location, lines: body, width: main, height, theme });
    if (showSelection) {
      const sw = side - 4;
      const items = [], available = height - 3;
      const stride = available >= 2 ? 2 : 1;
      const visible = Math.max(1, Math.floor(available / stride));
      const viewport = slideViewport({ cursor: selection, offset: selectionOffset, total: selected.length, rows: visible });
      selection = viewport.cursor;
      selectionOffset = viewport.offset;
      Object.assign(hit, { stride, visible });
      for (let i = selectionOffset; i < Math.min(selected.length, selectionOffset + visible); i++) {
        const p = selected[i];
        const label = iconFor({ isDir: true }, iconStyle) + ' ' + clean(pathApi.basename(p));
        items.push(row(theme.green(label), sw, focus === 'selection' && i === selection));
        if (stride === 2) items.push(theme.dim('  ' + pathTail(pathApi.dirname(p), sw - 2)));
      }
      while (items.length < available) items.push('');
      const action = 'Continue ' + g.right;
      items.push(row(selected.length ? action.padStart(sw) : theme.dim(action.padStart(sw)), sw, focus === 'continue'));
      const panel = renderPanel({ title: 'Selection (' + selected.length + ')', lines: items, width: side, height, theme });
      lines.push(...(split ? hstack([browser, panel]) : panel));
    } else lines.push(...browser);
    if (searching) {
      const search = clean(query) + (filtering ? '_' : '');
      lines.push(...(compact ? [clipCell('/ ' + search, width)] : renderPanel({ title: 'Search', lines: [search], width, theme })));
    }
    const hint = notice || error;
    const pairs = controls();
    const format = keys => controlBar(keys, { width: width - (compact ? 0 : 4), theme, gap: width < 80 ? 1 : 3 });
    const bars = [hint ? theme.warning(clean(hint)) : format(multiLine ? pairs.filter(k => k[2] !== 1) : pairs)];
    if (multiLine) bars.push(format(pairs.filter(k => k[2] === 1)));
    lines.push(...(compact ? bars.map(s => clipCell(s, width)) : renderPanel({ title: 'Controls', lines: bars, width, theme })));
    block.draw(lines);
  }

  const block = createBlock(out);
  reload();
  term.setMouse?.(true);
  const stop = watchResize(out, render);
  render();
  return new Promise(resolve => {
    let done = false;
    function finish(result) {
      done = true;
      remember();
      restore();
      stop();
      term.setMouse?.(false);
      block.clear();
      if (!io) term.close();
      resolve(result);
    }

    function proceed() {
      if (!selected.length) return;
      for (const p of selected) {
        notice = problem(p);
        if (notice) return;
      }
      finish(selected.slice());
    }

    function remove(i) {
      selected.splice(i, 1);
      if (!selected.length) focus = 'browser';
    }

    function activate(e, open = false) {
      if (!e || !e.isDir) { notice = 'Select a folder.'; return; }
      if (e.drive || open) {
        if (!e.current) navigate(e.fullPath, null, e.drive);
        return;
      }
      const i = selected.findIndex(p => normKey(p) === normKey(e.fullPath));
      if (i >= 0) return remove(i);
      notice = problem(e.fullPath);
      if (notice) return;
      if (single) return finish(e.fullPath);
      selected.push(e.fullPath);
    }

    function optionAction(i) {
      option = i;
      if (i < mounts.length) return navigate(mounts[i], null, true);
      if (i === mounts.length + 1) showHidden = !showHidden;
      else if (!desc) desc = true;
      else { desc = false; sortBy = sortBy === 'name' ? 'size' : 'name'; }
      reload(list[cursor]?.fullPath);
    }

    function mouse({ action, button, row, col }) {
      const { top, height, main, first, win, stride, split } = hit;
      const side = stride && (!split || col > main + 1);
      if (action === 'wheelup' || action === 'wheeldown') {
        const delta = action === 'wheelup' ? -1 : 1;
        if (side && selected.length) { focus = 'selection'; selection += delta; }
        else if (!side) { focus = 'browser'; cursor += delta; }
        return;
      }
      if (!out.tetherFullscreen || button !== 0 || action !== 'down') return;
      if (row === (top === 1 ? 1 : 2)) {
        const item = hit.options.find(o => o.x <= col && col < o.end);
        if (item) optionAction(item.i);
        return;
      }
      if (side) {
        if (row === top + height - 1 && selected.length && col >= columnsOf(out) - 12) return proceed();
        const idx = selectionOffset + Math.floor((row - top - 2) / stride);
        if (row > top + 1 && row < top + height - 1 && idx < selected.length) {
          focus = 'selection';
          selection = idx;
        }
        return;
      }
      if (row < first || row >= first + win.items || col < 3 || col > main - 2) return;
      focus = 'browser';
      cursor = offset + row - first;
      const item = list[cursor];
      if (col === 3) return activate(item);
      const now = Date.now();
      if (lastClick?.item === item && now - lastClick.time < 450) activate(item, true);
      else lastClick = { item, time: now };
    }

    function handle(str, key) {
      const name = key.name, enter = name === 'return' || name === 'enter';
      const pasted = name === 'paste' || key.pasted;
      if (filtering && pasted) {
        query = (query + String(str || '').replace(/[\x00-\x1f\x7f-\x9f]/g, '')).slice(0, 512);
        list = filterEntries(entries, query);
        cursor = offset = 0;
        return;
      }
      if (pasted) return;
      notice = '';
      if (name === 'escape' && (filtering || (query && focus === 'browser'))) {
        filtering = false;
        query = '';
        list = entries;
        ({ cursor, offset } = previous);
        return;
      }
      if (filtering && !['up', 'down'].includes(name)) {
        if (enter) { filtering = false; return; }
        if (name === 'backspace') query = [...query].slice(0, -1).join('');
        else if (str && !key.meta && !key.ctrl && !/[\x00-\x1f\x7f-\x9f]/.test(str)) query = (query + str).slice(0, 512);
        else return;
        list = filterEntries(entries, query);
        cursor = offset = 0;
        return;
      }
      if (name === 'escape') return finish(canBack ? 'back' : null);
      if (str === 'q' || str === 'Q') return finish(null);
      if (name === 'mouse') return mouse(key);
      if (name === 'tab') {
        const cycle = selected.length ? ['browser', 'selection', 'continue', 'toolbar'] : ['browser', 'toolbar'];
        focus = cycle[(cycle.indexOf(focus) + 1) % cycle.length];
        return;
      }
      const step = name === 'up' || str === 'k' ? -1 : name === 'down' || str === 'j' ? 1 : 0;
      if (focus === 'toolbar') {
        const n = mounts.length + 2;
        if (name === 'left') option = (option + n - 1) % n;
        if (name === 'right') option = (option + 1) % n;
        if (enter) optionAction(option);
      } else if (focus === 'selection') {
        selection += step;
        if (enter) remove(selection);
      } else if (focus === 'continue') {
        if (enter) proceed();
      } else if (step && list.length) cursor = (cursor + list.length + step) % list.length;
      else if (str === 'g' || name === 'home') cursor = 0;
      else if (str === 'G' || name === 'end') cursor = list.length - 1;
      else if (name === 'pageup' || name === 'pagedown') cursor += hit.win.items * (name === 'pageup' ? -1 : 1);
      else if (str === '/') {
        if (!query) previous = { cursor, offset };
        filtering = true;
      } else if (str === 'o' || str === 'O' || str === '.') {
        if (str === '.') showHidden = !showHidden;
        if (str === 'o') sortBy = sortBy === 'size' ? 'name' : 'size';
        if (str === 'O') desc = !desc;
        reload(list[cursor]?.fullPath);
      } else if (str === 'd') navigate(driveMode ? dir : null, driveMode ? null : rootOf(dir));
      else if (name === 'left' || str === 'h' || name === 'backspace') {
        if (!driveMode) navigate(dir === rootOf(dir) ? null : pathApi.dirname(dir), dir);
      } else if (name === 'right' || str === 'l') activate(list[cursor], true);
      else if (enter || name === 'space' || str === ' ' || str === 's') activate(list[cursor]);
    }

    const restore = term.setHandler((str, key = {}) => {
      handle(str, key);
      if (!done) render();
    });
  });
}

module.exports = {
  chooseFolder, chooseFolders, listSubdirs, listEntries, sortEntries, detectWindowsDrives,
  filterEntries, slideViewport, driveEntries, checkChoice, formatSize, SORT_KEYS,
};
