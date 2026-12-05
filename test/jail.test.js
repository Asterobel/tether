'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createJail, globToRegExp } = require('../lib/jail');
const { BASE_DENY } = require('../lib/config');

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-jail-'));
  fs.mkdirSync(path.join(root, 'src/a'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/a/x.txt'), 'x');
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1');
  fs.mkdirSync(path.join(root, '.git'));
  fs.writeFileSync(path.join(root, '.git/config'), '[core]');
  fs.mkdirSync(path.join(root, 'private'));
  fs.writeFileSync(path.join(root, 'private/notes.txt'), 'n');
  return root;
}

test('globs: ** spans folders, * stays in one segment', () => {
  assert.ok(globToRegExp('**/.env').test('.env'));
  assert.ok(globToRegExp('**/.env').test('a/b/.env'));
  assert.ok(!globToRegExp('*.txt').test('a/b.txt'));
  assert.ok(globToRegExp('src/**').test('src/a/b'));
});

test('paths inside the project resolve; outside paths are refused', () => {
  const root = project();
  const jail = createJail(root, [...BASE_DENY, 'private']);
  assert.strictEqual(jail.resolve('src/a/x.txt').rel, 'src/a/x.txt');
  assert.strictEqual(jail.resolve('src/../src/a/x.txt').rel, 'src/a/x.txt');
  assert.strictEqual(jail.resolve('new/file.txt').rel, 'new/file.txt'); // not yet existing is fine
  for (const bad of ['../outside.txt', '..', path.resolve(root, '..', 'x'), os.homedir(), '', 'a\0b']) {
    assert.throws(() => jail.resolve(bad), /outside|Invalid/, bad);
  }
});

test('deny list covers files, folders and everything below them', () => {
  const root = project();
  const jail = createJail(root, [...BASE_DENY, 'private']);
  assert.throws(() => jail.resolve('.env'), /deny list/);
  assert.throws(() => jail.resolve('.git/config'), /deny list/);
  assert.throws(() => jail.resolve('.git'), /deny list/);
  assert.throws(() => jail.resolve('private/notes.txt'), /deny list/);
  assert.throws(() => jail.resolve('private/new.txt'), /deny list/);
  assert.throws(() => jail.resolve('sub/dir/.env.local'), /deny list/);
});

test('symlinks and junctions that leave the project are refused', (t) => {
  const root = project();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'nb-out-'));
  fs.writeFileSync(path.join(outside, 'secret.txt'), 's');
  try { fs.symlinkSync(outside, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch { t.skip('cannot create links here'); return; }
  const jail = createJail(root, BASE_DENY);
  assert.throws(() => jail.resolve('link/secret.txt'), /outside/);
  assert.throws(() => jail.resolve('link/new.txt'), /outside/);
});

test('symlinks to denied files inside the project are refused', (t) => {
  const root = project();
  try { fs.symlinkSync(path.join(root, '.env'), path.join(root, 'innocent.txt')); }
  catch { t.skip('cannot create file symlinks here'); return; }
  const jail = createJail(root, BASE_DENY);
  assert.throws(() => jail.resolve('innocent.txt'), /deny list/);
});

test('Windows spellings that could alias a denied file are refused', { skip: process.platform !== 'win32' }, () => {
  const root = project();
  const jail = createJail(root, BASE_DENY);
  assert.throws(() => jail.resolve('.env::$DATA'), /":"/);
  assert.throws(() => jail.resolve('.env.'), /end with/);
  assert.throws(() => jail.resolve('.env '), /end with/);
  assert.throws(() => jail.resolve('src/con.txt'), /device/);
  assert.throws(() => jail.resolve('.ENV'), /deny list/);
  assert.throws(() => jail.resolve('C:\\Windows\\win.ini'), /outside/);
});
