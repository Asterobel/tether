'use strict';
// Approval modes: a preset plus per-action overrides.
//   ask   (default) the owner confirms in the terminal before builds, commits, pushes and merges;
//         file edits and branch changes go through (Gemini already asks before each write)
//   auto  nothing is asked; every action runs
// Each action can be overridden globally ("approvals" in the config) or per project: "ask", "auto" or "deny".
// Anything unknown or missing falls back to "ask", so a typo can never silently remove a prompt.

const ACTIONS = {
  edit: 'Write, edit or delete files',
  branch: 'Create or switch git branches',
  commit: 'Make git commits',
  push: 'Push to a git remote',
  merge: 'Merge git branches',
  task: 'Run build/test tasks',
  command: 'Run commands (run_command); auto runs them unasked inside the sandbox, except risky ones',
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

/** How run_command behaves, for banners: auto only means "no prompts" while the sandbox is on. */
function commandPolicyLabel(value, sandboxActive) {
  if (value === 'deny') return 'deny (run_command is off)';
  if (value === 'auto') return sandboxActive ? 'auto (sandboxed, no prompts; risky commands blocked)' : 'ask (sandbox unavailable)';
  return 'ask';
}

const describe = (policy) => Object.keys(ACTIONS).map((k) => `${k}:${policy[k]}`).join(' ');

module.exports = { ACTIONS, MODES, VALUES, resolvePolicy, policyProblems, describe, commandPolicyLabel };
