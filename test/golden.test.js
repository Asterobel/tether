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
const { createTerminalIO } = require('../lib/prompt');
const { createTheme, plain } = require('../lib/ui');
const { VScreen } = require('./helpers/vscreen');

const GOLDEN = path.join(__dirname, 'golden');
const t = createTheme(false);
const tick = () => new Promise((r) => setTimeout(r, 25));
const model = {
  version: '0.16.0', sessionId: 'tether', project: { name: 'tether', path: 'D:\\code\\tether', readOnly: false }, others: 3,
  modeText: 'ask \u00b7 sandbox on', paused: false, connected: true, url: 'https://tether.example.com/mcp', code: 'ABCDE-FGHIJ',
  hasSupervisor: true, interactive: true,
};

function check(name, cols, lines) {
  const text = `${lines.map((l) => plain(l).replace(/\s+$/, '')).join('\n')}\n`;
  const file = path.join(GOLDEN, `${name}-${cols}.txt`);
  for (const l of text.split('\n')) assert.ok(l.length <= cols, `${name} at ${cols}: "${l}" is wider than the window`);
  if (process.env.UPDATE_GOLDEN === '1') { fs.mkdirSync(GOLDEN, { recursive: true }); fs.writeFileSync(file, text); return; }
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
    const { top, hint } = screen.renderHeaderParts({ ...model, cols }, t);
    const ev = [
      '14:44:51  \u2713 Google approved', '14:44:52  \u25cf Google connected',
      '14:48:43  \u2713 read_file  .java-version  6ms', '14:48:44  \u2713 read_file \u00d73',
      '14:49:02  \u2717 run_command  failed: exit 1', '14:49:30  \u2717 blocked  curl x  not allowed',
    ];
    check('home', cols, screen.layoutHome({ top, footer: [hint], events: ev, rows: 24, cols }));
  });

  test(`golden ${cols}: home paused, not connected`, () => {
    const { top, hint } = screen.renderHeaderParts({ ...model, cols, connected: false, paused: true }, t);
    check('home-paused', cols, screen.layoutHome({ top, footer: [hint], events: [], rows: 24, cols }));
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
    const lines = trimmed(tt.vs).map((l, i) => {
      if (i === 1) return l.replace(root, '<dir>').replace(new RegExp(`^.*${base}`), '<dir>');
      return l.split(root).join('<dir>');
    });
    check('picker', cols, lines);
    tt.input.write('q'); await p;
    fs.rmSync(root, { recursive: true, force: true });
  });
}
