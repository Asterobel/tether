'use strict';
require('./_env');
// Tests for lib/multiselect.js: tri-state selection, Select All / Deselect All, group toggles,
// live search, view filtering, mouse/paste safety, responsive 60/80/120-col + small-window layout.
const test = require('node:test');
const assert = require('node:assert');
const { PassThrough } = require('node:stream');
const ms = require('../lib/multiselect');
const { createTerminalIO } = require('../lib/prompt');
const { createTheme, plain } = require('../lib/ui');
const { VScreen } = require('./helpers/vscreen');

const tick = () => new Promise((r) => setTimeout(r, 25));
const escTick = () => new Promise((r) => setTimeout(r, 65));

function fakeTerm(rows = 24, columns = 120, { fullscreen = false } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.rows = rows;
  output.columns = columns;
  if (fullscreen) output.tetherFullscreen = true;
  let raw = '';
  const vs = new VScreen({ rows, columns });
  output.on('data', (d) => {
    const s = d.toString();
    raw += s;
    vs.write(s);
  });
  return {
    input,
    output,
    vs,
    text: () => plain(raw),
    visible: () => vs.visible().map((l) => l.replace(/\s+$/, '')),
  };
}

const SAMPLE_ITEMS = [
  { key: 'edit', label: 'File edits', group: 'Permissions', kind: 'permission', glyph: 'exec', color: 'yellow', stateOn: 'auto', stateOff: 'ask', description: 'Write, edit, or delete files without asking.', selected: true },
  { key: 'commit', label: 'Git commits', group: 'Permissions', kind: 'permission', glyph: 'exec', color: 'yellow', stateOn: 'auto', stateOff: 'ask', description: 'Commit staged changes without asking.', selected: false },
  { key: 'push', label: 'Git push', group: 'Permissions', kind: 'permission', glyph: 'exec', color: 'yellow', stateOn: 'auto', stateOff: 'ask', description: 'Push commits to remote without asking.', selected: false },
  { key: 'hub', label: 'Multi-terminal hub', group: 'Tools & Features', kind: 'feature', glyph: 'code', color: 'cyan', stateOn: 'enabled', stateOff: 'off', description: 'Share one port across multiple terminals.', selected: true },
  { key: 't3code', label: 'T3 Code compatibility', group: 'Integrations', kind: 'integration', glyph: 'link', color: 'magenta', stateOn: 'enabled', stateOff: 'off', description: 'Optional local MCP stdio and ACP bridge.', selected: false },
];

test('selectionState, toggleAllKeys, clearKeys and wordWrap handle none/partial/all states cleanly', () => {
  const s = new Set();
  const keys = ['a', 'b', 'c'];
  assert.strictEqual(ms.selectionState(keys, s), 'none');
  assert.strictEqual(ms.selectionState([], s), 'none');

  s.add('b');
  assert.strictEqual(ms.selectionState(keys, s), 'partial');

  // Partial -> toggleAllKeys selects everything
  const r1 = ms.toggleAllKeys(keys, s);
  assert.strictEqual(r1.action, 'selected');
  assert.strictEqual(ms.selectionState(keys, s), 'all');
  assert.deepStrictEqual([...s].sort(), ['a', 'b', 'c']);

  // All -> toggleAllKeys deselects everything
  const r2 = ms.toggleAllKeys(keys, s);
  assert.strictEqual(r2.action, 'deselected');
  assert.strictEqual(ms.selectionState(keys, s), 'none');
  assert.strictEqual(s.size, 0);

  // clearKeys from partial removes all keys
  s.add('a'); s.add('c');
  assert.strictEqual(ms.selectionState(keys, s), 'partial');
  const r3 = ms.clearKeys(keys, s);
  assert.strictEqual(r3.count, 2);
  assert.strictEqual(ms.selectionState(keys, s), 'none');

  // wordWrap wraps cleanly at boundaries and caps line count
  const wrapped = ms.wordWrap('One two three four five six seven eight nine ten', 15, 2);
  assert.strictEqual(wrapped.length, 2);
  for (const l of wrapped) assert.ok(l.length <= 15, `"${l}" exceeds 15`);
});

test('buildRows constructs master tri-state row, interactive group rows, and grouped items', () => {
  const s = new Set(['edit', 'hub']);
  const { rows } = ms.buildRows(SAMPLE_ITEMS, s, { showGroups: true });
  assert.strictEqual(rows[0].type, 'all');
  assert.strictEqual(rows[0].state, 'partial');
  assert.strictEqual(rows[0].enabledCount, 2);
  assert.strictEqual(rows[0].totalCount, 5);

  const permsGroup = rows.find((r) => r.type === 'group' && r.group === 'Permissions');
  assert.strictEqual(permsGroup.state, 'partial');
  assert.deepStrictEqual(permsGroup.keys, ['edit', 'commit', 'push']);

  const toolsGroup = rows.find((r) => r.type === 'group' && r.group === 'Tools & Features');
  assert.strictEqual(toolsGroup.state, 'all');

  const intGroup = rows.find((r) => r.type === 'group' && r.group === 'Integrations');
  assert.strictEqual(intGroup.state, 'none');
});

test('chooseMulti: Select All (a / Ctrl+A / master row), Deselect All (a / n), group toggle, and individual Space toggle', async () => {
  const t = fakeTerm(24, 120, { fullscreen: true });
  const io = createTerminalIO({ input: t.input, output: t.output, color: false, fullscreen: () => true });
  const p = io.chooseMulti({ title: 'Configure', items: SAMPLE_ITEMS, collapse: false });
  await tick();

  // Initial state: partial (2 of 5 enabled), side panel shows Selection (2/5) and Keys
  let screen = t.visible().join('\n');
  assert.match(screen, /\[-\].*Select all/);
  assert.match(screen, /Selection \(2\/5\)/);
  assert.match(screen, /Keys/);
  assert.match(screen, /Permissions/);
  assert.match(screen, /Tools & Features/);
  assert.match(screen, /Integrations/);

  // Space on row 0 (master Select all) selects all 5 items
  t.input.write(' '); await tick();
  screen = t.visible().join('\n');
  assert.match(screen, /\[x\].*Deselect all/);
  assert.match(screen, /Selection \(5\/5\)/);

  // Ctrl+A deselects all 5 items
  t.input.write('\x01'); await tick();
  screen = t.visible().join('\n');
  assert.match(screen, /\[ \].*Select all/);
  assert.match(screen, /Selection \(0\/5\)/);

  // Move to Permissions group header (row 1) and press Space -> enables all 3 permissions, master becomes partial [-]
  t.input.write('j'); await tick();
  t.input.write(' '); await tick();
  screen = t.visible().join('\n');
  assert.match(screen, /\[-\].*Select all/);
  assert.match(screen, /Selection \(3\/5\)/);

  // Move down to "Git commits" (row 3: 0=all, 1=Permissions, 2=File edits, 3=Git commits) and toggle it off
  t.input.write('jj'); await tick();
  t.input.write(' '); await tick();
  screen = t.visible().join('\n');
  assert.match(screen, /Selection \(2\/5\)/);

  // Press 'n' from partial state -> immediately deselects everything (0/5)
  t.input.write('n'); await tick();
  screen = t.visible().join('\n');
  assert.match(screen, /Selection \(0\/5\)/);

  // Press 'a' -> selects all 5, then move to last item (G = T3 Code) and toggle it off
  t.input.write('a'); await tick();
  t.input.write('G'); await tick();
  t.input.write(' '); await tick();
  t.input.write('\r');
  const res = await p;
  io.close();
  assert.deepStrictEqual(res, ['edit', 'commit', 'push', 'hub']);
});

test('chooseMulti: live search (/), filter (f), Esc clears filter before cancelling, mouse & paste safety', async () => {
  const t = fakeTerm(24, 100, { fullscreen: true });
  const io = createTerminalIO({ input: t.input, output: t.output, color: false, fullscreen: () => true });
  const p = io.chooseMulti({ title: 'Configure', items: SAMPLE_ITEMS, selected: [], cancellable: true, collapse: false });
  await tick();

  // Bracketed paste outside search must not trigger keys like 'a' or 'q'
  t.input.write('\x1b[200~aqqq\x1b[201~'); await tick();
  assert.match(t.visible().join('\n'), /Selection \(0\/5\)/);

  // Right-click must be ignored
  t.input.write('\x1b[<2;10;8M'); await tick();
  assert.match(t.visible().join('\n'), /Selection \(0\/5\)/);

  // Search for "git", lock with Enter, press 'a' -> toggles ONLY the 2 git items!
  t.input.write('/'); t.input.write('git'); await tick();
  t.input.write('\r'); await tick();
  t.input.write('a'); await tick();
  assert.match(t.visible().join('\n'), /Selection \(2\/5\)/);

  // Esc clears active search without cancelling the screen (lone Esc flushes after 40ms)
  t.input.write('\x1b'); await escTick();
  // Cycle filter 'f' -> enabled only (shows 2 items), then 'f' -> disabled (3), then 'f' -> all (5)
  t.input.write('f'); await tick();
  assert.match(t.visible().join('\n'), /view: enabled/);
  t.input.write('f'); await tick();
  assert.match(t.visible().join('\n'), /view: disabled/);
  t.input.write('\x1b'); await escTick(); // Esc resets filter back to 'all'
  assert.match(t.visible().join('\n'), /view: all/);

  // Enter saves the 2 git items
  t.input.write('\r');
  const res = await p;
  io.close();
  assert.deepStrictEqual(res, ['commit', 'push']);
});

test('chooseMulti: cancellable Esc returns null; responsive layout never overflows 60, 80, 120 or 40x10 windows', async () => {
  for (const [cols, rows] of [[120, 24], [80, 24], [60, 20], [40, 10], [90, 8]]) {
    const t = fakeTerm(rows, cols, { fullscreen: true });
    const io = createTerminalIO({ input: t.input, output: t.output, color: false, fullscreen: () => true });
    const p = io.chooseMulti({ title: 'Permissions, Tools & Integrations', items: SAMPLE_ITEMS, cancellable: true, collapse: false });
    await tick();
    const lines = t.visible();
    assert.ok(lines.length <= rows, `${cols}x${rows} exceeded rows`);
    for (const l of lines) assert.ok(l.length <= cols, `${cols}x${rows} line overflow: "${l}" (${l.length})`);
    if (cols >= 100 && rows >= 14) assert.match(lines.join('\n'), /Selection \(2\/5\)/);
    else assert.doesNotMatch(lines.join('\n'), /Selection \(2\/5\)/);
    t.input.write('\x1b');
    const res = await p;
    io.close();
    assert.strictEqual(res, null);
  }
});

test('chooseMulti: NO_COLOR keeps plain checkboxes and words without ANSI escapes', () => {
  const t = createTheme(false);
  const { rows } = ms.buildRows(SAMPLE_ITEMS, new Set(['edit']), { showGroups: true });
  const line = ms.formatMultiRow({
    row: rows[0],
    selected: true,
    absIndex: 0,
    relIndex: 0,
    width: 78,
    showIndex: true,
    showTree: true,
    showState: true,
    showKind: true,
    showSummary: false,
    theme: t,
  });
  assert.ok(!line.includes('\x1b['), 'plain theme emits no ANSI escapes');
  assert.match(line, /\[-\]/);
  assert.match(line, /1\/5/);
});
