'use strict';
// Optional, lazy-loaded T3 Code compatibility subsystem.
// Disabled by default (config.t3code === false): never imported by tether.js at startup unless T3 Code
// compatibility is explicitly toggled in the Command Palette or invoked via `tether t3code`.
// Zero background tasks, zero dependency probes, zero generated files when off.
const path = require('path');
const { STATE_DIR, DEFAULT_CONFIG_FILE, readT3CodeEnabled, setT3CodeEnabled } = require('./config');
const { resolveProgram } = require('./commands');
const hubLib = require('./hub');
const { GLYPHS, createTheme, gutter, keybar } = require('./ui');
const { renderDashboard, computeDashboardMetrics, renderPanel, alignKV, controlBar, sectionRule } = require('./frame');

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

/**
 * Pure renderer for the T3 Code Setup & Diagnostics screen (only reachable when compatibility is enabled).
 * Renders inside independently enclosed rounded panels in fullscreen mode, and clean inline text for `tether t3code doctor`.
 */
function renderT3CodeSetup({ enabled = false, sessionId = null, diag = null, cols = 80, rows = 24, fullscreen = false, headerModel = null } = {}, theme = createTheme()) {
  if (!enabled) {
    const body = [
      'T3 Code compatibility is currently disabled (zero overhead).',
      'Enable it in Command Palette (/ -> T3 Code compatibility), or run `tether t3code enable`.',
    ];
    if (fullscreen) {
      const controlsText = controlBar([['esc', 'go back'], ['enter', 'done']], { width: Math.max(10, cols - 5), theme });
      return renderDashboard({ headerModel, main: { title: 'T3 Code compatibility', meta: '[disabled]', lines: body }, controlsText, rows, cols, theme, fullscreen: true });
    }
    const hint = keybar([['esc', 'go back'], ['enter', 'done', 'when']], { theme, width: cols });
    return [sectionRule('T3 Code compatibility', Math.max(10, cols - 1), theme, { meta: '[disabled]' }), ...body, '', hint];
  }

  const mcpCfg = buildMcpGatewayConfig({ sessionId });
  const acpCmd = sessionId ? `tether acp --session ${sessionId}` : 'tether acp';
  const mainLines = [
    theme.bold('1. Register Tether in T3 Code (any T3 Code provider)'),
    ...gutter([
      `${theme.dim('MCP Gateway')}  Settings -> Tools -> stdio: ${theme.accent(`${mcpCfg.command} ${mcpCfg.args.join(' ')}`)}`,
      `${theme.dim('ACP control')}  Optional Local ACP: ${theme.accent(acpCmd)} (/status, /reports, /pause)`,
    ], theme),
    '',
    theme.bold('2. Officially supported native workflows (no Gemini CLI needed)'),
    ...gutter([
      `${theme.dim('Antigravity')}  Providers -> Antigravity (Google account; .gemini/skills)`,
      `${theme.dim('OpenCode')}     Providers -> OpenCode (AI Studio credits or AI Ultra pilot)`,
      `${theme.dim('Dual MCP')}     Ctrl+K -> Use T3 Code in another app (MCP) -> Gemini web`,
    ], theme),
    '',
    theme.dim('Boundary: Tether enforces approvals, read-only refs, and Windows sandbox on Tether MCP calls only.'),
    theme.dim('Native T3 Code tools obey T3 Code\'s own permission mode. Never relays prompts to Gemini web.'),
  ];

  const yn = (v) => (v ? theme.success(`${GLYPHS.ok} found`) : theme.dim(`${GLYPHS.ring} not on PATH`));
  const diagPairs = diag ? [
    ['t3 CLI', yn(diag.t3)],
    ['antigravity', yn(diag.antigravity)],
    ['opencode', yn(diag.opencode)],
    ['claude', yn(diag.claude)],
    ['codex', yn(diag.codex)],
  ] : [];

  if (fullscreen) {
    const metrics = computeDashboardMetrics({ headerModel, hasSide: true, rows, cols, theme, fullscreen: true });
    const controlsText = controlBar([['esc', 'go back'], ['enter', 'done']], {
      width: metrics.tooSmall ? cols : (metrics.useControlsPanel ? metrics.outerW - 4 : cols),
      theme,
    });
    if (metrics.tooSmall) return renderDashboard({ headerModel, controlsText, rows, cols, theme, fullscreen: true });
    const diagLines = diagPairs.length
      ? alignKV(diagPairs, metrics.sideInnerW || 28, { theme, minWidth: 11 })
      : [theme.dim('Run doctor to probe PATH.')];
    return renderDashboard({
      headerModel,
      headerPanel: headerModel ? null : renderPanel({ title: 'T3 Code compatibility', lines: [theme.success(`${GLYPHS.dot} enabled`)], width: metrics.outerW, theme }),
      main: {
        title: 'T3 Code setup',
        meta: '[enabled]',
        lines: [
          ...mainLines,
          ...(!metrics.split && diagPairs.length ? ['', theme.bold('Local tools'), ...alignKV(diagPairs, metrics.mainInnerW, { theme, minWidth: 11 })] : []),
        ],
      },
      sideTop: { title: 'Local tools', meta: '[on-demand]', lines: diagLines },
      controlsText,
      rows,
      cols,
      theme,
      fullscreen: true,
    });
  }

  const w = Math.max(10, cols - 1);
  const hint = keybar([['esc', 'go back'], ['enter', 'done', 'when']], { theme, width: cols });
  return [
    sectionRule('T3 Code compatibility', w, theme, { meta: '[enabled]' }),
    ...mainLines,
    ...(diagPairs.length ? ['', theme.bold('Detected local tools (on-demand)'), ...alignKV(diagPairs, w, { theme, minWidth: 11 })] : []),
    '',
    hint,
  ];
}

module.exports = {
  detectEnvironment,
  buildMcpGatewayConfig,
  createT3CodeController,
  renderT3CodeSetup,
};
