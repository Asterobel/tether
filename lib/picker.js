'use strict';
// Zero-dependency TUI file & directory browser for adding projects and workspaces.
// Inspired by xplr's structured tabular columns, sort/filter bar, metadata and side panel,
// rendered within tether's minimalist design language (docs/design/tui.md, GLYPHS tokens, 16-colour ANSI).
// Supports arrow/jk/PgUp/PgDn/g/G movement, Enter/Right/l to open, Left/h/Backspace to go up (and Windows drives),
// `d` drive switcher, Space/s to select folder, `/` live search, `.` hidden toggle, `o`/`O` sort/reverse,
// SGR mouse wheel + left-click/double-click navigation (right-click ignored), and inline validation errors.
const fs = require('fs');
const path = require('path');
const { createTerminalIO } = require('./prompt');
const { folderProblem } = require('./config');
const { createBlock, windowList, slideViewport, rowsOf, columnsOf, watchResize } = require('./listview');
const { GLYPHS, createTheme, keybar, plain, statusGlyph, titleBlock } = require('./ui');
const { renderDashboard, computeDashboardMetrics, renderPanel, alignKV, keyRows, controlBar } = require('./frame');

const SKIP = new Set(['node_modules', '$RECYCLE.BIN', 'System Volume Information']);
const SORT_KEYS = ['name', 'size', 'type', 'mtime'];

const CODE_EXT = new Map([
  ['.js', 'text/javascript'], ['.mjs', 'text/javascript'], ['.cjs', 'text/javascript'], ['.jsx', 'text/javascript'],
  ['.ts', 'text/typescript'], ['.tsx', 'text/typescript'],
  ['.py', 'text/x-python'], ['.rs', 'text/x-rust'], ['.go', 'text/x-go'],
  ['.java', 'text/x-java'], ['.kt', 'text/x-kotlin'], ['.cs', 'text/x-csharp'],
  ['.c', 'text/x-c'], ['.h', 'text/x-c'], ['.cpp', 'text/x-c++'], ['.hpp', 'text/x-c++'],
  ['.rb', 'text/x-ruby'], ['.php', 'text/x-php'], ['.lua', 'text/x-lua'],
  ['.html', 'text/html'], ['.htm', 'text/html'], ['.css', 'text/css'], ['.scss', 'text/x-scss'],
  ['.sql', 'application/sql'], ['.vue', 'text/x-vue'], ['.svelte', 'text/x-svelte'],
]);

const CONFIG_EXT = new Map([
  ['.json', 'application/json'], ['.toml', 'text/x-toml'], ['.yaml', 'text/x-yaml'], ['.yml', 'text/x-yaml'],
  ['.xml', 'application/xml'], ['.ini', 'text/x-ini'], ['.cfg', 'text/x-config'], ['.conf', 'text/x-config'],
  ['.lock', 'text/x-lock'], ['.properties', 'text/x-properties'], ['.env', 'text/x-env'],
]);

const DOC_EXT = new Map([
  ['.md', 'text/markdown'], ['.markdown', 'text/markdown'], ['.txt', 'text/plain'],
  ['.rst', 'text/x-rst'], ['.csv', 'text/csv'], ['.pdf', 'application/pdf'],
]);

const EXEC_EXT = new Map([
  ['.sh', 'text/x-shellscript'], ['.bash', 'text/x-shellscript'], ['.zsh', 'text/x-shellscript'],
  ['.ps1', 'text/x-powershell'], ['.bat', 'text/x-batch'], ['.cmd', 'text/x-batch'],
  ['.exe', 'application/x-executable'], ['.msi', 'application/x-msi'], ['.appimage', 'application/x-executable'],
]);

const CONFIG_NAMES = new Set(['dockerfile', 'makefile', 'cmakelists.txt', 'package-lock.json', 'cargo.lock', '.gitignore', '.gitattributes', '.editorconfig', '.npmrc']);
const DOC_NAMES = new Set(['license', 'notice', 'readme', 'changelog', 'contributing', 'authors']);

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

/**
 * Platform-accurate filesystem access metadata:
 * - POSIX (linux/darwin): actual 9-char permission bits from `stat.mode & 0o777` (e.g. "rwxr-xr-x").
 * - Windows (win32): Node's `stat.mode` does not expose NTFS ACLs, only the basic DOS read-only bit (`0o200`),
 *   so we report "writable" or "read-only" explicitly instead of fabricating synthetic POSIX triads.
 */
function formatAccess(mode, platform = process.platform) {
  if (!Number.isFinite(mode)) return '';
  const bits = mode & 0o777;
  if (platform === 'win32') {
    if (bits === 0) return '';
    return (bits & 0o200) ? 'writable' : 'read-only';
  }
  if (bits === 0) return '---------';
  const triad = (shift) => (
    ((bits >> (shift + 2)) & 1 ? 'r' : '-') +
    ((bits >> (shift + 1)) & 1 ? 'w' : '-') +
    ((bits >> shift) & 1 ? 'x' : '-')
  );
  return `${triad(6)}${triad(3)}${triad(0)}`;
}

/** Column label for the access/permissions column on the given platform. */
function accessColumnLabel(platform = process.platform) {
  return platform === 'win32' ? 'Attr' : 'Perms';
}

/** Classifies a filesystem entry into category, glyph token key, colour role and MIME-style type. */
function classifyEntry(entry) {
  if (entry.drive) return { category: 'drive', glyph: 'drive', color: 'accent', mime: 'inode/drive' };
  if (entry.current) return { category: 'dir', glyph: 'dir', color: 'accent', mime: 'inode/directory' };
  if (entry.isLink && !entry.isDir) return { category: 'link', glyph: 'link', color: 'cyan', mime: 'inode/symlink' };
  if (entry.isDir) return { category: 'dir', glyph: 'dir', color: entry.hidden ? 'dim' : 'blue', mime: 'inode/directory' };
  const lower = String(entry.name || '').toLowerCase();
  const ext = path.extname(lower);
  if (EXEC_EXT.has(ext) || (entry.isExec && !CODE_EXT.has(ext) && !CONFIG_EXT.has(ext) && !DOC_EXT.has(ext))) {
    return { category: 'exec', glyph: 'exec', color: 'magenta', mime: EXEC_EXT.get(ext) || 'application/x-executable' };
  }
  if (CODE_EXT.has(ext)) return { category: 'code', glyph: 'code', color: 'cyan', mime: CODE_EXT.get(ext) };
  if (CONFIG_EXT.has(ext) || CONFIG_NAMES.has(lower)) {
    return { category: 'config', glyph: 'config', color: 'yellow', mime: CONFIG_EXT.get(ext) || 'text/x-config' };
  }
  if (DOC_EXT.has(ext) || DOC_NAMES.has(lower)) {
    return { category: 'doc', glyph: 'doc', color: 'green', mime: DOC_EXT.get(ext) || 'text/plain' };
  }
  if (entry.hidden || lower.startsWith('.')) return { category: 'hidden', glyph: 'hidden', color: 'dim', mime: 'text/plain' };
  return { category: 'file', glyph: 'file', color: 'dim', mime: ext ? `file/${ext.slice(1)}` : 'application/octet-stream' };
}

/** Lists subdirectories only (kept for backwards compatibility with existing callers/tests). */
function listSubdirs(dir) {
  const { entries, error } = listEntries(dir, { showHidden: false, includeFiles: false });
  return { dirs: entries.map((e) => ({ name: e.name, fullPath: e.fullPath })), error };
}

/** Reads directories and (optionally) files with stat metadata (size, access/perms, mtime, mime type). */
function listEntries(dir, { showHidden = false, includeFiles = true, platform = process.platform } = {}) {
  let raw;
  try {
    raw = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { entries: [], error: 'Unreadable folder' };
  }
  const entries = [];
  for (const e of raw) {
    const hidden = e.name.startsWith('.');
    if (!showHidden && (hidden || SKIP.has(e.name))) continue;
    const fullPath = path.join(dir, e.name);
    const isLink = e.isSymbolicLink();
    let isDir = e.isDirectory();
    let stat = null;
    try {
      stat = isLink ? fs.statSync(fullPath) : fs.lstatSync(fullPath);
      if (isLink) isDir = stat.isDirectory();
    } catch {
      try { stat = fs.lstatSync(fullPath); } catch {}
    }
    if (!includeFiles && !isDir) continue;
    const size = !isDir && stat ? stat.size : null;
    const mtime = stat ? stat.mtimeMs : 0;
    const mode = stat ? stat.mode : NaN;
    const isExec = !isDir && platform !== 'win32' && Number.isFinite(mode) && !!(mode & 0o111);
    const item = {
      name: e.name,
      fullPath,
      isDir,
      isLink,
      hidden,
      isExec,
      size,
      mtime,
      perms: formatAccess(mode, platform),
    };
    const cls = classifyEntry(item);
    entries.push({ ...item, ...cls });
  }
  return { entries: sortEntries(entries, { by: 'name', desc: false }), error: '' };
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
    else if (by === 'type') cmp = String(a.mime || '').localeCompare(String(b.mime || ''), undefined, { sensitivity: 'base' });
    else if (by === 'mtime') cmp = (a.mtime || 0) - (b.mtime || 0);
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

/** Drive-root entries for the "parent of a drive root" view (Windows only; `list` is injectable for tests). */
function driveEntries(list = detectWindowsDrives) {
  return list().map((d) => ({ drive: true, isDir: true, name: d, fullPath: d, perms: '', size: null, mtime: 0, ...classifyEntry({ drive: true, name: d }) }));
}

/**
 * The picker only chooses a path. It goes through the SAME validator as a typed path (folderProblem by default):
 * returns '' when allowed, else the one-line reason shown inline.
 */
function checkChoice(target, validate = folderProblem) {
  try { return (typeof validate === 'function' && validate(target)) || ''; } catch (e) { return e.message || 'not allowed'; }
}

/** Truncates plain text cleanly to `max` cells with GLYPHS.ellipsis. */
function clip(text, max) {
  const s = String(text || '');
  if (max <= 0) return '';
  if (s.length <= max) return s;
  if (max <= GLYPHS.ellipsis.length) return s.slice(0, max);
  return `${s.slice(0, max - GLYPHS.ellipsis.length)}${GLYPHS.ellipsis}`;
}

/** Truncates a path from the left so the deepest folder name stays visible. */
function clipPath(text, max) {
  const s = String(text || '');
  if (max <= 0) return '';
  if (s.length <= max) return s;
  if (max <= GLYPHS.ellipsis.length) return s.slice(-max);
  return `${GLYPHS.ellipsis}${s.slice(-(max - GLYPHS.ellipsis.length))}`;
}

/** Pads a possibly-styled string to `width` visible cells (clips if wider). */
function padCell(styled, width) {
  const len = plain(styled).length;
  if (len <= width) return styled + ' '.repeat(width - len);
  return clip(plain(styled), width);
}

/** Applies a theme colour role safely (falls back to identity when unknown). */
function paintRole(theme, role, text) {
  return typeof theme[role] === 'function' ? theme[role](text) : String(text);
}

/**
 * Renders one tabular browser row (left pane), fitting strictly inside `width` cells without wrapping.
 * Always starts with `❯ ` on the selected row and `  ` otherwise to honour tether's list grammar.
 */
function formatBrowserRow({
  entry,
  selected,
  absIndex,
  relIndex,
  isLast,
  isShared,
  width,
  showIndex,
  showTree,
  showPerms,
  showSize,
  showType,
  theme,
}) {
  const pointer = selected ? theme.accent(GLYPHS.pointer) : ' ';
  const status = isShared ? statusGlyph('ok', theme) : ' ';
  const parts = [`${pointer} `];

  if (showIndex) {
    const rel = relIndex === 0 ? ' 0' : String(relIndex).padStart(2);
    const abs = String(absIndex).padStart(2);
    const idxText = `${rel} ${abs}`;
    parts.push(`${selected ? theme.accent(idxText) : theme.dim(idxText)} `);
  }

  parts.push(`${status} `);

  if (showTree) {
    parts.push(`${theme.dim(isLast ? GLYPHS.treeEnd : GLYPHS.treeMid)} `);
  }

  const glyphChar = GLYPHS[entry.glyph] || GLYPHS.file;
  const styledGlyph = paintRole(theme, entry.color || 'dim', glyphChar);
  parts.push(`${styledGlyph} `);

  // Right-side metadata columns
  const rightCols = [];
  if (showPerms) {
    const pStr = String(entry.perms || '').padEnd(9);
    rightCols.push({ width: 9, text: entry.isDir ? theme.green(pStr) : theme.dim(pStr) });
  }
  if (showSize) {
    const sz = entry.isDir ? (isShared ? 'shared' : entry.current ? 'current' : '') : formatSize(entry.size);
    const sStr = clip(sz, 9).padStart(9);
    rightCols.push({ width: 9, text: isShared ? theme.success(sStr) : theme.dim(sStr) });
  }
  if (showType) {
    const tLabel = entry.mime || '';
    const tStr = clip(tLabel, 17).padEnd(17);
    rightCols.push({ width: 17, text: entry.isDir ? theme.accent(tStr) : theme.dim(tStr) });
  }

  const prefixLen = plain(parts.join('')).length;
  const rightWidth = rightCols.reduce((n, c) => n + c.width + 2, 0);
  const availName = Math.max(6, width - prefixLen - rightWidth);

  const rawDisplay = entry.current
    ? '.'
    : entry.drive
      ? entry.name
      : entry.isDir
        ? `${entry.name}/`
        : entry.name;
  const clippedName = clip(rawDisplay, availName);
  const padName = ' '.repeat(Math.max(0, availName - clippedName.length));

  let styledName;
  if (entry.current || entry.drive) styledName = theme.bold(theme.accent(clippedName));
  else if (entry.isDir) styledName = theme.bold(paintRole(theme, entry.hidden ? 'dim' : 'blue', clippedName));
  else if (selected) styledName = theme.bold(paintRole(theme, entry.color === 'dim' ? 'bold' : entry.color, clippedName));
  else styledName = paintRole(theme, entry.color || 'dim', clippedName);

  // When size column isn't shown, show compact shared/current tag inline after the name if room allows.
  let inlineTag = '';
  if (!showSize && (entry.current || isShared)) {
    const tag = [entry.current ? 'current' : '', isShared ? 'shared' : ''].filter(Boolean).join(` ${GLYPHS.sep} `);
    if (clippedName.length + 2 + tag.length <= availName) {
      inlineTag = `  ${theme.dim(tag)}`;
      const rem = availName - clippedName.length - 2 - tag.length;
      return `${parts.join('')}${styledName}${inlineTag}${' '.repeat(Math.max(0, rem))}`;
    }
  }

  const tail = rightCols.map((c) => `  ${c.text}`).join('');
  return `${parts.join('')}${styledName}${tail ? `${padName}${tail}` : ''}`;
}

/** Builds the right-hand Selection & Help side panel lines for wide terminals (cols >= 100). */
function buildSidePanel({ entry, isShared, driveMode, width, height, theme, platform = process.platform }) {
  const lines = [];
  const w = Math.max(16, width);
  const put = (s) => { if (lines.length < height) lines.push(padCell(s, w)); };

  put(theme.bold('Selection'));
  if (entry) {
    const label = entry.current ? '.' : entry.drive ? entry.name : entry.isDir ? `${entry.name}/` : entry.name;
    put(theme.bold(theme.accent(clip(label, w))));
    const meta = [
      entry.mime || (entry.isDir ? 'inode/directory' : 'file'),
      entry.isDir ? (isShared ? 'shared' : entry.current ? 'current' : 'folder') : formatSize(entry.size),
    ].filter(Boolean).join(` ${GLYPHS.sep} `);
    put(theme.dim(clip(meta, w)));
    if (entry.perms && !entry.drive) {
      const col = accessColumnLabel(platform);
      const note = platform === 'win32' ? `${col} ${entry.perms} (DOS bit)` : `${col} ${entry.perms}`;
      put(theme.dim(clip(note, w)));
    }
    if (!entry.isDir && !driveMode) {
      put(theme.dim(clip('file (space selects folder)', w)));
    }
  } else {
    put(theme.dim('(empty)'));
  }

  if (lines.length + 2 < height) put('');
  if (lines.length < height) put(theme.bold('Keys'));
  const helpRows = driveMode
    ? [
      [`${GLYPHS.up}/${GLYPHS.down}`, 'move'],
      ['enter', 'open drive'],
      ['esc', 'go back'],
    ]
    : [
      ['.', 'show hidden'],
      ['/', 'search'],
      ['o / O', 'sort / reverse'],
      ['d', 'drives'],
      ['g / G', 'top / bottom'],
      ['space', 'select folder'],
      ['enter', 'open dir'],
      [GLYPHS.left, 'parent dir'],
      ['esc', 'go back'],
    ];
  for (const [k, desc] of helpRows) {
    if (lines.length >= height) break;
    const keyCol = k.padEnd(7);
    put(`${theme.accent(keyCol)}${theme.dim(clip(desc, Math.max(4, w - 7)))}`);
  }
  while (lines.length < height) lines.push(' '.repeat(w));
  return lines;
}

/**
 * Interactive file & folder browser. Resolves to the chosen folder path, or null if cancelled.
 * Pass an existing `io` (from createTerminalIO) to run as an inline overlay without fighting over raw mode.
 */
function chooseFolder({
  startDir = process.cwd(),
  title = 'Add folder',
  sharedPaths = [],
  validate = folderProblem,
  headerModel = null,
  io = null,
  input = process.stdin,
  output = process.stdout,
  pageSize = 14,
  listDrives = detectWindowsDrives,
  color = undefined,
  platform = process.platform,
} = {}) {
  const ownIO = !io;
  const term = io || createTerminalIO({ input, output, color });
  const out = term.output || output;
  const theme = term.theme || createTheme(color);
  const shared = new Set((sharedPaths || []).filter(Boolean).map(normKey));

  let dir = path.resolve(startDir);
  if (!fs.existsSync(dir)) dir = process.cwd();
  let driveMode = false;
  let showHidden = false;
  let sortBy = 'name';
  let sortDesc = false;
  let rawEntries = [];
  let allEntries = [];
  let readErr = '';
  let notice = '';
  let query = '';
  let filtering = false;
  let cursor = 0;
  let offset = 0;
  let listStartRow = 0;
  let lastClick = { row: -1, at: 0 };

  function rebuildSorted(keepPath = null) {
    if (driveMode) {
      allEntries = rawEntries.slice();
    } else {
      let curMode = NaN;
      try { curMode = fs.statSync(dir).mode; } catch {}
      const currentEntry = {
        current: true,
        isDir: true,
        name: '.',
        fullPath: dir,
        perms: formatAccess(curMode, platform),
        size: null,
        mtime: 0,
        ...classifyEntry({ current: true, name: '.' }),
      };
      allEntries = [currentEntry, ...sortEntries(rawEntries, { by: sortBy, desc: sortDesc })];
    }
    if (keepPath) {
      const idx = allEntries.findIndex((e) => e.fullPath === keepPath);
      if (idx >= 0) cursor = idx;
    }
  }

  function loadDir(targetDir, highlightName = null) {
    driveMode = false;
    dir = path.resolve(targetDir);
    const { entries, error } = listEntries(dir, { showHidden, includeFiles: true, platform });
    readErr = error;
    rawEntries = entries;
    rebuildSorted();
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
    rawEntries = driveEntries(() => drives);
    rebuildSorted();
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
    const rows = rowsOf(out);
    const fullscreen = !!out.tetherFullscreen;
    const hdr = typeof headerModel === 'function' ? headerModel() : headerModel;

    const dirArrow = sortDesc ? GLYPHS.down : GLYPHS.up;
    const sortPills = [`dirs${GLYPHS.up}`, `${sortBy}${dirArrow}`];
    if (showHidden) sortPills.push('hidden');
    if (query) sortPills.push(`${GLYPHS.search} ${query}${filtering ? '_' : ''}`);
    else if (filtering) sortPills.push(`${GLYPHS.search} _`);
    const sortBarText = sortPills.join(` ${GLYPHS.sep} `);

    if (fullscreen) {
      const notifObj = notice
        ? { kind: 'error', title: 'Notice', text: notice, count: 1 }
        : (readErr && list.length ? { kind: 'warn', title: 'Notice', text: readErr, count: 1 } : null);
      const outerW = Math.max(20, cols - 1);
      const customHeader = hdr ? null : (rows <= 8
        ? [theme.bold(title)]
        : renderPanel({
          title,
          meta: driveMode ? '[drives]' : `[${sortBarText}]`,
          lines: [theme.dim(clipPath(dir, Math.max(10, outerW - 4)))],
          width: outerW,
          theme,
        }));
      const metrics = computeDashboardMetrics({
        headerModel: hdr,
        headerPanel: customHeader,
        hasSide: true,
        notification: notifObj,
        rows,
        cols,
        theme,
        fullscreen: true,
      });

      const ud = `${GLYPHS.up}/${GLYPHS.down}`;
      const ctrlPairs = filtering
        ? [['enter', 'apply'], ['esc', 'clear']]
        : driveMode
          ? [[ud, 'navigate'], ['enter', 'open'], ['esc', 'go back']]
          : [[ud, 'navigate'], [GLYPHS.right, 'open'], ['space', 'select'], ['/', 'search'], ['.', 'hidden'], ['o', 'sort'], ['esc', 'go back']];
      const controlsText = controlBar(ctrlPairs, {
        width: metrics.tooSmall ? cols : (metrics.useControlsPanel ? metrics.outerW - 4 : cols),
        theme,
      });

      if (metrics.tooSmall) {
        block.draw(renderDashboard({ headerModel: hdr, headerPanel: customHeader, controlsText, rows, cols, theme, fullscreen: true }));
        return;
      }

      const mainW = metrics.mainInnerW;
      const showSortRow = !driveMode && !!hdr && (metrics.mainContentH >= 6 || filtering || query || showHidden || sortBy !== 'name' || sortDesc);
      const showColHead = !driveMode && metrics.mainContentH >= 5 && mainW >= 52;
      const showIndex = !driveMode && mainW >= 74;
      const showTree = !driveMode && mainW >= 68;
      const showPerms = !driveMode && mainW >= 76;
      const showSize = !driveMode && mainW >= 52;
      const showType = !driveMode && mainW >= 68;

      const overhead = (showSortRow ? 1 : 0) + (showColHead ? 1 : 0);
      const height = Math.max(1, metrics.mainContentH - overhead);
      const win = windowList({ cursor, offset, total: list.length, height });
      cursor = win.cursor;
      offset = win.offset;

      const mainLines = [];
      if (showSortRow) mainLines.push(theme.dim(clip(`Sort: ${sortBarText}`, mainW)));
      if (showColHead) {
        const hParts = ['  '];
        if (showIndex) hParts.push('Idx   ');
        hParts.push('  ');
        if (showTree) hParts.push('  ');
        hParts.push('  ');
        const rightW = (showPerms ? 11 : 0) + (showSize ? 11 : 0) + (showType ? 19 : 0);
        const nameW = Math.max(6, mainW - hParts.join('').length - rightW);
        let hLine = `${hParts.join('')}${'Path'.padEnd(nameW)}`;
        if (showPerms) hLine += `  ${accessColumnLabel(platform).padEnd(9)}`;
        if (showSize) hLine += `  ${'Size'.padStart(9)}`;
        if (showType) hLine += `  ${'Type'.padEnd(17)}`;
        mainLines.push(theme.dim(clip(hLine, mainW)));
      }
      if (win.up) mainLines.push(theme.dim(`  ${GLYPHS.up} ${offset} more`));
      listStartRow = metrics.mainContentStartRow + mainLines.length;

      if (!list.length) {
        mainLines.push(`  ${theme.dim(readErr || 'Empty folder')}`);
      } else {
        const slice = list.slice(offset, offset + win.items);
        slice.forEach((entry, idx) => {
          const absIdx = offset + idx;
          const isShared = !entry.drive && entry.isDir && shared.has(normKey(entry.fullPath));
          mainLines.push(formatBrowserRow({
            entry,
            selected: absIdx === cursor,
            absIndex: absIdx,
            relIndex: absIdx - cursor,
            isLast: absIdx === list.length - 1,
            isShared,
            width: mainW,
            showIndex,
            showTree,
            showPerms,
            showSize,
            showType,
            theme,
          }));
        });
      }
      if (win.down) mainLines.push(theme.dim(`  ${GLYPHS.down} ${list.length - offset - win.items} more`));

      const curEntry = list[cursor] || null;
      const curShared = !!(curEntry && !curEntry.drive && curEntry.isDir && shared.has(normKey(curEntry.fullPath)));
      const selLines = [];
      if (curEntry) {
        const label = curEntry.current ? '.' : curEntry.drive ? curEntry.name : `${curEntry.name}${curEntry.isDir ? '/' : ''}`;
        selLines.push(theme.bold(clip(label, metrics.sideInnerW || 28)));
        const selMeta = [
          ['Kind', curEntry.mime || (curEntry.isDir ? 'inode/directory' : 'file')],
          ...(!curEntry.isDir && !curEntry.drive ? [['Size', formatSize(curEntry.size)]] : []),
          ...(curEntry.perms && !curEntry.drive ? [[accessColumnLabel(platform), platform === 'win32' ? `${curEntry.perms} (DOS)` : curEntry.perms]] : []),
          ...(curShared ? [['Status', theme.success('shared')]] : []),
        ];
        selLines.push(...alignKV(selMeta, metrics.sideInnerW || 28, { theme, minWidth: 6, gap: 2 }));
        if (!curEntry.isDir && !driveMode) selLines.push(theme.dim('space selects current folder'));
      } else {
        selLines.push(theme.dim('(empty)'));
      }

      const keyPairs = driveMode
        ? [[ud, 'move'], ['enter', 'open drive'], ['esc', 'go back']]
        : [
          ['.', 'show hidden'],
          ['/', 'search'],
          ['o / O', 'sort / reverse'],
          ['d', 'drives'],
          ['space', 'select folder'],
          ['enter', 'open dir'],
          [GLYPHS.left, 'parent dir'],
        ];

      const countTag = `(${driveMode ? list.length : Math.max(0, list.length - 1)})`;
      const paneTitle = driveMode
        ? 'Drives'
        : clipPath(dir, Math.max(10, mainW - countTag.length - 2));

      const frame = renderDashboard({
        headerModel: hdr,
        headerPanel: customHeader,
        main: { title: paneTitle, meta: countTag, lines: mainLines },
        sideTop: { title: 'Selection', lines: selLines },
        sideBottom: { title: 'Keys', meta: '[browser]', lines: keyRows(keyPairs, metrics.sideInnerW || 28, theme) },
        notification: notifObj,
        controlsText,
        rows,
        cols,
        theme,
        fullscreen: true,
      });
      block.draw(frame);
      return;
    }

    // Compact inline / non-fullscreen mode (TETHER_ALTSCREEN=0, setup wizard, piped)
    const availW = Math.max(20, cols - 1);
    const countTag = ` (${Math.max(0, list.length - 1)})`;
    const sub = driveMode
      ? `Drives (${list.length})`
      : `${clipPath(dir, Math.max(8, availW - countTag.length))}${countTag}`;
    const showSub = rows >= 10 || driveMode;
    const head = [...titleBlock(title, showSub ? sub : '', cols, theme)];

    const meta = [];
    if (filtering) meta.push(`${GLYPHS.search} ${query}_`);
    else if (query) meta.push(`${GLYPHS.search} ${query}`);
    if (notice) meta.push(theme.error(`${GLYPHS.err} ${notice}`));
    else if (readErr && list.length) meta.push(theme.warning(readErr));

    const showSide = cols >= 100 && rows >= 14;
    const sideWidth = showSide ? Math.min(34, Math.max(24, Math.floor(availW * 0.30))) : 0;
    const mainWidth = showSide ? availW - sideWidth - 3 : availW;

    const showSortBar = !driveMode && (rows >= 13 || showHidden || sortBy !== 'name' || sortDesc);
    const showColHead = !driveMode && rows >= 12 && mainWidth >= 52;

    const showIndex = !driveMode && mainWidth >= 74;
    const showTree = !driveMode && mainWidth >= 68;
    const showPerms = !driveMode && mainWidth >= 76;
    const showSize = !driveMode && mainWidth >= 52;
    const showType = !driveMode && mainWidth >= 68;

    const overhead = head.length + (showSortBar ? 1 : 0) + (showColHead ? 1 : 0) + (meta.length ? 1 : 0) + 2;
    const height = Math.max(1, Math.min(pageSize, rows - 1 - overhead));
    const win = windowList({ cursor, offset, total: list.length, height });
    cursor = win.cursor;
    offset = win.offset;

    const lines = [...head];

    if (showSortBar) {
      lines.push(theme.dim(clip(`Sort: ${sortBarText}`, availW)));
    }

    const bodyLeft = [];
    if (showColHead) {
      const hParts = ['  '];
      if (showIndex) hParts.push('Idx   ');
      hParts.push('  ');
      if (showTree) hParts.push('  ');
      hParts.push('  ');
      const rightW = (showPerms ? 11 : 0) + (showSize ? 11 : 0) + (showType ? 19 : 0);
      const nameW = Math.max(6, mainWidth - hParts.join('').length - rightW);
      let hdrLine = `${hParts.join('')}${'Path'.padEnd(nameW)}`;
      if (showPerms) hdrLine += `  ${accessColumnLabel(platform).padEnd(9)}`;
      if (showSize) hdrLine += `  ${'Size'.padStart(9)}`;
      if (showType) hdrLine += `  ${'Type'.padEnd(17)}`;
      bodyLeft.push(theme.dim(clip(hdrLine, mainWidth)));
    }

    if (win.up) bodyLeft.push(theme.dim(`  ${GLYPHS.up} ${offset} more`));
    listStartRow = lines.length + bodyLeft.length + 1;

    if (!list.length) {
      bodyLeft.push(`  ${theme.dim(readErr || 'Empty folder')}`);
    } else {
      const slice = list.slice(offset, offset + win.items);
      slice.forEach((entry, idx) => {
        const absIdx = offset + idx;
        const isShared = !entry.drive && entry.isDir && shared.has(normKey(entry.fullPath));
        bodyLeft.push(formatBrowserRow({
          entry,
          selected: absIdx === cursor,
          absIndex: absIdx,
          relIndex: absIdx - cursor,
          isLast: absIdx === list.length - 1,
          isShared,
          width: mainWidth,
          showIndex,
          showTree,
          showPerms,
          showSize,
          showType,
          theme,
        }));
      });
    }
    if (win.down) bodyLeft.push(theme.dim(`  ${GLYPHS.down} ${list.length - offset - win.items} more`));

    if (showSide) {
      const curEntry = list[cursor] || null;
      const curShared = !!(curEntry && !curEntry.drive && curEntry.isDir && shared.has(normKey(curEntry.fullPath)));
      const panelHeight = Math.max(bodyLeft.length, Math.min(height + (showColHead ? 1 : 0), 14));
      const right = buildSidePanel({ entry: curEntry, isShared: curShared, driveMode, width: sideWidth, height: panelHeight, theme, platform });
      const totalBody = Math.max(bodyLeft.length, right.length);
      const sep = ` ${theme.dim(GLYPHS.gutter)} `;
      for (let i = 0; i < totalBody; i++) {
        const l = padCell(bodyLeft[i] || '', mainWidth);
        const r = right[i] || '';
        lines.push(r ? `${l}${sep}${r}` : l);
      }
    } else {
      lines.push(...bodyLeft);
    }

    if (meta.length) lines.push(theme.dim(meta.join('   ')));
    lines.push('');
    const ud = `${GLYPHS.up}/${GLYPHS.down}`;
    lines.push(filtering
      ? keybar([['enter', 'apply'], ['esc', 'clear']], { theme, width: cols })
      : driveMode
        ? keybar([[ud, 'navigate'], ['enter', 'open'], ['esc', 'go back']], { theme, width: cols })
        : keybar([[ud, 'navigate'], [GLYPHS.right, 'open'], ['space', 'select'], ['/', 'search'], ['esc', 'go back']], { theme, width: cols }));
    block.draw(lines);
  }

  loadDir(dir);
  if (typeof term.setMouse === 'function') term.setMouse(true);
  const stopWatching = watchResize(out, render);
  render();

  return new Promise((resolve) => {
    const finish = (result) => {
      restore();
      stopWatching();
      if (typeof term.setMouse === 'function') term.setMouse(false);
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

      if (key.name === 'mouse') {
        if (key.action === 'wheelup' && list.length) {
          cursor = (cursor + list.length - 1) % list.length;
          notice = '';
          render();
          return;
        }
        if (key.action === 'wheeldown' && list.length) {
          cursor = (cursor + 1) % list.length;
          notice = '';
          render();
          return;
        }
        // Left-click highlights; double-click opens a folder (or selects `.`). Right-click is ignored.
        if (key.action === 'down' && key.button === 0 && list.length && out.tetherFullscreen) {
          const idx = offset + (key.row - listStartRow);
          if (idx >= 0 && idx < list.length) {
            const now = Date.now();
            const isDouble = lastClick.row === key.row && now - lastClick.at < 450;
            lastClick = { row: key.row, at: now };
            cursor = idx;
            notice = '';
            if (isDouble) {
              const item = list[cursor];
              if (item.current) { trySelect(item.fullPath); return; }
              if (item.isDir || item.drive) { loadDir(item.fullPath); render(); return; }
            }
            render();
          }
        }
        return;
      }

      if (filtering) {
        if (key.name === 'escape') { query = ''; filtering = false; cursor = 0; offset = 0; render(); return; }
        if (key.name === 'return' || key.name === 'enter') { filtering = false; render(); return; }
        if (key.name === 'backspace') { query = query.slice(0, -1); cursor = 0; offset = 0; render(); return; }
        if (key.name === 'paste') {
          const clean = String(str || '').replace(/[\x00-\x1f\x7f]/g, '');
          if (clean) { query += clean; cursor = 0; offset = 0; render(); }
          return;
        }
        if (!key.ctrl && !key.meta && str && !/[\x00-\x1f\x7f]/.test(str)) {
          query += str;
          cursor = 0;
          offset = 0;
          render();
        }
        return;
      }

      if (key.name === 'paste' || key.pasted) return;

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
      if (str === '.' && !driveMode) {
        const curPath = list[cursor] ? list[cursor].fullPath : null;
        showHidden = !showHidden;
        const { entries, error } = listEntries(dir, { showHidden, includeFiles: true, platform });
        readErr = error;
        rawEntries = entries;
        rebuildSorted(curPath);
        notice = '';
        render();
        return;
      }
      if (str === 'o' && !driveMode) {
        const curPath = list[cursor] ? list[cursor].fullPath : null;
        sortBy = SORT_KEYS[(SORT_KEYS.indexOf(sortBy) + 1) % SORT_KEYS.length];
        rebuildSorted(curPath);
        notice = '';
        render();
        return;
      }
      if (str === 'O' && !driveMode) {
        const curPath = list[cursor] ? list[cursor].fullPath : null;
        sortDesc = !sortDesc;
        rebuildSorted(curPath);
        notice = '';
        render();
        return;
      }
      if (str === 'd') {
        if (driveMode) { loadDir(dir); render(); return; }
        if (loadDrives(path.parse(dir).root)) { render(); return; }
        notice = 'No other drives available';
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
      if (key.name === 'pageup') {
        if (list.length) cursor = Math.max(0, cursor - 10);
        notice = '';
        render();
        return;
      }
      if (key.name === 'pagedown') {
        if (list.length) cursor = Math.min(list.length - 1, cursor + 10);
        notice = '';
        render();
        return;
      }
      if (key.name === 'home' || str === 'g') {
        cursor = 0;
        notice = '';
        render();
        return;
      }
      if (key.name === 'end' || str === 'G') {
        if (list.length) cursor = list.length - 1;
        notice = '';
        render();
        return;
      }
      if (key.name === 'left' || str === 'h' || key.name === 'backspace') {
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
      if (key.name === 'right' || str === 'l') {
        const item = list[cursor];
        if (!item || item.current) return;
        if (!item.isDir && !item.drive) {
          notice = 'Not a folder (press space to select current folder)';
          render();
          return;
        }
        loadDir(item.fullPath);
        render();
        return;
      }
      if (key.name === 'return' || key.name === 'enter') {
        const item = list[cursor];
        if (!item) return;
        if (item.current) { trySelect(item.fullPath); return; }
        if (!item.isDir && !item.drive) {
          notice = 'Select a folder (press space to select current folder)';
          render();
          return;
        }
        loadDir(item.fullPath);
        render();
        return;
      }
      if (key.name === 'space' || str === ' ' || str === 's') {
        if (driveMode) return;
        const item = list[cursor];
        const target = item && item.isDir ? item.fullPath : dir;
        trySelect(target);
      }
    });
  });
}

module.exports = {
  chooseFolder,
  listSubdirs,
  listEntries,
  sortEntries,
  detectWindowsDrives,
  filterEntries,
  slideViewport,
  driveEntries,
  checkChoice,
  formatSize,
  formatAccess,
  accessColumnLabel,
  classifyEntry,
  formatBrowserRow,
  buildSidePanel,
  SORT_KEYS,
};
