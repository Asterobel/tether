'use strict';
// The live project registry and the tool router. Projects come from the owner's config file (re-read when it
// changes) and from workspace folders (re-listed every few seconds), so new projects appear without a restart.
// Each project gets its own jail, deny list, tasks and read-only flag; the model names the project in each call.
const fs = require('fs');
const { createJail } = require('./jail');
const { createTools } = require('./tools');
const { detectTasks } = require('./detect');
const { readConfigFile, resolveProjects } = require('./config');

const PROJECT_ARG = { type: 'string', description: 'Project name from list_projects' };
const RESCAN_MS = 3000;

/** Keeps the project list current. `onChange(projects, errors)` fires when the set of projects or problems changes. */
function createRegistry(settings, { onChange = () => {}, onError = () => {} } = {}) {
  let state = { projects: [], errors: [] };
  let fingerprint = '';
  let fileCfg = {};
  let lastScan = 0;

  function readFile() {
    try { fileCfg = readConfigFile(settings.configFile); return true; }
    catch (e) { onError(`Config file not reloaded (${e.message}); keeping the previous project list.`); return false; }
  }
  function rescan(force) {
    if (!force && Date.now() - lastScan < RESCAN_MS) return state;
    lastScan = Date.now();
    const next = resolveProjects(fileCfg, settings);
    const fp = JSON.stringify(next);
    if (fp !== fingerprint) { fingerprint = fp; state = next; onChange(state.projects, state.errors); }
    return state;
  }
  readFile();
  rescan(true);
  let watching = false;
  const watch = () => {
    if (watching || !settings.configFile) return;
    watching = true;
    fs.watchFile(settings.configFile, { interval: 1000 }, () => { if (readFile()) rescan(true); });
  };
  return {
    current: () => rescan(false),
    refresh: () => { readFile(); return rescan(true); },
    watch,
    stop: () => { if (watching) fs.unwatchFile(settings.configFile); watching = false; },
  };
}

function createWorkspace({ settings, approve, approveCommand, log, registry }) {
  const shared = { jobs: new Map(), jobSeq: 0, running: null };
  const cache = new Map(); // key -> { jail, tools }

  function instance(p) {
    const key = JSON.stringify([p.name, p.path, p.deny, p.tasks, p.readOnly, p.autoTasks, p.policy, p.commands]);
    let hit = cache.get(key);
    if (!hit) {
      const jail = createJail(p.path, p.deny);
      const config = {
        ...settings,
        readOnly: p.readOnly,
        policy: p.policy,
        commands: p.commands,
        // Detected tasks are recomputed on use so a newly added script or build file shows up; configured tasks win.
        getTasks: () => ({ ...(p.autoTasks ? detectTasks(jail.root) : {}), ...p.tasks }),
      };
      hit = { jail, tools: createTools({ jail, config, approve, approveCommand, log, shared, label: p.name }) };
      cache.set(key, hit);
      if (cache.size > 200) cache.delete(cache.keys().next().value);
    }
    return hit;
  }

  const template = createTools({ jail: null, config: { ...settings, getTasks: () => ({}) }, approve, approveCommand, log, shared });

  const listProjects = {
    name: 'list_projects',
    title: 'List projects',
    description: 'List the projects the owner shares through this bridge, with descriptions, available tasks and read-only state. Pass a name as "project" to the other tools. The list can change while you work: the owner may add projects at any time.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'List projects', readOnlyHint: true, openWorldHint: false },
  };

  function list() {
    const { projects } = registry.current();
    const tools = template.all()
      .filter((t) => !(t.write && settings.readOnly))
      .map(({ name, description, inputSchema, annotations }) => {
        const schema = { ...inputSchema, properties: { project: PROJECT_ARG, ...inputSchema.properties } };
        if (projects.length !== 1) schema.required = ['project', ...(inputSchema.required || [])];
        return { name, title: annotations.title, description, inputSchema: schema, annotations };
      });
    return [listProjects, ...tools];
  }

  async function call(name, args) {
    const { projects } = registry.current();
    if (name === 'list_projects') {
      if (!projects.length) return { text: 'No projects are shared yet. Ask the owner to run: tether add <folder>' };
      return { text: projects.map((p) => {
        let tasks = [];
        try { tasks = Object.keys(instance(p).tools.tasks()); } catch {}
        return `${p.name}${p.readOnly ? ' (read-only)' : ''}${p.description ? ` — ${p.description}` : ''}\n  tasks: ${tasks.join(', ') || 'none'}`;
      }).join('\n') };
    }
    if (!template.all().some((t) => t.name === name)) return { unknown: true };
    if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) return { isError: true, text: 'arguments must be an object' };
    const { project, ...rest } = args || {};
    if (project !== undefined && typeof project !== 'string') return { isError: true, text: '"project" must be a string' };
    const names = projects.map((p) => p.name);
    let target;
    if (project === undefined || project === '') {
      if (name === 'task_status') return template.call(name, rest); // jobs are shared; no project needed
      if (projects.length === 1) target = projects[0];
      else if (!projects.length) return { isError: true, text: 'No projects are shared yet. Ask the owner to run: tether add <folder>' };
      else return { isError: true, text: `Say which project: ${names.join(', ')} (see list_projects)` };
    } else {
      target = projects.find((p) => p.name === project) || projects.find((p) => p.name.toLowerCase() === project.toLowerCase());
      if (!target) return { isError: true, text: `Unknown project "${project}". Shared projects: ${names.join(', ') || 'none'}` };
    }
    let inst;
    try { inst = instance(target); } catch (e) { return { isError: true, text: `Project "${target.name}" is not available right now (${e.message})` }; }
    const r = await inst.tools.call(name, rest);
    if (r.unknown) return { isError: true, text: `Tool "${name}" is not available for project "${target.name}"${target.readOnly ? ' (read-only)' : ''}` };
    return r;
  }

  return { list, call };
}

module.exports = { createWorkspace, createRegistry };
