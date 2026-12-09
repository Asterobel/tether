'use strict';
require('./_env');
// Root cause of the intermittent "Tether hub daemon exited before starting": on Windows the atomic rename onto hub.json
// can fail with a transient EPERM while a poller has the file open. The writer must retry, not crash the daemon.
const test = require('node:test');
const assert = require('node:assert');
const { renameWithRetry } = require('../lib/supervisor');

const err = (code) => Object.assign(new Error(code), { code });

test('a transient EPERM/EACCES/EBUSY on rename is retried until it succeeds', () => {
  let calls = 0; const sleeps = [];
  const rename = () => { calls++; if (calls <= 3) throw err(['EPERM', 'EACCES', 'EBUSY'][calls - 1]); };
  renameWithRetry('a', 'b', { rename, sleep: (ms) => sleeps.push(ms) });
  assert.strictEqual(calls, 4);
  assert.strictEqual(sleeps.length, 3);
});

test('other errors and endless locks still throw', () => {
  assert.throws(() => renameWithRetry('a', 'b', { rename: () => { throw err('ENOENT'); }, sleep: () => {} }), { code: 'ENOENT' });
  let calls = 0;
  assert.throws(() => renameWithRetry('a', 'b', { rename: () => { calls++; throw err('EPERM'); }, sleep: () => {}, tries: 5 }), { code: 'EPERM' });
  assert.strictEqual(calls, 5);
});
