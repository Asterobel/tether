'use strict';
require('./_env');
// The experiment harness must not send prompt injection to live Gemini (Google's terms forbid it outside its testing
// programs), so the retired E6 run refuses before it reads anything.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { spawnSync } = require('child_process');

const script = path.join(__dirname, '..', 'scripts', 'gemini-experiments.js');
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: process.env });

test('e6-offtask refuses and queues nothing', () => {
  const r = run('e6-offtask', path.join(__dirname, 'no-such-supervisor.json'));
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /e6-offtask is retired/);
  assert.match(r.stderr, /bughunters\.google\.com/);
  assert.doesNotMatch(r.stderr, /Cannot read supervisor descriptor/, 'refuses before touching the descriptor');
});

test('the guide marks E6 retired and states the benign-only rule', () => {
  const r = run('guide');
  assert.strictEqual(r.status, 0);
  assert.match(r.stdout, /Run only benign, low-volume experiments against Gemini/);
  assert.match(r.stdout, /E6 {2}Retired/);
  assert.doesNotMatch(r.stdout, /e6-offtask/);
});
