'use strict';
// What tether prints once it is ready for Gemini. The full "add the app" steps are shown only when a connection is
// really needed (no stored sign-in, or the newest one is past its expiry); otherwise one quiet line, and the `h`
// key prints the full steps on demand.
const { REFRESH_TTL_MS } = require('./oauth');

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

/** The one-line "ready" message for when a sign-in is still good. */
function readyLine(known, now = Date.now()) {
  return `Ready. Waiting for Gemini (last active ${ago(newest(known), now)}). Not connecting? Type h for the add steps.`;
}

/** The full add steps as lines. `c` supplies bold/dim/cyan/green so tests can pass identity functions. */
function addSteps({ publicUrl, code, tunnel, known = [], c }) {
  const lines = [];
  lines.push('Add tether in Gemini (web): Settings → Connected Apps → Add a custom app, and paste:', '', `    ${c.bold(`${publicUrl}/mcp`)}`, '');
  lines.push(`When the sign-in page opens, enter the approval code: ${c.bold(c.cyan(code))}`);
  if (tunnel === 'quick') lines.push(c.dim('This address changes every run. For a permanent one (add the app once): tether setup'));
  else if (tunnel !== 'none') lines.push(c.dim('This address stays the same between runs; an app that already approved reconnects without a new code.'));
  if (known.length) lines.push(c.dim('Still added in Gemini? Just use it; it reconnects by itself and this window shows "● connected".'));
  lines.push(c.dim('Removed the app? A sign-in ends by itself after 14 days unused. To end it now: tether revoke'));
  return lines;
}

module.exports = { ago, needsFullSteps, readyLine, addSteps };
