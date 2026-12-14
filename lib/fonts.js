'use strict';
// Lightweight, strictly local Nerd Font lifecycle detection, typography-preserving
// fallback configuration, and current-user installation of official Nerd Fonts Symbols Only.
// - Zero runtime dependencies; zero startup network requests; zero startup subprocesses; zero polling.
// - Never exposed to MCP, Supervisor, or connected AI agents.
// - Never replaces the user's primary terminal typeface, size, weight, line height, or ligatures.
// - Never assumes terminal identity, disk presence, or saved config proves live glyph rendering.
const fs = require('node:fs');
const { rmSync } = require('./winfs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const cp = require('node:child_process');

const OFFICIAL_BASE_URL = 'https://github.com/ryanoasis/nerd-fonts/releases/latest/download';
const SYMBOLS_ZIP_NAME = 'NerdFontsSymbolsOnly.zip';
const SYMBOLS_ZIP_URL = `${OFFICIAL_BASE_URL}/${SYMBOLS_ZIP_NAME}`;
const SYMBOLS_SHA_URL = `${OFFICIAL_BASE_URL}/SHA-256.txt`;
const TARGET_FONT_FILE = 'SymbolsNerdFontMono-Regular.ttf';
const TARGET_FONT_FAMILY = 'Symbols Nerd Font Mono';
const WINDOWS_FONT_REG_KEY = 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts';
const WINDOWS_FONT_REG_VALUE = 'Symbols Nerd Font Mono (TrueType)';
const MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024;
const ALLOWED_HOSTS = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
const GENERIC_CSS_FAMILIES = new Set(['monospace', 'ui-monospace', 'sans-serif', 'serif', 'system-ui', 'cursive', 'fantasy']);
const MIN_VALID_FONT_BYTES = 64;

let cachedDetection = null;
let runtimeConfirmations = {};

/** Synchronizes in-memory persisted glyph confirmations from Tether config (zero extra disk reads). */
function setIconConfirmations(map) {
  runtimeConfirmations = (map && typeof map === 'object' && !Array.isArray(map)) ? { ...map } : {};
  cachedDetection = null;
}

function getIconConfirmations() {
  return { ...runtimeConfirmations };
}

/** Validates TrueType/OpenType binary magic header and minimum size so truncated/corrupt files are detected. */
function isValidFontBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < MIN_VALID_FONT_BYTES) return false;
  const tag = buf.readUInt32BE(0);
  // 0x00010000 (TrueType), 'OTTO' (CFF OpenType), 'true' (Apple TrueType), 'ttcf' (TrueType Collection)
  return tag === 0x00010000 || tag === 0x4f54544f || tag === 0x74727565 || tag === 0x74746366;
}

function isValidFontFile(filePath) {
  let fd;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size < MIN_VALID_FONT_BYTES) return false;
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(MIN_VALID_FONT_BYTES);
    const read = fs.readSync(fd, head, 0, MIN_VALID_FONT_BYTES, 0);
    return read >= MIN_VALID_FONT_BYTES && isValidFontBuffer(head);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

function userFontDirs({ platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  if (platform === 'win32') {
    const localApp = env.LOCALAPPDATA || path.join(homedir, 'AppData', 'Local');
    const winDir = env.WINDIR || 'C:\\Windows';
    return [
      path.join(localApp, 'Microsoft', 'Windows', 'Fonts'),
      path.join(winDir, 'Fonts'),
    ];
  }
  if (platform === 'darwin') {
    return [path.join(homedir, 'Library', 'Fonts'), '/Library/Fonts'];
  }
  return [
    path.join(homedir, '.local', 'share', 'fonts'),
    '/usr/local/share/fonts',
    '/usr/share/fonts',
  ];
}

function userInstallFontDir(opts = {}) {
  return userFontDirs(opts)[0];
}

/**
 * Scans user/system font folders, distinguishing presence on disk from valid TrueType/OpenType files.
 */
function scanInstalledNerdFonts({ fontDirs = null, platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  const dirs = fontDirs || userFontDirs({ platform, env, homedir });
  const presentFiles = [];
  const validFiles = [];
  let symbolsOnlyPresent = false;
  let symbolsOnlyValid = false;
  let symbolsOnlyPath = '';

  for (const dir of dirs) {
    let entries;
    try { entries = fs.readdirSync(dir); } catch { continue; }
    for (const name of entries) {
      if (!/\.(ttf|otf|ttc)$/i.test(name)) continue;
      const isSymbols = /symbols.*nerd.*font/i.test(name);
      const isNerd = isSymbols || /nerd\s*font|nerdfont/i.test(name);
      if (!isNerd) continue;
      const full = path.join(dir, name);
      presentFiles.push(full);
      const valid = isValidFontFile(full);
      if (isSymbols) {
        symbolsOnlyPresent = true;
        if (!symbolsOnlyPath || valid) symbolsOnlyPath = full;
        if (valid) symbolsOnlyValid = true;
      }
      if (valid) validFiles.push(full);
    }
  }
  return {
    filePresent: presentFiles.length > 0,
    fileValid: validFiles.length > 0,
    installed: validFiles.length > 0,
    symbolsOnlyPresent,
    symbolsOnlyValid,
    symbolsOnlyInstalled: symbolsOnlyValid,
    symbolsOnlyPath,
    presentFiles: presentFiles.slice(0, 20),
    files: validFiles.slice(0, 20),
  };
}

function vscodeSettingsPath({ platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(homedir, 'AppData', 'Roaming');
    return path.join(appData, 'Code', 'User', 'settings.json');
  }
  if (platform === 'darwin') {
    return path.join(homedir, 'Library', 'Application Support', 'Code', 'User', 'settings.json');
  }
  return path.join(homedir, '.config', 'Code', 'User', 'settings.json');
}

function windowsTerminalSettingsPaths({ env = process.env, homedir = os.homedir() } = {}) {
  const localApp = env.LOCALAPPDATA || path.join(homedir, 'AppData', 'Local');
  return [
    path.join(localApp, 'Packages', 'Microsoft.WindowsTerminal_8wekyb3d8bbwe', 'LocalState', 'settings.json'),
    path.join(localApp, 'Packages', 'Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe', 'LocalState', 'settings.json'),
    path.join(localApp, 'Microsoft', 'Windows Terminal', 'settings.json'),
  ];
}

function kittyConfigPath({ platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  if (env.KITTY_CONFIG_DIRECTORY) return path.join(env.KITTY_CONFIG_DIRECTORY, 'kitty.conf');
  const base = env.XDG_CONFIG_HOME || (platform === 'darwin' ? path.join(homedir, '.config') : path.join(homedir, '.config'));
  return path.join(base, 'kitty', 'kitty.conf');
}

/**
 * Strips JSONC line/block comments and trailing commas while preserving exact string offsets
 * (comments and trailing commas are replaced with spaces, keeping newlines intact).
 */
function stripJsonc(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '');
  const chars = [...text];
  const out = new Array(chars.length);
  let i = 0;
  let inStr = false;
  let esc = false;

  while (i < chars.length) {
    const ch = chars[i];
    const next = chars[i + 1];
    if (inStr) {
      out[i] = ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out[i] = ch;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      while (i < chars.length && chars[i] !== '\n' && chars[i] !== '\r') {
        out[i] = ' ';
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      while (i < chars.length) {
        if (chars[i] === '*' && chars[i + 1] === '/') {
          out[i] = ' ';
          out[i + 1] = ' ';
          i += 2;
          break;
        }
        out[i] = (chars[i] === '\n' || chars[i] === '\r') ? chars[i] : ' ';
        i++;
      }
      continue;
    }
    out[i] = ch;
    i++;
  }

  // Remove trailing commas outside strings (before `}` or `]`).
  inStr = false;
  esc = false;
  for (let j = 0; j < out.length; j++) {
    const ch = out[j];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === ',') {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k++;
      if (out[k] === '}' || out[k] === ']') out[j] = ' ';
    }
  }
  return out.join('');
}

function parseJsonc(raw) {
  const cleaned = stripJsonc(raw);
  if (!cleaned.trim()) return {};
  return JSON.parse(cleaned);
}

function readJsoncObject(filePath) {
  let raw;
  try { raw = fs.readFileSync(filePath, 'utf8'); } catch { return { ok: false, missing: true, raw: '', data: null }; }
  try {
    const data = parseJsonc(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, missing: false, raw, data: null, error: 'Settings file does not contain a JSON object.' };
    }
    return { ok: true, missing: false, raw, data };
  } catch (e) {
    return { ok: false, missing: false, raw, data: null, error: e && e.message ? e.message : 'Invalid JSONC.' };
  }
}

/**
 * Scans a JSON object span `[openIdx, closeIdx]` in comment-stripped text (same offsets as original)
 * and returns top-level properties `{ key, keyStart, keyEnd, valStart, valEnd, valType }` plus `closeIdx`.
 */
function scanObjectMembers(stripped, openIdx) {
  const n = stripped.length;
  const skipWs = (p) => { while (p < n && /\s/.test(stripped[p])) p++; return p; };
  const skipString = (p) => {
    let q = p + 1;
    let esc = false;
    while (q < n) {
      const c = stripped[q];
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') return q + 1;
      q++;
    }
    return -1;
  };
  const skipValue = (p) => {
    p = skipWs(p);
    if (p >= n) return -1;
    const c = stripped[p];
    if (c === '"') return skipString(p);
    if (c === '{' || c === '[') {
      const open = c;
      const close = c === '{' ? '}' : ']';
      let depth = 1;
      let q = p + 1;
      while (q < n && depth > 0) {
        if (stripped[q] === '"') { q = skipString(q); if (q < 0) return -1; continue; }
        if (stripped[q] === open) depth++;
        else if (stripped[q] === close) depth--;
        q++;
      }
      return depth === 0 ? q : -1;
    }
    let q = p;
    while (q < n && !/[\s,}\]]/.test(stripped[q])) q++;
    return q;
  };

  let pos = skipWs(openIdx);
  if (stripped[pos] !== '{') return null;
  pos = skipWs(pos + 1);
  const members = [];
  while (pos < n && stripped[pos] !== '}') {
    if (stripped[pos] !== '"') return null;
    const keyStart = pos;
    const keyEnd = skipString(pos);
    if (keyEnd < 0) return null;
    let key;
    try { key = JSON.parse(stripped.slice(keyStart, keyEnd)); } catch { return null; }
    pos = skipWs(keyEnd);
    if (stripped[pos] !== ':') return null;
    const valStart = skipWs(pos + 1);
    const valEnd = skipValue(valStart);
    if (valEnd < 0) return null;
    const first = stripped[valStart];
    const valType = first === '"' ? 'string' : first === '{' ? 'object' : first === '[' ? 'array' : 'primitive';
    members.push({ key, keyStart, keyEnd, valStart, valEnd, valType });
    pos = skipWs(valEnd);
    if (stripped[pos] === ',') {
      pos = skipWs(pos + 1);
      continue;
    }
    if (stripped[pos] === '}') break;
    // Trailing comma was converted to whitespace by stripJsonc; check if next token is `}`
    if (stripped[pos] !== '"') break;
  }
  if (stripped[pos] !== '}') return null;
  return { openIdx: skipWs(openIdx), closeIdx: pos, members };
}

/**
 * Surgically updates or inserts a string property inside a JSONC object span without disturbing
 * comments, formatting, line endings, trailing commas, or unrelated settings.
 */
function editJsoncObjectString(raw, openIdx, key, newValue) {
  const hasBom = raw.startsWith('\uFEFF');
  const body = hasBom ? raw.slice(1) : raw;
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const stripped = stripJsonc(body);
  const obj = scanObjectMembers(stripped, openIdx);
  if (!obj) return null;

  const serializedVal = JSON.stringify(newValue);
  const existing = obj.members.find((m) => m.key === key);
  if (existing) {
    const next = body.slice(0, existing.valStart) + serializedVal + body.slice(existing.valEnd);
    // Validate result parses cleanly as JSONC
    parseJsonc(next);
    return (hasBom ? '\uFEFF' : '') + next;
  }

  // Insert a new property before `}` preserving surrounding indentation and comments.
  let indent = '  ';
  if (obj.members.length) {
    const ref = obj.members[obj.members.length - 1];
    const lineStart = body.lastIndexOf('\n', ref.keyStart) + 1;
    const lead = /^([ \t]*)/.exec(body.slice(lineStart, ref.keyStart));
    if (lead && lead[1]) indent = lead[1];
  } else {
    const closeLineStart = body.lastIndexOf('\n', obj.closeIdx) + 1;
    const closeLead = /^([ \t]*)/.exec(body.slice(closeLineStart, obj.closeIdx));
    indent = (closeLead ? closeLead[1] : '') + '  ';
  }

  const propText = `${JSON.stringify(key)}: ${serializedVal}`;
  let next;
  if (!obj.members.length) {
    const inner = body.slice(obj.openIdx + 1, obj.closeIdx);
    if (!inner.trim()) {
      const closeLineStart = body.lastIndexOf('\n', obj.closeIdx) + 1;
      const closeLead = /^([ \t]*)/.exec(body.slice(closeLineStart, obj.closeIdx));
      const baseIndent = closeLead ? closeLead[1] : '';
      next = `${body.slice(0, obj.openIdx + 1)}${eol}${indent}${propText}${eol}${baseIndent}${body.slice(obj.closeIdx)}`;
    } else {
      // Has comments inside empty object: insert right before closing brace line.
      const insertAt = obj.closeIdx;
      const needsNl = !/\r?\n[ \t]*$/.test(body.slice(obj.openIdx + 1, insertAt));
      const closeLineStart = body.lastIndexOf('\n', obj.closeIdx) + 1;
      const closeLead = /^([ \t]*)/.exec(body.slice(closeLineStart, obj.closeIdx));
      const baseIndent = closeLead ? closeLead[1] : '';
      next = `${body.slice(0, insertAt)}${needsNl ? eol : ''}${indent}${propText}${eol}${baseIndent}${body.slice(insertAt)}`;
    }
  } else {
    const last = obj.members[obj.members.length - 1];
    const between = body.slice(last.valEnd, obj.closeIdx);
    const hasTrailingComma = /^\s*,/.test(between);
    const isSingleLine = !body.slice(obj.openIdx, obj.closeIdx).includes('\n');
    if (isSingleLine) {
      const comma = hasTrailingComma ? '' : ',';
      next = `${body.slice(0, last.valEnd)}${comma} ${propText}${body.slice(last.valEnd)}`;
    } else {
      // Preserve any trailing inline comment on the last member's line by placing comma right after last.valEnd
      // and inserting the new property right before the closing brace (preserving comments before `}`).
      const comma = hasTrailingComma ? '' : ',';
      const beforeClose = body.slice(last.valEnd, obj.closeIdx);
      const closeLineStart = body.lastIndexOf('\n', obj.closeIdx) + 1;
      const closeLead = /^([ \t]*)/.exec(body.slice(closeLineStart, obj.closeIdx));
      const baseIndent = closeLead ? closeLead[1] : '';
      const prefix = body.slice(0, last.valEnd) + comma;
      // Insert on its own line just before the closing `}` line's indentation
      const closePrefixLen = obj.closeIdx - closeLineStart;
      const tailBeforeCloseLine = beforeClose.slice(0, Math.max(0, beforeClose.length - closePrefixLen));
      const needsNl = tailBeforeCloseLine.length > 0 && !/\r?\n$/.test(tailBeforeCloseLine);
      next = `${prefix}${tailBeforeCloseLine}${needsNl ? eol : ''}${indent}${propText}${eol}${baseIndent}${body.slice(obj.closeIdx)}`;
    }
  }

  parseJsonc(next);
  return (hasBom ? '\uFEFF' : '') + next;
}

/**
 * Inserts `'Symbols Nerd Font Mono'` (or unquoted for Windows Terminal) into a comma-separated
 * font family list while preserving the primary typeface and existing fallback order.
 */
function appendIconFallbackToList(fontList, { quote = true } = {}) {
  const parts = String(fontList || '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.length) return null;
  if (parts.some((p) => /symbols\s*nerd\s*font/i.test(p))) {
    return { changed: false, fontFamily: String(fontList).trim() };
  }
  const token = quote ? `'${TARGET_FONT_FAMILY}'` : TARGET_FONT_FAMILY;
  const lastUnquoted = parts[parts.length - 1].replace(/^['"]|['"]$/g, '').toLowerCase();
  if (GENERIC_CSS_FAMILIES.has(lastUnquoted)) {
    parts.splice(parts.length - 1, 0, token);
  } else {
    parts.push(token);
  }
  return { changed: true, fontFamily: parts.join(', ') };
}

/** Reads Kitty's static config (never executes scripts) to inspect configured font_family/symbol_map. */
function inspectKittyConfig(configPath) {
  let raw;
  try { raw = fs.readFileSync(configPath, 'utf8'); } catch { return { readable: false, configuredFont: '', hasNerdConfig: false }; }
  let fontFamily = '';
  let hasSymbolMap = false;
  for (const line of raw.split(/\r?\n/)) {
    const clean = line.replace(/#.*$/, '').trim();
    if (!clean) continue;
    const fm = /^font_family\s+(.+)$/i.exec(clean);
    if (fm) fontFamily = fm[1].trim();
    if (/^symbol_map\s+.*nerd/i.test(clean)) hasSymbolMap = true;
  }
  const hasNerd = hasSymbolMap || /nerd\s*font|nerdfont|symbols\s*nerd/i.test(fontFamily);
  return { readable: true, configuredFont: fontFamily, hasNerdConfig: hasNerd };
}

/** Locates active Windows Terminal profile font.face from JSONC settings without guessing defaults. */
function inspectWindowsTerminalSettings(settingsPath, profileId = '') {
  const parsed = readJsoncObject(settingsPath);
  if (!parsed.ok || !parsed.data) {
    return { readable: false, configuredFont: '', fontSource: 'none', profileFound: false };
  }
  const data = parsed.data;
  const normGuid = (g) => String(g || '').trim().toLowerCase();
  const targetGuid = normGuid(profileId);
  const profiles = data.profiles;
  const list = Array.isArray(profiles) ? profiles : (profiles && Array.isArray(profiles.list) ? profiles.list : []);
  const defaults = (profiles && !Array.isArray(profiles) && profiles.defaults && typeof profiles.defaults === 'object')
    ? profiles.defaults
    : null;

  let activeProfile = null;
  if (targetGuid) {
    activeProfile = list.find((p) => p && typeof p === 'object' && normGuid(p.guid) === targetGuid) || null;
  }
  if (!activeProfile && typeof data.defaultProfile === 'string') {
    const defGuid = normGuid(data.defaultProfile);
    activeProfile = list.find((p) => p && typeof p === 'object' && normGuid(p.guid) === defGuid) || null;
  }

  const faceOf = (obj) => {
    if (!obj || typeof obj !== 'object') return '';
    if (obj.font && typeof obj.font === 'object' && typeof obj.font.face === 'string' && obj.font.face.trim()) {
      return obj.font.face.trim();
    }
    if (typeof obj.fontFace === 'string' && obj.fontFace.trim()) return obj.fontFace.trim();
    return '';
  };

  const profileFace = faceOf(activeProfile);
  if (profileFace) {
    return {
      readable: true,
      configuredFont: profileFace,
      fontSource: 'profile',
      profileGuid: activeProfile.guid || profileId || '',
      profileFound: true,
    };
  }
  const defaultsFace = faceOf(defaults);
  if (defaultsFace) {
    return {
      readable: true,
      configuredFont: defaultsFace,
      fontSource: 'defaults',
      profileGuid: activeProfile?.guid || profileId || '',
      profileFound: !!activeProfile,
    };
  }
  return {
    readable: true,
    configuredFont: '',
    fontSource: 'unspecified',
    profileGuid: activeProfile?.guid || profileId || '',
    profileFound: !!activeProfile,
  };
}

function detectActiveTerminal({ env = process.env, platform = process.platform, homedir = os.homedir(), settingsPath = null } = {}) {
  if (env.TERM === 'dumb' || env.TETHER_ASCII === '1') {
    return {
      kind: 'plain',
      label: 'Plain Terminal',
      profileId: '',
      settingsPath: '',
      supportsFallback: false,
      canConfigureFallback: false,
      configuredFont: '',
      fontSource: 'none',
      usesNerdFont: false,
      note: 'Plain/ASCII terminal.',
    };
  }
  if (env.KITTY_WINDOW_ID) {
    const cfgPath = settingsPath || kittyConfigPath({ platform, env, homedir });
    const kitty = inspectKittyConfig(cfgPath);
    return {
      kind: 'kitty',
      label: 'Kitty',
      profileId: '',
      settingsPath: kitty.readable ? cfgPath : '',
      supportsFallback: true,
      canConfigureFallback: false,
      configuredFont: kitty.configuredFont,
      fontSource: kitty.configuredFont ? 'kitty.conf' : 'unspecified',
      usesNerdFont: kitty.hasNerdConfig,
      note: 'Kitty supports symbol_map fallback; visual verification confirms live glyph rendering without running scripts.',
    };
  }
  if (env.WEZTERM_EXECUTABLE || env.TERM_PROGRAM === 'WezTerm') {
    return {
      kind: 'wezterm',
      label: 'WezTerm',
      profileId: '',
      settingsPath: '',
      supportsFallback: true,
      canConfigureFallback: false,
      configuredFont: '',
      fontSource: 'lua-uninspected',
      usesNerdFont: false,
      note: 'WezTerm configuration uses Lua scripts that Tether never executes; use visual verification to confirm live glyph support.',
    };
  }
  if (env.TERM_PROGRAM === 'vscode') {
    const file = settingsPath || vscodeSettingsPath({ platform, env, homedir });
    const parsed = readJsoncObject(file);
    const termFont = parsed.ok && typeof parsed.data['terminal.integrated.fontFamily'] === 'string'
      ? parsed.data['terminal.integrated.fontFamily'].trim()
      : '';
    const editorFont = parsed.ok && typeof parsed.data['editor.fontFamily'] === 'string'
      ? parsed.data['editor.fontFamily'].trim()
      : '';
    const effectiveFont = termFont || editorFont;
    const fontSource = termFont ? 'terminal.integrated.fontFamily' : editorFont ? 'editor.fontFamily' : 'unspecified';
    const usesNerd = /nerd\s*font|nerdfont|symbols\s*nerd/i.test(effectiveFont);
    return {
      kind: 'vscode',
      label: 'VS Code',
      profileId: '',
      settingsPath: file,
      supportsFallback: true,
      canConfigureFallback: Boolean(effectiveFont),
      configuredFont: effectiveFont,
      fontSource,
      usesNerdFont: usesNerd,
      note: usesNerd
        ? 'VS Code terminal font configuration includes a Nerd Font while keeping your primary typeface.'
        : effectiveFont
          ? 'VS Code can append Symbols Nerd Font Mono after your configured font without changing your primary typeface.'
          : 'VS Code has no explicit terminal or editor font configured; set your primary font first so fallback does not change your typeface.',
    };
  }
  if (env.WT_SESSION && platform === 'win32') {
    const candidates = settingsPath ? [settingsPath] : windowsTerminalSettingsPaths({ env, homedir });
    let foundPath = '';
    let wtInfo = { readable: false, configuredFont: '', fontSource: 'unspecified', profileGuid: env.WT_PROFILE_ID || '' };
    for (const p of candidates) {
      if (!fs.existsSync(p)) continue;
      foundPath = p;
      wtInfo = inspectWindowsTerminalSettings(p, env.WT_PROFILE_ID || '');
      break;
    }
    const usesNerd = /nerd\s*font|nerdfont|symbols\s*nerd/i.test(wtInfo.configuredFont);
    return {
      kind: 'windows-terminal',
      label: 'Windows Terminal',
      profileId: wtInfo.profileGuid || env.WT_PROFILE_ID || '',
      settingsPath: foundPath,
      supportsFallback: true,
      canConfigureFallback: Boolean(foundPath && wtInfo.configuredFont),
      configuredFont: wtInfo.configuredFont,
      fontSource: wtInfo.fontSource,
      usesNerdFont: usesNerd,
      note: usesNerd
        ? 'Windows Terminal font.face includes a Nerd Font while preserving your primary typeface.'
        : wtInfo.configuredFont
          ? 'Windows Terminal supports comma-separated fallback fonts in font.face without changing your primary typeface.'
          : 'Windows Terminal has no explicit font.face configured; Tether preserves your default typeface rather than substituting a different font.',
    };
  }
  if (platform === 'win32' && !env.TERM_PROGRAM && !env.WT_SESSION && !env.ALACRITTY_SOCKET && !env.CONEMUDIR) {
    return {
      kind: 'windows-console',
      label: 'Windows Console',
      profileId: '',
      settingsPath: '',
      supportsFallback: false,
      canConfigureFallback: false,
      configuredFont: '',
      fontSource: 'unspecified',
      usesNerdFont: false,
      note: 'Legacy Windows Console does not support icon-only fallback fonts without replacing your primary font.',
    };
  }
  return {
    kind: (env.TERM_PROGRAM || 'unknown').toLowerCase(),
    label: env.TERM_PROGRAM || 'Terminal',
    profileId: '',
    settingsPath: '',
    supportsFallback: false,
    canConfigureFallback: false,
    configuredFont: '',
    fontSource: 'unspecified',
    usesNerdFont: false,
    note: 'Active terminal glyph support cannot be verified automatically; use visual verification or keep Standard icons.',
  };
}

/** Stable identifier for the current terminal (and Windows Terminal profile when applicable). */
function terminalKeyFor(terminal) {
  if (!terminal) return 'unknown';
  return terminal.profileId ? `${terminal.kind}:${terminal.profileId.toLowerCase()}` : terminal.kind;
}

/**
 * Deterministic fingerprint of the terminal identity, profile, configured font string, and installed valid Nerd Font files.
 * Changing terminal font configuration or removing/adding Nerd Fonts changes the fingerprint and invalidates cached confirmation.
 */
function computeTerminalFontFingerprint({ platform = process.platform, terminal, installedFiles = [], symbolsOnlyValid = false }) {
  const payload = JSON.stringify({
    v: 1,
    platform,
    kind: terminal?.kind || 'unknown',
    profileId: (terminal?.profileId || '').toLowerCase(),
    configuredFont: (terminal?.configuredFont || '').trim(),
    fontSource: terminal?.fontSource || 'unspecified',
    symbolsOnlyValid: Boolean(symbolsOnlyValid),
    files: installedFiles.map((f) => path.basename(f).toLowerCase()).sort(),
  });
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

/**
 * Lightweight, zero-subprocess lifecycle inspection distinguishing:
 * - font files present on disk (`filePresent`)
 * - valid TTF/OTF font files (`fileValid`, `symbolsOnlyValid`)
 * - terminal configuration referencing a Nerd Font (`terminalConfigured`)
 * - user-confirmed live glyph rendering for this exact fingerprint (`glyphsVerified`, `sessionApplied`, `supported`)
 */
function detectNerdFontSupport(opts = {}) {
  const {
    force = false,
    env = process.env,
    platform = process.platform,
    homedir = os.homedir(),
    fontDirs = null,
    settingsPath = null,
    confirmations = null,
    osRegistered = null,
  } = opts;
  const confMap = confirmations !== null ? confirmations : runtimeConfirmations;
  const canCache = !force && !fontDirs && !settingsPath && confirmations === null && osRegistered === null
    && env === process.env && platform === process.platform;
  if (canCache && cachedDetection) return cachedDetection;

  const fonts = scanInstalledNerdFonts({ fontDirs, platform, env, homedir });
  const terminal = detectActiveTerminal({ env, platform, homedir, settingsPath });
  const terminalKey = terminalKeyFor(terminal);
  const fingerprint = computeTerminalFontFingerprint({
    platform,
    terminal,
    installedFiles: fonts.files,
    symbolsOnlyValid: fonts.symbolsOnlyValid,
  });

  const saved = confMap && typeof confMap === 'object' ? confMap[terminalKey] : null;
  const confirmationMatches = !!(saved && typeof saved === 'object' && saved.fingerprint === fingerprint);
  const glyphsVerified = confirmationMatches && saved.status === 'verified';
  const glyphsFailed = confirmationMatches && saved.status === 'failed';
  const terminalConfigured = Boolean(terminal.usesNerdFont);
  const configured = Boolean(fonts.fileValid && terminalConfigured);

  let confidence = 'unknown';
  let reason = '';

  if (terminal.kind === 'plain') {
    confidence = 'verified';
    reason = 'Terminal requires ASCII fallback.';
  } else if (glyphsVerified) {
    confidence = 'verified';
    reason = `Glyph rendering was visually verified for ${terminal.label} with the current font configuration.`;
  } else if (glyphsFailed) {
    confidence = 'verified';
    reason = `Previous visual check for ${terminal.label} reported missing glyphs; keeping Standard icons until configuration changes or re-verified.`;
  } else if (configured) {
    confidence = 'configured-unverified';
    reason = 'Nerd Font is installed and configured, but live glyph rendering has not been visually verified in this terminal.';
  } else if (fonts.fileValid) {
    confidence = 'installed-unconfigured';
    reason = terminal.kind === 'vscode' || terminal.kind === 'windows-terminal'
      ? `Symbols Nerd Font is installed, but ${terminal.label} is not configured to use it as an icon fallback.`
      : 'A Nerd Font is installed on disk, but active terminal glyph rendering has not been verified.';
  } else if (fonts.filePresent) {
    confidence = 'unknown';
    reason = 'A font file was found on disk but appears incomplete or invalid; reinstall Symbols Only to recover.';
  } else {
    confidence = 'unknown';
    reason = terminal.note || 'No Nerd Font support verified for the active terminal.';
  }

  const res = {
    // Explicit lifecycle stages
    filePresent: fonts.filePresent,
    fileValid: fonts.fileValid,
    symbolsOnlyPresent: fonts.symbolsOnlyPresent,
    symbolsOnlyValid: fonts.symbolsOnlyValid,
    symbolsOnlyPath: fonts.symbolsOnlyPath,
    osRegistered,
    terminalConfigured,
    sessionApplied: glyphsVerified,
    glyphsVerified,
    glyphsFailed,
    confirmationStale: Boolean(saved && saved.fingerprint && saved.fingerprint !== fingerprint),
    // Summary & compatibility fields
    installed: fonts.fileValid,
    symbolsOnlyInstalled: fonts.symbolsOnlyValid,
    configured,
    supported: glyphsVerified,
    confidence,
    fingerprint,
    terminalKey,
    reason,
    installedFiles: fonts.files,
    terminal,
  };
  if (canCache) cachedDetection = res;
  return res;
}

function resetDetectionCache() {
  cachedDetection = null;
}

/**
 * Evidence-based, conservative Automatic icon selection:
 * - 'ascii' when explicitly requested or required by TERM=dumb / TETHER_ASCII=1.
 * - 'standard' or 'nerd' when explicitly chosen (unless terminal forces ASCII).
 * - 'auto' uses 'nerd' ONLY when user-confirmed live glyph support matches the current
 *   terminal and font-configuration fingerprint; otherwise stays safely on 'standard'.
 */
function resolveIconStyle(style = 'auto', opts = {}) {
  const env = opts.env || process.env;
  const s = String(style || 'auto').toLowerCase();
  if (s === 'ascii' || env.TERM === 'dumb' || env.TETHER_ASCII === '1') return 'ascii';
  if (s === 'standard' || s === 'nerd') return s;
  const support = detectNerdFontSupport(opts);
  if (support.terminal.kind === 'plain') return 'ascii';
  return support.glyphsVerified ? 'nerd' : 'standard';
}

/** Builds an updated `nerdFontConfirmations` map entry for persistence in Tether config. */
function buildConfirmationRecord(support, status, now = Date.now()) {
  if (!support || !support.terminalKey || !support.fingerprint) return null;
  return {
    terminalKey: support.terminalKey,
    entry: {
      status: status === 'verified' ? 'verified' : 'failed',
      fingerprint: support.fingerprint,
      terminal: support.terminal?.kind || 'unknown',
      verifiedAt: now,
    },
  };
}

function parseSha256Manifest(text, filename = SYMBOLS_ZIP_NAME) {
  for (const raw of String(text || '').split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(raw.trim());
    if (m && path.basename(m[2]) === filename) return m[1].toLowerCase();
  }
  return null;
}

function downloadUrl(url, { signal, maxBytes = MAX_DOWNLOAD_BYTES, redirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error('Installation cancelled.'));
    let parsed;
    try { parsed = new URL(url); } catch { return reject(new Error('Invalid download URL.')); }
    if (parsed.protocol !== 'https:' || !ALLOWED_HOSTS.has(parsed.hostname)) {
      return reject(new Error(`Untrusted download host: ${parsed.hostname}`));
    }
    const req = https.get(parsed, { headers: { 'User-Agent': 'tether-font-installer' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error('Too many redirects.'));
        const nextUrl = new URL(res.headers.location, parsed).toString();
        return downloadUrl(nextUrl, { signal, maxBytes, redirects: redirects - 1 }).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`Download failed (HTTP ${res.statusCode}).`));
      }
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        total += c.length;
        if (total > maxBytes) {
          req.destroy();
          reject(new Error('Downloaded file exceeded size limit.'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    const onAbort = () => { req.destroy(); reject(new Error('Installation cancelled.')); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    req.on('error', (e) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(e);
    });
    req.on('close', () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    });
  });
}

/** Checks current-user Windows registry font registration for Symbols Nerd Font Mono. */
function checkWindowsFontRegistration(fontPath, { spawnSync = cp.spawnSync } = {}) {
  const res = spawnSync('reg', ['query', WINDOWS_FONT_REG_KEY, '/v', WINDOWS_FONT_REG_VALUE], {
    windowsHide: true,
    encoding: 'utf8',
  });
  if (!res || res.status !== 0) return false;
  const out = String(res.stdout || '').toLowerCase();
  return out.includes(String(fontPath || TARGET_FONT_FILE).toLowerCase());
}

function registerWindowsFontDefault(destFont, { spawnSync = cp.spawnSync } = {}) {
  const reg = spawnSync('reg', [
    'add', WINDOWS_FONT_REG_KEY,
    '/v', WINDOWS_FONT_REG_VALUE,
    '/t', 'REG_SZ',
    '/d', destFont,
    '/f',
  ], { windowsHide: true, encoding: 'utf8' });
  if (!reg || reg.status !== 0) {
    const detail = String((reg && (reg.stderr || reg.stdout)) || (reg && reg.error && reg.error.message) || '').trim();
    throw new Error(`Windows font registration failed${detail ? `: ${detail}` : '.'}`);
  }
}

/**
 * Installs official Nerd Fonts Symbols Only (`SymbolsNerdFontMono-Regular.ttf`) for the current user
 * without administrator privileges:
 * - Verifies existing file validity (recovers truncated/corrupt partial installs).
 * - Verifies Windows HKCU registration (recovers unregistered valid files; fails closed if registration fails).
 * - Verifies SHA-256 against official release manifest (and optional independent expectedSha256).
 * - Validates extracted TrueType/OpenType binary header before staging.
 * - Reports accurate restart guidance without auto-enabling unverified Nerd Font glyphs.
 */
async function installSymbolsNerdFont({
  signal = null,
  fetcher = downloadUrl,
  targetDir = null,
  platform = process.platform,
  env = process.env,
  homedir = os.homedir(),
  extractZip = null,
  registerWindowsFont = null,
  checkRegistration = null,
  expectedSha256 = null,
  onProgress = null,
  spawnSync = cp.spawnSync,
} = {}) {
  const progress = (stage, detail) => { if (typeof onProgress === 'function') onProgress(stage, detail); };
  const destDir = targetDir || userInstallFontDir({ platform, env, homedir });
  const destFont = path.join(destDir, TARGET_FONT_FILE);

  const fileExists = fs.existsSync(destFont);
  const fileValid = fileExists && isValidFontFile(destFont);
  let recoveredPartial = false;

  if (fileValid) {
    if (platform === 'win32') {
      const checkReg = typeof checkRegistration === 'function'
        ? checkRegistration
        : (p) => checkWindowsFontRegistration(p, { spawnSync });
      const alreadyReg = await checkReg(destFont);
      if (alreadyReg) {
        resetDetectionCache();
        return {
          ok: true,
          alreadyInstalled: true,
          registered: true,
          recoveredPartial: false,
          restartRequired: false,
          fontPath: destFont,
          family: TARGET_FONT_FAMILY,
        };
      }
      // File exists and is valid, but Windows HKCU registration is missing: recover registration without re-downloading.
      try {
        progress('register', 'Registering existing Symbols Nerd Font Mono for current user.');
        if (typeof registerWindowsFont === 'function') await registerWindowsFont(destFont);
        else registerWindowsFontDefault(destFont, { spawnSync });
        resetDetectionCache();
        return {
          ok: true,
          alreadyInstalled: true,
          registered: true,
          recoveredRegistration: true,
          restartRequired: true,
          fontPath: destFont,
          family: TARGET_FONT_FAMILY,
        };
      } catch (e) {
        return {
          ok: false,
          registered: false,
          error: e && e.message ? e.message : String(e),
        };
      }
    }
    resetDetectionCache();
    return {
      ok: true,
      alreadyInstalled: true,
      registered: true,
      recoveredPartial: false,
      restartRequired: false,
      fontPath: destFont,
      family: TARGET_FONT_FAMILY,
    };
  } else if (fileExists) {
    // Incomplete or corrupted previous file on disk: recover cleanly by replacing it atomically.
    recoveredPartial = true;
  }

  let tmpDir = '';
  let wroteDest = false;
  try {
    if (signal && signal.aborted) return { ok: false, cancelled: true, error: 'Installation cancelled.' };
    progress('manifest', 'Downloading official SHA-256 manifest from Nerd Fonts release.');
    const manifestBuf = await fetcher(SYMBOLS_SHA_URL, { signal, maxBytes: 512 * 1024 });
    const manifestSha = parseSha256Manifest(manifestBuf.toString('utf8'), SYMBOLS_ZIP_NAME);
    if (!manifestSha) return { ok: false, error: 'Official SHA-256 manifest did not include NerdFontsSymbolsOnly.zip.' };
    if (expectedSha256 && manifestSha !== String(expectedSha256).toLowerCase()) {
      return { ok: false, error: 'Official manifest checksum did not match expected SHA-256.' };
    }

    progress('download', 'Downloading NerdFontsSymbolsOnly.zip.');
    const zipBuf = await fetcher(SYMBOLS_ZIP_URL, { signal, maxBytes: MAX_DOWNLOAD_BYTES });
    const actualSha = crypto.createHash('sha256').update(zipBuf).digest('hex');
    if (actualSha !== manifestSha) {
      return { ok: false, error: 'Downloaded archive failed SHA-256 verification. Nothing was installed.' };
    }
    if (signal && signal.aborted) return { ok: false, cancelled: true, error: 'Installation cancelled.' };

    progress('extract', `Extracting ${TARGET_FONT_FILE}.`);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-nerdfont-'));
    const zipFile = path.join(tmpDir, SYMBOLS_ZIP_NAME);
    const extractDir = path.join(tmpDir, 'out');
    fs.writeFileSync(zipFile, zipBuf);
    fs.mkdirSync(extractDir, { recursive: true });

    if (typeof extractZip === 'function') {
      await extractZip(zipFile, extractDir);
    } else if (platform === 'win32') {
      const r = spawnSync('tar', ['-xf', zipFile, '-C', extractDir, TARGET_FONT_FILE], { windowsHide: true, encoding: 'utf8' });
      if (!r || r.status !== 0) {
        const ps = spawnSync('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-Command',
          `Expand-Archive -LiteralPath '${zipFile.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
        ], { windowsHide: true, encoding: 'utf8' });
        if (!ps || ps.status !== 0) return { ok: false, error: 'Could not extract font archive.' };
      }
    } else {
      const r = spawnSync('unzip', ['-o', zipFile, TARGET_FONT_FILE, '-d', extractDir], { encoding: 'utf8' });
      if (!r || r.status !== 0) return { ok: false, error: 'Could not extract font archive (unzip required).' };
    }

    if (signal && signal.aborted) return { ok: false, cancelled: true, error: 'Installation cancelled.' };
    const extractedFont = path.join(extractDir, TARGET_FONT_FILE);
    if (!fs.existsSync(extractedFont)) {
      return { ok: false, error: `${TARGET_FONT_FILE} was not found in the archive.` };
    }
    if (!isValidFontFile(extractedFont)) {
      return { ok: false, error: `${TARGET_FONT_FILE} is not a valid TrueType or OpenType font file.` };
    }

    progress('install', 'Copying font to current-user Fonts directory.');
    fs.mkdirSync(destDir, { recursive: true });
    const staged = path.join(destDir, `${TARGET_FONT_FILE}.tether.${process.pid}.tmp`);
    try {
      fs.copyFileSync(extractedFont, staged);
      fs.renameSync(staged, destFont);
      wroteDest = true;
    } catch (e) {
      try { rmSync(staged, { force: true }); } catch {}
      throw e;
    }

    let fontCacheRefreshed = true;
    if (platform === 'win32') {
      progress('register', 'Registering font in HKCU for current user.');
      if (typeof registerWindowsFont === 'function') {
        await registerWindowsFont(destFont);
      } else {
        registerWindowsFontDefault(destFont, { spawnSync });
      }
    } else if (platform === 'linux') {
      progress('register', 'Refreshing user font cache with fc-cache.');
      const fc = spawnSync('fc-cache', ['-f', destDir], { encoding: 'utf8' });
      fontCacheRefreshed = !!(fc && fc.status === 0);
    }

    resetDetectionCache();
    return {
      ok: true,
      alreadyInstalled: false,
      registered: true,
      recoveredPartial,
      fontCacheRefreshed,
      restartRequired: true,
      fontPath: destFont,
      family: TARGET_FONT_FAMILY,
    };
  } catch (e) {
    // Do not leave a newly copied font file behind if registration failed.
    if (wroteDest) {
      try { rmSync(destFont, { force: true }); } catch {}
    }
    const msg = e && e.message ? e.message : String(e);
    return {
      ok: false,
      registered: false,
      cancelled: !!(signal && signal.aborted) || /cancelled/i.test(msg),
      error: msg,
    };
  } finally {
    if (tmpDir) {
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }
}

function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tether-${process.pid}-${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
}

/**
 * Explicitly authorized icon-fallback configuration for VS Code.
 * Preserves comments, formatting, trailing commas, primary typeface, font size, weight,
 * line height, ligatures, existing fallback ordering, and unrelated settings.
 * Never invents `'monospace'` when no terminal or editor font is explicitly configured.
 */
function configureVscodeIconFallback({ settingsPath = null, platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  const file = settingsPath || vscodeSettingsPath({ platform, env, homedir });
  const parsed = readJsoncObject(file);
  if (parsed.missing) {
    return {
      ok: false,
      manual: true,
      reason: 'unspecified-font',
      settingsPath: file,
      error: 'No VS Code settings.json found with a configured terminal font. Set your preferred font first so Tether does not replace your default typeface.',
      snippet: `"terminal.integrated.fontFamily": "<your current font>, '${TARGET_FONT_FAMILY}'"`,
    };
  }
  if (!parsed.ok) {
    return {
      ok: false,
      manual: true,
      reason: 'parse-error',
      settingsPath: file,
      error: `Could not safely parse VS Code settings.json (${parsed.error}). Update terminal.integrated.fontFamily manually.`,
      snippet: `"terminal.integrated.fontFamily": "<your current font>, '${TARGET_FONT_FAMILY}'"`,
    };
  }

  const obj = parsed.data;
  const currentTerm = typeof obj['terminal.integrated.fontFamily'] === 'string'
    ? obj['terminal.integrated.fontFamily'].trim()
    : '';
  if (/symbols\s*nerd\s*font/i.test(currentTerm)) {
    resetDetectionCache();
    return { ok: true, changed: false, fontFamily: currentTerm, settingsPath: file, restartRequired: false };
  }

  // VS Code's integrated terminal inherits editor.fontFamily when terminal.integrated.fontFamily is unset.
  const editorFont = typeof obj['editor.fontFamily'] === 'string' ? obj['editor.fontFamily'].trim() : '';
  const baseFont = currentTerm || editorFont;
  if (!baseFont) {
    return {
      ok: false,
      manual: true,
      reason: 'unspecified-font',
      settingsPath: file,
      error: 'VS Code uses its built-in default font because neither terminal.integrated.fontFamily nor editor.fontFamily is set. Tether will not replace it with a generic font.',
      snippet: `"terminal.integrated.fontFamily": "<your current font>, '${TARGET_FONT_FAMILY}'"`,
    };
  }

  const merged = appendIconFallbackToList(baseFont, { quote: true });
  if (!merged || !merged.changed) {
    resetDetectionCache();
    return { ok: true, changed: false, fontFamily: baseFont, settingsPath: file, restartRequired: false };
  }

  const raw = parsed.raw;
  const body = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const openIdx = stripJsonc(body).indexOf('{');
  const nextRaw = editJsoncObjectString(raw, openIdx, 'terminal.integrated.fontFamily', merged.fontFamily);
  if (!nextRaw) {
    return {
      ok: false,
      manual: true,
      reason: 'edit-failed',
      settingsPath: file,
      error: 'Could not safely preserve VS Code settings.json structure. Update terminal.integrated.fontFamily manually.',
      snippet: `"terminal.integrated.fontFamily": "${merged.fontFamily}"`,
    };
  }

  writeAtomic(file, nextRaw);
  resetDetectionCache();
  return {
    ok: true,
    changed: true,
    fontFamily: merged.fontFamily,
    baseFont,
    inheritedFromEditor: !currentTerm && Boolean(editorFont),
    settingsPath: file,
    restartRequired: true,
    restartRecommended: true,
  };
}

/**
 * Explicitly authorized icon-fallback configuration for Windows Terminal (v1.21+ comma-separated font.face).
 * Surgically updates only an already-explicit `font.face` on the active profile or `profiles.defaults`,
 * preserving comments, formatting, unrelated profiles, size, weight, and other settings.
 * Never guesses or replaces an unspecified default typeface.
 */
function configureWindowsTerminalIconFallback({ settingsPath = null, env = process.env, homedir = os.homedir() } = {}) {
  const candidates = settingsPath ? [settingsPath] : windowsTerminalSettingsPaths({ env, homedir });
  const file = candidates.find((p) => fs.existsSync(p)) || candidates[0];
  const parsed = readJsoncObject(file);
  if (parsed.missing) {
    return {
      ok: false,
      manual: true,
      reason: 'missing-settings',
      settingsPath: file,
      error: 'Windows Terminal settings.json was not found.',
    };
  }
  if (!parsed.ok) {
    return {
      ok: false,
      manual: true,
      reason: 'parse-error',
      settingsPath: file,
      error: `Could not safely parse Windows Terminal settings.json (${parsed.error}).`,
    };
  }

  const info = inspectWindowsTerminalSettings(file, env.WT_PROFILE_ID || '');
  if (!info.configuredFont) {
    return {
      ok: false,
      manual: true,
      reason: 'unspecified-font',
      settingsPath: file,
      error: 'Windows Terminal has no explicit font.face configured on the active profile or defaults. Tether preserves your default typeface rather than guessing one.',
      snippet: `"font": { "face": "<your current font>, ${TARGET_FONT_FAMILY}" }`,
    };
  }
  if (/symbols\s*nerd\s*font/i.test(info.configuredFont)) {
    resetDetectionCache();
    return { ok: true, changed: false, fontFamily: info.configuredFont, settingsPath: file, restartRequired: false };
  }

  const merged = appendIconFallbackToList(info.configuredFont, { quote: false });
  if (!merged || !merged.changed) {
    resetDetectionCache();
    return { ok: true, changed: false, fontFamily: info.configuredFont, settingsPath: file, restartRequired: false };
  }

  // Locate the exact JSON object holding the configured font face (profile or defaults).
  const raw = parsed.raw;
  const hasBom = raw.startsWith('\uFEFF');
  const body = hasBom ? raw.slice(1) : raw;
  const stripped = stripJsonc(body);
  const rootOpen = stripped.indexOf('{');
  const rootObj = scanObjectMembers(stripped, rootOpen);
  const profilesMember = rootObj && rootObj.members.find((m) => m.key === 'profiles');
  if (!profilesMember) {
    return { ok: false, manual: true, reason: 'edit-failed', settingsPath: file, error: 'Could not locate profiles section in Windows Terminal settings.json.' };
  }

  let targetOwnerObj = null;
  if (profilesMember.valType === 'object') {
    const profilesObj = scanObjectMembers(stripped, profilesMember.valStart);
    if (info.fontSource === 'defaults') {
      const defMember = profilesObj && profilesObj.members.find((m) => m.key === 'defaults' && m.valType === 'object');
      if (defMember) targetOwnerObj = scanObjectMembers(stripped, defMember.valStart);
    } else if (info.fontSource === 'profile') {
      const listMember = profilesObj && profilesObj.members.find((m) => m.key === 'list' && m.valType === 'array');
      if (listMember) targetOwnerObj = findProfileObjectInArray(stripped, listMember.valStart, listMember.valEnd, info.profileGuid);
    }
  } else if (profilesMember.valType === 'array' && info.fontSource === 'profile') {
    targetOwnerObj = findProfileObjectInArray(stripped, profilesMember.valStart, profilesMember.valEnd, info.profileGuid);
  }

  if (!targetOwnerObj) {
    return {
      ok: false,
      manual: true,
      reason: 'edit-failed',
      settingsPath: file,
      error: 'Could not safely locate the target profile font block in Windows Terminal settings.json.',
      snippet: `"font": { "face": "${merged.fontFamily}" }`,
    };
  }

  const fontObjMember = targetOwnerObj.members.find((m) => m.key === 'font' && m.valType === 'object');
  const legacyFaceMember = targetOwnerObj.members.find((m) => m.key === 'fontFace' && m.valType === 'string');
  let nextRaw = null;
  if (fontObjMember) {
    nextRaw = editJsoncObjectString(raw, fontObjMember.valStart, 'face', merged.fontFamily);
  } else if (legacyFaceMember) {
    nextRaw = editJsoncObjectString(raw, targetOwnerObj.openIdx, 'fontFace', merged.fontFamily);
  }
  if (!nextRaw) {
    return {
      ok: false,
      manual: true,
      reason: 'edit-failed',
      settingsPath: file,
      error: 'Could not safely update font.face while preserving Windows Terminal comments and formatting.',
      snippet: `"font": { "face": "${merged.fontFamily}" }`,
    };
  }

  writeAtomic(file, nextRaw);
  resetDetectionCache();
  return {
    ok: true,
    changed: true,
    fontFamily: merged.fontFamily,
    baseFont: info.configuredFont,
    settingsPath: file,
    restartRequired: true,
    restartRecommended: true,
  };
}

function findProfileObjectInArray(stripped, arrStart, arrEnd, targetGuid) {
  const norm = String(targetGuid || '').trim().toLowerCase();
  let p = arrStart + 1;
  while (p < arrEnd) {
    while (p < arrEnd && /[\s,]/.test(stripped[p])) p++;
    if (p >= arrEnd || stripped[p] === ']') break;
    if (stripped[p] !== '{') break;
    const obj = scanObjectMembers(stripped, p);
    if (!obj) break;
    const guidMember = obj.members.find((m) => m.key === 'guid' && m.valType === 'string');
    if (guidMember) {
      try {
        const g = JSON.parse(stripped.slice(guidMember.valStart, guidMember.valEnd));
        if (String(g).trim().toLowerCase() === norm) return obj;
      } catch {}
    }
    p = obj.closeIdx + 1;
  }
  return null;
}

module.exports = {
  OFFICIAL_BASE_URL,
  SYMBOLS_ZIP_NAME,
  SYMBOLS_ZIP_URL,
  SYMBOLS_SHA_URL,
  TARGET_FONT_FILE,
  TARGET_FONT_FAMILY,
  WINDOWS_FONT_REG_KEY,
  WINDOWS_FONT_REG_VALUE,
  isValidFontBuffer,
  isValidFontFile,
  userFontDirs,
  userInstallFontDir,
  scanInstalledNerdFonts,
  vscodeSettingsPath,
  windowsTerminalSettingsPaths,
  stripJsonc,
  parseJsonc,
  readJsoncObject,
  appendIconFallbackToList,
  detectActiveTerminal,
  terminalKeyFor,
  computeTerminalFontFingerprint,
  detectNerdFontSupport,
  resetDetectionCache,
  setIconConfirmations,
  getIconConfirmations,
  buildConfirmationRecord,
  resolveIconStyle,
  parseSha256Manifest,
  checkWindowsFontRegistration,
  installSymbolsNerdFont,
  configureVscodeIconFallback,
  configureWindowsTerminalIconFallback,
};
