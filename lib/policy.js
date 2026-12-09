'use strict';
// Approval modes: a preset plus per-action overrides.
//   ask   (default) confirm builds, commits, pushes, merges, and commands in the terminal
//   auto  run without prompts (commands require sandbox)
// Each action can be overridden globally ("approvals" in config) or per project: "ask", "auto" or "deny".
// Anything unknown or missing falls back to "ask", so a typo can never silently remove a prompt.
const { GLYPHS } = require('./ui');

const ACTIONS = {
  edit: 'Write, edit, or delete files',
  branch: 'Create or switch git branches',
  commit: 'Git commits',
  push: 'Git push',
  merge: 'Git merge',
  task: 'Build/test tasks',
  command: 'Commands (run_command)',
};
const MODES = {
  ask: { edit: 'auto', branch: 'auto', commit: 'ask', push: 'ask', merge: 'ask', task: 'ask', command: 'ask' },
  auto: { edit: 'auto', branch: 'auto', commit: 'auto', push: 'auto', merge: 'auto', task: 'auto', command: 'auto' },
};
const VALUES = ['ask', 'auto', 'deny'];

/** Effective policy { action: 'ask'|'auto'|'deny' } from the global mode/approvals and a project's approvals. */
function resolvePolicy({ mode, approvals, approveTasks } = {}, projectApprovals) {
  const policy = { ...(MODES[mode] || MODES.ask) };
  if (approveTasks === false && !(approvals && approvals.task)) policy.task = 'auto'; // older configs
  for (const layer of [approvals, projectApprovals]) {
    if (!layer || typeof layer !== 'object') continue;
    for (const [k, v] of Object.entries(layer)) if (k in ACTIONS && VALUES.includes(v)) policy[k] = v;
  }
  return policy;
}

/** Problems in a config's mode/approvals, for the owner (never fatal). */
function policyProblems({ mode, approvals } = {}, where = 'config') {
  const out = [];
  if (mode !== undefined && !(mode in MODES)) out.push(`${where}: mode "${mode}" is not ask or auto; using ask`);
  if (approvals && typeof approvals === 'object') {
    for (const [k, v] of Object.entries(approvals)) {
      if (!(k in ACTIONS)) out.push(`${where}: unknown approval action "${k}" (use ${Object.keys(ACTIONS).join(', ')})`);
      else if (!VALUES.includes(v)) out.push(`${where}: approvals.${k} must be ask, auto or deny`);
    }
  }
  return out;
}

/** Compact command policy label. */
function commandPolicyLabel(value, sandboxActive) {
  if (value === 'deny') return 'deny';
  if (value === 'auto') return sandboxActive ? 'auto' : 'ask (no sandbox)';
  return 'ask';
}

/** Compact one-line mode + sandbox summary for the running header. Only prints overrides that differ from the preset. */
function modeSummary(policy, mode, { sandboxActive = false, sandboxSupported = false } = {}) {
  const presetName = mode in MODES ? mode : 'ask';
  const base = MODES[presetName];
  const overrides = [];
  for (const k of Object.keys(ACTIONS)) {
    const eff = (k === 'command' && policy[k] === 'auto' && !sandboxActive) ? 'ask' : policy[k];
    if (eff !== base[k]) overrides.push(`${k}:${eff}`);
  }
  const head = overrides.length ? `${presetName} (${overrides.join(', ')})` : presetName;
  const sb = sandboxSupported ? (sandboxActive ? 'sandbox on' : 'sandbox off') : 'no sandbox';
  return `${head} ${GLYPHS.sep} ${sb}`;
}

const describe = (policy) => Object.keys(ACTIONS).map((k) => `${k}:${policy[k]}`).join(' ');

module.exports = { ACTIONS, MODES, VALUES, resolvePolicy, policyProblems, describe, commandPolicyLabel, modeSummary };
