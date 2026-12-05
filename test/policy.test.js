'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const { resolvePolicy, policyProblems } = require('../lib/policy');

test('modes and overrides resolve, unknown values fall back to ask', () => {
  assert.deepEqual(resolvePolicy({}), { edit: 'auto', branch: 'auto', commit: 'ask', push: 'ask', merge: 'ask', task: 'ask', command: 'ask' });
  assert.equal(resolvePolicy({ mode: 'auto' }).command, 'auto');
  assert.equal(resolvePolicy({ mode: 'auto', approvals: { command: 'ask' } }).command, 'ask');
  assert.equal(resolvePolicy({ approvals: { command: 'auto' } }).command, 'auto');
  assert.equal(resolvePolicy({ approvals: { command: 'deny' } }).command, 'deny');
  assert.equal(policyProblems({ approvals: { command: 'auto' } }).length, 0);
  assert.equal(resolvePolicy({ mode: 'auto' }).push, 'auto');
  assert.equal(resolvePolicy({ mode: 'bogus' }).push, 'ask');
  assert.equal(resolvePolicy({ mode: 'auto', approvals: { push: 'ask' } }).push, 'ask');
  assert.equal(resolvePolicy({ mode: 'auto', approvals: { push: 'ask' } }, { push: 'deny' }).push, 'deny');
  assert.equal(resolvePolicy({ approvals: { push: 'yes' } }).push, 'ask');
  assert.equal(resolvePolicy({ approveTasks: false }).task, 'auto');
  assert.equal(resolvePolicy({ approveTasks: false, approvals: { task: 'ask' } }).task, 'ask');
  assert.equal(policyProblems({ mode: 'x', approvals: { foo: 'ask', push: 'maybe' } }).length, 3);
});
