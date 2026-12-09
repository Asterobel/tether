'use strict';
// Pure renderers for the running terminal screen: header, help overlay, approval prompt, event lines, and the
// hotkey dispatcher. No I/O here, so every screen is testable as plain strings.
const { GLYPHS, kv, keybar, stamp, duration, time24, createTheme, plain, fit } = require('./ui');
const { modeSummary } = require('./policy');

/** The project row value: "name  path  (+N read-only)". `others` is how many other projects are read-only. */
function projectValue(project, others, theme) {
  if (!project) return theme.yellow('none active');
  const tail = [project.readOnly ? 'read-only' : '', others ? `+${others} read-only` : ''].filter(Boolean);
  return `${theme.bold(project.name)}  ${project.path}${tail.length ? `  ${theme.dim(`(${tail.join(', ')})`)}` : ''}`;
}

/** Mode row from the ACTIVE project's own resolved policy (not the legacy approveTasks flag). */
function modeValue(active, { mode, sandboxActive, sandboxSupported }) {
  const policy = (active && active.policy) || null;
  if (!policy) return `${mode || 'ask'}`;
  return modeSummary(policy, mode || 'ask', { sandboxActive, sandboxSupported });
}

/** Keybar pairs for the running screen. */
function keysFor({ connected, paused, hasSupervisor, interactive }) {
  const keys = [['h', 'help']];
  if (hasSupervisor && (connected || paused)) keys.push(paused ? ['r', 'resume'] : ['p', 'pause']);
  if (interactive) keys.push(['a', 'add folder']);
  if (connected && interactive) keys.push(['u', 'switch project']);
  keys.push(['ctrl+c', 'quit']);
  return keys;
}

/**
 * The header block. model: { version, sessionId, project, others, modeText, paused, pausedNote, connected, url, code,
 * lastActive, extra: [[k, v]], warnings: [text], hasSupervisor, interactive }.
 */
function renderHeaderParts(m, theme = createTheme()) {
  const top = [''];
  top.push(`  ${theme.bold('tether')} ${m.version}  ${theme.dim('session:')} ${m.sessionId}`);
  top.push('');
  const rows = [];
  if (!m.connected) { rows.push(['url', theme.bold(m.url)]); rows.push(['code', theme.bold(theme.cyan(m.code))]); }
  rows.push(['project', projectValue(m.project, m.others, theme)]);
  for (const r of m.extra || []) rows.push(r);
  rows.push(['mode', m.modeText]);
  top.push(...kv(rows, { theme }));
  for (const w of m.warnings || []) top.push(theme.yellow(`  ! ${w}`));
  let status = null;
  if (m.connected || m.paused) {
    const text = m.paused
      ? theme.yellow(`${GLYPHS.pause} paused${m.pausedNote ? ` ${GLYPHS.sep} ${m.pausedNote}` : ''}`)
      : `${theme.green(GLYPHS.dot)} ready${m.lastActive ? theme.dim(`  last active ${m.lastActive}`) : ''}`;
    status = `  ${text}`;
  }
  return { top, keybar: keybar(keysFor({ ...m, paused: m.paused }), { theme, width: m.cols }), status };
}

/** The inline header: top block, blank, key bar, then (when there is one) blank and the status line. */
function renderHeader(m, theme = createTheme()) {
  const { top, keybar: bar, status } = renderHeaderParts(m, theme);
  const lines = [...top, '', bar];
  if (status) lines.push('', status);
  return lines;
}

/** Drops blank rows at the top and bottom: full-screen screens start on row 1 and end on their last content row. */
function trimBlankEdges(lines) {
  let a = 0;
  let b = lines.length;
  while (a < b && plain(lines[a]).trim() === '') a++;
  while (b > a && plain(lines[b - 1]).trim() === '') b--;
  return lines.slice(a, b);
}

/**
 * The full-screen home frame: top-anchored and flowing. Header, activity (newest last), one blank line, the status
 * line and the key bar, each directly after the one before. Only when that fills the terminal do the events scroll
 * above the footer, which then sits on the last row. At most `rows` lines, each cut to the width; the caller blanks the rest.
 */
function layoutHome({ top, footer, events, rows, cols }) {
  let head = trimBlankEdges(top);
  if (head.length + footer.length + 1 > rows) head = head.filter((l) => l !== '');
  head = head.slice(0, Math.max(0, rows - footer.length));
  const room = Math.max(0, rows - footer.length - head.length - 1);
  const shown = room ? events.slice(-room) : [];
  return [...head, ...shown, ...(rows > footer.length ? [''] : []), ...footer].slice(-rows).map((l) => fit(l, cols));
}

/** The inline help overlay: keys, then session details (paths and ports live here, not in the header). */
function renderHelp(m, theme = createTheme()) {
  const lines = [''];
  lines.push(`  ${theme.bold('Keys')}`);
  const keys = [['h', 'help'], ['p / r', 'pause / resume'], ['a', 'add folder'], ['u', 'switch project'], ['c', 'connect URL & code'], ['ctrl+c', 'quit']];
  lines.push(...kv(keys, { theme, minWidth: 10 }));
  lines.push('');
  lines.push(`  ${theme.bold('Session')}`);
  lines.push(...kv([
    ['id', m.sessionId],
    ['hub', m.hub],
    ['supervisor', m.supervisor],
    ['config', m.configFile],
    ['audit', m.auditFile],
  ], { theme, minWidth: 10 }));
  lines.push('');
  lines.push(keybar([['esc', 'back']], { indent: 2, theme }));
  return lines;
}

/** Connect info submenu opened with `c` inside help: returns to help on `esc` or closes on `enter`. */
function renderConnect(m, theme = createTheme()) {
  const lines = [''];
  lines.push(`  ${theme.bold('Connect')}`);
  lines.push(...kv([
    ['url', m.url],
    ['dedicated', m.dedicatedUrl],
    ['code', theme.bold(theme.cyan(m.code))],
    ['app', 'Gemini > Connected Apps > Custom app'],
    ...(m.tunnel === 'quick' ? [['tunnel', theme.dim('temporary · permanent: tether setup')]] : []),
    ...(m.known && m.known.length ? [['revoke', 'tether revoke']] : []),
  ], { theme, minWidth: 10 }));
  lines.push('');
  lines.push(keybar(m.canRotate === false ? [['esc', 'back'], ['enter', 'done']] : [['esc', 'back'], ['r', 'new code'], ['enter', 'done']], { indent: 2, theme, width: m.cols }));
  return lines;
}

/**
 * The command approval prompt. `clean` turns a model-chosen string into something safe to print.
 * The choices are exactly: y once, a always allow exact, p always allow prefix (only if offered), n deny.
 */
function renderApproval(o, { theme = createTheme(), clean = String } = {}) {
  const rows = [];
  if (o.project) rows.push(['project', clean(o.project)]);
  rows.push(['command', theme.bold(clean(o.command))]);
  rows.push(['cwd', clean(o.cwd)]);
  if (o.note) rows.push(['note', theme.yellow(clean(o.note))]);
  const sep = theme.dim(`  ${GLYPHS.sep}  `);
  const keys = [
    `${theme.bold('y')} run once`,
    `${theme.bold('a')} always allow "${clean(o.exact)}"`,
  ];
  if (o.allowPrefix) keys.push(`${theme.bold('p')} allow "${clean(o.allowPrefix)}"`);
  keys.push(`${theme.bold('n')} deny`);
  return ['', `  ${theme.bold(theme.yellow('Approve command'))}`, ...kv(rows, { theme }), '', `  ${keys.join(sep)}`, ''];
}

/** A non-command approval (text from tools). */
function renderApprovalText(text, { theme = createTheme(), clean = String } = {}) {
  const sep = theme.dim(`  ${GLYPHS.sep}  `);
  return ['', `  ${theme.bold(theme.yellow('Approve'))}`, `  ${clean(text)}`, '', `  ${theme.bold('y')} allow${sep}${theme.bold('n')} deny`, ''];
}

/** One event line on the shared grid. `strip` removes control characters from anything the model chose. */
function formatEvent(e, { theme = createTheme(), strip = String, now = Date.now() } = {}) {
  const g = GLYPHS;
  if (e.type === 'summary') {
    const label = theme.cyan(strip(e.text));
    return stamp(e.lastAt, theme.dim(g.arrow), `${label}${e.open ? theme.dim(` ${g.ellipsis}`) : ''}`, theme);
  }
  if (e.kind === 'log') {
    const label = `${strip(e.logKind)}  ${strip(e.name)}`;
    const detail = e.detail ? theme.dim(`  ${strip(e.detail)}`) : '';
    if (e.logKind === 'blocked') {
      const warning = `${label}${e.detail ? `  ${strip(e.detail)}` : ''}`;
      return stamp(now, theme.yellow(g.err), theme.yellow(warning), theme);
    }
    if (e.logKind === 'auth') return stamp(now, theme.cyan(g.ok), `${theme.cyan(label)}${detail}`, theme);
    if (e.logKind === 'git' || e.logKind === 'task') return stamp(now, theme.green(g.ok), `${theme.green(label)}${detail}`, theme);
    if (e.logKind === 'super') return stamp(now, theme.magenta(g.arrow), `${theme.magenta(label)}${detail}`, theme);
    return stamp(now, theme.dim(g.arrow), `${theme.dim(label)}${detail}`, theme);
  }
  const rawName = strip(e.name);
  const coloredName = e.error ? theme.yellow(rawName) : /^(edit|write|delete|create|git|task)/i.test(rawName) ? theme.green(rawName) : theme.cyan(rawName);
  const rest = `${coloredName}${e.target ? `  ${strip(e.target)}` : ''}${e.project ? theme.dim(`  [${strip(e.project)}]`) : ''}`;
  if (e.error) return stamp(e.at, theme.yellow(g.err), `${rest}  ${theme.yellow(`failed: ${strip(e.error)}`)}`, theme);
  return stamp(e.at, theme.dim(g.arrow), `${rest}${Number.isFinite(e.ms) ? theme.dim(`  ${duration(e.ms)}`) : ''}`, theme);
}

/** A plain status event (project switched, paused, connected...). */
function statusLine(glyph, text, ts = Date.now()) { return stamp(ts, glyph, text); }

/**
 * Maps one keypress (or one typed line, off a terminal) to an action. Pure.
 * input: { name?, str?, ctrl?, line? }. state: { asking, hasSupervisor, interactive }.
 * Returns { action, reason? } or null. While an approval is pending, hotkeys never fire.
 */
function hotkeyAction(input, { asking = false, hasSupervisor = false, interactive = false } = {}) {
  if (input.ctrl && input.name === 'c') return { action: 'quit' };
  if (asking) return null;
  if (typeof input.line === 'string') {
    const t = input.line.trim();
    const low = t.toLowerCase();
    if (low === 'h' || low === 'help') return { action: 'help' };
    // No bare `c`: connect is reachable only while the help overlay owns the keys.
    if (hasSupervisor && (low === 'p' || low === 'pause' || low.startsWith('pause '))) return { action: 'pause', reason: low.startsWith('pause ') ? t.slice(6).trim() : '' };
    if (hasSupervisor && (low === 'r' || low === 'resume')) return { action: 'resume' };
    return null;
  }
  if (input.ctrl || input.meta) return null;
  switch (String(input.str || '').toLowerCase()) {
    case 'h': return { action: 'help' };
    // No bare `c`: connect is reachable only while the help overlay owns the keys.
    case 'p': return hasSupervisor ? { action: 'pause', reason: '' } : null;
    case 'r': return hasSupervisor ? { action: 'resume' } : null;
    case 'a': return interactive ? { action: 'add' } : null;
    case 'u': return interactive ? { action: 'switch' } : null;
    default: return null;
  }
}

/** Answer for a pending approval keypress/line, or null to keep waiting. Same choices as before: y, a, p (if offered), else deny. */
function approvalAnswer(input, cmd) {
  const k = input.line !== undefined ? input.line.trim().toLowerCase() : String(input.name === 'escape' ? 'n' : input.name === 'return' || input.name === 'enter' ? 'n' : (input.str || '')).toLowerCase();
  if (input.line !== undefined) {
    if (!cmd) return k === 'y';
    return k === 'y' ? 'once' : k === 'a' ? 'exact' : k === 'p' && cmd.allowPrefix ? 'prefix' : 'deny';
  }
  // Single keystroke: only the offered keys (and Enter/Esc/n = deny) answer; stray keys are ignored, never approve.
  if (!cmd) return k === 'y' ? true : k === 'n' ? false : null;
  if (k === 'y') return 'once';
  if (k === 'a') return 'exact';
  if (k === 'p' && cmd.allowPrefix) return 'prefix';
  if (k === 'n') return 'deny';
  return null;
}

const plainLength = (s) => plain(s).length;

module.exports = {
  plainLength,
  projectValue, modeValue, keysFor, renderHeader, renderHeaderParts, layoutHome, trimBlankEdges, renderHelp, renderConnect, renderApproval, renderApprovalText,
  formatEvent, statusLine, hotkeyAction, approvalAnswer, time24,
};
