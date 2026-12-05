'use strict';
// The guided setup, with cloudflared replaced by a fake so no Cloudflare account is touched.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { provisionCloudflare, chooseSubdomain, runSetup } = require('../lib/setup');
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
  assert.strictEqual(await chooseSubdomain('example.com', { say, ask: answers('') }), 'gemini');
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
  const t = await provisionCloudflare({ cloudflared: 'c', run: ok.run, say: () => {}, ask: answers('example.com', '1', 'gemini.example.com'), home: home2 });
  assert.strictEqual(t.hostname, 'gemini.example.com');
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
