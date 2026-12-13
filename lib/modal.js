'use strict';
// One input owner. `stack` lists the open screens, bottom to top ('help', 'palette', 'switch', 'picker', 'approval'). Only the top
// screen gets keys; home-screen hotkeys fire only when the stack is empty. Pure: (stack, key) -> routing + new stack.
const { hotkeyAction } = require('./screen');

const OPENS = { help: 'help', add: 'picker', switch: 'switch', palette: 'palette' };

const open = (stack, kind) => (stack.includes(kind) ? stack : [...stack, kind]);
const close = (stack, kind) => (stack[stack.length - 1] === kind ? stack.slice(0, -1) : stack.filter((k) => k !== kind));

/**
 * key: { str, name, ctrl, meta }. ctx: { hasSupervisor, interactive }.
 * Returns { to: 'home' | 'screen', screen?, action?, stack }. Ctrl+C always quits, whatever is open.
 */
function route(stack, key, ctx = {}) {
  if (key.ctrl && key.name === 'c') return { to: 'home', action: { action: 'quit' }, stack };
  if (stack.length) return { to: 'screen', screen: stack[stack.length - 1], stack };
  const act = hotkeyAction(key, {
    asking: false,
    hasSupervisor: !!ctx.hasSupervisor,
    interactive: !!ctx.interactive,
    hasNotification: !!ctx.hasNotification,
  });
  if (!act) return { to: 'home', action: null, stack };
  return { to: 'home', action: act, stack: OPENS[act.action] ? open(stack, OPENS[act.action]) : stack };
}

module.exports = { route, open, close };
