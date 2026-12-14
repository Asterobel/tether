'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { PassThrough } = require('node:stream');
const fonts = require('../lib/fonts');
const workflow = require('../lib/font-workflow');
const { iconFor } = require('../lib/file-icons');
const { formatIconStyle } = require('../lib/format');
const { createWorkspace, createRegistry } = require('../lib/workspace');
const { SETTING_DEFAULTS, loadSettings } = require('../lib/config');
const { createTerminalIO } = require('../lib/prompt');
const { openPalette } = require('../lib/palette');
const { createNotificationCenter } = require('../lib/notify');
const { renderProjects } = require('../lib/projects');
const picker = require('../lib/picker');
const { createTheme, plain } = require('../lib/ui');
const { checkGeometry, TARGET_SIZES } = require('../scripts/preview-tui');

/** Generates a minimal valid TrueType binary header buffer (>= 64 bytes). */
function validTtfBuffer(tag = 'fixture-ttf') {
  const buf = Buffer.alloc(128, 0);
  buf.writeUInt32BE(0x00010000, 0); // TrueType sfntVersion
  buf.write(tag, 12, 'utf8');
  return buf;
}

function fakeFullscreenTerm(cols = 100, rows = 26) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.columns = cols;
  output.rows = rows;
  output.tetherFullscreen = true;
  output.on('data', () => {});
  return { input, output };
}

const tick = (ms = 12) => new Promise((r) => setTimeout(r, ms));

test('fonts: lifecycle separates disk presence, validity, config, and live visual verification', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-fonts-life-'));
  t.after(() => {
    fonts.setIconConfirmations({});
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const fontDir = path.join(tmp, 'fonts');
  fs.mkdirSync(fontDir, { recursive: true });
  const vscodeSettings = path.join(tmp, 'settings.json');
  fs.writeFileSync(vscodeSettings, JSON.stringify({ 'editor.fontFamily': 'Cascadia Code', 'editor.fontSize': 14 }), 'utf8');

  // 1. Nothing installed -> Automatic resolves to standard
  let r = fonts.detectNerdFontSupport({ force: true, fontDirs: [fontDir], env: { TERM_PROGRAM: 'vscode' }, settingsPath: vscodeSettings, confirmations: {} });
  assert.equal(r.filePresent, false);
  assert.equal(r.fileValid, false);
  assert.equal(r.terminalConfigured, false);
  assert.equal(r.glyphsVerified, false);
  assert.equal(r.supported, false);
  assert.equal(fonts.resolveIconStyle('auto', { force: true, fontDirs: [fontDir], env: { TERM_PROGRAM: 'vscode' }, settingsPath: vscodeSettings, confirmations: {} }), 'standard');

  // 2. Truncated/invalid file on disk -> filePresent=true, fileValid=false
  fs.writeFileSync(path.join(fontDir, fonts.TARGET_FONT_FILE), 'truncated-not-a-ttf');
  r = fonts.detectNerdFontSupport({ force: true, fontDirs: [fontDir], env: { TERM_PROGRAM: 'vscode' }, settingsPath: vscodeSettings, confirmations: {} });
  assert.equal(r.filePresent, true);
  assert.equal(r.fileValid, false);
  assert.equal(r.symbolsOnlyPresent, true);
  assert.equal(r.symbolsOnlyValid, false);
  assert.equal(r.supported, false);

  // 3. Valid font installed on disk, NOT configured -> installed-unconfigured, Automatic stays standard
  fs.writeFileSync(path.join(fontDir, fonts.TARGET_FONT_FILE), validTtfBuffer());
  r = fonts.detectNerdFontSupport({ force: true, fontDirs: [fontDir], env: { TERM_PROGRAM: 'vscode' }, settingsPath: vscodeSettings, confirmations: {} });
  assert.equal(r.fileValid, true);
  assert.equal(r.symbolsOnlyValid, true);
  assert.equal(r.terminalConfigured, false);
  assert.equal(r.glyphsVerified, false);
  assert.equal(r.supported, false);
  assert.equal(r.confidence, 'installed-unconfigured');
  assert.equal(fonts.resolveIconStyle('auto', { force: true, fontDirs: [fontDir], env: { TERM_PROGRAM: 'vscode' }, settingsPath: vscodeSettings, confirmations: {} }), 'standard');

  // 4. Configured in VS Code, NOT visually verified -> configured-unverified, Automatic STILL stays standard (no false positives)
  const cfg = fonts.configureVscodeIconFallback({ settingsPath: vscodeSettings });
  assert.equal(cfg.ok, true);
  assert.equal(cfg.changed, true);
  r = fonts.detectNerdFontSupport({ force: true, fontDirs: [fontDir], env: { TERM_PROGRAM: 'vscode' }, settingsPath: vscodeSettings, confirmations: {} });
  assert.equal(r.terminalConfigured, true);
  assert.equal(r.configured, true);
  assert.equal(r.glyphsVerified, false);
  assert.equal(r.supported, false);
  assert.equal(r.confidence, 'configured-unverified');
  assert.equal(fonts.resolveIconStyle('auto', { force: true, fontDirs: [fontDir], env: { TERM_PROGRAM: 'vscode' }, settingsPath: vscodeSettings, confirmations: {} }), 'standard');

  // 5. Visual verification recorded for this exact fingerprint -> Automatic resolves to nerd!
  const rec = fonts.buildConfirmationRecord(r, 'verified');
  const confirmations = { [rec.terminalKey]: rec.entry };
  r = fonts.detectNerdFontSupport({ force: true, fontDirs: [fontDir], env: { TERM_PROGRAM: 'vscode' }, settingsPath: vscodeSettings, confirmations });
  assert.equal(r.glyphsVerified, true);
  assert.equal(r.sessionApplied, true);
  assert.equal(r.supported, true);
  assert.equal(fonts.resolveIconStyle('auto', { force: true, fontDirs: [fontDir], env: { TERM_PROGRAM: 'vscode' }, settingsPath: vscodeSettings, confirmations }), 'nerd');

  // 6. Changing terminal font config invalidates cached confirmation -> Automatic falls back to standard
  fs.writeFileSync(vscodeSettings, JSON.stringify({ 'terminal.integrated.fontFamily': 'Consolas' }), 'utf8');
  r = fonts.detectNerdFontSupport({ force: true, fontDirs: [fontDir], env: { TERM_PROGRAM: 'vscode' }, settingsPath: vscodeSettings, confirmations });
  assert.equal(r.glyphsVerified, false);
  assert.equal(r.confirmationStale, true);
  assert.equal(fonts.resolveIconStyle('auto', { force: true, fontDirs: [fontDir], env: { TERM_PROGRAM: 'vscode' }, settingsPath: vscodeSettings, confirmations }), 'standard');

  // 7. ASCII terminal rules always win
  assert.equal(fonts.resolveIconStyle('auto', { force: true, fontDirs: [fontDir], env: { TERM: 'dumb' }, confirmations }), 'ascii');
  assert.equal(fonts.resolveIconStyle('nerd', { force: true, fontDirs: [fontDir], env: { TETHER_ASCII: '1' }, confirmations }), 'ascii');
});

test('fonts: Kitty and WezTerm never assume support from identity alone and never execute config scripts', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-fonts-kw-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kittyConf = path.join(tmp, 'kitty.conf');
  fs.writeFileSync(kittyConf, 'font_family JetBrains Mono\n', 'utf8');

  // Kitty without confirmation -> standard
  const kSupport = fonts.detectNerdFontSupport({ force: true, fontDirs: [], env: { KITTY_WINDOW_ID: '1' }, settingsPath: kittyConf, confirmations: {} });
  assert.equal(kSupport.terminal.kind, 'kitty');
  assert.equal(kSupport.supported, false);
  assert.equal(fonts.resolveIconStyle('auto', { force: true, fontDirs: [], env: { KITTY_WINDOW_ID: '1' }, settingsPath: kittyConf, confirmations: {} }), 'standard');

  // WezTerm without confirmation -> standard (never runs wezterm.lua)
  const wSupport = fonts.detectNerdFontSupport({ force: true, fontDirs: [], env: { TERM_PROGRAM: 'WezTerm' }, confirmations: {} });
  assert.equal(wSupport.terminal.kind, 'wezterm');
  assert.equal(wSupport.supported, false);
  assert.equal(fonts.resolveIconStyle('auto', { force: true, fontDirs: [], env: { TERM_PROGRAM: 'WezTerm' }, confirmations: {} }), 'standard');

  // After explicit visual verification for WezTerm, Automatic resolves to nerd for that fingerprint
  const wRec = fonts.buildConfirmationRecord(wSupport, 'verified');
  const confs = { [wRec.terminalKey]: wRec.entry };
  assert.equal(fonts.resolveIconStyle('auto', { force: true, fontDirs: [], env: { TERM_PROGRAM: 'WezTerm' }, confirmations: confs }), 'nerd');
  // Unconfirmed Kitty still resolves to standard even though WezTerm is confirmed
  assert.equal(fonts.resolveIconStyle('auto', { force: true, fontDirs: [], env: { KITTY_WINDOW_ID: '1' }, settingsPath: kittyConf, confirmations: confs }), 'standard');

  // Windows Console reports supportsFallback=false
  const conSupport = fonts.detectNerdFontSupport({ force: true, fontDirs: [], platform: 'win32', env: {}, confirmations: {} });
  assert.equal(conSupport.terminal.kind, 'windows-console');
  assert.equal(conSupport.terminal.supportsFallback, false);
  assert.equal(conSupport.terminal.canConfigureFallback, false);
});

test('fonts: VS Code preserves JSONC comments, trailing commas, fallback ordering, and unspecified defaults', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-fonts-vscode-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Places symbols before generic fallback and preserves comments, formatting, size, weight, ligatures
  const jsoncPath = path.join(tmp, 'settings-jsonc.json');
  const origJsonc = [
    '// Top-level user comment',
    '{',
    '  /* Preserve block comment */',
    '  "editor.fontSize": 15,',
    '  "editor.fontLigatures": true,',
    '  "terminal.integrated.fontWeight": "500",',
    '  "terminal.integrated.lineHeight": 1.2,',
    '  "terminal.integrated.fontFamily": "Consolas, \'Cascadia Mono\', monospace", // inline note',
    '}',
    '',
  ].join('\r\n');
  fs.writeFileSync(jsoncPath, origJsonc, 'utf8');

  const res = fonts.configureVscodeIconFallback({ settingsPath: jsoncPath });
  assert.equal(res.ok, true);
  assert.equal(res.changed, true);
  assert.equal(res.fontFamily, "Consolas, 'Cascadia Mono', 'Symbols Nerd Font Mono', monospace");
  const written = fs.readFileSync(jsoncPath, 'utf8');
  assert.ok(written.includes('// Top-level user comment'), 'Top comment preserved');
  assert.ok(written.includes('/* Preserve block comment */'), 'Block comment preserved');
  assert.ok(written.includes('// inline note'), 'Inline comment preserved');
  assert.ok(written.includes('\r\n'), 'CRLF preserved');
  const parsed = fonts.parseJsonc(written);
  assert.equal(parsed['editor.fontSize'], 15);
  assert.equal(parsed['editor.fontLigatures'], true);
  assert.equal(parsed['terminal.integrated.fontWeight'], '500');
  assert.equal(parsed['terminal.integrated.lineHeight'], 1.2);
  assert.equal(parsed['terminal.integrated.fontFamily'], "Consolas, 'Cascadia Mono', 'Symbols Nerd Font Mono', monospace");

  // Idempotent on second call
  const res2 = fonts.configureVscodeIconFallback({ settingsPath: jsoncPath });
  assert.equal(res2.ok, true);
  assert.equal(res2.changed, false);

  // 2. Inserts terminal.integrated.fontFamily when only editor.fontFamily is set (inheriting primary typeface)
  const editorOnlyPath = path.join(tmp, 'editor-only.json');
  const origEditorOnly = '// Keep me\n{\n  "editor.fontFamily": "Cascadia Code",\n  "editor.fontSize": 14,\n}\n';
  fs.writeFileSync(editorOnlyPath, origEditorOnly, 'utf8');
  const resEd = fonts.configureVscodeIconFallback({ settingsPath: editorOnlyPath });
  assert.equal(resEd.ok, true);
  assert.equal(resEd.changed, true);
  assert.equal(resEd.inheritedFromEditor, true);
  const edText = fs.readFileSync(editorOnlyPath, 'utf8');
  assert.ok(edText.includes('// Keep me'));
  const edParsed = fonts.parseJsonc(edText);
  assert.equal(edParsed['editor.fontFamily'], 'Cascadia Code');
  assert.equal(edParsed['terminal.integrated.fontFamily'], "Cascadia Code, 'Symbols Nerd Font Mono'");

  // 3. Unspecified terminal AND editor font -> refuses to substitute 'monospace', leaves file untouched!
  const unspecifiedPath = path.join(tmp, 'unspecified.json');
  const origUnspec = '{\n  "workbench.colorTheme": "Default Dark+"\n}\n';
  fs.writeFileSync(unspecifiedPath, origUnspec, 'utf8');
  const resUnspec = fonts.configureVscodeIconFallback({ settingsPath: unspecifiedPath });
  assert.equal(resUnspec.ok, false);
  assert.equal(resUnspec.manual, true);
  assert.equal(resUnspec.reason, 'unspecified-font');
  assert.equal(fs.readFileSync(unspecifiedPath, 'utf8'), origUnspec, 'Must never overwrite unspecified default font');
});

test('fonts: Windows Terminal preserves JSONC comments, profiles, unrelated settings, and unspecified defaults', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-fonts-wt-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const wtPath = path.join(tmp, 'wt-settings.json');
  const profileGuid = '{574e775e-4f2a-5b96-ac1e-a2962a402336}';
  const origWt = [
    '// Windows Terminal settings',
    '{',
    `  "defaultProfile": "${profileGuid}",`,
    '  "profiles": {',
    '    "defaults": {',
    '      /* shared defaults */',
    '      "font": {',
    '        "size": 11,',
    '        "weight": "normal",',
    '      },',
    '    },',
    '    "list": [',
    '      {',
    '        "guid": "{other-profile}",',
    '        "name": "CMD",',
    '        "font": { "face": "Consolas" },',
    '      },',
    '      {',
    `        "guid": "${profileGuid}",`,
    '        "name": "PowerShell",',
    '        "font": {',
    '          "face": "Cascadia Mono",',
    '          "size": 12,',
    '        },',
    '      },',
    '    ],',
    '  },',
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(wtPath, origWt, 'utf8');

  const res = fonts.configureWindowsTerminalIconFallback({ settingsPath: wtPath, env: { WT_PROFILE_ID: profileGuid } });
  assert.equal(res.ok, true);
  assert.equal(res.changed, true);
  assert.equal(res.fontFamily, 'Cascadia Mono, Symbols Nerd Font Mono');
  const written = fs.readFileSync(wtPath, 'utf8');
  assert.ok(written.includes('// Windows Terminal settings'));
  assert.ok(written.includes('/* shared defaults */'));
  const parsed = fonts.parseJsonc(written);
  assert.equal(parsed.profiles.list[0].font.face, 'Consolas', 'Other profiles untouched');
  assert.equal(parsed.profiles.list[1].font.face, 'Cascadia Mono, Symbols Nerd Font Mono');
  assert.equal(parsed.profiles.list[1].font.size, 12, 'Font size preserved');

  // Unspecified font.face -> leaves file untouched
  const wtUnspec = path.join(tmp, 'wt-unspec.json');
  const origUnspec = JSON.stringify({ defaultProfile: profileGuid, profiles: { defaults: {}, list: [{ guid: profileGuid, name: 'PS' }] } }, null, 2);
  fs.writeFileSync(wtUnspec, origUnspec, 'utf8');
  const resUnspec = fonts.configureWindowsTerminalIconFallback({ settingsPath: wtUnspec, env: { WT_PROFILE_ID: profileGuid } });
  assert.equal(resUnspec.ok, false);
  assert.equal(resUnspec.manual, true);
  assert.equal(resUnspec.reason, 'unspecified-font');
  assert.equal(fs.readFileSync(wtUnspec, 'utf8'), origUnspec);
});

test('fonts: SHA-256, cancellation, failed Windows registration, partial-install recovery, and existing reuse', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-font-inst-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const targetDir = path.join(tmp, 'user-fonts');
  fs.mkdirSync(targetDir, { recursive: true });
  const existingFont = path.join(targetDir, 'ExistingMono.ttf');
  fs.writeFileSync(existingFont, validTtfBuffer('existing'));

  const fakeZip = Buffer.from('PK-fake-symbols-zip-payload');
  const goodSha = crypto.createHash('sha256').update(fakeZip).digest('hex');
  const manifest = `${goodSha}  ${fonts.SYMBOLS_ZIP_NAME}\n`;
  const goodFetcher = async (url) => (url.endsWith('SHA-256.txt') ? Buffer.from(manifest) : fakeZip);
  const goodExtract = async (_zip, outDir) => { fs.writeFileSync(path.join(outDir, fonts.TARGET_FONT_FILE), validTtfBuffer('symbols')); };

  // 1. Bad SHA-256 refuses installation
  const badRes = await fonts.installSymbolsNerdFont({
    targetDir,
    platform: 'win32',
    fetcher: async (url) => (url.endsWith('SHA-256.txt') ? Buffer.from(`${'0'.repeat(64)}  ${fonts.SYMBOLS_ZIP_NAME}\n`) : fakeZip),
  });
  assert.equal(badRes.ok, false);
  assert.match(badRes.error, /SHA-256/);
  assert.equal(fs.existsSync(path.join(targetDir, fonts.TARGET_FONT_FILE)), false);

  // 2. Cancellation aborts cleanly without leaving partial files
  const ac = new AbortController();
  ac.abort();
  const cancelRes = await fonts.installSymbolsNerdFont({ targetDir, platform: 'win32', signal: ac.signal, fetcher: goodFetcher });
  assert.equal(cancelRes.ok, false);
  assert.equal(cancelRes.cancelled, true);

  // 3. Failed Windows registration NEVER reports success and cleans up newly written file
  const regFail = await fonts.installSymbolsNerdFont({
    targetDir,
    platform: 'win32',
    fetcher: goodFetcher,
    extractZip: goodExtract,
    registerWindowsFont: async () => { throw new Error('Windows font registration failed: Access denied'); },
  });
  assert.equal(regFail.ok, false);
  assert.equal(regFail.registered, false);
  assert.match(regFail.error, /registration failed/i);
  assert.equal(fs.existsSync(path.join(targetDir, fonts.TARGET_FONT_FILE)), false, 'Must clean up file when registration fails');

  // 4. Partial/corrupt font file on disk is recovered cleanly
  fs.writeFileSync(path.join(targetDir, fonts.TARGET_FONT_FILE), 'corrupt-partial');
  let regPath = '';
  const stages = [];
  const recovered = await fonts.installSymbolsNerdFont({
    targetDir,
    platform: 'win32',
    fetcher: goodFetcher,
    extractZip: goodExtract,
    registerWindowsFont: async (p) => { regPath = p; },
    onProgress: (stage) => stages.push(stage),
  });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.alreadyInstalled, false);
  assert.equal(recovered.recoveredPartial, true);
  assert.equal(recovered.registered, true);
  assert.equal(recovered.restartRequired, true);
  assert.equal(regPath, path.join(targetDir, fonts.TARGET_FONT_FILE));
  assert.ok(stages.includes('manifest') && stages.includes('register'));
  assert.equal(fonts.isValidFontFile(path.join(targetDir, fonts.TARGET_FONT_FILE)), true);
  assert.ok(fs.readFileSync(existingFont).equals(validTtfBuffer('existing')), 'Existing user fonts untouched');

  // 5. Valid file on disk with missing Windows HKCU registration recovers registration without re-downloading
  let regCalls = 0;
  const regRecover = await fonts.installSymbolsNerdFont({
    targetDir,
    platform: 'win32',
    fetcher: async () => { throw new Error('should not re-download'); },
    checkRegistration: async () => false,
    registerWindowsFont: async () => { regCalls++; },
  });
  assert.equal(regRecover.ok, true);
  assert.equal(regRecover.alreadyInstalled, true);
  assert.equal(regRecover.recoveredRegistration, true);
  assert.equal(regRecover.restartRequired, true);
  assert.equal(regCalls, 1);

  // 6. Valid and already registered file reuses existing installation without downloading or re-registering
  const reused = await fonts.installSymbolsNerdFont({
    targetDir,
    platform: 'win32',
    fetcher: async () => { throw new Error('should not fetch'); },
    checkRegistration: async () => true,
    registerWindowsFont: async () => { throw new Error('should not re-register'); },
  });
  assert.equal(reused.ok, true);
  assert.equal(reused.alreadyInstalled, true);
  assert.equal(reused.restartRequired, false);
});

test('workflow: visual glyph verification, failed fallback, refusal persistence, cancellation, and resizing', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-font-wf-'));
  t.after(() => {
    fonts.setIconConfirmations({});
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const fontDir = path.join(tmp, 'fonts');
  fs.mkdirSync(fontDir, { recursive: true });
  fs.writeFileSync(path.join(fontDir, fonts.TARGET_FONT_FILE), validTtfBuffer());
  const settingsFile = path.join(tmp, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({ 'terminal.integrated.fontFamily': "Cascadia Code, 'Symbols Nerd Font Mono'" }), 'utf8');
  const detectOpts = { fontDirs: [fontDir], env: { TERM_PROGRAM: 'vscode' }, settingsPath: settingsFile };

  // 1. Cancellation preserves previous working configuration
  {
    const term = fakeFullscreenTerm(100, 26);
    const io = createTerminalIO({ ...term, fullscreen: () => true });
    let saved = null;
    try {
      const p = workflow.runNerdFontWorkflow({
        io,
        detectOpts: { ...detectOpts, confirmations: {} },
        saveIconState: (patch, msg) => { saved = { patch, msg }; return msg; },
      });
      await tick();
      // Verify screen shows Existing Nerd Font Detected and has full height Controls at bottom
      const frame = term.output.tetherFrame.map(plain).join('\n');
      assert.match(frame, /Existing Nerd Font Detected/);
      assert.match(plain(term.output.tetherFrame[26 - 3]), /Controls/);
      // Resize mid-screen and verify Controls stay anchored to bottom
      term.output.rows = 18;
      term.output.columns = 120;
      term.output.emit('tether-resize');
      await tick();
      assert.match(plain(term.output.tetherFrame[18 - 3]), /Controls/);
      term.input.write('\x1b');
      assert.equal(await p, null);
      assert.equal(saved, null, 'Cancellation must not modify saved config');
    } finally { io.close(); }
  }

  // 2. Visual verification displays all 6 labeled production icons; confirming enables Nerd Font + persists fingerprint
  let persistedConfirmations = {};
  {
    const term = fakeFullscreenTerm(110, 26);
    const io = createTerminalIO({ ...term, fullscreen: () => true });
    let saved = null;
    try {
      const p = workflow.runNerdFontWorkflow({
        io,
        detectOpts: { ...detectOpts, confirmations: persistedConfirmations },
        saveIconState: (patch, msg) => {
          saved = { patch, msg };
          if (patch.confirmation) persistedConfirmations[patch.confirmation.terminalKey] = patch.confirmation.entry;
          return msg;
        },
      });
      await tick();
      // Existing font screen -> choose "Verify Existing Icons" (index 0 because fallback is already configured)
      term.input.write('\r');
      await tick();
      const verifyFrame = term.output.tetherFrame.map(plain).join('\n');
      for (const label of ['Drive', 'Folder', 'File', 'JavaScript', 'JSON', 'Workspace']) {
        assert.ok(verifyFrame.includes(label), `Verification screen must label ${label}`);
      }
      // Move down to "Icons Look Good (Use Nerd Font)" and press Enter
      term.input.write('\x1b[B');
      await tick();
      term.input.write('\r');
      const res = await p;
      assert.match(res, /verified and enabled/i);
      assert.equal(saved.patch.iconStyle, 'nerd');
      assert.equal(saved.patch.confirmation.entry.status, 'verified');
      // Automatic now resolves to nerd for this confirmed configuration!
      assert.equal(fonts.resolveIconStyle('auto', { force: true, ...detectOpts, confirmations: persistedConfirmations }), 'nerd');
    } finally { io.close(); }
  }

  // 3. Re-entering workflow with already verified fingerprint does NOT prompt again
  {
    const term = fakeFullscreenTerm(100, 26);
    const io = createTerminalIO({ ...term, fullscreen: () => true });
    let saved = null;
    try {
      const res = await workflow.runNerdFontWorkflow({
        io,
        detectOpts: { ...detectOpts, confirmations: persistedConfirmations },
        saveIconState: (patch, msg) => { saved = patch; return msg; },
      });
      assert.match(res, /Using Nerd Font icons/i);
      assert.equal(saved.iconStyle, 'nerd');
    } finally { io.close(); }
  }

  // 4. Failed glyph confirmation restores Standard and persists failure so Automatic stays Standard
  {
    const term = fakeFullscreenTerm(110, 26);
    const io = createTerminalIO({ ...term, fullscreen: () => true });
    const failConfs = {};
    let saved = null;
    try {
      const p = workflow.runNerdFontWorkflow({
        io,
        detectOpts: { ...detectOpts, confirmations: failConfs },
        saveIconState: (patch, msg) => {
          saved = patch;
          if (patch.confirmation) failConfs[patch.confirmation.terminalKey] = patch.confirmation.entry;
          return msg;
        },
      });
      await tick();
      term.input.write('\r'); // Verify Existing Icons
      await tick();
      term.input.write('\r'); // Default index 0 = Icons Are Missing (Use Standard)
      await p;
      assert.equal(saved.iconStyle, 'standard');
      assert.equal(saved.fontPromptDeclined, true);
      assert.equal(saved.confirmation.entry.status, 'failed');
      assert.equal(fonts.resolveIconStyle('auto', { force: true, ...detectOpts, confirmations: failConfs }), 'standard');
    } finally { io.close(); }
  }
});

test('palette + notifications: busy toggle suppresses stale Settings repaints and isolates notices from Home', async () => {
  const term = fakeFullscreenTerm(100, 24);
  const nc = createNotificationCenter();
  nc.show('Home alert', { scope: 'home', ttlMs: Infinity });
  let releaseToggle;
  const togglePending = new Promise((r) => { releaseToggle = r; });
  let settingsRepaintsDuringBusy = 0;

  const commands = [
    {
      id: 'setting-icons',
      kind: 'setting',
      label: 'Icon Style',
      value: 'Automatic',
      defaultValue: 'Automatic',
      scope: 'global',
      description: 'Test icon toggle.',
      onToggle: async () => {
        // Simulate child screen painting its own frame while async toggle runs
        term.output.tetherFrame = ['CHILD_FONT_SCREEN'];
        const before = term.output.tetherFrame;
        // Trigger resize and notification change while busy -> palette MUST NOT overwrite child frame
        term.output.columns = 90;
        term.output.emit('tether-resize');
        nc.show('Home update while busy', { scope: 'home', ttlMs: Infinity });
        await tick();
        if (term.output.tetherFrame !== before) settingsRepaintsDuringBusy++;
        await togglePending;
        return 'Using Standard icons.';
      },
    },
  ];

  const p = openPalette({
    commands,
    title: 'Settings',
    createNoticeScope: (name, opts) => nc.createScope(name, opts),
    input: term.input,
    output: term.output,
    color: false,
  });
  await tick();
  term.input.write('\r'); // Activate onToggle
  await tick(30);
  assert.equal(settingsRepaintsDuringBusy, 0, 'Stale Settings frame must never paint over active font workflow');
  releaseToggle();
  await tick(30);
  // After async toggle finishes, Settings repaints with notice inside Settings scope only
  const afterFrame = term.output.tetherFrame.map(plain).join('\n');
  assert.match(afterFrame, /Using Standard icons/);
  assert.equal(nc.get().text, 'Home update while busy', 'Settings notice must not overwrite Home notice');
  term.input.write('\x1b');
  await p;
  nc.close();
});

test('fonts: immediate icon-style propagation across File Browser, Projects, config, and zero MCP exposure', (t) => {
  assert.equal(formatIconStyle('auto'), 'Automatic');
  assert.equal(formatIconStyle('nerd'), 'Nerd Font');
  assert.equal(formatIconStyle('standard'), 'Standard');
  assert.equal(formatIconStyle('ascii'), 'ASCII');

  // Verify loadSettings includes iconStyle and nerdFontConfirmations from config.json
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-cfg-icons-'));
  t.after(() => {
    fonts.setIconConfirmations({});
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const cfgPath = path.join(tmp, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ iconStyle: 'standard', nerdFontConfirmations: { vscode: { status: 'verified', fingerprint: 'abc' } } }), 'utf8');
  const loaded = loadSettings(['--config', cfgPath]);
  assert.equal(loaded.iconStyle, 'standard');
  assert.equal(loaded.nerdFontConfirmations.vscode.status, 'verified');

  // Immediate propagation: switching from explicit nerd -> auto (unverified) -> standard -> ascii updates iconFor & renderProjects immediately
  const detectOpts = { force: true, fontDirs: [], env: { TERM_PROGRAM: 'vscode' }, confirmations: {} };
  const nerdIcon = iconFor({ name: 'index.js' }, 'nerd', null, detectOpts);
  const autoIcon = iconFor({ name: 'index.js' }, 'auto', null, detectOpts);
  const stdIcon = iconFor({ name: 'index.js' }, 'standard', null, detectOpts);
  const asciiIcon = iconFor({ name: 'index.js' }, 'ascii', null, detectOpts);
  assert.match(nerdIcon, /[\ue000-\uf8ff]/);
  assert.equal(autoIcon, stdIcon, 'Unverified auto immediately restores Standard');
  assert.doesNotMatch(stdIcon, /[\ue000-\uf8ff]/);
  assert.equal(asciiIcon, '#');

  const projSample = [{ name: 'tether', path: 'D:/code/tether', workspace: 'D:/code', inactive: false, readOnly: false }];
  const nerdProj = renderProjects({ projects: projSample, cols: 80, rows: 16, iconStyle: 'nerd', theme: createTheme(false) }).join('\n');
  const stdProj = renderProjects({ projects: projSample, cols: 80, rows: 16, iconStyle: 'standard', theme: createTheme(false) }).join('\n');
  const asciiProj = renderProjects({ projects: projSample, cols: 80, rows: 16, iconStyle: 'ascii', theme: createTheme(false) }).join('\n');
  assert.match(nerdProj, /[\ue000-\uf8ff]/);
  assert.doesNotMatch(stdProj, /[\ue000-\uf8ff]/);
  assert.ok(asciiProj.includes('= code'));

  // All font workflow preview screens pass geometry invariants across all target sizes (plain and ANSI)
  const specs = workflow.buildPreviewSpecs();
  for (const color of [false, true]) {
    const theme = createTheme(color);
    for (const [cols, rows] of TARGET_SIZES) {
      for (const [name, renderFn] of Object.entries(specs)) {
        const lines = renderFn(cols, rows, theme);
        const issues = checkGeometry(lines, cols, rows);
        assert.deepEqual(issues, [], `${name} (${cols}x${rows}, color=${color}): ${issues.join('; ')}`);
      }
    }
  }

  // Zero MCP exposure
  const wsCfg = path.join(tmp, 'ws-config.json');
  const settings = { ...SETTING_DEFAULTS, configFile: wsCfg, projects: {}, workspaces: [] };
  const ws = createWorkspace({ settings, approve: async () => false, log: () => {}, registry: createRegistry(settings) });
  const toolNames = ws.list().map((tool) => tool.name);
  assert.ok(!toolNames.some((n) => /font|icon|terminal|vscode/i.test(n)), `MCP tools must not expose font installation: ${toolNames.join(', ')}`);
});
