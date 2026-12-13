'use strict';
// Lightweight, strictly local Nerd Font detection and optional typography-preserving
// installation of official Nerd Fonts Symbols Only (`SymbolsNerdFontMono-Regular.ttf`).
// - Zero runtime dependencies; zero startup network requests; zero background polling.
// - Never exposed to MCP, Supervisor, or connected AI agents.
// - Never replaces the user's primary terminal typeface, size, weight, line height, or ligatures.
const fs = require('node:fs');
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
const MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024;
const ALLOWED_HOSTS = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);

let cachedDetection = null;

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

function scanInstalledNerdFonts({ fontDirs = null, platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  const dirs = fontDirs || userFontDirs({ platform, env, homedir });
  const installed = [];
  let symbolsOnlyInstalled = false;
  for (const dir of dirs) {
    let entries;
    try { entries = fs.readdirSync(dir); } catch { continue; }
    for (const name of entries) {
      if (!/\.(ttf|otf)$/i.test(name)) continue;
      if (/symbols.*nerd.*font/i.test(name)) {
        symbolsOnlyInstalled = true;
        installed.push(path.join(dir, name));
      } else if (/nerd\s*font|nerdfont/i.test(name)) {
        installed.push(path.join(dir, name));
      }
    }
  }
  return {
    installed: installed.length > 0,
    symbolsOnlyInstalled,
    files: installed.slice(0, 20),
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

/** Extracts a JSON string value by key without failing on JSONC comments when only reading. */
function readJsonStringSetting(filePath, key) {
  let raw;
  try { raw = fs.readFileSync(filePath, 'utf8'); } catch { return null; }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && typeof parsed[key] === 'string') return parsed[key];
  } catch {
    // Fallback regex for JSONC files containing comments: read-only inspection only.
    const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = new RegExp(`"${esc}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(raw);
    if (m) {
      try { return JSON.parse(`"${m[1]}"`); } catch { return m[1]; }
    }
  }
  return null;
}

function detectActiveTerminal({ env = process.env, platform = process.platform, homedir = os.homedir(), settingsPath = null } = {}) {
  if (env.TERM === 'dumb' || env.TETHER_ASCII === '1') {
    return { kind: 'plain', supportsFallback: false, configuredFont: '', usesNerdFont: false, confidence: 'verified', note: 'Plain/ASCII terminal.' };
  }
  if (env.KITTY_WINDOW_ID || env.WEZTERM_EXECUTABLE || env.TERM_PROGRAM === 'WezTerm') {
    return {
      kind: env.KITTY_WINDOW_ID ? 'kitty' : 'wezterm',
      supportsFallback: true,
      configuredFont: '',
      usesNerdFont: true,
      confidence: 'verified',
      note: 'Built-in Nerd Font symbols fallback preserves your primary terminal typeface.',
    };
  }
  if (env.TERM_PROGRAM === 'vscode') {
    const file = settingsPath || vscodeSettingsPath({ platform, env, homedir });
    const fontFamily = readJsonStringSetting(file, 'terminal.integrated.fontFamily')
      || readJsonStringSetting(file, 'editor.fontFamily')
      || '';
    const usesNerd = /nerd\s*font|nerdfont|symbols\s*nerd/i.test(fontFamily);
    return {
      kind: 'vscode',
      settingsPath: file,
      supportsFallback: true,
      configuredFont: fontFamily,
      usesNerdFont: usesNerd,
      confidence: fontFamily ? 'verified' : 'unknown',
      note: usesNerd
        ? 'VS Code terminal font fallback includes a Nerd Font while keeping your primary typeface.'
        : 'VS Code supports appending Symbols Nerd Font Mono as an icon-only fallback without changing your primary font.',
    };
  }
  if (env.WT_SESSION && platform === 'win32') {
    const candidates = settingsPath ? [settingsPath] : windowsTerminalSettingsPaths({ env, homedir });
    let face = '';
    let foundPath = '';
    for (const p of candidates) {
      if (!fs.existsSync(p)) continue;
      foundPath = p;
      const v = readJsonStringSetting(p, 'face');
      if (v) { face = v; break; }
    }
    const usesNerd = /nerd\s*font|nerdfont|symbols\s*nerd/i.test(face);
    return {
      kind: 'windows-terminal',
      settingsPath: foundPath,
      supportsFallback: true,
      configuredFont: face,
      usesNerdFont: usesNerd,
      confidence: usesNerd ? 'verified' : 'likely-if-symbols-installed',
      note: 'Windows Terminal DirectWrite falls back to Symbols Nerd Font Mono for icon codepoints without replacing your primary font.',
    };
  }
  return {
    kind: env.TERM_PROGRAM || 'unknown',
    supportsFallback: false,
    configuredFont: '',
    usesNerdFont: false,
    confidence: 'unknown',
    note: 'Active terminal font support cannot be verified automatically; Standard icons stay safe.',
  };
}

/**
 * Lightweight detection distinguishing installed Nerd Fonts from active-terminal glyph support.
 * Never assumes an installed font is used by the active terminal unless fallback or font config confirms it.
 */
function detectNerdFontSupport(opts = {}) {
  const { force = false, env = process.env, platform = process.platform, homedir = os.homedir(), fontDirs = null, settingsPath = null } = opts;
  const canCache = !force && !fontDirs && !settingsPath && env === process.env && platform === process.platform;
  if (canCache && cachedDetection) return cachedDetection;

  const fonts = scanInstalledNerdFonts({ fontDirs, platform, env, homedir });
  const terminal = detectActiveTerminal({ env, platform, homedir, settingsPath });

  let supported = false;
  let confidence = 'unknown';
  let reason = '';

  if (terminal.kind === 'plain') {
    supported = false;
    confidence = 'verified';
    reason = 'Terminal requires ASCII/Standard fallback.';
  } else if (terminal.kind === 'kitty' || terminal.kind === 'wezterm') {
    supported = true;
    confidence = 'verified';
    reason = terminal.note;
  } else if (terminal.kind === 'vscode') {
    if (terminal.usesNerdFont && fonts.installed) {
      supported = true;
      confidence = 'verified';
      reason = 'Nerd Font is installed and configured in VS Code terminal font fallback.';
    } else if (fonts.symbolsOnlyInstalled) {
      supported = false;
      confidence = 'verified';
      reason = 'Symbols Nerd Font Mono is installed, but not yet added to VS Code terminal.integrated.fontFamily fallback.';
    } else {
      supported = false;
      confidence = 'verified';
      reason = 'No Nerd Font symbols fallback detected in VS Code.';
    }
  } else if (terminal.kind === 'windows-terminal') {
    if (fonts.symbolsOnlyInstalled) {
      supported = true;
      confidence = 'likely';
      reason = 'Symbols Nerd Font Mono is installed for Windows Terminal DirectWrite icon fallback (primary font preserved).';
    } else if (terminal.usesNerdFont && fonts.installed) {
      supported = true;
      confidence = 'verified';
      reason = 'Windows Terminal is configured with an installed Nerd Font.';
    } else {
      supported = false;
      confidence = 'verified';
      reason = fonts.installed
        ? 'A Nerd Font is installed, but Windows Terminal is not configured to use it and Symbols Only fallback is not installed.'
        : 'Symbols Nerd Font Mono is not installed.';
    }
  } else {
    supported = false;
    confidence = 'unknown';
    reason = fonts.installed
      ? 'A Nerd Font is installed on this system, but active terminal usage cannot be confirmed; using Standard icons in Automatic mode.'
      : 'No Nerd Font support confirmed for the active terminal.';
  }

  const res = {
    supported,
    confidence,
    reason,
    installed: fonts.installed,
    symbolsOnlyInstalled: fonts.symbolsOnlyInstalled,
    installedFiles: fonts.files,
    terminal,
  };
  if (canCache) cachedDetection = res;
  return res;
}

function resetDetectionCache() {
  cachedDetection = null;
}

/** Resolves effective icon style: 'auto' chooses 'nerd' only when active-terminal support is established. */
function resolveIconStyle(style = 'auto', opts = {}) {
  const s = String(style || 'auto').toLowerCase();
  if (s === 'ascii' || opts.env?.TERM === 'dumb' || opts.env?.TETHER_ASCII === '1') return 'ascii';
  if (s === 'standard' || s === 'nerd') return s;
  return detectNerdFontSupport(opts).supported ? 'nerd' : 'standard';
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

/**
 * Installs official Nerd Fonts Symbols Only (`SymbolsNerdFontMono-Regular.ttf`) for the current user
 * without administrator privileges, verifying SHA-256 against the official release manifest.
 * Never modifies or removes existing installed fonts.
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
} = {}) {
  const destDir = targetDir || userInstallFontDir({ platform, env, homedir });
  const destFont = path.join(destDir, TARGET_FONT_FILE);
  if (fs.existsSync(destFont)) {
    resetDetectionCache();
    return { ok: true, alreadyInstalled: true, fontPath: destFont, family: TARGET_FONT_FAMILY };
  }

  let tmpDir = '';
  try {
    if (signal && signal.aborted) return { ok: false, cancelled: true, error: 'Installation cancelled.' };
    const manifestBuf = await fetcher(SYMBOLS_SHA_URL, { signal, maxBytes: 512 * 1024 });
    const expectedSha = parseSha256Manifest(manifestBuf.toString('utf8'), SYMBOLS_ZIP_NAME);
    if (!expectedSha) return { ok: false, error: 'Official SHA-256 manifest did not include NerdFontsSymbolsOnly.zip.' };

    const zipBuf = await fetcher(SYMBOLS_ZIP_URL, { signal, maxBytes: MAX_DOWNLOAD_BYTES });
    const actualSha = crypto.createHash('sha256').update(zipBuf).digest('hex');
    if (actualSha !== expectedSha) {
      return { ok: false, error: 'Downloaded archive failed SHA-256 verification. Nothing was installed.' };
    }
    if (signal && signal.aborted) return { ok: false, cancelled: true, error: 'Installation cancelled.' };

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-nerdfont-'));
    const zipFile = path.join(tmpDir, SYMBOLS_ZIP_NAME);
    const extractDir = path.join(tmpDir, 'out');
    fs.writeFileSync(zipFile, zipBuf);
    fs.mkdirSync(extractDir, { recursive: true });

    if (typeof extractZip === 'function') {
      await extractZip(zipFile, extractDir);
    } else if (platform === 'win32') {
      const r = cp.spawnSync('tar', ['-xf', zipFile, '-C', extractDir, TARGET_FONT_FILE], { windowsHide: true, encoding: 'utf8' });
      if (r.status !== 0) {
        const ps = cp.spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${zipFile.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`], { windowsHide: true, encoding: 'utf8' });
        if (ps.status !== 0) return { ok: false, error: 'Could not extract font archive.' };
      }
    } else {
      const r = cp.spawnSync('unzip', ['-o', zipFile, TARGET_FONT_FILE, '-d', extractDir], { encoding: 'utf8' });
      if (r.status !== 0) return { ok: false, error: 'Could not extract font archive (unzip required).' };
    }

    const extractedFont = path.join(extractDir, TARGET_FONT_FILE);
    if (!fs.existsSync(extractedFont)) {
      return { ok: false, error: `${TARGET_FONT_FILE} was not found in the archive.` };
    }

    fs.mkdirSync(destDir, { recursive: true });
    const staged = path.join(destDir, `${TARGET_FONT_FILE}.tether.tmp`);
    fs.copyFileSync(extractedFont, staged);
    fs.renameSync(staged, destFont);

    if (platform === 'win32') {
      if (typeof registerWindowsFont === 'function') {
        await registerWindowsFont(destFont);
      } else {
        cp.spawnSync('reg', [
          'add', 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts',
          '/v', 'Symbols Nerd Font Mono (TrueType)',
          '/t', 'REG_SZ',
          '/d', destFont,
          '/f',
        ], { windowsHide: true, encoding: 'utf8' });
      }
    } else if (platform === 'linux') {
      cp.spawnSync('fc-cache', ['-f', destDir], { encoding: 'utf8' });
    }

    resetDetectionCache();
    return { ok: true, alreadyInstalled: false, fontPath: destFont, family: TARGET_FONT_FAMILY };
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    return { ok: false, cancelled: !!(signal && signal.aborted) || /cancelled/i.test(msg), error: msg };
  } finally {
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }
}

/**
 * Explicitly authorized terminal icon-fallback configuration for VS Code.
 * Appends `'Symbols Nerd Font Mono'` to `terminal.integrated.fontFamily` WITHOUT changing the user's
 * primary typeface, font size, weight, line height, ligatures, or any unrelated setting.
 * Refuses to overwrite non-standard JSONC with comments (returns manual snippet instead).
 */
function configureVscodeIconFallback({ settingsPath = null, platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  const file = settingsPath || vscodeSettingsPath({ platform, env, homedir });
  let obj = {};
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8');
    try {
      obj = raw.trim() ? JSON.parse(raw) : {};
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        return { ok: false, manual: true, error: 'VS Code settings.json is not a JSON object.' };
      }
    } catch {
      return {
        ok: false,
        manual: true,
        error: 'VS Code settings.json contains comments/JSONC; append Symbols Nerd Font Mono manually to preserve your comments.',
        snippet: `"terminal.integrated.fontFamily": "<your current font>, '${TARGET_FONT_FAMILY}'"`,
      };
    }
  }
  const current = typeof obj['terminal.integrated.fontFamily'] === 'string'
    ? obj['terminal.integrated.fontFamily'].trim()
    : '';
  if (/symbols\s*nerd\s*font/i.test(current)) {
    resetDetectionCache();
    return { ok: true, changed: false, fontFamily: current, settingsPath: file };
  }
  const baseFont = current || (typeof obj['editor.fontFamily'] === 'string' && obj['editor.fontFamily'].trim()) || 'monospace';
  const nextFont = `${baseFont}, '${TARGET_FONT_FAMILY}'`;
  const nextObj = { ...obj, 'terminal.integrated.fontFamily': nextFont };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tether-${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(nextObj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  resetDetectionCache();
  return { ok: true, changed: true, fontFamily: nextFont, settingsPath: file, restartRecommended: true };
}

module.exports = {
  OFFICIAL_BASE_URL,
  SYMBOLS_ZIP_NAME,
  SYMBOLS_ZIP_URL,
  SYMBOLS_SHA_URL,
  TARGET_FONT_FILE,
  TARGET_FONT_FAMILY,
  userFontDirs,
  userInstallFontDir,
  scanInstalledNerdFonts,
  detectActiveTerminal,
  detectNerdFontSupport,
  resetDetectionCache,
  resolveIconStyle,
  parseSha256Manifest,
  installSymbolsNerdFont,
  configureVscodeIconFallback,
};
