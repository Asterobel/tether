'use strict';
// Run against a local archive only. All prefixes, credentials and caches are disposable.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const assert = require('node:assert/strict');
const { execFile, spawnSync } = require('node:child_process');
const exec = require('node:util').promisify(execFile);
const { safeInstallRelease, sha256File, stagedPackageDir, validateInstallDir } = require('../lib/update');
const { version } = require('../package.json');

async function verify(dir, cli) {
  const archive = path.resolve(dir, 'tether-' + version + '.tgz');
  const hash = sha256File(archive);
  assert.equal(sha256File(path.join(dir, 'tether.tgz')), hash);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-artifact-'));
  const prefix = path.join(root, 'test ü');
  const pkg = stagedPackageDir(prefix);
  const server = http.createServer((req, res) => {
    if (req.url === '/latest/tether.tgz') {
      res.writeHead(302, { location: '/version/tether.tgz' });
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    fs.createReadStream(archive).pipe(res);
  });
  const win = process.platform === 'win32';
  const npm = async (...args) => {
    const opts = { cwd: root, windowsHide: true, timeout: 45000 };
    if (cli) return exec(process.execPath, [path.resolve(cli), ...args], opts);
    if (!win) return exec('npm', args, opts);
    const env = { ...process.env };
    const vars = args.map((arg, i) => {
      env['ARG' + i] = arg;
      return '"%ARG' + i + '%"';
    });
    return exec('cmd.exe', ['/d', '/v:off', '/c', 'npm.cmd ' + vars.join(' ')],
      { ...opts, env, windowsVerbatimArguments: true });
  };
  const check = disabled => {
    assert.ok(validateInstallDir(pkg, version).ok);
    const bin = win ? 'tether.cmd' : path.join(prefix, 'bin', 'tether');
    if (win) assert.equal(fs.existsSync(path.join(prefix, 'tether.ps1')), disabled);
    for (const flag of ['--version', '-v', '--help', 'status']) {
      const run = spawnSync(win ? 'cmd.exe' : bin, win ? ['/d', '/c', bin, flag] : [flag],
        { cwd: prefix, encoding: 'utf8', timeout: 10000 });
      assert.equal(run.status, 0, run.stderr);
      if (flag === '--version' || flag === '-v') assert.equal(run.stdout.trim(), version);
      if (flag === 'status') assert.ok(run.stdout.includes(version), run.stdout);
    }
    // Verify installed runtime modules, MCP efficiency features, usage reporting, notifications, and font detection in isolation.
    const loadInstalled = (rel) => {
      const full = path.join(pkg, rel);
      delete require.cache[require.resolve(full)];
      return require(full);
    };
    const installedCli = loadInstalled(path.join('lib', 'cli.js'));
    const installedPalette = loadInstalled(path.join('lib', 'palette.js'));
    const installedFonts = loadInstalled(path.join('lib', 'fonts.js'));
    const installedOutput = loadInstalled(path.join('lib', 'output.js'));
    const installedUsage = loadInstalled(path.join('lib', 'usage.js'));
    const installedNotify = loadInstalled(path.join('lib', 'notify.js'));
    const installedJail = loadInstalled(path.join('lib', 'jail.js'));
    const installedTools = loadInstalled(path.join('lib', 'tools.js'));
    const installedConfig = loadInstalled(path.join('lib', 'config.js'));

    // CLI & Settings Commands compatibility (including security-gated usage --reset)
    const parsed = installedCli.inspectCliLine('tether commands allow "npm test" --project demo', { inSession: true });
    assert.equal(parsed.valid, true);
    assert.equal(parsed.requiresReview, true);
    const usageRead = installedCli.inspectCliLine('tether usage --tools --session', { inSession: true });
    assert.equal(usageRead.valid, true);
    assert.equal(usageRead.category, 'read');
    const usageReset = installedCli.inspectCliLine('tether usage --reset', { inSession: true });
    assert.equal(usageReset.valid, true);
    assert.equal(usageReset.category, 'security');
    const prefixCheck = installedCli.inspectCliLine('tether s', { inSession: true });
    assert.equal(prefixCheck.incomplete, true);
    assert.ok(prefixCheck.matches.includes('status'));
    assert.equal(installedPalette.CLI_PREFIX, 'tether ');

    // Font detection (purely isolated read-only check; never modifies host fonts or terminal config)
    const fontSupport = installedFonts.detectNerdFontSupport({ force: true, env: { TERM_PROGRAM: 'dumb' } });
    assert.equal(typeof fontSupport.supported, 'boolean');
    assert.equal(installedFonts.resolveIconStyle('ascii', { supported: true }), 'ascii');

    // Notification scope isolation
    const nc = installedNotify.createNotificationCenter();
    nc.show('Home intact', { scope: 'home', ttlMs: Infinity });
    const scope = nc.createScope('settings');
    scope.show('Settings only', { ttlMs: 1000 });
    assert.equal(nc.get().text, 'Home intact');
    scope.dispose();
    nc.close();

    // Isolated fixture: batched read_file, revision-aware if_rev skip/diff, outline, batched edit_file, compact output & task_status retrieval, usage tracking
    const fxDir = fs.mkdtempSync(path.join(root, 'mcp-fx-'));
    try {
      fs.writeFileSync(path.join(fxDir, 'a.js'), 'function a() {\n  return 1;\n}\n');
      fs.writeFileSync(path.join(fxDir, 'b.js'), 'function b() {\n  return 2;\n}\n');
      const metricsPath = path.join(fxDir, 'metrics.json');
      const usage = installedUsage.createUsageTracker({ sessionId: 'verify', file: metricsPath, persist: true, flushIntervalMs: 0 });
      const shared = { jobs: new Map(), jobSeq: 0, running: null };
      const tools = installedTools.createTools({
        jail: installedJail.createJail(fxDir, installedConfig.BASE_DENY),
        config: { ...installedConfig.SETTING_DEFAULTS, policy: { edit: 'auto', task: 'auto', command: 'auto' } },
        approve: async () => true,
        log: () => {},
        shared,
        usage,
        label: 'fx',
      });
      // Synchronously verify output summarization + bounded store
      const sum = installedOutput.summarizeExecution({
        kind: 'Task', name: 'npm:test', exitCode: 0, durationSec: '0.5',
        output: [...Array.from({ length: 40 }, (_, i) => `✔ t${i}`), 'ℹ tests 40', 'ℹ pass 40', 'ℹ fail 0'].join('\n'),
        outputId: 'job1',
      });
      assert.equal(sum.summarized, true);
      assert.ok(sum.text.includes('Tests: 40 | Passed: 40 | Failed: 0'));
      return { tools, usage, shared, fxDir, metricsPath, installedCli, installedUsage };
    } catch (e) {
      fs.rmSync(fxDir, { recursive: true, force: true });
      throw e;
    }
  };
  const checkAsync = async (disabled) => {
    const ctx = check(disabled);
    try {
      const { tools, usage, shared, fxDir, metricsPath, installedCli } = ctx;
      const rBatch = await tools.call('read_file', { files: [{ path: 'a.js' }, { path: 'b.js' }] });
      assert.equal(Boolean(rBatch.isError), false);
      assert.equal(rBatch.meta.ops, 2);
      const revA = /a\.js \([^)]*rev=([0-9a-f]{12})/.exec(rBatch.text)[1];
      const rSkip = await tools.call('read_file', { path: 'a.js', if_rev: revA });
      assert.equal(rSkip.meta.unchangedReadSkips, 1);
      const rOut = await tools.call('read_file', { path: 'a.js', outline: true });
      assert.ok(rOut.text.includes('function a()'));
      const eBatch = await tools.call('edit_file', {
        edits: [
          { path: 'a.js', old_text: 'return 1;', new_text: 'return 10;', if_rev: revA },
          { path: 'b.js', old_text: 'return 2;', new_text: 'return 20;' },
        ],
      });
      assert.equal(Boolean(eBatch.isError), false);
      assert.equal(eBatch.meta.ops, 2);
      const stored = shared.outputs.put('line1\nWARN: check\nline3', { scope: JSON.stringify(['local', 'fx', fs.realpathSync.native(fxDir)]), label: 'test', originAction: 'diff', readOnlyAllowed: true });
      const slice = await tools.call('task_status', { job_id: stored.id, query: 'WARN' });
      assert.equal(Boolean(slice.isError), false);
      assert.ok(slice.text.includes('WARN: check'));
      usage.recordProtocol({ method: 'tools/call', requestBytes: 100, responseBytes: 250 });
      usage.recordToolCall({ name: 'read_file', ok: true, requestBytes: 100, responseBytes: 250, ops: 2 });
      assert.equal(usage.flush(), true);
      const uRes = await installedCli.executeCliLine('tether usage --json', { metricsFile: metricsPath, mode: 'cli' });
      assert.equal(uRes.ok, true);
      const uData = JSON.parse(uRes.lines.join('\n'));
      assert.equal(uData.measured.batchCallsSaved, 1);
      // Verify CLI `tether usage --json` executes from installed launcher cleanly
      const bin = win ? 'tether.cmd' : path.join(prefix, 'bin', 'tether');
      const uRun = spawnSync(win ? 'cmd.exe' : bin, win ? ['/d', '/c', bin, 'usage', '--json'] : ['usage', '--json'],
        { cwd: prefix, encoding: 'utf8', timeout: 10000 });
      assert.equal(uRun.status, 0, uRun.stderr);
      assert.ok(JSON.parse(uRun.stdout).measured);
    } finally {
      fs.rmSync(ctx.fxDir, { recursive: true, force: true });
    }
  };
  try {
    process.env.TETHER_HOME = path.join(root, 'state');
    process.env.npm_config_cache = path.join(root, 'cache');
    const v = (await npm('-v')).stdout.trim();
    console.log('npm', v, hash);
    const install = (src, disabled = false) => npm('install', '-g', '--prefix', prefix,
      src.startsWith('http:') ? '--allow-remote=root' : '--allow-file=root',
      disabled ? '--ignore-scripts' : '--allow-scripts=' + src, src);
    const uninstall = async () => {
      await npm('uninstall', '-g', '--prefix', prefix, 'tether');
      assert.ok(!fs.existsSync(pkg));
    };
    await install(archive);
    await checkAsync(false);
    await install(archive);
    await checkAsync(false);
    await uninstall();
    await install(archive, true);
    await checkAsync(win);
    await uninstall();
    console.log('local, reinstall, disabled, uninstall OK');
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    await install('http://127.0.0.1:' + server.address().port + '/latest/tether.tgz');
    await checkAsync(false);
    console.log('redirected remote OK');
    if (cli) return;
    const options = { currentRoot: pkg, currentVersion: version, tmpRoot: root,
      downloadAsset: (url, dest) => fs.copyFileSync(url.endsWith('.tgz') ? archive : path.join(dir, 'SHA256SUMS.txt'), dest) };
    const updated = await safeInstallRelease(version, options);
    assert.ok(updated.ok, JSON.stringify(updated));
    await checkAsync(false);
    if (win) {
      // Reproduce npm reporting success without staging files. Run real npm for recovery and live install.
      const { runInstall } = require('../lib/update');
      const phases = [];
      const recovered = await safeInstallRelease(version, { ...options,
        probe(dir, expected) {
          const cli = spawnSync(process.execPath, [path.join(dir, 'tether.js'), '--version'], { encoding: 'utf8', timeout: 10000 });
          return cli.status === 0 && cli.stdout.trim() === expected;
        },
        run(command, info) {
          phases.push(info.phase);
          return info.phase === 'stage' ? { status: 0 } : runInstall(command, info);
        },
      });
      assert.ok(recovered.ok, JSON.stringify(recovered));
      assert.deepEqual(phases, ['stage', 'stage-local', 'live']);
      await checkAsync(false);
      console.log('Windows missing stage recovery OK');
    }
    const failed = await safeInstallRelease(version, { ...options, run(command, info) {
      const result = spawnSync(command, { shell: true, cwd: root, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      if (info.phase === 'live') {
        fs.unlinkSync(path.join(pkg, 'lib', 'screen.js'));
        fs.unlinkSync(path.join(prefix, win ? 'tether.cmd' : 'bin/tether'));
      }
      return result;
    } });
    assert.ok(!failed.ok && failed.restored, JSON.stringify(failed));
    await checkAsync(false);
    console.log('live replacement and induced partial-install rollback OK');
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
}
verify(process.argv[2], process.argv[3]).catch(error => { console.error(error); process.exitCode = 1; });
