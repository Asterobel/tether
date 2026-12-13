'use strict';
// Optional, lazy-loaded T3 Code compatibility subsystem.
// Disabled by default (config.t3code === false): never imported by tether.js at startup unless explicitly opened
// via Settings or `tether t3code`. Zero background tasks, zero dependency probes, zero generated files when off.
//
// Provider-agnostic & strictly compliant with Google Terms of Service:
// - Never requires, checks, or installs Gemini CLI (deprecated by Google for personal/Pro/Ultra on 2026-06-18).
// - Never wraps Google OAuth, never proxies personal Antigravity credentials, and never relays chat into gemini.google.com.
// - Exposes Tether's local loopback MCP bridge (`tether mcp-stdio`) and local ACP control (`tether acp`) for any
//   officially supported T3 Code agent (Antigravity, OpenCode, Codex, Claude Code).
const path = require('path');
const { STATE_DIR, DEFAULT_CONFIG_FILE, readT3CodeEnabled, setT3CodeEnabled } = require('./config');
const { resolveProgram } = require('./commands');
const hubLib = require('./hub');
const { createTerminalIO } = require('./prompt');
const { createBlock, windowList, rowsOf, columnsOf, watchResize } = require('./listview');
const { GLYPHS, createTheme, gutter, keybar, kv, listRow, plain, titleBlock } = require('./ui');

/**
 * On-demand local tool probe. NEVER called at Tether startup or while T3 Code compatibility is disabled.
 * Intentionally does NOT probe or require `gemini` (Gemini CLI).
 */
function detectEnvironment({
  cwd = process.cwd(),
  env = process.env,
  platform = process.platform,
  resolve = resolveProgram,
} = {}) {
  const find = (prog) => {
    try { return resolve(prog, cwd, env, platform) || null; }
    catch { return null; }
  };
  return {
    t3: find('t3'),
    antigravity: find('agy'),
    opencode: find('opencode'),
    claude: find('claude'),
    codex: find('codex'),
  };
}

/** Builds a copy-ready MCP Gateway command entry for T3 Code (Settings -> Tools). */
function buildMcpGatewayConfig({ sessionId = null, configFile = null } = {}) {
  const args = ['mcp-stdio'];
  if (sessionId) args.push('--session', sessionId);
  if (configFile && path.resolve(configFile) !== path.resolve(DEFAULT_CONFIG_FILE)) {
    args.push('--config', path.resolve(configFile));
  }
  return { name: 'tether', command: 'tether', args };
}

/**
 * Explicit lifecycle controller for the optional T3 Code compatibility subsystem.
 * Serializes concurrent enable/disable calls, persists config, syncs the running Hub's in-memory gate,
 * and revokes active integration handles when disabled.
 */
function createT3CodeController({
  configFile = DEFAULT_CONFIG_FILE,
  hubFile = path.join(STATE_DIR, 'hub.json'),
  audit = () => {},
  probeHub = hubLib.probeHub,
  syncHub = hubLib.syncT3CodeOnHub,
} = {}) {
  const resources = new Set();
  let queue = Promise.resolve();

  const isEnabled = () => readT3CodeEnabled(configFile);

  function registerResource(handle) {
    if (!handle) return () => {};
    resources.add(handle);
    return () => { resources.delete(handle); };
  }

  function releaseResources() {
    let released = 0;
    for (const h of [...resources].reverse()) {
      resources.delete(h);
      try {
        if (typeof h.close === 'function') h.close();
        else if (typeof h.abort === 'function') h.abort();
        else if (typeof h.kill === 'function') h.kill();
        released++;
      } catch {}
    }
    return released;
  }

  const enqueue = (fn) => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };

  async function syncRunningHub(enabled) {
    try {
      const probed = await probeHub(hubFile);
      if (probed && probed.desc) return await syncHub(probed.desc, enabled);
    } catch {}
    return { ok: false, enabled, revoked: 0 };
  }

  function enable() {
    return enqueue(async () => {
      setT3CodeEnabled(configFile, true);
      const hub = await syncRunningHub(true);
      audit({ kind: 't3code', what: 'enabled', detail: `hubSynced=${!!hub.ok}` });
      return { enabled: true, hubSynced: !!hub.ok };
    });
  }

  function disable() {
    return enqueue(async () => {
      setT3CodeEnabled(configFile, false);
      const released = releaseResources();
      const hub = await syncRunningHub(false);
      const hubRevoked = hub && typeof hub.revoked === 'number' ? hub.revoked : 0;
      audit({ kind: 't3code', what: 'disabled', detail: `released=${released} hubRevoked=${hubRevoked}` });
      return { enabled: false, released, hubRevoked, hubSynced: !!hub.ok };
    });
  }

  function dispose() {
    return releaseResources();
  }

  return {
    isEnabled,
    registerResource,
    enable,
    disable,
    dispose,
    get resourceCount() { return resources.size; },
  };
}

/** Pure renderer for the T3 Code Setup & Diagnostics screen (only reachable when compatibility is enabled). */
function renderT3CodeSetup({ enabled = false, sessionId = null, diag = null, cols = 80 } = {}, theme = createTheme()) {
  const lines = [...titleBlock('T3 Code compatibility', enabled ? 'enabled' : 'disabled', cols, theme)];
  if (!enabled) {
    lines.push('T3 Code compatibility is currently disabled (zero overhead).');
    lines.push('Enable it in Command Palette -> Settings -> T3 Code Compatibility, or run `tether t3code enable`.');
    lines.push('');
    lines.push(keybar([['esc', 'go back'], ['enter', 'done', 'when']], { theme, width: cols }));
    return lines;
  }

  const mcpCfg = buildMcpGatewayConfig({ sessionId });
  const acpCmd = sessionId ? `tether acp --session ${sessionId}` : 'tether acp';

  lines.push(theme.bold('1. Register Tether in T3 Code (works with any T3 Code agent)'));
  lines.push(...gutter([
    `${theme.dim('MCP Gateway')}  Settings -> Tools -> Add stdio server: ${theme.accent(`${mcpCfg.command} ${mcpCfg.args.join(' ')}`)}`,
    `${theme.dim('ACP control')}  Optional Local ACP command: ${theme.accent(acpCmd)} (/status, /reports, /pause)`,
  ], theme), '');

  lines.push(theme.bold('2. Officially supported Gemini & multi-agent workflows (no Gemini CLI needed)'));
  lines.push(...gutter([
    `${theme.dim('Antigravity')}  T3 Code Settings -> Providers -> Antigravity (Google account; skills in .gemini/skills)`,
    `${theme.dim('OpenCode')}     T3 Code Settings -> Providers -> OpenCode (Google AI Ultra pilot or API key)`,
    `${theme.dim('Dual MCP')}     T3 Code Ctrl+K -> Use T3 Code in another app (MCP) -> add in Gemini web`,
  ], theme), '');

  if (diag) {
    lines.push(theme.bold('Detected local tools (on-demand)'));
    const yn = (v) => (v ? theme.success(`${GLYPHS.ok} found`) : theme.dim(`${GLYPHS.ring} not on PATH`));
    lines.push(...kv([
      ['t3 CLI', yn(diag.t3)],
      ['antigravity', yn(diag.antigravity)],
      ['opencode', yn(diag.opencode)],
      ['claude', yn(diag.claude)],
      ['codex', yn(diag.codex)],
    ], { theme, minWidth: 12 }));
    lines.push('');
  }

  lines.push(theme.dim('Boundary: Tether enforces approvals, read-only refs, and Windows sandbox only on Tether MCP calls;'));
  lines.push(theme.dim('native T3 Code agent tools use T3 Code\'s own permission mode. Never relays prompts to Gemini web.'));
  lines.push('');
  lines.push(keybar([['esc', 'go back'], ['enter', 'done', 'when']], { theme, width: cols }));
  return lines;
}

/**
 * Interactive Settings overlay accessible from Command Palette (`:` / `Ctrl+P` / `Ctrl+K` -> Settings).
 * Fits comfortably from narrow/short terminals (40x10, 90x8) up to wide screens.
 * Returns `{ action: 'setup' | 'close', enabled }`.
 */
function openSettings({
  controller,
  io = null,
  input = process.stdin,
  output = process.stdout,
  color = undefined,
} = {}) {
  const ownIO = !io;
  const term = io || createTerminalIO({ input, output, color });
  const out = term.output || output;
  const theme = term.theme || createTheme(color);
  const block = createBlock(out);

  let cursor = 0;
  let offset = 0;
  let busy = false;
  let notice = '';

  const buildItems = () => {
    const enabled = controller.isEnabled();
    const items = [
      {
        id: 't3code-toggle',
        label: 'T3 Code Compatibility',
        status: enabled ? theme.success(GLYPHS.dot) : theme.dim(GLYPHS.ring),
        meta: enabled ? 'on' : 'off (default)',
        description: enabled
          ? 'Enabled: local T3 Code MCP/ACP bridge active. Press space/enter to disable & revoke.'
          : 'Disabled: zero background processes, zero listeners, zero dependency checks. Press space/enter to enable.',
      },
    ];
    if (enabled) {
      items.push({
        id: 't3code-setup',
        label: 'T3 Code setup & diagnostics',
        status: '',
        meta: 'on-demand check',
        description: 'View copy-ready T3 Code MCP Gateway / ACP setup and detected local tools.',
      });
    }
    return items;
  };

  function render() {
    const items = buildItems();
    const cols = columnsOf(out);
    const rows = rowsOf(out);
    if (cursor >= items.length) cursor = Math.max(0, items.length - 1);
    const showSub = rows >= 10;
    const head = [...titleBlock('Settings', showSub ? 'Optional integrations' : '', cols, theme)];
    const maxRows = rows - 1;
    const showDetail = cols >= 56 && maxRows >= 11;
    const showNotice = !!notice && maxRows >= 9;
    const fixed = head.length + (showDetail ? 1 : 0) + (showNotice ? 1 : 0) + 2;
    const height = Math.max(1, maxRows - fixed);
    const win = windowList({ cursor, offset, total: items.length, height });
    cursor = win.cursor;
    offset = win.offset;

    const lines = [...head];
    const slice = items.slice(offset, offset + win.items);
    const nameWidth = Math.min(28, Math.max(...slice.map((it) => plain(it.label).length)));
    slice.forEach((it, idx) => {
      lines.push(listRow({
        selected: offset + idx === cursor,
        status: it.status,
        name: it.label,
        meta: it.meta,
        nameWidth,
        width: cols,
        theme,
      }));
    });
    if (showDetail) {
      const cur = items[cursor];
      lines.push(cur && cur.description ? `    ${theme.dim(cur.description)}` : '');
    }
    if (showNotice) lines.push(`  ${theme.accent(notice)}`);
    lines.push('');
    const ud = `${GLYPHS.up}/${GLYPHS.down}`;
    lines.push(keybar([
      [ud, 'navigate'],
      ['space', 'toggle'],
      ['esc', 'close'],
    ], { theme, width: cols }));
    block.draw(lines);
  }

  const stopWatching = watchResize(out, render);
  render();

  return new Promise((resolve) => {
    const finish = (action) => {
      restore();
      stopWatching();
      block.clear();
      if (ownIO) term.close();
      resolve({ action, enabled: controller.isEnabled() });
    };

    const activate = async () => {
      if (busy) return;
      const items = buildItems();
      const item = items[cursor];
      if (!item) return;
      if (item.id === 't3code-setup') { finish('setup'); return; }
      busy = true;
      try {
        if (item.id === 't3code-toggle') {
          if (controller.isEnabled()) {
            await controller.disable();
            notice = 'T3 Code compatibility disabled; access revoked.';
            cursor = 0;
          } else {
            await controller.enable();
            notice = 'T3 Code compatibility enabled.';
          }
        }
      } catch (e) {
        notice = `Failed: ${e && e.message ? e.message : String(e)}`;
      } finally {
        busy = false;
        render();
      }
    };

    const restore = term.setHandler((str, key = {}) => {
      if (key.name === 'mouse' || key.name === 'paste' || key.pasted) return;
      const items = buildItems();
      if (key.name === 'escape' || str === 'q') { finish('close'); return; }
      if (key.name === 'up' || str === 'k') {
        if (items.length) cursor = (cursor + items.length - 1) % items.length;
        notice = '';
        render();
        return;
      }
      if (key.name === 'down' || str === 'j' || key.name === 'tab') {
        if (items.length) cursor = (cursor + 1) % items.length;
        notice = '';
        render();
        return;
      }
      if (key.name === 'return' || key.name === 'enter' || key.name === 'space' || str === ' ') {
        Promise.resolve(activate()).catch(() => {});
      }
    });
  });
}

module.exports = {
  detectEnvironment,
  buildMcpGatewayConfig,
  createT3CodeController,
  renderT3CodeSetup,
  openSettings,
};
