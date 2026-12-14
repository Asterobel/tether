'use strict';
// Setup owns only this in-memory draft. Discovery and editors never receive an
// unlocked writer. Finish compares the original snapshot under editConfig's lock
// and replays the reviewed grants against the live filesystem before saving.
const { isDeepStrictEqual } = require('node:util');
const { readConfigFile, editConfig, resolveProjects, SETTING_DEFAULTS } = require('./config');
const { formatMode, formatTunnel } = require('./format');
const { plain } = require('./ui');

const regPath = p => typeof p === 'string' ? p : p.path;
const shared = cfg => [...Object.values(cfg.projects || {}), ...(cfg.workspaces || [])].map(regPath);
const back = Symbol('back');
const cancel = Symbol('cancel');

async function runDraft({ io, configFile, configure, previewProjects = resolveProjects,
  browser = require('./picker').chooseFolders,
  reviewFolders = require('./projects').reviewFolders,
  applyFolders = require('./projects').applyFolders,
  chooseProject = require('./projects').chooseProject,
  availableSkills = require('./setup').availableSkills,
  options = require('./setup').OPTIONS }) {
  const original = readConfigFile(configFile);
  require('./fonts').setIconConfirmations(original.nerdFontConfirmations);
  const sharedPaths = shared(original);
  const iconStyle = original.iconStyle || 'auto';
  const cache = new Map();
  const draft = {};
  const choices = options.slice();
  let foundSkills;
  const skillDraft = { skills: original.skills };
  if (original.tunnel === 'named') choices.push({ key: 'named', title: 'Cloudflare Named' });
  choices.push({ key: 'none', title: 'Local Only', cons: ['Only available on this computer.'] });
  let mode = original.mode || 'ask';
  let tunnel = original.tunnel || 'quick';
  let endpoint;
  let reviewed = [];
  let projects = [];
  let active;
  let reviewIndex = 0;
  let stage = sharedPaths.length ? 'existing' : 'folders';
  let editing = false;
  let failure = '';
  const menu = async (title, items, initial = 0) => {
    const i = await io.choose(title, items, { initial, setup: true, collapse: false, cancellable: true });
    if (i === -2) throw cancel;
    if (i < 0) throw back;
    return i;
  };
  const discard = async () => {
    const detail = ['Unconfirmed changes will be discarded.', 'Installed tools, cloud resources and credentials remain.'];
    return await io.choose('Cancel Setup', [
      { label: 'Resume Setup', detail }, { label: 'Discard and Exit', detail }
    ], { initial: 0, cancellable: true, collapse: false, confirmation: true }) === 1;
  };
  const preview = grants => {
    const copy = structuredClone(original);
    if (grants.length) applyFolders(copy, grants);
    const list = previewProjects(copy, { ...SETTING_DEFAULTS, ...original, only: null, cwd: null }).projects;
    if (!list.length) throw new Error('Choose at least one available project.');
    projects = list;
    active = list.find(p => p.path === active?.path) || list.find(p => p.name === original.active) || list[0];
    reviewed = grants;
    stage = editing ? 'review' : 'tunnel';
    editing = false;
  };
  const commit = () => editConfig(configFile, cfg => {
    if (!isDeepStrictEqual(cfg, original)) throw new Error('Configuration changed during setup. Reopen setup to review the changes.');
    if (reviewed.length) applyFolders(cfg, reviewed);
    const current = resolveProjects(cfg, { ...SETTING_DEFAULTS, ...original, only: null, cwd: null }).projects;
    if (!current.some(p => p.name === active.name && p.path === active.path)) throw new Error('Active project changed. Review your folders again.');
    cfg.active = active.name;
    cfg.activeIdentity = { name: active.name, path: active.path };
    cfg.activeSetAt = Date.now();
    cfg.mode = mode;
    if (skillDraft.skills !== undefined) cfg.skills = skillDraft.skills;
    delete cfg.publicUrl;
    delete cfg.cloudflareTunnel;
    Object.assign(cfg, endpoint);
  });
  for (;;) {
    try {
      if (failure) {
        const detail = [failure];
        const i = await menu('Setup Error', ['Retry', 'Edit Folders', 'Change Tunnel', 'Cancel Setup'].map(label => ({ label, detail })));
        if (i === 3) throw cancel;
        if (i === 1) stage = 'folders';
        if (i === 2) stage = projects.length ? 'tunnel' : 'folders';
        failure = '';
      }
      if (stage === 'existing') {
        const i = await menu('Shared Folders', [{ label: 'Keep Current Folders', detail: sharedPaths }, { label: 'Add Folders' }]);
        if (i === 0) preview([]);
        else stage = 'folders';
      } else if (stage === 'folders') {
        const paths = await browser({ io, sharedPaths, draft, setup: true, iconStyle, canBack: editing || !!sharedPaths.length });
        if (paths === 'back') {
          draft.selected = reviewed.map(r => r.path);
          stage = editing ? 'review' : 'existing';
          editing = false;
          continue;
        }
        if (!paths) throw cancel;
        draft.selected = paths;
        stage = 'sharing';
      } else if (stage === 'sharing') {
        const grants = await reviewFolders({ io, folders: draft.selected, cache, setup: true, iconStyle });
        if (grants === 'cancel') throw cancel;
        if (!grants) throw back;
        preview(grants);
      } else if (stage === 'tunnel') {
        const idx = await menu('Tunnel', choices.map(o => ({
          label: o.title, detail: [...(o.pros || []), ...(o.cons || [])]
        })), Math.max(0, choices.findIndex(o => o.key === tunnel)));
        if (tunnel !== choices[idx].key) endpoint = undefined;
        tunnel = choices[idx].key;
        editing = false;
        stage = 'review';
      } else if (stage === 'review') {
        foundSkills ||= availableSkills(original);
        const items = [
          { label: 'Shared Folders', detail: [...sharedPaths, ...reviewed.map(r => r.path)], stage: 'folders' },
          { label: 'Active Project', detail: [active.name, active.path, 'Other projects remain read-only.'], stage: 'active' },
          { label: 'Tunnel', detail: [formatTunnel(tunnel), endpoint?.publicUrl || (tunnel === original.tunnel && original.publicUrl) || ''], stage: 'tunnel' },
          { label: 'Approval Mode', detail: [formatMode(mode)], stage: 'mode' },
          ...(foundSkills.length ? [{ label: 'Skills', stage: 'skills',
            detail: [(skillDraft.skills?.length || 0) + ' Enabled', 'Choose which skills the app can load.'] }] : []),
          { label: 'Finish Setup', detail: ['Apply sharing, active project, tunnel and approval choices.', 'External changes require separate authorization.'], stage: 'finish', action: 'Finish' }
        ];
        reviewIndex = await menu('Review Setup', items, reviewIndex);
        stage = items[reviewIndex].stage;
        editing = stage !== 'finish';
      } else if (stage === 'active') {
        const p = await chooseProject({ io, projects: projects.map(p => ({ ...p, inactive: p.path !== active.path })), setup: true, iconStyle });
        if (p === 'cancel') throw cancel;
        if (p) active = p;
        stage = 'review';
      } else if (stage === 'skills') {
        const result = await require('./setup').chooseSkills({ io, draft: skillDraft, found: foundSkills, confirmDiscard: discard });
        if (result === -2) return false;
        stage = 'review';
      } else if (stage === 'mode') {
        const choice = await menu('Approval Mode', [
          { label: 'Ask', detail: ['Require confirmation for sensitive operations.'] },
          { label: 'Auto', detail: ['Allow operations without ordinary confirmation. Project rules still apply.'] }
        ], mode === 'auto' ? 1 : 0);
        mode = choice ? 'auto' : 'ask';
        stage = 'review';
      } else if (stage === 'finish') {
        endpoint ||= await configure(tunnel, { original, menu, back, cancel });
        if (endpoint.tunnel !== tunnel) throw new Error('Tunnel selection changed.');
        commit();
        return true;
      }
    } catch (e) {
      if (e === cancel || (e === back && stage === 'existing')) {
        if (await discard()) return false;
        if (stage === 'finish') stage = 'review';
      } else if (e === back) {
        if (failure) {
          failure = '';
          stage = projects.length ? 'review' : 'folders';
          continue;
        }
        if (stage === 'sharing') stage = 'folders';
        else if (stage === 'review') stage = 'tunnel';
        else if (stage === 'tunnel' && !editing) stage = reviewed.length ? 'sharing' : 'existing';
        else stage = 'review';
      } else {
        if (failure) throw e;
        failure = plain(e.message || e).replace(/[\x00-\x1f\x7f]/g, ' ');
      }
    }
  }
}

module.exports = { runDraft };
