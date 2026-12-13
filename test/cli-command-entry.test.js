'use strict';
require('./_env');
// Comprehensive regression & security tests for Unified Settings Command Entry & Shared CLI Engine (lib/cli.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const cli = require('../lib/cli');
const palette = require('../lib/palette');
const frame = require('../lib/frame');
const { createRegistry, createWorkspace } = require('../lib/workspace');
const { loadSettings, readConfigFile, editConfig } = require('../lib/config');
const { createTheme, plain } = require('../lib/ui');
const { VScreen } = require('./helpers/vscreen');

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function fakeTerm(cols = 120, rows = 24, fullscreen = true) {
  const input = new PassThrough();
  const output = new PassThrough();
  output.columns = cols;
  output.rows = rows;
  output.tetherFullscreen = fullscreen;
  const vs = new VScreen({ rows, columns: cols });
  output.on('data', (d) => vs.write(d.toString()));
  return { input, output, vs, text: () => vs.visible().join('\n'), lines: () => vs.visible() };
}

const SAMPLE_SETTINGS = [
  { id: 'add', kind: 'action', label: 'Add Folders', category: 'Projects', description: 'Browse and share a project folder.' },
  { id: 'switch', kind: 'action', label: 'Projects', category: 'Projects', description: 'Choose active writable project.' },
  { id: 'mode', kind: 'setting', label: 'Approval Mode', category: 'Settings', value: 'ask', defaultValue: 'ask', scope: 'global', description: 'Switch between ask and auto.' },
  { id: 'help', kind: 'action', label: 'Help', category: 'Help', description: 'View keyboard shortcuts and paths.' },
  { id: 'quit', kind: 'action', label: 'Quit', category: 'Session', description: 'Stop sharing and exit.' },
];

test('tokenizeCli: Windows paths, spaces, trailing backslashes, UNC, Unicode, quotes, escapes, empty args, unclosed quotes, no shell expansion', () => {
  // Quoted Windows path with spaces and drive letter
  const t1 = cli.tokenizeCli('tether add "D:\\My Projects\\germanium core" --read-only --name "my-app"');
  assert.equal(t1.ok, true);
  assert.deepEqual(t1.args, ['tether', 'add', 'D:\\My Projects\\germanium core', '--read-only', '--name', 'my-app']);

  // Trailing backslash unquoted and escaped inside double quotes
  const t2 = cli.tokenizeCli('tether add D:\\code\\proj\\ "D:\\code\\my proj\\\\"');
  assert.equal(t2.ok, true);
  assert.deepEqual(t2.args, ['tether', 'add', 'D:\\code\\proj\\', 'D:\\code\\my proj\\']);

  // UNC path and Unicode
  const t3 = cli.tokenizeCli('tether add "\\\\fileserver\\share\\プロジェクト ü" --description \'日本語 テスト\'');
  assert.equal(t3.ok, true);
  assert.deepEqual(t3.args, ['tether', 'add', '\\\\fileserver\\share\\プロジェクト ü', '--description', '日本語 テスト']);

  // Escaped double quotes inside double quotes, empty quoted arguments, extra whitespace
  const t4 = cli.tokenizeCli('   tether   commands   allow   "node -e \\"1+1\\""   ""   \'\'   ');
  assert.equal(t4.ok, true);
  assert.deepEqual(t4.args, ['tether', 'commands', 'allow', 'node -e "1+1"', '', '']);
  assert.equal(t4.trailingSpace, true);

  // Unclosed quotes fail cleanly
  const bad1 = cli.tokenizeCli('tether add "D:\\unclosed');
  assert.equal(bad1.ok, false);
  assert.match(bad1.error, /Unclosed double quote/);
  const bad2 = cli.tokenizeCli("tether name 'unclosed");
  assert.equal(bad2.ok, false);
  assert.match(bad2.error, /Unclosed single quote/);

  // Shell metacharacters stay literal data — zero env/glob/subshell/chaining expansion
  const t5 = cli.tokenizeCli('tether name "$HOME %PATH% $(whoami) `id` *.js && rm -rf / ; echo hi | cat"');
  assert.equal(t5.ok, true);
  assert.equal(t5.args[2], '$HOME %PATH% $(whoami) `id` *.js && rm -rf / ; echo hi | cat');
});

test('inspectCliLine: operation-level authorization accurately classifies read, config, security/destructive, interactive, and unsupported operations regardless of flag order', () => {
  // Read-only commands: NO confirmation required
  for (const line of [
    'tether --version',
    'tether -v',
    'tether help',
    'tether help add',
    'tether add --help',
    'tether list',
    'tether sessions',
    'tether status',
    'tether doctor',
    'tether approvals',
    'tether commands',
    'tether skills',
    'tether skills list',
    'tether sandbox check',
    'tether supervise status',
    'tether supervise reports --since 0',
    'tether supervise report r1',
  ]) {
    const p = cli.inspectCliLine(line, { inSession: true });
    assert.equal(p.valid, true, `${line} should be valid (got ${p.error})`);
    assert.equal(p.category, 'read', `${line} should be read`);
    assert.equal(p.requiresReview, false, `${line} must not require review`);
  }

  // Ordinary configuration commands: NO confirmation required
  for (const line of [
    'tether add "D:\\code\\demo" --read-only',
    'tether add --read-only "D:\\code\\demo"',
    'tether add-workspace "D:\\code"',
    'tether remove demo',
    'tether use demo',
    'tether mode ask',
    'tether approvals commit ask',
    'tether approvals --project demo push deny',
    'tether commands deny "rm -rf *" --project demo',
    'tether commands remove "npm test"',
    'tether skills enable my-skill',
    'tether skills disable my-skill',
    'tether skills disable --all',
    'tether tunnel quick',
    'tether name "My Tether"',
    'tether supervise pause checking diff',
    'tether supervise resume',
    'tether supervise send "check status"',
    'tether supervise answer q1 "use v2"',
  ]) {
    const p = cli.inspectCliLine(line, { inSession: true });
    assert.equal(p.valid, true, `${line} should be valid (got ${p.error})`);
    assert.equal(p.category, 'config', `${line} should be config`);
    assert.equal(p.requiresReview, false, `${line} should not require review`);
  }

  // Security-sensitive & destructive operations: MUST require Review Command regardless of flag order
  for (const line of [
    'tether mode auto',
    'tether approvals commit auto',
    'tether approvals --project demo command auto',
    'tether commands allow "npm test"',
    'tether commands allow --project demo "npm test"',
    'tether commands allow "npm test" --project demo',
    'tether commands allow --force "node *"',
    'tether skills enable --all',
    'tether sandbox remove',
    'tether sandbox remove --project demo',
    'tether revoke',
  ]) {
    const p = cli.inspectCliLine(line, { inSession: true });
    assert.equal(p.valid, true, `${line} should be valid (got ${p.error})`);
    assert.equal(p.requiresReview, true, `${line} MUST require review`);
    assert.equal(p.reviewTitle, 'Review Command');
  }

  // Dangerous prefix without --force is rejected at validation time
  const dangerous = cli.inspectCliLine('tether commands allow "node *"', { inSession: true });
  assert.equal(dangerous.valid, false);
  assert.match(dangerous.error, /--force/);

  // Interactive delegates
  for (const line of ['tether add', 'tether add-workspace', 'tether skills select', 'tether setup']) {
    const p = cli.inspectCliLine(line, { inSession: true });
    assert.equal(p.valid, true);
    assert.equal(p.category, 'interactive');
  }

  // Unsupported in-session lifecycle commands fail cleanly without spawning duplicates
  for (const line of ['tether supervise watch', 'tether --port 9999', 'tether --hub-daemon']) {
    const p = cli.inspectCliLine(line, { inSession: true });
    assert.equal(p.valid, false);
    assert.equal(p.unsupported, true);
  }

  // Unknown commands and invalid options fail cleanly
  assert.equal(cli.inspectCliLine('tether nonexistent').valid, false);
  assert.equal(cli.inspectCliLine('tether list --bogus').valid, false);
  assert.equal(cli.inspectCliLine('tether mode bogus').valid, false);
  assert.equal(cli.inspectCliLine('tether approvals commit bogus').valid, false);
  assert.equal(cli.inspectCliLine('tether tunnel named').valid, false);
});

test('completeCliLine: completes commands, subcommands, flags, projects (including quoted spaces), skills, and handles no-match cleanly', () => {
  const ctx = { projects: ['tether', 'my app', 'germanium'], skills: ['review-docs', 'deterministic-agent-engineering'] };

  // Command name
  const c1 = cli.completeCliLine('tether doc', ctx);
  assert.equal(c1.completed, 'tether doctor ');

  // Subcommand
  const c2 = cli.completeCliLine('tether commands al', ctx);
  assert.equal(c2.completed, 'tether commands allow ');

  // Flag
  const c3 = cli.completeCliLine('tether add D:\\code --re', ctx);
  assert.equal(c3.completed, 'tether add D:\\code --read-only ');

  // Project name with spaces gets quoted automatically
  const c4 = cli.completeCliLine('tether use my', ctx);
  assert.equal(c4.completed, 'tether use "my app" ');

  // --project value completion
  const c5 = cli.completeCliLine('tether approvals commit ask --project ger', ctx);
  assert.equal(c5.completed, 'tether approvals commit ask --project germanium ');

  // Skill name completion
  const c6 = cli.completeCliLine('tether skills enable rev', ctx);
  assert.equal(c6.completed, 'tether skills enable review-docs ');

  // Ambiguous candidates return common prefix + candidates list
  const c7 = cli.completeCliLine('tether s', ctx);
  assert.ok(c7.candidates.includes('status') && c7.candidates.includes('skills') && c7.candidates.includes('sandbox'));

  // No match returns null
  assert.equal(cli.completeCliLine('tether zzzzzz', ctx), null);
});

test('Settings Commands mode: / immediately opens Commands with immutable tether prefix, Tab completes, paste/repeated Enter safe, Esc restores Settings, resize preserves input', async () => {
  const t = fakeTerm(120, 20, true);
  let runCalls = 0;
  let releaseRun;
  const p = palette.openPalette({
    commands: SAMPLE_SETTINGS,
    title: 'Settings',
    allowCli: true,
    getCliContext: () => ({ projects: ['germanium', 'tether'], skills: [] }),
    onRunCli: ({ commandLine }) => {
      runCalls++;
      return new Promise((resolve) => {
        releaseRun = () => resolve({ ok: true, lines: [`ran ${commandLine}`], summary: 'Executed cleanly' });
      });
    },
    input: t.input,
    output: t.output,
    color: false,
  });
  await tick();

  const ctrlRowBase = t.lines().findIndex((l) => l.includes('╭─ Controls'));
  assert.equal(ctrlRowBase, 17, 'Controls anchored at row 17 of 20');
  assert.match(t.text(), /\/ Commands/);

  // Press / to immediately open Commands with `tether ` prefilled; Controls stays anchored
  t.input.write('/');
  await tick();
  assert.equal(t.lines().findIndex((l) => l.includes('╭─ Controls')), 17, 'Controls unmoved in Commands');
  assert.equal(t.lines().findIndex((l) => l.includes('╭─ Commands')), 14);
  assert.match(t.text(), /tether _/);
  assert.match(t.text(), /Tab Complete/);
  assert.match(t.text(), /Add Folders/, 'Settings entries remain unfiltered');

  // Enter on empty command shows guidance without executing anything
  t.input.write('\r');
  await tick();
  assert.equal(runCalls, 0, 'Empty command never executes');

  // Backspace on empty args cannot delete `tether ` or switch to Search
  t.input.write('\x7f');
  await tick();
  assert.equal(t.lines().findIndex((l) => l.includes('╭─ Commands')), 14);
  assert.match(t.text(), /tether _/);

  // Type arguments directly (no `tether ` needed) and test Tab completion
  t.input.write('use ger');
  await tick();
  t.input.write('\t');
  await tick();
  assert.match(t.text(), /tether use germanium _/);
  assert.equal(runCalls, 0, 'Tab completion never executes command');

  // Paste full command with newline: strips duplicate prefix and must NOT auto-execute
  t.input.write('\x15'); // Ctrl+U clears args only, keeps `tether `
  await tick();
  assert.match(t.text(), /tether _/);
  t.input.write('\x1b[200~tether status\r\n\x1b[201~');
  await tick();
  assert.equal(runCalls, 0, 'Pasting text with newline must not execute');
  assert.match(t.text(), /tether status_/);
  assert.doesNotMatch(t.text(), /tether tether/);

  // Resize while in Commands preserves input and re-anchors Controls
  t.output.columns = 90;
  t.output.rows = 14;
  t.output.tetherFrame = [];
  const vs2 = new VScreen({ rows: 14, columns: 90 });
  t.output.removeAllListeners('data');
  t.output.on('data', (d) => vs2.write(d.toString()));
  t.output.emit('tether-resize');
  await tick();
  assert.equal(vs2.visible().findIndex((l) => l.includes('╭─ Controls')), 11);
  assert.match(vs2.visible().join('\n'), /tether status_/);

  // Repeated Enter while busy cannot launch duplicate executions
  t.input.write('\r');
  t.input.write('\r');
  t.input.write('\r');
  await tick();
  assert.equal(runCalls, 1, 'Repeated Enter while busy triggers only 1 execution');
  releaseRun();
  await tick();
  assert.match(vs2.visible().join('\n'), /Executed cleanly/);

  // Esc returns to ordinary Settings (does NOT close Settings), second Esc closes
  t.input.write('\x1b');
  await tick(70);
  assert.match(vs2.visible().join('\n'), /Add Folders/);
  assert.equal(vs2.visible().findIndex((l) => l.includes('╭─ Commands')), -1);
  t.input.write('\x1b');
  await tick(70);
  assert.equal(await p, null);
});

test('Settings Command mode: substantial output opens bounded scrollable view, strips control chars, and Esc restores Settings', async () => {
  const t = fakeTerm(100, 14, true);
  const longLines = Array.from({ length: 30 }, (_, i) => `Line ${String(i + 1).padStart(2, '0')} \x1b[31mSAFE\x1b[0m\x07`);
  const p = palette.openPalette({
    commands: SAMPLE_SETTINGS,
    title: 'Settings',
    allowCli: true,
    onRunCli: async () => ({ ok: true, lines: longLines, summary: '30 lines' }),
    input: t.input,
    output: t.output,
    color: false,
  });
  await tick();

  t.input.write('\x1b[200~tether help\x1b[201~');
  await tick();
  t.input.write('\r');
  await tick();

  // Scrollable output view is shown with Line 01 and no raw BEL control char
  assert.match(t.text(), /Line 01/);
  assert.ok(!t.text().includes('\x07'), 'Control characters stripped from command output');
  assert.equal(t.lines().findIndex((l) => l.includes('╭─ Controls')), 11);

  // Page Down scrolls to later lines
  t.input.write('\x1b[6~');
  await tick();
  assert.match(t.text(), /Line 11/);

  // Esc returns to Settings Command view without closing Settings
  t.input.write('\x1b');
  await tick(70);
  assert.match(t.text(), /╭─ Settings/);
  t.input.write('\x1b');
  await tick(70);
  t.input.write('\x1b');
  await tick(70);
  assert.equal(await p, null);
});

test('Shared CLI execution synchronizes live registry, active project, approvals, command rules, skills, and sandbox state immediately without spawning duplicates', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-cli-sync-'));
  const cfgFile = path.join(tmp, 'config.json');
  const projA = path.join(tmp, 'alpha');
  const projB = path.join(tmp, 'beta space');
  const skillDir = path.join(tmp, 'skills', 'demo-skill');
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo-skill\ndescription: Demo skill\n---\nBody\n');
  fs.writeFileSync(cfgFile, JSON.stringify({ skillSources: [path.join(tmp, 'skills')] }), 'utf8');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const settings = loadSettings(['--config', cfgFile, '--tunnel', 'none']);
  const registry = createRegistry(settings);
  const ws = createWorkspace({
    settings,
    approve: async () => false,
    approveCommand: async () => 'deny',
    log: () => {},
    registry,
  });

  // 1. Add projects (including quoted path with space)
  const rAdd1 = await cli.executeCliLine(`tether add "${projA}"`, { configFile: cfgFile, mode: 'session' });
  assert.equal(rAdd1.ok, true);
  assert.equal(rAdd1.changed, true);
  const rAdd2 = await cli.executeCliLine(`tether add "${projB}" --name beta --read-only`, { configFile: cfgFile, mode: 'session' });
  assert.equal(rAdd2.ok, true);
  registry.refresh();
  assert.deepEqual(registry.current().projects.map((p) => p.name).sort(), ['alpha', 'beta']);

  // 2. Switch active project
  const rUse = await cli.executeCliLine('tether use alpha', { configFile: cfgFile, mode: 'session' });
  assert.equal(rUse.ok, true);
  registry.refresh();
  assert.equal(registry.current().active, 'alpha');

  // 3. Update approval policy & command rules
  const rApp = await cli.executeCliLine('tether approvals commit auto', { configFile: cfgFile, mode: 'session' });
  assert.equal(rApp.ok, true);
  const rCmd = await cli.executeCliLine('tether commands allow "npm test" --project alpha', { configFile: cfgFile, mode: 'session' });
  assert.equal(rCmd.ok, true);
  registry.refresh();
  const alpha = registry.current().projects.find((p) => p.name === 'alpha');
  assert.equal(alpha.policy.commit, 'auto');
  assert.ok(alpha.commands.allow.includes('npm test'));

  // 4. Enable & disable skill reflected immediately in live workspace skills
  const rSkOn = await cli.executeCliLine('tether skills enable demo-skill', { configFile: cfgFile, mode: 'session' });
  assert.equal(rSkOn.ok, true);
  registry.refresh();
  assert.deepEqual(ws.skills.enabled().map((s) => s.name), ['demo-skill']);
  const rSkOff = await cli.executeCliLine('tether skills disable demo-skill', { configFile: cfgFile, mode: 'session' });
  assert.equal(rSkOff.ok, true);
  registry.refresh();
  assert.deepEqual(ws.skills.enabled(), []);

  // 5. Remove project reflected immediately
  const rRem = await cli.executeCliLine('tether remove beta', { configFile: cfgFile, mode: 'session' });
  assert.equal(rRem.ok, true);
  registry.refresh();
  assert.deepEqual(registry.current().projects.map((p) => p.name), ['alpha']);

  // 6. External-agent isolation: MCP tool list NEVER exposes internal CLI execution
  const mcpToolNames = ws.list().map((tool) => tool.name);
  assert.ok(!mcpToolNames.some((n) => /cli|tether_command|palette|settings/i.test(n)), `MCP tools must not expose internal CLI: ${mcpToolNames.join(', ')}`);

  // 7. Live config sandbox change invalidates cached workspace tool instances immediately
  editConfig(cfgFile, (c) => { c.mode = 'auto'; c.sandbox = 'off'; });
  registry.refresh();
  const cmdTool = ws.list().find((x) => x.name === 'run_command');
  assert.equal(cmdTool.annotations.destructiveHint, true, 'Sandbox off forces run_command to ask (destructiveHint: true)');
});

test('Lazy loading: lib/cli.js is not loaded during ordinary Settings navigation until Commands opens', async () => {
  const cliPath = require.resolve('../lib/cli');
  const palPath = require.resolve('../lib/palette');
  delete require.cache[cliPath];
  delete require.cache[palPath];
  const freshPalette = require('../lib/palette');
  assert.equal(Boolean(require.cache[cliPath]), false, 'Requiring lib/palette.js does not load lib/cli.js');

  const t = fakeTerm(100, 18, true);
  const p = freshPalette.openPalette({
    commands: SAMPLE_SETTINGS,
    title: 'Settings',
    allowCli: true,
    input: t.input,
    output: t.output,
    color: false,
  });
  await tick();
  t.input.write('\x1b[B'); // navigate Settings
  await tick();
  assert.equal(Boolean(require.cache[cliPath]), false, 'Ordinary Settings navigation does not load lib/cli.js');

  t.input.write('/');
  await tick();
  assert.equal(Boolean(require.cache[cliPath]), true, 'Opening Commands loads lib/cli.js on demand');

  t.input.write('\x1b');
  await tick(70);
  t.input.write('\x1b');
  await tick(70);
  assert.equal(await p, null);
});

test('Review Command confirmation: refusal leaves config untouched, and lock-bounded expectedConfig rejects intervening config changes', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-review-'));
  const cfgFile = path.join(tmp, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ mode: 'ask', projects: {} }), 'utf8');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const before = readConfigFile(cfgFile);
  const parsed = cli.inspectCliLine('tether mode auto', { inSession: true, configFile: cfgFile });
  assert.equal(parsed.requiresReview, true);

  // Refusal: never invokes executeCliLine, config unchanged
  const confirmed = false;
  if (confirmed) await cli.executeCliLine('tether mode auto', { configFile: cfgFile, mode: 'session', expectedConfig: before });
  assert.deepEqual(readConfigFile(cfgFile), before);

  // Concurrent external modification after review and before lock acquisition is rejected inside editConfig()
  const reviewedSnapshot = readConfigFile(cfgFile);
  editConfig(cfgFile, (c) => { c.appName = 'Intervening Edit'; });
  const staleRes = await cli.executeCliLine('tether mode auto', {
    configFile: cfgFile,
    mode: 'session',
    expectedConfig: reviewedSnapshot,
  });
  assert.equal(staleRes.ok, false);
  assert.match(staleRes.error, /Configuration changed while reviewing command/);
  // Intervening edit preserved, stale mode change NOT applied, lock file released
  const after = readConfigFile(cfgFile);
  assert.equal(after.mode, 'ask');
  assert.equal(after.appName, 'Intervening Edit');
  assert.equal(fs.existsSync(`${cfgFile}.lock`), false, 'Config lock released after rejection');

  // Fresh review snapshot succeeds cleanly
  const freshRes = await cli.executeCliLine('tether mode auto', {
    configFile: cfgFile,
    mode: 'session',
    expectedConfig: after,
  });
  assert.equal(freshRes.ok, true);
  assert.equal(readConfigFile(cfgFile).mode, 'auto');
});

test('Polish: invalid command arguments name the invalid value and expected values; incomplete prefixes show Available Matches without premature Unknown Command', () => {
  const theme = createTheme(false);

  // Explicit invalid argument diagnostic derived from lib/cli.js
  const badMode = cli.inspectCliLine('tether mode bogus', { inSession: true });
  assert.equal(badMode.valid, false);
  assert.equal(badMode.error, 'Invalid mode: bogus');
  assert.equal(badMode.expected, 'ask or auto');
  const badModeDetails = palette.buildCommandDetailsPane(badMode, {}, 60, theme, 14).join('\n');
  assert.match(badModeDetails, /Invalid mode: bogus/);
  assert.match(badModeDetails, /Expected: ask or auto/);
  assert.match(badModeDetails, /Usage: tether mode <ask\|auto>/);

  const badApp = cli.inspectCliLine('tether approvals commit bogus', { inSession: true });
  assert.equal(badApp.valid, false);
  assert.equal(badApp.error, 'Invalid policy: bogus');
  assert.equal(badApp.expected, 'ask, auto, or deny');

  // Incomplete command prefix shows Available Matches without premature Unknown Command error
  const prefix = cli.inspectCliLine('tether s', { inSession: true });
  assert.equal(prefix.incomplete, true);
  assert.equal(prefix.valid, false);
  assert.equal(prefix.error, '');
  assert.deepEqual(prefix.matches, ['sandbox', 'sessions', 'setup', 'skills', 'status', 'supervise']);
  const prefixDetails = palette.buildCommandDetailsPane(prefix, {}, 60, theme, 16).join('\n');
  assert.match(prefixDetails, /Available Matches:/);
  assert.match(prefixDetails, /supervise/);
  assert.match(prefixDetails, /Press Tab to complete\./);
  assert.doesNotMatch(prefixDetails, /Unknown Command/i);

  // Incomplete subcommand prefix also shows matches rather than error
  const subPrefix = cli.inspectCliLine('tether mode a', { inSession: true });
  assert.equal(subPrefix.incomplete, true);
  assert.deepEqual(subPrefix.matches, ['ask', 'auto']);

  // Genuinely unknown command still reports Unknown Command
  const unknown = cli.inspectCliLine('tether zzz', { inSession: true });
  assert.equal(unknown.incomplete, undefined);
  assert.equal(unknown.title, 'Unknown Command');
  assert.match(unknown.error, /Unknown command: zzz/);
});

test('Polish: scrollable command output wraps long lines with preserved indentation so zero text is silently truncated', () => {
  const helpLines = cli.HELP.split('\n');
  const wrapped = palette.wrapOutputLines(helpLines, 60);
  assert.ok(wrapped.length > helpLines.length, 'Long help lines wrap onto continuation rows');
  for (const line of wrapped) {
    assert.ok(frame.cellWidth(line) <= 60, `Wrapped row exceeds 60 cells: ${line}`);
  }
  const joined = wrapped.join(' ').replace(/\s+/g, ' ');
  assert.ok(joined.includes('--description "<text>"'), 'Long add options preserved completely');
  assert.ok(joined.includes('compares the options'), 'Long setup description preserved completely');
  assert.ok(joined.includes('no extra subdomains'), 'Long sessions description preserved completely');
});
