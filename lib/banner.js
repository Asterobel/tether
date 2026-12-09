'use strict';
// Connection banner helpers: decides whether Gemini needs the URL + approval code,
// formats compact "last active" strings, and renders the aligned Connect block.
const { REFRESH_TTL_MS } = require('./oauth');
const { kv, createTheme, GLYPHS } = require('./ui');

/** "just now", "5 min ago", "2 h ago", "3 days ago". */
function ago(t, now = Date.now()) {
  const m = Math.round((now - t) / 60000);
  return !t ? 'earlier' : m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
}

/** The newest activity time among stored sign-ins, or 0. `known` is oauth.connections(). */
const newest = (known) => known.reduce((t, k) => Math.max(t, k.used || 0, k.since || 0), 0);

/** True when Gemini has to be (re)connected: nothing stored, or the newest sign-in is past the 14-day expiry. */
function needsFullSteps(known, now = Date.now()) {
  if (!known.length) return true;
  const t = newest(known);
  return !t || now - t > REFRESH_TTL_MS;
}

/** One-line ready status when a sign-in is still valid. */
function readyLine(known, now = Date.now()) {
  return `ready ${GLYPHS.sep} last active ${ago(newest(known), now)}`;
}

/** Minimal Connect details: aligned URL + one-time code, plus only essential conditional lines. */
function addSteps({ publicUrl, code, tunnel, known = [], c }) {
  const theme = c || createTheme();
  const rows = [
    ['url', theme.bold(`${publicUrl}/mcp`)],
    ['code', theme.bold(theme.cyan(code))],
  ];
  if (tunnel === 'quick') rows.push(['tunnel', theme.dim('temporary · permanent: tether setup')]);
  if (known.length) rows.push(['revoke', theme.dim('tether revoke')]);
  return [...kv(rows, { indent: 2, minWidth: 8, gap: 2, theme }), theme.dim('  Gemini: Settings > Connected Apps > add a custom app')];
}

module.exports = { ago, newest, needsFullSteps, readyLine, addSteps };
