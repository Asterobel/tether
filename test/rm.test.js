'use strict';
require('./_env');
// lib/rm.js: since Node 23.3 fs.rmSync on Windows silently keeps paths with a non-ASCII character (nodejs/node#56049).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { rmSync } = require('../lib/rm');
const { removePowerShellShim } = require('../lib/remove-ps1-shim');

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), name));

for (const label of ['ascii', 'non-ascii ü 速']) {
  test(`rm: removes files and trees under a ${label} path`, () => {
    const base = tmp(label === 'ascii' ? 'tether-rm-' : 'tether-rm-ü-');
    try {
      const file = path.join(base, 'lock é.json');
      fs.writeFileSync(file, '{}');
      rmSync(file, { force: true });
      assert.strictEqual(fs.existsSync(file), false);

      const dir = path.join(base, 'tree');
      fs.mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'a', 'b', 'x.txt'), 'x');
      fs.writeFileSync(path.join(dir, 'y.txt'), 'y');
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 });
      assert.strictEqual(fs.existsSync(dir), false);

      // Same errors as fs.rmSync: a missing path throws ENOENT without force, a directory needs recursive.
      assert.doesNotThrow(() => rmSync(path.join(base, 'missing'), { force: true }));
      assert.throws(() => rmSync(path.join(base, 'missing')), { code: 'ENOENT' });
      fs.mkdirSync(path.join(base, 'd'));
      assert.throws(() => rmSync(path.join(base, 'd')), { code: 'ERR_FS_EISDIR' });
      assert.strictEqual(fs.existsSync(path.join(base, 'd')), true);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
}

test('rm: the non-ASCII path is taken on Windows only; elsewhere fs.rmSync is used as-is', () => {
  const base = tmp('tether-rm-ü-');
  try {
    const file = path.join(base, 'f');
    fs.writeFileSync(file, 'x');
    rmSync(file, {}, 'win32');
    assert.strictEqual(fs.existsSync(file), false);
    assert.throws(() => rmSync(file, {}, 'win32'), { code: 'ENOENT' });
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('rm: removing a link to a directory never touches its target', () => {
  const base = tmp('tether-rm-ü-');
  try {
    const target = path.join(base, 'target');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'keep.txt'), 'k');
    const link = path.join(base, 'link');
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    rmSync(link, { recursive: true, force: true }, 'win32');
    assert.strictEqual(fs.existsSync(link), false);
    assert.strictEqual(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'k');
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('remove-ps1-shim: removes the PowerShell shim under a non-ASCII prefix', { skip: process.platform !== 'win32' }, () => {
  const prefix = tmp('tether-shim-ü-');
  try {
    const shim = path.join(prefix, 'tether.ps1');
    fs.writeFileSync(shim, '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n& "$basedir/node$exe" "$basedir/node_modules/tether/tether.js" $args\n');
    assert.strictEqual(removePowerShellShim({ prefix, platform: 'win32' }), true);
    assert.strictEqual(fs.existsSync(shim), false);
  } finally { rmSync(prefix, { recursive: true, force: true }); }
});
