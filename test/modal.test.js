'use strict';
require('./_env');
const test = require('node:test');
const assert = require('node:assert');
const { route, open, close } = require('../lib/modal');

const ctx = { hasSupervisor: true, interactive: true };
const k = (str, extra = {}) => ({ str, name: str.toLowerCase(), ...extra });

test('empty stack: home hotkeys fire; h/u/palette open their screen; bare a/c, paste and right-click do not', () => {
  assert.deepStrictEqual(route([], k('h'), ctx), { to: 'home', action: { action: 'help' }, stack: ['help'] });
  assert.deepStrictEqual(route([], k('/'), ctx), { to: 'home', action: { action: 'palette' }, stack: ['palette'] });
  assert.deepStrictEqual(route([], { str: '', name: 'escape' }, { ...ctx, hasNotification: true }), { to: 'home', action: { action: 'dismiss' }, stack: [] });
  assert.deepStrictEqual(route([], { str: '', name: 'escape' }, { ...ctx, hasNotification: false }), { to: 'home', action: null, stack: [] });
  assert.deepStrictEqual(route([], k('a'), ctx), { to: 'home', action: null, stack: [] }, 'bare a does not add a project on home');
  assert.deepStrictEqual(route([], k(':'), ctx), { to: 'home', action: { action: 'palette' }, stack: ['palette'] });
  assert.deepStrictEqual(route([], { str: '', name: 'p', ctrl: true }, ctx), { to: 'home', action: { action: 'palette' }, stack: ['palette'] });
  assert.deepStrictEqual(route([], { str: '', name: 'k', ctrl: true }, ctx), { to: 'home', action: { action: 'palette' }, stack: ['palette'] });
  assert.deepStrictEqual(route([], { str: 'a', name: 'a', pasted: true }, ctx), { to: 'home', action: null, stack: [] });
  assert.deepStrictEqual(route([], { str: 'add', name: 'paste', pasted: true }, ctx), { to: 'home', action: null, stack: [] });
  assert.deepStrictEqual(route([], { str: '', name: 'mouse', action: 'down', button: 2 }, ctx), { to: 'home', action: null, stack: [] });
  assert.deepStrictEqual(route([], k('u'), ctx).stack, ['switch']);
  assert.deepStrictEqual(route([], k('p'), ctx), { to: 'home', action: { action: 'pause', reason: '' }, stack: [] });
  assert.deepStrictEqual(route([], k('c'), ctx), { to: 'home', action: null, stack: [] }, 'bare c does not open connect');
  assert.strictEqual(route([], k('x'), ctx).action, null);
});

test('with any screen open, home hotkeys never fire: the top screen gets the key', () => {
  for (const screen of ['help', 'palette', 'switch', 'picker', 'approval']) {
    for (const key of ['h', 'p', 'r', 'a', 'u', 'c', ':']) {
      const r = route([screen], k(key), ctx);
      assert.strictEqual(r.to, 'screen', `${key} in ${screen}`);
      assert.strictEqual(r.screen, screen);
      assert.strictEqual(r.action, undefined);
      assert.deepStrictEqual(r.stack, [screen]);
    }
  }
  assert.strictEqual(route(['help', 'picker'], k('h'), ctx).screen, 'picker', 'only the top-most screen');
});

test('ctrl+c always quits and leaves the stack alone', () => {
  for (const stack of [[], ['help'], ['approval']]) {
    const r = route(stack, { str: '', name: 'c', ctrl: true }, ctx);
    assert.deepStrictEqual(r, { to: 'home', action: { action: 'quit' }, stack });
  }
});

test('open and close keep a clean stack', () => {
  assert.deepStrictEqual(open(['help'], 'help'), ['help']);
  assert.deepStrictEqual(open([], 'switch'), ['switch']);
  assert.deepStrictEqual(close(['help', 'picker'], 'picker'), ['help']);
  assert.deepStrictEqual(close(['help'], 'picker'), ['help']);
  assert.deepStrictEqual(close([], 'help'), []);
});

test('without a terminal there is no add/switch screen', () => {
  assert.strictEqual(route([], k('a'), { hasSupervisor: true, interactive: false }).action, null);
});
