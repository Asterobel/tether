'use strict';
require('./_env');
// The guided setup, with cloudflared replaced by a fake so no Cloudflare account is touched.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { provisionCloudflare, chooseSubdomain, runSetup, detectDomain, chooseCapabilities, chooseSkills } = require('../lib/setup');
const { cloudflareConfigYaml } = require('../lib/tunnel');
const { loadSettings } = require('../lib/config');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nb-setup-'));
const answers = (...list) => async () => (list.length ? list.shift() : '');

/** A fake cloudflared: login writes cert.pem; create writes the credential; route dns echoes the CNAME it made. */
function fakeCloudflared(home, { routeFails, cnameUnder } = {}) {
  const calls = [];
  const run = async (cmd, args) => {
    calls.push(args.join(' '));
    if (args[0] === '--version') return { code: 0, stdout: 'cloudflared 1', stderr: '' };
    if (args[1] === 'login') { fs.mkdirSync(path.join(home, '.cloudflared'), { recursive: true }); fs.writeFileSync(path.join(home, '.cloudflared', 'cert.pem'), 'CERT'); return { code: 0, stdout: '', stderr: '' }; }
    const i = args.indexOf('create');
    if (i >= 0) { const cred = args[args.indexOf('--credentials-file') + 1]; fs.writeFileSync(cred, JSON.stringify({ TunnelID: 'tid-123' })); return { code: 0, stdout: JSON.stringify({ id: 'tid-123' }), stderr: '' }; }
    if (args.includes('route')) {
      if (routeFails && !args.includes('--overwrite-dns')) return { code: 1, stdout: '', stderr: 'Failed to add route: code: 1003, reason: An A, AAAA, or CNAME record with that host already exists.' };
      const host = args[args.length - 1];
      return { code: 0, stdout: '', stderr: `INF Added CNAME ${cnameUnder ? `${host}.${cnameUnder}` : host} which will route to this tunnel tunnelID=tid-123` };
    }
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };
  return { run, calls };
}

test('subdomain menu: suggestions, custom, and typed names', async () => {
  const say = () => {};
  assert.strictEqual(await chooseSubdomain('example.com', { say, ask: answers('') }), 'tether');
  assert.strictEqual(await chooseSubdomain('example.com', { say, ask: answers('2') }), 'neon');
  assert.strictEqual(await chooseSubdomain('example.com', { say, ask: answers('5', 'bad name!', 'code.example.com') }), 'code');
  assert.strictEqual(await chooseSubdomain('example.com', { say, ask: answers('9', 'tools') }), 'tools');
});

test('cloudflare: login, create, route, then the login certificate is removed', async () => {
  const home = tmp();
  const { run, calls } = fakeCloudflared(home);
  const t = await provisionCloudflare({ cloudflared: 'cloudflared', run, say: () => {}, ask: answers('example.com', '3'), home });
  assert.strictEqual(t.hostname, 'mcp.example.com');
  assert.strictEqual(t.id, 'tid-123');
  assert.ok(fs.existsSync(t.credentialsFile));
  assert.ok(!fs.existsSync(path.join(home, '.cloudflared', 'cert.pem')), 'account-wide certificate deleted');
  assert.ok(calls.some((c) => c.startsWith('tunnel login')));
  assert.ok(calls.some((c) => / route dns tid-123 mcp\.example\.com$/.test(c)));
});

test('cloudflare: an existing login is set aside and restored', async () => {
  const home = tmp();
  fs.mkdirSync(path.join(home, '.cloudflared'));
  fs.writeFileSync(path.join(home, '.cloudflared', 'cert.pem'), 'MINE');
  const { run } = fakeCloudflared(home);
  await provisionCloudflare({ cloudflared: 'cloudflared', run, say: () => {}, ask: answers('example.com', ''), home });
  assert.strictEqual(fs.readFileSync(path.join(home, '.cloudflared', 'cert.pem'), 'utf8'), 'MINE');
});

test('cloudflare: an existing DNS record is only replaced after typing the hostname', async () => {
  const home = tmp();
  const declined = fakeCloudflared(home, { routeFails: true });
  await assert.rejects(provisionCloudflare({ cloudflared: 'c', run: declined.run, say: () => {}, ask: answers('example.com', '1', ''), home }), /Left the existing DNS record/);
  assert.ok(!declined.calls.some((c) => c.includes('--overwrite-dns')));
  const home2 = tmp();
  const ok = fakeCloudflared(home2, { routeFails: true });
  const t = await provisionCloudflare({ cloudflared: 'c', run: ok.run, say: () => {}, ask: answers('example.com', '1', 'tether.example.com'), home: home2 });
  assert.strictEqual(t.hostname, 'tether.example.com');
  assert.ok(ok.calls.some((c) => c.includes('--overwrite-dns')));
});

test('cloudflare: clicking a different domain in the browser is caught', async () => {
  const home = tmp();
  const { run } = fakeCloudflared(home, { cnameUnder: 'other.net' });
  await assert.rejects(provisionCloudflare({ cloudflared: 'c', run, say: () => {}, ask: answers('example.com', '1'), home }), /was not example\.com/);
  assert.ok(!fs.existsSync(path.join(home, '.cloudflared', 'cert.pem')));
});

test('ingress only routes the chosen hostname to the bridge', () => {
  const y = cloudflareConfigYaml({ id: 'tid', credentialsFile: 'C:\\x\\t.json', hostname: 'gemini.example.com', port: 8787 });
  assert.match(y, /hostname: "gemini\.example\.com"\n {4}service: "http:\/\/127\.0\.0\.1:8787"/);
  assert.match(y, /- service: http_status:404/);
  assert.match(y, /credentials-file: "C:\\\\x\\\\t\.json"/);
});

test('wizard: shares a folder and saves the cloudflare tunnel; settings then validate', async () => {
  const home = tmp();
  const cfgFile = path.join(tmp(), 'config.json');
  const project = tmp();
  const { run } = fakeCloudflared(home);
  // runSetup uses the real home for the certificate path, so drive provisioning through its pieces instead:
  // share a folder via the wizard (step 1), pick the quick tunnel (step 2), then save a provisioned tunnel.
  await runSetup({ configFile: cfgFile, run, io: { say: () => {}, ask: answers('1', project, '1') } });
  let cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  assert.strictEqual(Object.values(cfg.projects)[0].path, path.resolve(project));
  assert.strictEqual(cfg.tunnel, 'quick');
  const t = await provisionCloudflare({ cloudflared: 'c', run, say: () => {}, ask: answers('example.com', '2'), home });
  cfg = { ...cfg, tunnel: 'cloudflare', publicUrl: `https://${t.hostname}`, cloudflareTunnel: { id: t.id, credentialsFile: t.credentialsFile } };
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  const s = loadSettings(['--config', cfgFile]);
  assert.strictEqual(s.publicUrl, 'https://neon.example.com');
  fs.rmSync(t.credentialsFile);
  assert.throws(() => loadSettings(['--config', cfgFile]), /credential is missing/);
});

const ZONE = 'a'.repeat(32);
const certFor = (zoneID) => `-----BEGIN ARGO TUNNEL TOKEN-----
${Buffer.from(JSON.stringify({ zoneID, accountID: 'b'.repeat(32), apiToken: 'tok' })).toString('base64')}
-----END ARGO TUNNEL TOKEN-----
`;
const zoneApi = (name) => async (url, opts) => {
  assert.strictEqual(url, `https://api.cloudflare.com/client/v4/zones/${ZONE}`);
  assert.strictEqual(opts.headers.Authorization, 'Bearer tok');
  return { json: async () => ({ success: true, result: { name } }) };
};

test('the domain picked in the browser is read from the login certificate', async () => {
  const dir = tmp();
  const cert = path.join(dir, 'cert.pem');
  fs.writeFileSync(cert, certFor(ZONE));
  assert.strictEqual(await detectDomain(cert, zoneApi('Example.com')), 'example.com');
  assert.strictEqual(await detectDomain(cert, async () => { throw new Error('offline'); }), null);
  fs.writeFileSync(cert, 'CERT');
  assert.strictEqual(await detectDomain(cert, zoneApi('example.com')), null);
});

test('cloudflare (terminal): log in first, R reopens the domain page, domain detected, no domain question', async () => {
  const home = tmp();
  const opened = [];
  const fake = fakeCloudflared(home);
  const run = async (cmd, args, opts = {}) => {
    if (args[1] === 'login') {
      opts.onOutput('Please open the following URL and log in with your Cloudflare account:\n\nhttps://dash.cloudflare.com/argotunnel?aud=&callback=https%3A%2F%2Flogin.cloudflareaccess.org%2Fx\n');
      fs.mkdirSync(path.join(home, '.cloudflared'), { recursive: true });
      fs.writeFileSync(path.join(home, '.cloudflared', 'cert.pem'), certFor(ZONE));
      return { code: 0, stdout: '', stderr: '' };
    }
    return fake.run(cmd, args);
  };
  const waitWithKeys = async (promise, keys) => { keys.r(); return promise; };
  const t = await provisionCloudflare({ cloudflared: 'c', run, say: () => {}, ask: answers('', ''), choose: async () => 1, waitWithKeys, open: (u) => opened.push(u), fetchImpl: zoneApi('example.com'), home });
  assert.strictEqual(t.hostname, 'neon.example.com');
  assert.deepStrictEqual(opened, ['https://dash.cloudflare.com/login', 'https://dash.cloudflare.com/argotunnel?aud=&callback=https%3A%2F%2Flogin.cloudflareaccess.org%2Fx']);
  assert.ok(!fs.existsSync(path.join(home, '.cloudflared', 'cert.pem')));
});

test('replacing a link removes the old DNS record (only if it points at the old tunnel) and the old tunnel', async () => {
  const home = tmp();
  const oldCred = path.join(home, 'old.json');
  fs.writeFileSync(oldCred, '{}');
  const fake = fakeCloudflared(home);
  const deleted = [];
  const run = async (cmd, args, opts) => {
    if (args[1] === 'login') { fs.mkdirSync(path.join(home, '.cloudflared'), { recursive: true }); fs.writeFileSync(path.join(home, '.cloudflared', 'cert.pem'), certFor(ZONE)); return { code: 0, stdout: '', stderr: '' }; }
    if (args.includes('delete')) { deleted.push(args[args.length - 1]); return { code: 0, stdout: '', stderr: '' }; }
    return fake.run(cmd, args, opts);
  };
  const api = [];
  const fetchImpl = async (url, opts = {}) => {
    api.push(`${opts.method || 'GET'} ${url.replace(`https://api.cloudflare.com/client/v4/zones/${ZONE}`, '')}`);
    if (/\/dns_records\?/.test(url)) return { json: async () => ({ success: true, result: [{ id: 'other', content: 'someone-else.example.net' }, { id: 'rec1', content: 'old-tid.cfargotunnel.com' }] }) };
    if (opts.method === 'DELETE') return { json: async () => ({ success: true }) };
    return { json: async () => ({ success: true, result: { name: 'example.com' } }) };
  };
  const previous = { hostname: 'gemini.example.com', id: 'old-tid', credentialsFile: oldCred };
  // answers: subdomain menu Enter (tether), "remove old link?" Enter (yes)
  const t = await provisionCloudflare({ cloudflared: 'c', run, say: () => {}, ask: answers('', ''), fetchImpl, home, previous });
  assert.strictEqual(t.hostname, 'tether.example.com');
  assert.deepStrictEqual(api.filter((a) => a.startsWith('DELETE')), ['DELETE /dns_records/rec1']);
  assert.deepStrictEqual(deleted, ['old-tid']);
  assert.ok(!fs.existsSync(oldCred));
});

test('step 1 (terminal): adding a folder moves on to step 2; a rerun leads with Continue and spots a repeat', async () => {
  const cfgFile = path.join(tmp(), 'config.json');
  const ws = tmp();
  fs.mkdirSync(path.join(ws, 'a')); fs.mkdirSync(path.join(ws, 'b')); fs.mkdirSync(path.join(ws, '.hidden'));
  const stop = new Error('stop');
  async function step1(picks, folders) {
    const said = [], menus = [];
    const choose = async (title, items) => { if (/^2\/3/.test(title)) throw stop; menus.push(items.map((i) => i.label)); return picks.shift(); };
    await assert.rejects(runSetup({ configFile: cfgFile, run: fakeCloudflared(tmp()).run, io: { say: (t) => said.push(t), ask: answers(...folders), choose } }), (e) => e === stop);
    return { said: said.join('\n'), menus };
  }
  const first = await step1([1], [ws]);
  assert.deepStrictEqual(first.menus, [['Add project', 'Add workspace']]);
  assert.match(first.said, /Added workspace .* \(2 projects\)/);
  const again = await step1([2], [ws.toUpperCase()]);
  assert.deepStrictEqual(again.menus, [['Continue', 'Add project', 'Add workspace']]);
  assert.match(again.said, /Already shared/);
  assert.strictEqual(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).workspaces.length, 1);
});

test('terminal setup starts at the current folder and waits for Finish Setup to share', { timeout: 8000 }, async t => {
  const { PassThrough } = require('stream');
  const { createTerminalIO } = require('../lib/prompt');
  const cfgFile = path.join(tmp(), 'config.json');
  const input = new PassThrough();
  const output = new PassThrough();
  output.columns = 80; output.rows = 30;
  const term = createTerminalIO({ input, output, color: false });
  t.after(() => term.close());
  let frame = '';
  output.on('data', chunk => { frame = String(chunk); });
  const done = runSetup({ configFile: cfgFile, run: fakeCloudflared(tmp()).run, io: term });
  const wait = async pattern => {
    for (let i = 0; i < 100 && !pattern.test(frame); i++) await new Promise(r => setTimeout(r, 10));
    assert.match(frame, pattern);
  };
  await wait(/File Browser \(\d+\)/);
  assert.match(frame, /Path\s+Size/);
  assert.match(frame, /Continue/);
  assert.ok(frame.includes(path.basename(process.cwd())), 'actual browsed directory appears as selectable root');
  assert.equal(fs.existsSync(cfgFile), false);
  // Select current directory root with Enter, then immediate Tab -> Enter confirms via prioritized Continue focus
  input.write('\r');
  await wait(/Selection \(1\)/);
  input.write('\t');
  await wait(/Enter Continue/);
  input.write('\r');
  await wait(/Share Folders/);
  assert.equal(fs.existsSync(cfgFile), false);
  input.write('\t\r');
  await wait(/Tunnel/);
  input.write('\r');
  await wait(/Review Setup/);
  assert.equal(fs.existsSync(cfgFile), false);
  input.write('\x1b[A\r');
  await done;
  term.close();
  const projects = JSON.parse(fs.readFileSync(cfgFile, 'utf8')).projects;
  assert.deepStrictEqual(Object.values(projects).map((p) => path.resolve(p.path)), [path.resolve(process.cwd())]);
});

test('chooseCapabilities (terminal): Select All, Deselect All, and individual toggles persist cleanly to config.json', async () => {
  const { PassThrough } = require('stream');
  const { createTerminalIO } = require('../lib/prompt');
  const tick = () => new Promise((r) => setTimeout(r, 25));

  // Select all permissions and features.
  const cfg1 = path.join(tmp(), 'config.json');
  fs.writeFileSync(cfg1, JSON.stringify({ mode: 'ask' }));
  {
    const input = new PassThrough();
    const output = new PassThrough();
    output.columns = 120; output.rows = 24;
    const io = createTerminalIO({ input, output, color: false });
    const p = chooseCapabilities({ configFile: cfg1, io });
    await tick();
    input.write('a'); await tick();
    input.write('\r');
    await p;
    io.close();
  }
  const saved1 = JSON.parse(fs.readFileSync(cfg1, 'utf8'));
  assert.strictEqual(saved1.mode, 'auto');
  assert.strictEqual(saved1.approvals, undefined);
  assert.strictEqual(saved1.t3code, undefined);

  // 2. Deselect All ('n' then Enter) sets every permission to ask and disables features & integrations
  {
    const input = new PassThrough();
    const output = new PassThrough();
    output.columns = 120; output.rows = 24;
    const io = createTerminalIO({ input, output, color: false });
    const p = chooseCapabilities({ configFile: cfg1, io });
    await tick();
    input.write('n'); await tick();
    input.write('\r');
    await p;
    io.close();
  }
  const saved2 = JSON.parse(fs.readFileSync(cfg1, 'utf8'));
  assert.strictEqual(saved2.autoTasks, false);
  assert.strictEqual(saved2.hub, false);
  assert.strictEqual(saved2.supervisor, false);
  assert.strictEqual(saved2.activity, false);
  assert.strictEqual(saved2.updateCheck, false);
  assert.strictEqual(saved2.t3code, undefined);
  const { resolvePolicy } = require('../lib/policy');
  const pol2 = resolvePolicy({ mode: saved2.mode, approvals: saved2.approvals });
  for (const k of Object.keys(pol2)) assert.strictEqual(pol2[k], 'ask', `${k} should be ask`);

  // 3. Preserves explicit 'deny' overrides when untouched and toggles individual items accurately
  const cfg3 = path.join(tmp(), 'config.json');
  fs.writeFileSync(cfg3, JSON.stringify({ mode: 'ask', approvals: { push: 'deny' } }));
  {
    const input = new PassThrough();
    const output = new PassThrough();
    output.columns = 120; output.rows = 24;
    const io = createTerminalIO({ input, output, color: false });
    const p = chooseCapabilities({ configFile: cfg3, io });
    await tick();
    // Row 0=Select all, 1=Permissions group, 2=edit, 3=branch, 4=commit -> enable commit
    input.write('jjjj'); await tick();
    input.write(' '); await tick();
    input.write('\r');
    await p;
    io.close();
  }
  const saved3 = JSON.parse(fs.readFileSync(cfg3, 'utf8'));
  assert.strictEqual(saved3.mode, 'ask');
  assert.strictEqual(saved3.approvals.commit, 'auto');
  assert.strictEqual(saved3.approvals.push, 'deny');
});

test('chooseCapabilities (piped): supports "all", "none", comma-separated indices, and Enter to confirm', async () => {
  const cfgFile = path.join(tmp(), 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ mode: 'ask' }));
  await chooseCapabilities({ configFile: cfgFile, io: { say: () => {}, ask: answers('all', '') } });
  let saved = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  assert.strictEqual(saved.mode, 'auto');
  assert.strictEqual(saved.t3code, undefined);

  await chooseCapabilities({ configFile: cfgFile, io: { say: () => {}, ask: answers('none', '1,12', '') } });
  saved = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  assert.strictEqual(saved.t3code, undefined);
  assert.strictEqual(saved.hub, false);
  const { resolvePolicy } = require('../lib/policy');
  const pol = resolvePolicy({ mode: saved.mode, approvals: saved.approvals });
  assert.strictEqual(pol.edit, 'auto');
  assert.strictEqual(pol.commit, 'ask');
});

test('chooseSkills (terminal): supports >30 skills, Select All, Deselect All, search, and persists exact names', async () => {
  const { PassThrough } = require('stream');
  const { createTerminalIO } = require('../lib/prompt');
  const tick = () => new Promise((r) => setTimeout(r, 25));

  const src = tmp();
  for (let i = 1; i <= 35; i++) {
    const name = `skill-${String(i).padStart(2, '0')}`;
    fs.mkdirSync(path.join(src, name));
    fs.writeFileSync(path.join(src, name, 'SKILL.md'), `---\nname: ${name}\ndescription: Desc for ${name}\n---\nbody\n`);
  }
  const cfgFile = path.join(tmp(), 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ skillSources: [src] }));

  // Select All -> all 35 skills saved (no 30-item truncation!)
  {
    const input = new PassThrough();
    const output = new PassThrough();
    output.columns = 120; output.rows = 24;
    const io = createTerminalIO({ input, output, color: false });
    const p = chooseSkills({ configFile: cfgFile, io });
    await tick();
    input.write('a'); await tick();
    input.write('\r');
    await p;
    io.close();
  }
  assert.strictEqual(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).skills.length, 35);

  // Deselect All ('n'), search 'skill-35', select it ('a'), Enter -> only skill-35 saved
  {
    const input = new PassThrough();
    const output = new PassThrough();
    output.columns = 120; output.rows = 24;
    const io = createTerminalIO({ input, output, color: false });
    const p = chooseSkills({ configFile: cfgFile, io });
    await tick();
    input.write('n'); await tick();
    input.write('/'); input.write('skill-35'); await tick();
    input.write('\r'); await tick();
    input.write('a'); await tick();
    input.write('\r');
    await p;
    io.close();
  }
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).skills, ['skill-35']);
});
