'use strict';
// Centralized human-facing display formatting for Tether:
// - Explicit Title Case mappings for known interface states, modes, scopes, tunnels, and settings.
// - Precise minute-based relative age formatting (`Now`, `1m Ago`, `2m Ago`, `2h Ago`, `3d Ago`) and adaptive
//   boundary scheduling (exact elapsed-time boundaries from the most recent qualifying activity timestamp).
// - Standardized keyboard shortcut token formatting (uppercase letters, Title Case special keys, `Ctrl + C`).
// - Approved provider-independent Activity empty-state text.
// Preserves actual casing for project names, paths, commands, URLs, config keys/values, and protocol data.
const { GLYPHS } = require('./ui');

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const EMPTY_ACTIVITY_TEXT = 'No activity yet. Send a message to get started.';
const EMPTY_ACTIVITY_SHORT = 'No activity yet.';

const PHASE_LABELS = {
  starting: 'Starting',
  ready: 'Ready',
  working: 'Working',
  paused: 'Paused',
  awaiting_approval: 'Awaiting Approval',
  disconnected: 'Disconnected',
  waiting: 'Waiting',
};

const MODE_LABELS = {
  auto: 'Auto',
  ask: 'Ask',
  deny: 'Deny',
};

const TUNNEL_LABELS = {
  cloudflare: 'Cloudflare',
  quick: 'Cloudflare Quick',
  named: 'Cloudflare Named',
  tailscale: 'Tailscale',
  ngrok: 'ngrok',
  none: 'Local Only',
};

const SCOPE_LABELS = {
  global: 'Global',
  project: 'Project',
  session: 'Session',
};

const ICON_STYLE_LABELS = {
  auto: 'Automatic',
  standard: 'Standard',
  nerd: 'Nerd Font',
  ascii: 'ASCII',
};

function formatPhase(phase) {
  return PHASE_LABELS[String(phase || '').toLowerCase()] || 'Disconnected';
}

function formatMode(mode) {
  return MODE_LABELS[String(mode || '').toLowerCase()] || 'Ask';
}

function formatSandbox(active, supported = true) {
  if (!supported) return 'No Sandbox';
  return active ? 'Sandbox On' : 'Sandbox Off';
}

function formatTunnel(kind) {
  const k = String(kind || '').toLowerCase();
  return TUNNEL_LABELS[k] || (kind ? String(kind) : '');
}

function formatScope(scope) {
  const k = String(scope || '').toLowerCase();
  return SCOPE_LABELS[k] || (scope ? String(scope) : '');
}

function formatIconStyle(style) {
  const k = String(style || 'standard').toLowerCase();
  return ICON_STYLE_LABELS[k] || 'Standard';
}

function formatAccess(readOnly) {
  return readOnly ? 'Read-Only' : 'Read-Write';
}

function formatOnOff(val) {
  return val ? 'On' : 'Off';
}

function formatEnabled(val) {
  return val ? 'Enabled' : 'Disabled';
}

function formatSkillsCount(n) {
  const count = Number(n) || 0;
  return count > 0 ? `${count} Enabled` : 'None';
}

/**
 * Formats relative elapsed time since `ts`:
 * - `< 60s`         -> "Now"
 * - `60s .. 119s`   -> "1m Ago"
 * - `120s .. 179s`  -> "2m Ago"
 * - `1h .. 47h`     -> "Nh Ago"
 * - `>= 48h`        -> "Nd Ago"
 * Returns "" when no qualifying activity has occurred (`!ts || ts <= 0`).
 */
function formatRelativeAge(ts, now = Date.now()) {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return '';
  const age = Math.max(0, now - ts);
  if (age < MINUTE_MS) return 'Now';
  if (age < HOUR_MS) return `${Math.floor(age / MINUTE_MS)}m Ago`;
  if (age < 48 * HOUR_MS) return `${Math.floor(age / HOUR_MS)}h Ago`;
  return `${Math.floor(age / DAY_MS)}d Ago`;
}

/**
 * Exact milliseconds until `formatRelativeAge(ts, now)` will transition to the next visible value.
 * Computed strictly from `ts` (never calendar-minute boundaries, never 1-second polling).
 */
function nextRelativeBoundaryMs(ts, now = Date.now()) {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return 0;
  const age = Math.max(0, now - ts);
  if (age < MINUTE_MS) return Math.max(1, MINUTE_MS - age);
  if (age < HOUR_MS) {
    const nextMin = Math.floor(age / MINUTE_MS) + 1;
    return Math.max(1, nextMin * MINUTE_MS - age);
  }
  if (age < 48 * HOUR_MS) {
    const nextHour = Math.floor(age / HOUR_MS) + 1;
    return Math.max(1, nextHour * HOUR_MS - age);
  }
  const nextDay = Math.floor(age / DAY_MS) + 1;
  return Math.max(1, nextDay * DAY_MS - age);
}

/**
 * Standardizes keyboard shortcut tokens for display:
 * - Single letter keys -> Uppercase (`u` -> `U`, `p` -> `P`, `h` -> `H`)
 * - Modifier combinations -> `Ctrl + C` (spaces around `+`)
 * - Special keys -> `Enter`, `Esc`, `Tab`, `Space`, `Backspace`
 * - Compound `/` tokens -> `P / R`, `N / Esc`
 */
function formatKeyToken(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (s === '/' || s === '?') return s;
  if (s === 'up/down' || s === `${GLYPHS.up}/${GLYPHS.down}` || s === '↑↓') return `${GLYPHS.up}${GLYPHS.down}`;
  if (s === 'left/right' || s === `${GLYPHS.left}/${GLYPHS.right}` || s === '←→') return `${GLYPHS.left}${GLYPHS.right}`;
  if (s.includes(' / ')) return s.split(' / ').map((p) => formatKeyToken(p)).join(' / ');
  const low = s.toLowerCase();
  if (low === 'enter' || low === 'return') return 'Enter';
  if (low === 'esc' || low === 'escape') return 'Esc';
  if (low === 'tab') return 'Tab';
  if (low === 'space') return 'Space';
  if (low === 'backspace') return 'Backspace';
  if (low === 'pgup' || low === 'pageup') return 'PgUp';
  if (low === 'pgdn' || low === 'pagedown') return 'PgDn';
  if (low.startsWith('ctrl+')) {
    const tail = s.slice(5).trim();
    return `Ctrl + ${tail.length === 1 ? tail.toUpperCase() : formatKeyToken(tail)}`;
  }
  if (low.startsWith('ctrl + ')) {
    const tail = s.slice(7).trim();
    return `Ctrl + ${tail.length === 1 ? tail.toUpperCase() : formatKeyToken(tail)}`;
  }
  if (/^[a-z]$/.test(s)) return s.toUpperCase();
  return s;
}

/**
 * Selects the truthful, concise, provider-independent Activity empty-state line for the current session state.
 * Normal ready/connected state returns the exact approved wording (with narrow fallback).
 */
function emptyActivityMessage(m, width = 80) {
  if (!m) return width >= EMPTY_ACTIVITY_TEXT.length ? EMPTY_ACTIVITY_TEXT : EMPTY_ACTIVITY_SHORT;
  if (m.activityEnabled === false) return 'Activity feed is off.';
  if (m.paused) return 'Session is paused.';
  if (m.phase === 'starting') return `Starting session${GLYPHS.ellipsis}`;
  if (!m.connected) return 'Waiting for a connection.';
  return width >= EMPTY_ACTIVITY_TEXT.length ? EMPTY_ACTIVITY_TEXT : EMPTY_ACTIVITY_SHORT;
}

module.exports = {
  MINUTE_MS,
  HOUR_MS,
  DAY_MS,
  EMPTY_ACTIVITY_TEXT,
  EMPTY_ACTIVITY_SHORT,
  formatPhase,
  formatMode,
  formatSandbox,
  formatTunnel,
  formatScope,
  formatIconStyle,
  formatAccess,
  formatOnOff,
  formatEnabled,
  formatSkillsCount,
  formatRelativeAge,
  nextRelativeBoundaryMs,
  formatKeyToken,
  emptyActivityMessage,
};
