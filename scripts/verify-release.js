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
    // Verify installed shared CLI engine and Settings Commands surface load and evaluate cleanly from the installed prefix.
    const cliEntry = path.join(pkg, 'lib', 'cli.js');
    const palEntry = path.join(pkg, 'lib', 'palette.js');
    delete require.cache[require.resolve(cliEntry)];
    delete require.cache[require.resolve(palEntry)];
    const installedCli = require(cliEntry);
    const installedPalette = require(palEntry);
    const parsed = installedCli.inspectCliLine('tether commands allow "npm test" --project demo', { inSession: true });
    assert.equal(parsed.valid, true);
    assert.equal(parsed.requiresReview, true);
    const prefixCheck = installedCli.inspectCliLine('tether s', { inSession: true });
    assert.equal(prefixCheck.incomplete, true);
    assert.ok(prefixCheck.matches.includes('status'));
    assert.equal(installedPalette.CLI_PREFIX, 'tether ');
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
    check(false);
    await install(archive);
    check(false);
    await uninstall();
    await install(archive, true);
    check(win);
    await uninstall();
    console.log('local, reinstall, disabled, uninstall OK');
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    await install('http://127.0.0.1:' + server.address().port + '/latest/tether.tgz');
    check(false);
    console.log('redirected remote OK');
    if (cli) return;
    const options = { currentRoot: pkg, currentVersion: version, tmpRoot: root,
      downloadAsset: (url, dest) => fs.copyFileSync(url.endsWith('.tgz') ? archive : path.join(dir, 'SHA256SUMS.txt'), dest) };
    const updated = await safeInstallRelease(version, options);
    assert.ok(updated.ok, JSON.stringify(updated));
    check(false);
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
    check(false);
    console.log('live replacement and induced partial-install rollback OK');
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
}
verify(process.argv[2], process.argv[3]).catch(error => { console.error(error); process.exitCode = 1; });
