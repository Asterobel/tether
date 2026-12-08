'use strict';
require('./_env');
// The event stream, with an injected clock and timers: no real waiting.
const test = require('node:test');
const assert = require('node:assert');
const { createActivity, attachTerminal } = require('../lib/activity');

const ACCESS = { read_file: 'read', list_dir: 'read', search: 'read', git_diff: 'read', git_status: 'read', write_file: 'write', git_commit: 'write', git_push: 'write', run_command: 'command' };

function fake() {
  let t = 1000;
  const timers = new Map();
  let n = 0;
  return {
    now: () => t,
    setTimer: (fn, ms) => { timers.set(++n, { fn, at: t + ms }); return n; },
    clearTimer: (id) => timers.delete(id),
    advance(ms) {
      t += ms;
      for (const [id, tm] of [...timers]) if (tm.at <= t) { timers.delete(id); tm.fn(); }
    },
    pending: () => timers.size,
  };
}
function make(opts = {}) {
  const clock = fake();
  const a = createActivity({ classify: (n) => ACCESS[n], now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, ...opts });
  const closed = [];
  a.subscribe((e) => closed.push(e));
  return { a, clock, closed };
}
const read = (name, project = 'p1', extra = {}) => ({ name, project, target: 'x', ms: 5, ...extra });

test('a run of reads becomes one summary that closes after a quiet gap', () => {
  const { a, clock, closed } = make();
  for (let i = 0; i < 6; i++) { a.publish(read('git_diff', `p${(i % 4) + 1}`)); clock.advance(300); }
  assert.strictEqual(closed.length, 0, 'still open');
  clock.advance(3000);
  assert.strictEqual(closed.length, 1);
  assert.strictEqual(closed[0].type, 'summary');
  assert.strictEqual(closed[0].count, 6);
  assert.strictEqual(closed[0].text, 'git diff ×6 in 4 projects');
  assert.strictEqual(closed[0].open, false);
  assert.strictEqual(clock.pending(), 0);
});

test('mixed reads share one summary with per-tool counts', () => {
  const { a, clock, closed } = make();
  a.publish(read('read_file')); a.publish(read('read_file')); a.publish(read('search'));
  a.flush();
  assert.strictEqual(closed[0].text, 'read file ×2, search ×1 in p1');
});

test('a write closes the open summary first, then gets its own event (order stays honest)', () => {
  const { a, closed } = make();
  a.publish(read('read_file')); a.publish(read('read_file'));
  a.publish({ name: 'write_file', project: 'p1', target: 'a.txt', ms: 3 });
  a.publish(read('read_file'));
  a.flush();
  assert.deepStrictEqual(closed.map((e) => `${e.type}:${e.kind}`), ['summary:read', 'event:write', 'summary:read']);
  assert.deepStrictEqual(closed.map((e) => e.id), [1, 2, 3], 'ids are monotonic');
});

test('commits, pushes, commands, errors, denials and log lines never merge', () => {
  const { a, closed } = make();
  a.publish({ name: 'git_commit', project: 'p', ms: 1 });
  a.publish({ name: 'git_commit', project: 'p', ms: 1 });
  a.publish({ name: 'git_push', project: 'p', ms: 1 });
  a.publish({ name: 'run_command', project: 'p', target: 'mvn test', ms: 1 });
  a.publish({ name: 'read_file', project: 'p', ms: 1, error: 'No such file' });
  a.publish({ name: 'git_push', project: 'p', ms: 1, error: 'The owner declined this' });
  a.publish({ kind: 'log', logKind: 'blocked', name: 'git push --force' });
  assert.strictEqual(closed.length, 7);
  assert.deepStrictEqual(closed.map((e) => e.kind), ['write', 'write', 'write', 'command', 'error', 'error', 'log']);
  assert.ok(closed.every((e) => e.type === 'event'));
});

test('an error read does not join the read run', () => {
  const { a, closed } = make();
  a.publish(read('read_file'));
  a.publish(read('read_file', 'p1', { error: 'boom' }));
  assert.deepStrictEqual(closed.map((e) => e.type), ['summary', 'event']);
});

test('reads further apart than the merge window start a new summary', () => {
  const { a, clock, closed } = make();
  a.publish(read('search'));
  clock.advance(2500); // past mergeMs (2000) but before the quiet close (3000)
  a.publish(read('search'));
  assert.strictEqual(closed.length, 1);
  a.flush();
  assert.deepStrictEqual(closed.map((e) => e.count), [1, 1]);
});

test('quiet time is measured from the last read, not the first', () => {
  const { a, clock, closed } = make();
  a.publish(read('search')); clock.advance(1900);
  a.publish(read('search')); clock.advance(2900);
  assert.strictEqual(closed.length, 0);
  clock.advance(200);
  assert.strictEqual(closed.length, 1);
  assert.strictEqual(closed[0].count, 2);
});

test('live subscribers see the open summary update; plain subscribers never do', () => {
  const { a } = make();
  const live = [];
  a.subscribe((e) => live.push(`${e.open ? 'open' : 'closed'}:${e.count}`), { live: true });
  a.publish(read('read_file')); a.publish(read('read_file')); a.flush();
  assert.deepStrictEqual(live, ['open:1', 'open:2', 'closed:2']);
});

test('the ring keeps the newest events and recent(sinceId) pages by id', () => {
  const { a } = make({ ring: 3 });
  for (let i = 0; i < 5; i++) a.publish({ name: 'git_commit', project: `p${i}` });
  assert.deepStrictEqual(a.recent().map((e) => e.id), [3, 4, 5]);
  assert.deepStrictEqual(a.recent(4).map((e) => e.id), [5]);
});

test('a throwing subscriber cannot break the stream', () => {
  const { a, closed } = make();
  a.subscribe(() => { throw new Error('bad consumer'); });
  a.publish({ name: 'git_commit', project: 'p' });
  assert.strictEqual(closed.length, 1);
});

test('terminal: the open summary is one rewritten line, closed for good on a different kind', () => {
  const { a } = make();
  const out = [];
  attachTerminal(a, { write: (t) => out.push(t), isTTY: true, format: (e) => `${e.type}:${e.text}` });
  a.publish(read('git_diff')); a.publish(read('git_diff'));
  a.publish({ name: 'git_commit', project: 'p1', ms: 1 });
  assert.deepStrictEqual(out, [
    '\r\x1b[2Ksummary:git diff ×1 in p1', '\r\x1b[2Ksummary:git diff ×2 in p1',
    '\r\x1b[2K', 'summary:git diff ×2 in p1\n', 'event:git_commit [p1]\n',
  ]);
});

test('terminal without a TTY prints closed lines only', () => {
  const { a } = make();
  const out = [];
  attachTerminal(a, { write: (t) => out.push(t), isTTY: false, format: (e) => e.text });
  a.publish(read('git_diff')); a.publish(read('git_diff')); a.flush();
  assert.deepStrictEqual(out, ['git diff ×2 in p1\n']);
});

test('terminal filter can hide call lines (activity: false)', () => {
  const { a } = make();
  const out = [];
  attachTerminal(a, { write: (t) => out.push(t), isTTY: false, format: (e) => e.text, filter: (e) => e.kind === 'log' });
  a.publish(read('git_diff')); a.flush();
  a.publish({ kind: 'log', logKind: 'auth', name: 'app active' });
  assert.deepStrictEqual(out, ['auth app active\n']);
});
