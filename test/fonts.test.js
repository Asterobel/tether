'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const fonts = require('../lib/fonts');
const { iconFor } = require('../lib/file-icons');
const { formatIconStyle } = require('../lib/format');
const { createWorkspace, createRegistry } = require('../lib/workspace');
const { SETTING_DEFAULTS } = require('../lib/config');

test('fonts: distinguishes installed Nerd Font from actual active-terminal glyph support', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-fonts-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const fontDir = path.join(tmp, 'fonts');
  fs.mkdirSync(fontDir, { recursive: true });
  const vscodeSettings = path.join(tmp, 'settings.json');

  // 1. No fonts installed -> unsupported across VS Code and unknown terminal
  let r = fonts.detectNerdFontSupport({ force: true, fontDirs: [fontDir], env: { TERM_PROGRAM: 'vscode' }, settingsPath: vscodeSettings });
  assert.equal(r.installed, false);
  assert.equal(r.supported, false);
  assert.equal(fonts.resolveIconStyle('auto', { force: true, fontDirs: [fontDir], env: { TERM_PROGRAM: 'vscode' }, settingsPath: vscodeSettings }), 'standard');

  // 2. Symbols font installed, NOT configured in VS Code -> installed=true, supported=false (does not falsely assume terminal uses it)
  fs.writeFileSync(path.join(fontDir, fonts.TARGET_FONT_FILE), 'dummy-ttf');
  fs.writeFileSync(vscodeSettings, JSON.stringify({ 'editor.fontFamily': 'Cascadia Code', 'editor.fontSize': 14 }), 'utf8');
  r = fonts.detectNerdFontSupport({ force: true, fontDirs: [fontDir], env: { TERM_PROGRAM: 'vscode' }, settingsPath: vscodeSettings });
  assert.equal(r.installed, true);
  assert.equal(r.symbolsOnlyInstalled, true);
  assert.equal(r.supported, false);
  assert.equal(fonts.resolveIconStyle('auto', { force: true, fontDirs: [fontDir], env: { TERM_PROGRAM: 'vscode' }, settingsPath: vscodeSettings }), 'standard');

  // 3. Unknown terminal with installed font -> stays safe in Automatic mode (never claims reliable support)
  r = fonts.detectNerdFontSupport({ force: true, fontDirs: [fontDir], env: { TERM_PROGRAM: 'MysteryTerm' } });
  assert.equal(r.installed, true);
  assert.equal(r.supported, false);
  assert.equal(r.confidence, 'unknown');

  // 4. Plain/ASCII terminal always resolves to ascii
  assert.equal(fonts.resolveIconStyle('auto', { force: true, fontDirs: [fontDir], env: { TERM: 'dumb' } }), 'ascii');
  assert.equal(fonts.resolveIconStyle('nerd', { force: true, fontDirs: [fontDir], env: { TETHER_ASCII: '1' } }), 'ascii');

  // 5. Explicit configureVscodeIconFallback preserves existing primary font, size, and unrelated settings
  const cfg = fonts.configureVscodeIconFallback({ settingsPath: vscodeSettings });
  assert.equal(cfg.ok, true);
  assert.equal(cfg.changed, true);
  const updated = JSON.parse(fs.readFileSync(vscodeSettings, 'utf8'));
  assert.equal(updated['editor.fontFamily'], 'Cascadia Code');
  assert.equal(updated['editor.fontSize'], 14);
  assert.equal(updated['terminal.integrated.fontFamily'], "Cascadia Code, 'Symbols Nerd Font Mono'");

  // Now VS Code detection verifies support without changing primary typeface
  r = fonts.detectNerdFontSupport({ force: true, fontDirs: [fontDir], env: { TERM_PROGRAM: 'vscode' }, settingsPath: vscodeSettings });
  assert.equal(r.supported, true);
  assert.equal(r.confidence, 'verified');
  assert.equal(fonts.resolveIconStyle('auto', { force: true, fontDirs: [fontDir], env: { TERM_PROGRAM: 'vscode' }, settingsPath: vscodeSettings }), 'nerd');

  // Calling configureVscodeIconFallback again is idempotent
  const cfg2 = fonts.configureVscodeIconFallback({ settingsPath: vscodeSettings });
  assert.equal(cfg2.ok, true);
  assert.equal(cfg2.changed, false);

  // JSONC file with comments is NEVER overwritten
  const jsoncPath = path.join(tmp, 'settings-comments.json');
  const origJsonc = '// keep my comment\n{ "terminal.integrated.fontFamily": "Consolas" }\n';
  fs.writeFileSync(jsoncPath, origJsonc, 'utf8');
  const cfgJsonc = fonts.configureVscodeIconFallback({ settingsPath: jsoncPath });
  assert.equal(cfgJsonc.ok, false);
  assert.equal(cfgJsonc.manual, true);
  assert.equal(fs.readFileSync(jsoncPath, 'utf8'), origJsonc);
});

test('fonts: SHA-256 verification, cancellation, network failure, and partial installation leave target clean', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-font-inst-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const targetDir = path.join(tmp, 'user-fonts');
  fs.mkdirSync(targetDir, { recursive: true });
  // Pre-existing user font must never be touched
  const existingFont = path.join(targetDir, 'ExistingMono.ttf');
  fs.writeFileSync(existingFont, 'keep-me');

  const fakeZip = Buffer.from('PK-fake-symbols-zip-payload');
  const goodSha = crypto.createHash('sha256').update(fakeZip).digest('hex');
  const manifest = `${goodSha}  ${fonts.SYMBOLS_ZIP_NAME}\n`;

  // 1. Bad SHA-256 refuses installation
  const badRes = await fonts.installSymbolsNerdFont({
    targetDir,
    fetcher: async (url) => (url.endsWith('SHA-256.txt') ? Buffer.from(`${'0'.repeat(64)}  ${fonts.SYMBOLS_ZIP_NAME}\n`) : fakeZip),
  });
  assert.equal(badRes.ok, false);
  assert.match(badRes.error, /SHA-256/);
  assert.equal(fs.existsSync(path.join(targetDir, fonts.TARGET_FONT_FILE)), false);

  // 2. Network error fails safely
  const netRes = await fonts.installSymbolsNerdFont({
    targetDir,
    fetcher: async () => { throw new Error('ECONNRESET'); },
  });
  assert.equal(netRes.ok, false);
  assert.match(netRes.error, /ECONNRESET/);

  // 3. Cancellation aborts safely without leaving partial artifacts
  const ac = new AbortController();
  ac.abort();
  const cancelRes = await fonts.installSymbolsNerdFont({
    targetDir,
    signal: ac.signal,
    fetcher: async () => manifest,
  });
  assert.equal(cancelRes.ok, false);
  assert.equal(cancelRes.cancelled, true);

  // 4. Successful verified install writes SymbolsNerdFontMono-Regular.ttf and preserves existing fonts
  let registered = '';
  const okRes = await fonts.installSymbolsNerdFont({
    targetDir,
    platform: 'win32',
    fetcher: async (url) => (url.endsWith('SHA-256.txt') ? Buffer.from(manifest) : fakeZip),
    extractZip: async (_zip, outDir) => { fs.writeFileSync(path.join(outDir, fonts.TARGET_FONT_FILE), 'real-ttf-bytes'); },
    registerWindowsFont: async (fontPath) => { registered = fontPath; },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.alreadyInstalled, false);
  assert.equal(fs.readFileSync(path.join(targetDir, fonts.TARGET_FONT_FILE), 'utf8'), 'real-ttf-bytes');
  assert.equal(registered, path.join(targetDir, fonts.TARGET_FONT_FILE));
  assert.equal(fs.readFileSync(existingFont, 'utf8'), 'keep-me', 'Existing fonts preserved');

  // Re-running detects alreadyInstalled without downloading
  const again = await fonts.installSymbolsNerdFont({
    targetDir,
    fetcher: async () => { throw new Error('should not fetch'); },
  });
  assert.equal(again.ok, true);
  assert.equal(again.alreadyInstalled, true);
});

test('fonts: icon style formatting, auto fallback, and zero MCP exposure', () => {
  assert.equal(formatIconStyle('auto'), 'Automatic');
  assert.equal(formatIconStyle('nerd'), 'Nerd Font');
  assert.equal(formatIconStyle('standard'), 'Standard');
  assert.equal(formatIconStyle('ascii'), 'ASCII');

  // Auto with unsupported terminal returns standard (non-PUA) icon; nerd returns PUA icon
  const stdIcon = iconFor({ name: 'index.js' }, 'auto', null, { force: true, fontDirs: [], env: { TERM_PROGRAM: 'unknown' } });
  const nerdIcon = iconFor({ name: 'index.js' }, 'nerd');
  assert.doesNotMatch(stdIcon, /[\ue000-\uf8ff]/);
  assert.match(nerdIcon, /[\ue000-\uf8ff]/);

  // Font installation / terminal configuration is strictly local and NEVER exposed via MCP
  const cfgFile = path.join(os.tmpdir(), `tether-fonts-mcp-${Date.now()}.json`);
  const settings = { ...SETTING_DEFAULTS, configFile: cfgFile, projects: {}, workspaces: [] };
  const ws = createWorkspace({ settings, approve: async () => false, log: () => {}, registry: createRegistry(settings) });
  const toolNames = ws.list().map((tool) => tool.name);
  assert.ok(!toolNames.some((n) => /font|icon|terminal|vscode/i.test(n)), `MCP tools must not expose font installation: ${toolNames.join(', ')}`);
});
