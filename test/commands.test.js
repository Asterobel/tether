'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const C = require('../lib/commands');
const { changeCommandRule, resolveProjects, readConfigFile, SETTING_DEFAULTS } = require('../lib/config');

test('parseCommand splits tokens and handles quotes', () => {
  assert.deepEqual(C.parseCommand('git log --oneline'), ['git', 'log', '--oneline']);
  assert.deepEqual(C.parseCommand('git commit -m "a b" \'c d\''), ['git', 'commit', '-m', 'a b', 'c d']);
  assert.deepEqual(C.parseCommand('  echo   ""  x"y z"w '), ['echo', '', 'xy zw']);
  assert.deepEqual(C.parseCommand('C:\\x\\mvn.cmd -v'), ['C:\\x\\mvn.cmd', '-v']);
  assert.deepEqual(C.parseCommand('git log --format="%h & $(x) |"'), ['git', 'log', '--format=%h & $(x) |']); // literal inside quotes
});

test('parseCommand rejects shell syntax with advice', () => {
  for (const bad of ['a && b', 'a || b', 'a ; b', 'a | b', 'a & b', 'a > f', 'a < f', 'a >> f', 'a `x`', 'a $(x)', 'a %PATH%', 'a ^b', 'a !b',
    'a\nb', 'a\rb', 'a "b', "a 'b", 'a\u0000b', 'a\u001b[31m', '', '   ']) {
    assert.throws(() => C.parseCommand(bad), C.CommandError, JSON.stringify(bad));
  }
  assert.throws(() => C.parseCommand('a && b'), /one at a time/);
  assert.throws(() => C.parseCommand(5), /text/);
});

test('rules match exactly or as prefixes, ignoring case, directory and suffix of the program', () => {
  const m = (rule, cmd) => C.ruleMatches(rule, C.parseCommand(cmd));
  assert.ok(m('git log', 'git log'));
  assert.ok(!m('git log', 'git log -1'));
  assert.ok(m('git log *', 'git log'));
  assert.ok(m('git log *', 'git log -1 --oneline'));
  assert.ok(!m('git log *', 'git logx'));
  assert.ok(!m('git log *', 'git'));
  assert.ok(m('mvn test *', 'C:\\x\\MVN.CMD test -q'));
  assert.ok(m('C:\\y\\mvn.bat -v', 'mvn -v'));
  assert.ok(m('Git.exe status', '/usr/bin/git status'));
  assert.ok(!m('git log *', 'git Log')); // arguments are case-sensitive
  assert.ok(!m('git log *', 'git')); 
  assert.ok(!m('*', 'anything'));
  assert.ok(m('echo "*"', 'echo "*"')); // quoted star is literal, exact
  assert.ok(!m('echo "*"', 'echo hi'));
  assert.ok(!m('echo \'*\'', 'echo hi there'));
  assert.ok(C.ruleProblem('*'));
  assert.ok(C.ruleProblem('a && b'));
  assert.ok(C.ruleProblem(''));
  assert.ok(C.ruleProblem(5));
  assert.equal(C.ruleProblem('git log *'), null);
});

test('read-only list: allowed forms and near misses', () => {
  const ro = (cmd) => C.isReadOnly(C.parseCommand(cmd));
  for (const ok of ['git status', 'git status -sb', 'git log --oneline -5', 'git diff HEAD~1', 'git show abc', 'git branch', 'git branch -a', 'git branch -vv --list',
    'git remote -v', 'git rev-parse HEAD', 'node --version', 'npm --version', 'java -version', 'java --version', 'mvn -v', 'mvn --version', 'python --version', 'where git', 'which node']) {
    assert.ok(ro(ok), ok);
  }
  for (const no of ['git branch -D x', 'git branch newname', 'git branch -a x', 'git branch -d', 'git remote add x y', 'git remote', 'git checkout main', 'git push',
    'git diff --output=x.txt', 'git log --out=x', 'git show --ext-diff', 'git diff --no-index a b', 'git -c core.pager=x log', 'node --version x', 'node x.js', 'npm install', 'mvn test']) {
    assert.ok(!ro(no), no);
  }
});

test('built-in deny list', () => {
  const d = (cmd) => !!C.builtinDeny(C.parseCommand(cmd));
  for (const bad of ['cmd /c dir', 'cmd', 'CMD.EXE /k x', 'powershell -Command x', 'powershell -c x', 'pwsh -enc AAAA', 'powershell', 'powershell -NoProfile x', 'powershell -ec x', 'powershell -',
    'bash', 'bash -c x', 'sh -c "x"', 'zsh -lc x', 'wsl ls', 'node -e 1', 'node --eval 1', 'node -p 1', 'node --print=1', 'node -r x -e 1', 'python -c x', 'python3 -Bc x', 'py -c x', 'python -',
    'python -W ignore -c x', 'perl -e 1', 'ruby -e 1', 'php -r x', 'git push --force', 'git push -f', 'git push --force-with-lease', 'git push origin +main', 'git push -uf origin x',
    'git -C . push --force', 'git reset --hard', 'git reset --hard HEAD~1', 'git clean -fd', 'git checkout -- .', 'git checkout .', 'git checkout -f x', 'git restore a.txt',
    'rm -rf x', 'rm -r x', 'rm -fR x', 'rmdir /s x', 'rd /S /q x', 'del /s x', 'format c:', 'shutdown /s', 'reg add x', 'netsh x', 'curl x', 'wget x', 'Invoke-WebRequest x',
    'rm -f x', 'rm --force x', 'del /f x', 'chrome https://example.com', 'msedge.exe --new-window https://x.y', 'explorer https://example.com', 'start https://example.com', 'env bash -c x', 'xargs rm -rf', 'C:\\Windows\\System32\\cmd.exe /c x', 'time git clean -f']) {
    assert.ok(d(bad), bad);
  }
  for (const ok of ['powershell -File build.ps1', 'powershell -NoProfile -ExecutionPolicy Bypass -File x.ps1 -c y', 'bash build.sh', 'sh ./run.sh -c', 'node script.js', 'node script.js -p 80', 'node -r ts-node/register x.js',
    'python x.py', 'python x.py -c conf', 'python -m pytest -c cfg.ini', 'git push', 'git push origin main', 'git reset --soft HEAD~1', 'git checkout main', 'git checkout -b x', 'rm file.txt', 'rm -- -f', 'mvn test', 'explorer .', 'chrome page.html', 'git commit -m x']) {
    assert.ok(!d(ok), ok);
  }
});

test('decide: built-in deny, owner deny, read-only, owner allow, ask', () => {
  const p = C.parseCommand;
  const rules = { allow: ['git *', 'mvn test *', 'node -e *'], deny: ['git status', 'mvn test -Dbad'] };
  assert.equal(C.decide(p('git push --force'), rules), 'deny'); // built-in beats allow
  assert.equal(C.decide(p('node -e 1'), rules), 'deny');
  assert.equal(C.decide(p('git status'), rules), 'deny'); // owner deny beats read-only
  assert.equal(C.decide(p('git status -s'), rules), 'allow'); // read-only
  assert.equal(C.decide(p('mvn test -Dbad'), rules), 'deny');
  assert.equal(C.decide(p('mvn test -q'), rules), 'allow'); // owner allow
  assert.equal(C.decide(p('mvn package'), rules), 'ask');
  assert.equal(C.decide(p('anything')), 'ask');
  assert.equal(C.decide(p('git branch -D x'), {}), 'ask');
});

test('suggested rules, exact rules and dangerous prefixes', () => {
  const p = C.parseCommand;
  assert.equal(C.suggestPrefix(p('mvn -q test')), 'mvn -q *');
  assert.equal(C.suggestPrefix(p('gradle build --info')), 'gradle build *');
  assert.equal(C.suggestPrefix(p('make')), 'make *');
  assert.equal(C.suggestPrefix([]), null);
  // exact rules round-trip, including odd tokens and a literal star
  for (const cmd of ['git commit -m "a b"', 'echo "*"', 'echo "it\'s"', 'x "" y', 'C:\\a b\\p.exe -v', 'echo \'say "hi"\'']) {
    const argv = p(cmd);
    const rule = C.exactRule(argv);
    assert.ok(C.ruleMatches(rule, argv), rule);
    assert.ok(!C.ruleMatches(rule, [...argv, 'extra']), rule);
  }
  for (const rule of ['node *', 'python build.py *', 'py *', 'npx *', 'java -jar *', 'powershell -File *', 'cmd *', 'bash *', 'C:\\x\\Node.exe *', 'env *', 'git *', 'git -c *']) assert.ok(C.dangerousPrefix(rule), rule);
  for (const rule of ['mvn test *', 'git log *', 'gradle build *', 'node build.js', 'python x.py']) assert.ok(!C.dangerousPrefix(rule), rule);
});

test('environment is scrubbed of tokens and secrets', () => {
  const env = C.scrubEnv({ PATH: '/x', HOME: '/h', TETHER_TUNNEL_TOKEN: 'a', NEON_BRIDGE_TUNNEL_TOKEN: 'b', GITHUB_TOKEN: 'c', my_secret: 'd', DB_PASSWORD: 'e', OPENAI_API_KEY: 'f', Api_Key_2: 'g' });
  assert.deepEqual(env, { PATH: '/x', HOME: '/h' });
});

test('batch files go through cmd.exe quoted; unsafe arguments are refused', () => {
  const s = C.buildSpawn('C:\\x\\mvn.cmd', ['-q', 'a b'], 'win32');
  assert.deepEqual(s.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(s.args[3], '""C:\\x\\mvn.cmd" "-q" "a b""');
  assert.equal(s.options.windowsVerbatimArguments, true);
  for (const bad of ['a"b', '%PATH%', 'a^b', 'a&b', 'a|b', 'a<b', 'a>b', 'a!b']) assert.throws(() => C.buildSpawn('x.cmd', [bad], 'win32'), C.CommandError, bad);
  assert.deepEqual(C.buildSpawn('C:\\x\\a.exe', ['a"b%'], 'win32'), { file: 'C:\\x\\a.exe', args: ['a"b%'], options: {} });
});

test('programs resolve from PATH only, never from the working folder', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-cmd-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const ext = process.platform === 'win32' ? '.exe' : '';
  fs.writeFileSync(path.join(bin, `tool${ext}`), '', { mode: 0o755 });
  fs.writeFileSync(path.join(dir, `local${ext}`), '', { mode: 0o755 });
  const env = { PATH: bin, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  assert.ok(C.resolveProgram('tool', dir, env));
  assert.equal(C.resolveProgram('local', dir, env), null);
  assert.ok(C.resolveProgram(`.${path.sep}local`, dir, env)); // an explicit path is allowed (the caller checks where it is)
  assert.equal(C.resolveProgram('missing', dir, env), null);
});

test('Windows App Execution Aliases (stat fails with EACCES, lstat sees a link) resolve as programs', { skip: process.platform !== 'win32' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-alias-'));
  const alias = path.join(dir, 'python.exe');
  const other = path.join(dir, 'broken.exe');
  const { statSync, lstatSync } = fs;
  t.mock.method(fs, 'statSync', (p, ...a) => {
    if (p === alias || p === other) throw Object.assign(new Error('denied'), { code: p === alias ? 'EACCES' : 'ENOENT' });
    return statSync(p, ...a);
  });
  t.mock.method(fs, 'lstatSync', (p, ...a) => (p === alias || p === other ? { isSymbolicLink: () => true } : lstatSync(p, ...a)));
  const env = { PATH: dir, PATHEXT: '.exe' };
  assert.equal(C.resolveProgram('python', dir, env), alias);
  assert.equal(C.resolveProgram('broken', dir, env), null); // only EACCES counts, not a dangling link
});

test('rules are validated and merged: top level plus project, invalid ones skipped and reported', () => {
  assert.deepEqual(C.commandProblems({ allow: ['git log *'], deny: [] }), []);
  assert.equal(C.commandProblems({ allow: ['a && b', 5, '*'], foo: [] }, 'x').length, 4);
  assert.equal(C.commandProblems('nope').length, 1);
  assert.deepEqual(C.mergeCommands({ allow: ['a b', 'bad &&'] }, { allow: ['a b', 'c d'], deny: ['e'] }), { allow: ['a b', 'c d'], deny: ['e'] });

  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-proj-'));
  const cfg = { commands: { allow: ['git log *'] }, projects: { one: { path: folder, commands: { allow: ['mvn test *', 'bad &&'], deny: ['curl *'] } } } };
  const { projects, errors } = resolveProjects(cfg, { ...SETTING_DEFAULTS });
  assert.deepEqual(projects[0].commands, { allow: ['git log *', 'mvn test *'], deny: ['curl *'] });
  assert.equal(projects[0].policy.command, 'ask');
  assert.ok(errors.some((e) => /bad &&/.test(e)));
});

test('changeCommandRule saves into the project or the global list and reads back live', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'tether-proj-'));
  const file = path.join(process.env.TETHER_HOME, 'rules-config.json');
  fs.writeFileSync(file, JSON.stringify({ projects: { one: folder } }));
  assert.equal(changeCommandRule(file, { project: 'ONE', rule: 'mvn test *' }).where, 'one');
  assert.equal(changeCommandRule(file, { project: 'one', rule: 'mvn test *' }).changed, false); // no duplicates
  changeCommandRule(file, { rule: 'git log *' });
  changeCommandRule(file, { project: 'one', list: 'deny', rule: 'curl *' });
  assert.throws(() => changeCommandRule(file, { project: 'nope', rule: 'x y' }), /No project/);
  assert.throws(() => changeCommandRule(file, { rule: 'a && b' }), /Not allowed/);
  const cfg = readConfigFile(file);
  assert.deepEqual(cfg.projects.one.commands, { allow: ['mvn test *'], deny: ['curl *'] });
  assert.deepEqual(cfg.commands, { allow: ['git log *'] });
  assert.deepEqual(resolveProjects(cfg, { ...SETTING_DEFAULTS }).projects[0].commands.allow, ['git log *', 'mvn test *']);
  assert.equal(changeCommandRule(file, { project: 'one', rule: 'mvn test *', remove: true }).changed, true);
  assert.deepEqual(readConfigFile(file).projects.one.commands.allow, []);
});

test('AUTO_BLOCKED: every category is detected, near misses are not', () => {
  const root = path.resolve(os.tmpdir(), 'proj');
  const home = os.homedir();
  const why = (cmd) => C.autoBlockReason(C.parseCommand(cmd), { root, stateDir: path.join(home, '.tether') });
  const q = (...p) => `"${path.join(...p)}"`;
  for (const cmd of ['ssh h', 'scp a b', 'sftp h', 'rsync a b', 'plink h', 'pscp a b', 'putty', 'telnet h', 'nc h 1', 'ncat h 1', 'netcat h 1', 'socat a b', 'ftp h', 'tftp h',
    'npm publish', 'pnpm publish', 'yarn publish', 'yarn npm publish', 'mvn deploy', 'mvn -q clean deploy', 'mvn deploy:deploy-file', 'gradle publish', 'gradlew publishToMavenLocal', 'cargo publish', 'twine upload x',
    'gh pr create', 'docker push a', 'docker login', 'kubectl delete pod x', 'kubectl exec p', 'kubectl port-forward p 1:1', 'helm install a b', 'helm upgrade a b', 'helm uninstall a',
    'terraform apply', 'terraform destroy', 'pulumi up', 'cdk deploy', 'terragrunt apply', 'az login', 'aws s3 cp a b', 'gcloud auth list',
    'git push origin x', 'git remote add o u', 'git remote set-url o u', 'git remote remove o', 'git commit --amend', 'git commit -m x --amend', 'git stash drop', 'git stash clear', 'git config --global a b', 'git config --system a b',
    'cloudflared tunnel', 'ngrok http 80', 'tailscale funnel 80', 'tailscale serve 80',
    `cat ${q(home, '.ssh', 'id_rsa')}`, `cat ${q(home, '.aws', 'credentials')}`, `cat ${q(home, '.azure', 'x')}`, `cat ${q(home, '.config', 'gcloud', 'x')}`, `cat ${q(home, '.kube', 'config')}`,
    `cat ${q(home, '.docker', 'config.json')}`, `cat ${q(home, '.git-credentials')}`, `cat ${q(home, '.netrc')}`, `cat ${q(home, '.npmrc')}`, `cat ${q(home, '.pypirc')}`, `cat ${q(home, '.tether', 'oauth.json')}`,
    `cat ${q(home, 'AppData', 'Roaming', 'Microsoft', 'Credentials', 'x')}`, `cat ${q(home, 'AppData', 'Local', 'Microsoft', 'Credentials', 'x')}`,
    `cat ${q(home, 'AppData', 'Local', 'Google', 'Chrome', 'User Data', 'Default', 'Login Data')}`, `cat ${q(home, 'AppData', 'Local', 'Microsoft', 'Edge', 'User Data', 'Default', 'x')}`,
    `cat ${q(home, 'AppData', 'Roaming', 'Mozilla', 'Firefox', 'Profiles', 'x.default', 'logins.json')}`, `cat ${q(home, 'other', '.env')}`, `cat ${q(home, 'x', '.env.production')}`,
    'cat ../.env', 'tool --file=~/.ssh/id_rsa',
    'tool --insecure', 'tool --no-verify', 'tool --no-verify-ssl', 'tool --dangerously-skip-permissions', 'tool --yes-always', 'tool --unsafe-perm', 'tool --allow-root', 'tool --disable-sandbox', 'tool --no-sandbox',
    'rm ../x', `rm ${q(home, 'x')}`, 'rm .', 'rm *', 'del *', 'del *.*', 'rd ..', 'rmdir ../x', 'erase ..\\x', 'shred ../x', 'srm ../x']) {
    assert.ok(why(cmd), cmd);
  }
  for (const cmd of ['git status', 'git commit -m x', 'git remote -v', 'git stash', 'git config user.name x', 'npm test', 'npm run build', 'mvn test', 'gradle build', 'kubectl get pods', 'helm list', 'terraform plan',
    'docker ps', 'tailscale status', 'cargo build', 'twine check x', 'cat .env', 'cat src/.env.local', 'tool --verbose', 'rm src/a.txt', 'rm a.txt b.txt', 'del src\\*', 'node build.js', 'cat .ssh/x', `cat ${q(root, 'a', '.env')}`]) {
    assert.equal(why(cmd), null, cmd);
  }
  assert.ok(C.AUTO_BLOCKED.length >= 7);
});
