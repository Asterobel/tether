'use strict';
require('./_env');
// Stage A regression gate: T3 Code integration is completely removed, legacy configs remain compatible without
// resurrecting removed UI or routes, and obsolete keys are cleaned up lazily on normal config edits.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('../lib/config');
const hub = require('../lib/hub');
const screen = require('../lib/screen');
const { createTheme, plain } = require('../lib/ui');

const ROOT = path.resolve(__dirname, '..');

test('exclusive T3 Code modules and docs are deleted from the repository', () => {
  for (const rel of ['lib/t3code.js', 'lib/mcp-stdio.js', 'lib/acp.js', 'docs/t3code.md', 'test/t3code.test.js', 'test/acp.test.js']) {
    assert.strictEqual(fs.existsSync(path.join(ROOT, rel)), false, `${rel} must be deleted`);
  }
  assert.strictEqual(hub.syncT3CodeOnHub, undefined);
  assert.strictEqual(hub.forwardSessionMcp, undefined);
  assert.strictEqual(config.readT3CodeEnabled, undefined);
  assert.strictEqual(config.setT3CodeEnabled, undefined);
  assert.strictEqual(config.normalizeT3CodeEnabled, undefined);
});

test('legacy config with t3code true/false/object loads cleanly, strips key on editConfig, and never resurrects T3 Code UI', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-legacy-t3-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfgFile = path.join(dir, 'config.json');

  for (const val of [true, false, { enabled: true }, 'yes']) {
    fs.writeFileSync(cfgFile, JSON.stringify({ projects: {}, mode: 'ask', t3code: val }, null, 2));
    const settings = config.loadSettings(['--config', cfgFile]);
    assert.strictEqual(settings.mode, 'ask');
    assert.strictEqual('t3code' in settings, false, 'obsolete t3code property is not exposed on loaded settings');
  }

  // Normal editConfig cleans out the obsolete t3code property lazily without needing a startup migration pass.
  fs.writeFileSync(cfgFile, JSON.stringify({ projects: {}, mode: 'ask', t3code: true }, null, 2));
  config.editConfig(cfgFile, (cfg) => { cfg.mode = 'auto'; });
  const after = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  assert.strictEqual(after.mode, 'auto');
  assert.strictEqual('t3code' in after, false, 'editConfig removes obsolete t3code key');

  // Even if someone passes t3codeEnabled in a model object, neither Home nor Help renders T3 Code.
  const theme = createTheme(false);
  const home = screen.layoutHome({
    model: {
      version: '0.20.0', sessionId: 'tether', project: { name: 'tether', path: dir, readOnly: false },
      others: 0, modeText: 'Auto · Sandbox On', paused: false, connected: true, phase: 'ready',
      lastActive: 'Now', connections: [{ name: 'Google', since: 1000, used: 2000 }],
      tunnel: 'cloudflare', hasSupervisor: true, skillsCount: 1, t3codeEnabled: true, interactive: true,
    },
    events: [], rows: 24, cols: 120, theme,
  }).map(plain).join('\n');
  assert.doesNotMatch(home, /t3\s*code/i, 'Home must never render a T3 Code Status row');

  const help = screen.renderHelp({
    sessionId: 'tether', hub: '127.0.0.1:8787', supervisor: '127.0.0.1:9001',
    configFile: cfgFile, auditFile: path.join(dir, 'audit.log'),
    t3codeEnabled: true, cols: 120, rows: 24, fullscreen: true,
  }, theme).map(plain).join('\n');
  assert.doesNotMatch(help, /t3\s*code/i, 'Help must never render T3 Code shortcuts');
});
