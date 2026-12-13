'use strict';
// Pure renderers for the running terminal screen: header, help, Connect, approval prompt, event lines, and the
// hotkey dispatcher. No I/O here, so every screen is testable as plain strings. Look and wording follow
// docs/design/tui.md; every glyph comes from the token module (lib/ui.js).
const { GLYPHS, kv, keybar, stamp, duration, time24, createTheme, plain, fit, rule, gutter, titleBlock } = require('./ui');
const { modeSummary } = require('./policy');

/** The project row value: "name  path  +N read-only". `others` is how many other projects are read-only. */
function projectValue(project, others, theme) {
  if (!project) return theme.warning('none active');
  const tail = [project.readOnly ? 'read-only' : '', others ? `+${others} read-only` : ''].filter(Boolean);
  return `${theme.bold(project.name)}  ${project.path}${tail.length ? `  ${theme.dim(tail.join(', '))}` : ''}`;
}

/** Mode row from the ACTIVE project's own resolved policy (not the legacy approveTasks flag). */
function modeValue(active, { mode, sandboxActive, sandboxSupported }) {
  const policy = (active && active.policy) || null;
  if (!policy) return `${mode || 'ask'}`;
  return modeSummary(policy, mode || 'ask', { sandboxActive, sandboxSupported });
}

/** Hint pairs for the running screen: [key, verb, word?] ("h for help", "p to pause"). */
function keysFor({ connected, paused, hasSupervisor, interactive }) {
  const keys = [['h', 'help', 'for']];
  if (hasSupervisor && (connected || paused)) keys.push(paused ? ['r', 'resume', 'to', true] : ['p', 'pause']); // while paused, how to resume is never dropped
  if (interactive) keys.push([':', 'commands', 'for']);
  if (connected && interactive) keys.push(['u', 'switch project']);
  keys.push(['ctrl+c', 'quit']);
  return keys;
}

/**
 * The header block, as parts: `top` is the title line, the key-value rows, any warnings, the full-width rule and the
 * status line; `hint` is the key hint line. model: { version, sessionId, project, others, modeText, paused,
 * pausedNote, connected, url, code, lastActive, extra: [[k, v]], warnings: [text], hasSupervisor, interactive, cols }.
 */
function renderHeaderParts(m, theme = createTheme()) {
  const top = [`${theme.bold('tether')} ${theme.dim(`${m.version}  session ${m.sessionId}`)}`];
  const rows = [];
  if (!m.connected) { rows.push(['url', theme.accent(theme.bold(m.url))]); rows.push(['code', theme.bold(theme.accent(m.code))]); }
  rows.push(['project', projectValue(m.project, m.others, theme)]);
  for (const r of m.extra || []) rows.push(r);
  rows.push(['mode', m.modeText]);
  top.push(...kv(rows, { theme, indent: 0, minWidth: 0 }));
  for (const w of m.warnings || []) top.push(theme.warning(`${GLYPHS.err} ${w}`));
  top.push('', rule(m.cols, theme));
  if (m.connected || m.paused) {
    top.push(m.paused
      ? theme.warning(`${GLYPHS.ring} paused${m.pausedNote ? ` ${GLYPHS.sep} ${m.pausedNote}` : ''}`)
      : `${theme.success(GLYPHS.dot)} ready${m.lastActive ? theme.dim(` ${GLYPHS.sep} last active ${m.lastActive}`) : ''}`);
  }
  return { top, hint: keybar(keysFor({ ...m, paused: m.paused }), { theme, width: m.cols }) };
}

/** The inline header (piped or plain terminals): blank, the top block, blank, the hint line. */
function renderHeader(m, theme = createTheme()) {
  const { top, hint } = renderHeaderParts(m, theme);
  return ['', ...top, '', hint];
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
 * The full-screen home frame: top-anchored and flowing. Header block, one blank line, the activity feed (newest
 * last), one blank line, the hint line; each directly after the one before. Only when that fills the terminal does
 * the feed scroll above the hint, which then sits on the last row. At most `rows` lines, each cut to the width; the
 * caller blanks the rest.
 */
function layoutHome({ top, footer, events, rows, cols }) {
  let head = trimBlankEdges(top);
  if (head.length + footer.length + 1 > rows) head = head.filter((l) => l !== '');
  head = head.slice(0, Math.max(0, rows - footer.length - 1));
  const room = Math.max(0, rows - footer.length - head.length - 2);
  const shown = room ? events.slice(-room) : [];
  const out = [...head, ...(rows > head.length + footer.length ? [''] : []), ...(shown.length ? [...shown, ''] : []), ...footer];
  // The hint line (the last `footer.length` rows) may use the full width, so "h for help · ... · ctrl+c to quit" fits at 80.
  const cut = out.slice(-rows);
  return cut.map((l, i) => fit(l, i >= cut.length - footer.length ? cols + 1 : cols));
}

/** Help: the keys, then session details (paths and ports live here, not in the header). */
function renderHelp(m, theme = createTheme()) {
  const lines = [...titleBlock('Help', '', m.cols, theme)];
  lines.push(theme.bold('Keys'));
  const keys = [
    ['ctrl+p / :', 'command palette'],
    ['h', 'help'],
    ['p / r', 'pause / resume'],
    ['a', 'add a folder (from help or palette)'],
    ['u', 'switch project'],
    ['c', 'connect an app'],
    ...(m.t3codeEnabled ? [['t', 'T3 Code setup & diagnostics']] : []),
    ['ctrl+c', 'quit'],
  ];
  lines.push(...kv(keys, { theme, minWidth: 10 }));
  lines.push('');
  lines.push(theme.bold('Session'));
  lines.push(...kv([
    ['id', m.sessionId],
    ['hub', m.hub],
    ['supervisor', m.supervisor],
    ['config', m.configFile],
    ['audit', m.auditFile],
  ], { theme, minWidth: 10 }));
  lines.push('');
  lines.push(keybar([['esc', 'close'], ['a', 'add folder'], ['c', 'connect'], [':', 'commands', 'for']], { theme, width: m.cols }));
  return lines;
}

/** Connect, opened with `c` inside help: the address and code in a quote gutter, and what to do next. */
function renderConnect(m, theme = createTheme()) {
  const lines = [...titleBlock('Connect', '', m.cols, theme)];
  lines.push('Add this as a custom app:', '');
  const quote = [theme.accent(m.url)];
  if (m.dedicatedUrl) quote.push(`${theme.dim('dedicated')}  ${theme.accent(m.dedicatedUrl)}`);
  quote.push('', `${theme.dim('Code')}   ${theme.bold(theme.accent(m.code))}`);
  lines.push(...gutter(quote, theme), '');
  lines.push(m.connected ? theme.success(`${GLYPHS.ok} connected`) : theme.dim(`Waiting for it to connect${GLYPHS.ellipsis}`));
  lines.push(theme.dim('In Gemini: Connected Apps > Custom app'));
  if (m.tunnel === 'quick') lines.push(theme.dim(`This address is temporary ${GLYPHS.sep} for a permanent one run: tether setup`));
  if (m.known && m.known.length) lines.push(theme.dim('To sign everything out: tether revoke'));
  lines.push('');
  lines.push(keybar(m.canRotate === false || m.connected
    ? [['esc', 'go back'], ['enter', 'done', 'when']]
    : [['esc', 'go back'], ['r', 'a new code', 'for'], ['enter', 'done', 'when']], { theme, width: m.cols }));
  return lines;
}

/**
 * The command approval prompt. `clean` turns a model-chosen string into something safe to print.
 * The choices are exactly: y once, a always allow exact, p always allow prefix (only if offered), n deny.
 * Enter and Esc deny, so the pointer sits on No.
 */
function renderApproval(o, { theme = createTheme(), clean = String, cols = 80 } = {}) {
  const lines = [rule(cols, theme)];
  lines.push(`${theme.bold(theme.warning('Run command'))}${o.project ? theme.dim(` ${GLYPHS.sep} from project ${clean(o.project)}`) : ''}`);
  lines.push(theme.dim(`Asks to run a shell command in ${clean(o.cwd)}`));
  lines.push(rule(cols, theme, GLYPHS.dashed));
  const quote = [theme.bold(clean(o.command))];
  if (o.note) quote.push(theme.warning(clean(o.note)));
  lines.push(...gutter(quote, theme), '', 'Allow this?');
  lines.push(...approvalOptions(theme, [
    ['y', 'Yes, run once'],
    ['a', `Yes, and always allow "${clean(o.exact)}"`],
    ...(o.allowPrefix ? [['p', `Yes, and always allow "${clean(o.allowPrefix)}"`]] : []),
  ]));
  lines.push('', keybar([['esc', 'decline']], { theme, width: cols }));
  return lines;
}

/** A non-command approval (text from tools). */
function renderApprovalText(text, { theme = createTheme(), clean = String, cols = 80 } = {}) {
  const lines = [rule(cols, theme), theme.bold(theme.warning('Approve')), ...gutter([clean(text)], theme), '', 'Allow this?'];
  lines.push(...approvalOptions(theme, [['y', 'Yes']]));
  lines.push('', keybar([['esc', 'decline']], { theme, width: cols }));
  return lines;
}

function approvalOptions(theme, yes) {
  return [...yes.map(([k, label]) => `  ${theme.bold(k)}  ${label}`), `${theme.accent(GLYPHS.pointer)} ${theme.bold('n')}  No`];
}

/** One event line on the shared grid. `strip` removes control characters from anything the model chose. */
function formatEvent(e, { theme = createTheme(), strip = String, now = Date.now() } = {}) {
  const g = GLYPHS;
  if (e.type === 'summary') {
    return stamp(e.lastAt, theme.success(g.ok), `${strip(e.text)}${e.open ? theme.dim(` ${g.ellipsis}`) : ''}`, theme);
  }
  if (e.kind === 'log') {
    const label = `${strip(e.logKind)}  ${strip(e.name)}`;
    const detail = e.detail ? theme.dim(`  ${strip(e.detail)}`) : '';
    if (e.logKind === 'blocked') {
      const warning = `${label}${e.detail ? `  ${strip(e.detail)}` : ''}`;
      return stamp(now, theme.warning(g.err), theme.warning(warning), theme);
    }
    if (e.logKind === 'auth' || e.logKind === 'git' || e.logKind === 'task') return stamp(now, theme.success(g.ok), `${label}${detail}`, theme);
    if (e.logKind === 'super') return stamp(now, theme.accent(g.dot), `${label}${detail}`, theme);
    return stamp(now, theme.dim(g.ring), `${theme.dim(label)}${detail}`, theme);
  }
  const rawName = strip(e.name);
  const rest = `${rawName}${e.target ? `  ${strip(e.target)}` : ''}${e.project ? theme.dim(`  [${strip(e.project)}]`) : ''}`;
  if (e.error) return stamp(e.at, theme.error(g.err), `${rest}  ${theme.error(`failed: ${strip(e.error)}`)}`, theme);
  return stamp(e.at, theme.success(g.ok), `${rest}${Number.isFinite(e.ms) ? theme.dim(`  ${duration(e.ms)}`) : ''}`, theme);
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
  if (input.pasted || input.name === 'paste' || input.name === 'mouse') return null;
  if (typeof input.line === 'string') {
    const t = input.line.trim();
    const low = t.toLowerCase();
    if (low === 'h' || low === 'help') return { action: 'help' };
    // No bare `c` or `a`: connect and add-folder are reached deliberately via help or the command palette.
    if (hasSupervisor && (low === 'p' || low === 'pause' || low.startsWith('pause '))) return { action: 'pause', reason: low.startsWith('pause ') ? t.slice(6).trim() : '' };
    if (hasSupervisor && (low === 'r' || low === 'resume')) return { action: 'resume' };
    return null;
  }
  if (input.ctrl) {
    if (interactive && (input.name === 'p' || input.name === 'k')) return { action: 'palette' };
    return null;
  }
  if (input.meta) return null;
  const raw = String(input.str || '');
  if (raw === ':' && interactive) return { action: 'palette' };
  switch (raw.toLowerCase()) {
    case 'h': return { action: 'help' };
    // No bare `c` or `a` on Home: connect and add-folder are opened intentionally from the Command Palette or Help.
    case 'p': return hasSupervisor ? { action: 'pause', reason: '' } : null;
    case 'r': return hasSupervisor ? { action: 'resume' } : null;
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
