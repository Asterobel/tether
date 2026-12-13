'use strict';
require('./_env');
// Plain-text snapshots of every screen at 60, 80 and 120 columns (test/golden/<screen>-<cols>.txt). They are read by
// eye when they change: regenerate deliberately with UPDATE_GOLDEN=1, then review the diff; never bulk-accept.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const screen = require('../lib/screen');
const picker = require('../lib/picker');
const palette = require('../lib/palette');
const multiselect = require('../lib/multiselect');
const { createTerminalIO } = require('../lib/prompt');
const { createTheme, plain } = require('../lib/ui');
const { VScreen } = require('./helpers/vscreen');

const GOLDEN = path.join(__dirname, 'golden');
const t = createTheme(false);
const tick = () => new Promise((r) => setTimeout(r, 25));
const model = {
  version: '0.16.0', sessionId: 'tether', project: { name: 'tether', path: 'D:\\code\\tether', readOnly: false }, others: 3,
  modeText: 'ask \u00b7 sandbox on', paused: false, connected: true, url: 'https://tether.example.com/mcp', code: 'ABCDE-FGHIJ',
  hasSupervisor: true, interactive: true, phase: 'ready', lastActive: 'just now',
  connections: [{ name: 'Google', since: 1000, used: 2000 }], tunnel: 'cloudflare', skillsCount: 2,
};

/** Replaces temp directory paths in rendered panel lines while preserving exact terminal-cell width. */
function normalizeDirPreservingWidth(line, root, base) {
  const replacePreserving = (src, needle, repl, fillChar) => {
    const idx = src.indexOf(needle);
    if (idx < 0) return src;
    const diff = needle.length - repl.length;
    const replaced = src.slice(0, idx) + repl + src.slice(idx + needle.length);
    if (diff === 0) return replaced;
    // On a panel top border line (contains ╮), adjust the horizontal rule fill before ╮ (or first ╮ on split row).
    if (fillChar === '\u2500') {
      const endIdx = replaced.indexOf('\u256e', idx);
      if (endIdx > idx) {
        if (diff > 0) return replaced.slice(0, endIdx) + '\u2500'.repeat(diff) + replaced.slice(endIdx);
        return replaced.slice(0, Math.max(idx + repl.length, endIdx + diff)) + replaced.slice(endIdx);
      }
    }
    // On a panel interior line, adjust spaces before the closing │.
    const barIdx = replaced.indexOf('\u2502', idx);
    if (barIdx > idx) {
      if (diff > 0) return replaced.slice(0, barIdx) + ' '.repeat(diff) + replaced.slice(barIdx);
      return replaced.slice(0, Math.max(idx + repl.length, barIdx + diff)) + replaced.slice(barIdx);
    }
    return replaced;
  };
  let out = line;
  const fill = out.startsWith('\u256d') ? '\u2500' : ' ';
  if (out.includes(root)) out = replacePreserving(out, root, '<dir>', fill);
  else if (out.includes(base)) {
    // Clipped temp path containing basename (e.g. "…\tether-gold-XYZ")
    const m = out.match(new RegExp(`[^\\s\\u2500\\u2502\\u256d]*${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    if (m) out = replacePreserving(out, m[0], '<dir>', fill);
  }
  return out;
}

function check(name, cols, lines) {
  const text = `${lines.map((l) => plain(l).replace(/\s+$/, '')).join('\n')}\n`;
  const file = path.join(GOLDEN, `${name}-${cols}.txt`);
  for (const l of text.split('\n')) assert.ok(l.length <= cols, `${name} at ${cols}: "${l}" is wider than the window`);
  if (process.env.UPDATE_GOLDEN === '1' || process.argv.includes('--update-golden')) { fs.mkdirSync(GOLDEN, { recursive: true }); fs.writeFileSync(file, text); return; }
  assert.ok(fs.existsSync(file), `missing golden ${file}; run with UPDATE_GOLDEN=1 and review it`);
  assert.strictEqual(text, fs.readFileSync(file, 'utf8'), `${name} at ${cols} changed`);
}

function term(rows, columns) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.rows = rows; output.columns = columns;
  const vs = new VScreen({ rows, columns });
  output.on('data', (d) => vs.write(d.toString()));
  return { input, output, vs };
}
const trimmed = (vs) => vs.visible().map((l) => l.replace(/\s+$/, ''));

for (const cols of [60, 80, 120]) {
  test(`golden ${cols}: home with activity`, () => {
    const ev = [
      '14:44:51  \u2713 Google approved', '14:44:52  \u25cf Google connected',
      '14:48:43  \u2713 read_file  .java-version  6ms', '14:48:44  \u2713 read_file \u00d73',
      '14:49:02  \u2717 run_command  failed: exit 1', '14:49:30  \u2717 blocked  curl x  not allowed',
    ];
    check('home', cols, screen.layoutHome({ model, events: ev, notification: null, rows: 24, cols, theme: t }));
  });

  test(`golden ${cols}: home with notification`, () => {
    const ev = [
      '14:48:43  \u2713 read_file  .java-version  6ms', '14:48:44  \u2713 read_file \u00d73',
    ];
    const notif = { kind: 'ok', title: 'Notification', text: 'Approval mode set to auto', count: 1 };
    check('home-notification', cols, screen.layoutHome({ model, events: ev, notification: notif, rows: 24, cols, theme: t }));
  });

  test(`golden ${cols}: home paused, not connected`, () => {
    check('home-paused', cols, screen.layoutHome({
      model: { ...model, connected: false, connections: [], paused: true, phase: 'paused', lastActive: '' },
      events: [], notification: null, rows: 24, cols, theme: t,
    }));
  });

  test(`golden ${cols}: command palette`, async () => {
    const tt = term(24, cols);
    tt.output.tetherFullscreen = true;
    const cmds = [
      { id: 'add', kind: 'action', label: 'Add folder', category: 'Projects', shortcut: 'h > a', description: 'Open the file browser to share a project folder.' },
      { id: 'switch', kind: 'action', label: 'Switch project', category: 'Projects', shortcut: 'u', description: 'Choose which shared project is active and writable.' },
      { id: 'setting-mode', kind: 'setting', label: 'Approval mode', category: 'Settings', value: 'ask', defaultValue: 'ask', scope: 'global', description: 'Ask confirms commits, pushes, merges, tasks, and commands; auto approves inside the sandbox.', actionHint: 'Enter or Left/Right to switch ask / auto' },
      { id: 'setting-t3code', kind: 'setting', label: 'T3 Code compatibility', category: 'Integrations', value: 'off', defaultValue: 'off', scope: 'global', description: 'Enable optional local T3 Code integration.' },
    ];
    const p = palette.openPalette({ commands: cmds, headerModel: model, title: 'Commands & Settings', input: tt.input, output: tt.output, color: false });
    await tick();
    tt.input.write('\x1b[B'); await tick();
    tt.input.write('\x1b[B'); await tick();
    check('palette', cols, trimmed(tt.vs));
    tt.input.write('\x1b'); await p;
  });

  test(`golden ${cols}: help`, () => {
    check('help', cols, screen.renderHelp({ sessionId: 'tether', hub: '127.0.0.1:8787  pid 42', supervisor: '127.0.0.1:9001', configFile: '~/.tether/config.json', auditFile: '~/.tether/audit.log', cols }, t));
  });

  test(`golden ${cols}: connect`, () => {
    check('connect', cols, screen.renderConnect({ url: 'https://tether.example.com/mcp', dedicatedUrl: 'https://tether.example.com/s/tether/mcp', code: 'ABCDE-FGHIJ', cols, canRotate: true }, t));
  });

  test(`golden ${cols}: connect, connected`, () => {
    check('connect-connected', cols, screen.renderConnect({ url: 'https://tether.example.com/mcp', dedicatedUrl: '', code: 'ABCDE-FGHIJ', cols, canRotate: true, connected: true }, t));
  });

  test(`golden ${cols}: approval`, () => {
    check('approval', cols, screen.renderApproval({ project: 'tether', command: 'npm test', cwd: 'D:\\code\\tether', exact: 'npm test', allowPrefix: 'npm *' }, { theme: t, cols }));
  });

  test(`golden ${cols}: project chooser`, async () => {
    const tt = term(24, cols);
    const io = createTerminalIO({ input: tt.input, output: tt.output, color: false, fullscreen: () => true });
    const items = Array.from({ length: 14 }, (_, i) => ({ label: `project-${String(i).padStart(2, '0')}`, status: i === 0 ? 'dot' : '', meta: `${i === 0 ? 'active \u00b7 ' : ''}D:\\code\\project-${String(i).padStart(2, '0')}` }));
    const p = io.choose('Switch project', items, { cancellable: true, sub: '14 projects' });
    await tick();
    for (let i = 0; i < 3; i++) { tt.input.write('\x1b[B'); await tick(); }
    check('chooser', cols, trimmed(tt.vs));
    tt.input.write('\x1b'); await p; io.close();
  });

  test(`golden ${cols}: folder picker`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-gold-'));
    for (const n of ['alpha', 'beta', 'gamma', 'delta']) fs.mkdirSync(path.join(root, n));
    fs.writeFileSync(path.join(root, 'README.md'), 'hello world\n');
    fs.writeFileSync(path.join(root, 'config.toml'), 'mode = "ask"\n');
    const tt = term(24, cols);
    tt.output.tetherFullscreen = true;
    const p = picker.chooseFolder({ startDir: root, input: tt.input, output: tt.output, color: false, sharedPaths: [path.join(root, 'beta')], platform: 'win32' });
    await tick();
    tt.input.write('j'); await tick();
    const base = path.basename(root);
    const lines = trimmed(tt.vs).map((l) => normalizeDirPreservingWidth(l, root, base));
    check('picker', cols, lines);
    tt.input.write('q'); await p;
    fs.rmSync(root, { recursive: true, force: true });
  });

  test(`golden ${cols}: setup multiselect`, async () => {
    const items = [
      { key: 'edit', label: 'File edits', group: 'Permissions', kind: 'permission', glyph: 'exec', color: 'yellow', stateOn: 'auto', stateOff: 'ask', description: 'Write, edit, or delete files in the active project without asking.', selected: true },
      { key: 'branch', label: 'Git branches', group: 'Permissions', kind: 'permission', glyph: 'exec', color: 'yellow', stateOn: 'auto', stateOff: 'ask', description: 'Create or switch local git branches without asking.', selected: true },
      { key: 'commit', label: 'Git commits', group: 'Permissions', kind: 'permission', glyph: 'exec', color: 'yellow', stateOn: 'auto', stateOff: 'ask', description: 'Commit staged changes on the active branch without asking.', selected: false },
      { key: 'hub', label: 'Multi-terminal hub', group: 'Tools & Features', kind: 'feature', glyph: 'code', color: 'cyan', stateOn: 'enabled', stateOff: 'off', description: 'Share one port and tunnel across multiple open tether terminals.', selected: true },
      { key: 't3code', label: 'T3 Code compatibility', group: 'Integrations', kind: 'integration', glyph: 'link', color: 'magenta', stateOn: 'enabled', stateOff: 'off', description: 'Optional local MCP stdio bridge and ACP control for T3 Code agents.', selected: false },
    ];
    const tt = term(24, cols);
    tt.output.tetherFullscreen = true;
    const p = multiselect.chooseMulti({
      title: 'Permissions, Tools & Integrations',
      subtitle: 'Space toggles \u00b7 a selects/deselects all',
      items,
      input: tt.input,
      output: tt.output,
      color: false,
      cancellable: true,
      collapse: false,
    });
    await tick();
    tt.input.write('jj'); await tick();
    check('multiselect', cols, trimmed(tt.vs));
    tt.input.write('\x1b'); await p;
  });
}
