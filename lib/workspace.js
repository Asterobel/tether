'use strict';
// The live project registry and the tool router. Projects come from the owner's config file (re-read when it
// changes) and from workspace folders (re-listed every few seconds), so new projects appear without a restart.
// Each project gets its own jail, deny list, tasks and read-only flag; the model names the project in each call.
const fs = require('fs');
const { createJail } = require('./jail');
const { createTools } = require('./tools');
const { detectTasks } = require('./detect');
const { readConfigFile, resolveProjects } = require('./config');
const { createSkills } = require('./skills');
const path = require('path');
const realPath = (x) => { try { return fs.realpathSync.native(x); } catch { return path.resolve(x); } };
const within = (child, parent) => { const r = path.relative(realPath(parent), realPath(child)); return r !== '' && r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r); };

// Gemini web groups tools by these hints, and MCP reads a missing destructiveHint as true. readOnlyHint follows the
// tool's access class; destructiveHint says whether the owner is asked first under the live approval policy.
function withAccessHints(annotations = {}, access, asksOwner = false) {
  return access === 'read'
    ? { ...annotations, readOnlyHint: true, destructiveHint: false }
    : { ...annotations, readOnlyHint: false, destructiveHint: !!asksOwner };
}
const PROJECT_ARG = { type: 'string', description: 'Project name' };
const SESSION_ARG = { type: 'string', description: 'Session handle (from list_sessions)' };
const RESCAN_MS = 3000;

function formatSessionsList(sessions) {
  if (!sessions || !sessions.length) return 'No tether terminal sessions are open. Start tether in a project folder.';
  const lines = [`Open tether sessions (${sessions.length}):`];
  for (const s of sessions) {
    const flags = [];
    if (s.readOnly) flags.push('read-only');
    if (s.isolated) flags.push('isolated: use dedicated URL');
    const tag = flags.length ? ` (${flags.join(', ')})` : '';
    const folder = s.folder ? `, folder: ${s.folder}` : '';
    lines.push(`- ${s.id}${tag} — active project: ${s.project || 'none'}${folder}`);
  }
  lines.push('Pass "session" on every tool call so it routes to the right terminal.');
  return lines.join('\n');
}

/** Keeps the project list current. `onChange(projects, errors)` fires when the set of projects or problems changes. */
function createRegistry(settings, { onChange = () => {}, onConfig = () => {}, onError = () => {} } = {}) {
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
    fs.watchFile(settings.configFile, { interval: 1000 }, () => { if (readFile()) { onConfig(fileCfg); rescan(true); } });
  };
  return {
    current: () => rescan(false),
    config: () => fileCfg, // the live config file contents (skills, active)
    refresh: () => { readFile(); return rescan(true); },
    watch,
    stop: () => { if (watching) fs.unwatchFile(settings.configFile); watching = false; },
  };
}

function createWorkspace({ settings, approve, approveCommand, log, registry, supervisor = null, usage = null, extraActiveProjects = null, getSessions = null, requireSession = false }) {
  const shared = { jobs: new Map(), jobSeq: 0, running: null };
  const cache = new Map(); // key -> { jail, tools }

  function instance(p) {
    const liveSandbox = registry.config().sandbox !== undefined ? registry.config().sandbox : settings.sandbox;
    const key = JSON.stringify([p.name, p.path, p.deny, p.tasks, p.readOnly, p.explicitReadOnly, p.inactive, p.autoTasks, p.policy, p.commands, liveSandbox]);
    let hit = cache.get(key);
    if (!hit) {
      const jail = createJail(p.path, p.deny);
      const config = {
        ...settings,
        sandbox: liveSandbox,
        readOnly: p.readOnly,
        explicitReadOnly: settings.readOnly || p.explicitReadOnly,
        inactive: !!p.inactive,
        // Reference projects nested inside this one: writes through this project must not reach into them.
        protectedRoots: () => registry.current().projects.filter((q) => q.inactive && q.name !== p.name && q.path !== p.path && within(q.path, p.path)).map((q) => ({ name: q.name, path: q.path })),
        // A reference project says how to make it writable; an explicitly read-only one has no such way.
        readOnlyFix: p.inactive ? `run \`tether use ${p.name}\` in the tether window to make it the active project` : '',
        policy: p.policy,
        commands: p.commands,
        // Detected tasks are recomputed on use so a newly added script or build file shows up; configured tasks win.
        getTasks: () => ({ ...(p.autoTasks ? detectTasks(jail.root) : {}), ...p.tasks }),
      };
      hit = { jail, tools: createTools({ jail, config, approve, approveCommand, log, shared, skills, supervisor, usage, label: p.name }) };
      cache.set(key, hit);
      if (cache.size > 200) cache.delete(cache.keys().next().value);
    }
    return hit;
  }

  const skills = createSkills(() => ({ skills: registry.config().skills !== undefined ? registry.config().skills : settings.skills, skillSources: registry.config().skillSources !== undefined ? registry.config().skillSources : settings.skillSources, skillsOn: registry.config().skillsOn !== undefined ? registry.config().skillsOn : settings.skillsOn }));
  const template = createTools({ jail: null, config: { ...settings, getTasks: () => ({}) }, approve, approveCommand, log, shared, skills, supervisor });

  const listProjects = {
    name: 'list_projects',
    title: 'List projects',
    description: 'List shared projects, read-only state, and available tasks. Pass "active_only": true for only the active writable project.',
    inputSchema: {
      type: 'object',
      properties: {
        session: SESSION_ARG,
        active_only: { type: 'boolean', description: 'Return only active writable project(s)' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'List projects', readOnlyHint: true, openWorldHint: false },
  };
  const listSessions = {
    name: 'list_sessions',
    title: 'List sessions',
    description: 'List open tether sessions and active projects. Pass "session" on other calls when multiple sessions are open.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'List sessions', readOnlyHint: true, openWorldHint: false },
  };

  function list() {
    const { projects } = registry.current();
    // Writes go to the active project, so its approval policy decides the hints (the template's defaults otherwise).
    const active = projects.find((p) => !p.inactive && !p.readOnly);
    const policyTools = active ? instance(active).tools : template;
    const tools = template.all()
      .filter((t) => !(t.access === 'write' && settings.readOnly))
      .filter((t) => !(t.name === 'load_skill' && !skills.isOn()))
      .map(({ name, description, inputSchema, annotations: own, access, global }) => {
        const annotations = withAccessHints(own, access, policyTools.asksOwner(name));
        if (global) {
          const schema = { ...inputSchema, properties: { session: SESSION_ARG, ...inputSchema.properties } };
          if (requireSession) schema.required = ['session', ...(inputSchema.required || [])];
          return { name, title: annotations.title, description, inputSchema: schema, annotations };
        }
        const schema = { ...inputSchema, properties: { session: SESSION_ARG, project: PROJECT_ARG, ...inputSchema.properties } };
        const req = [...(inputSchema.required || [])];
        if (projects.length !== 1) req.unshift('project');
        if (requireSession) req.unshift('session');
        if (req.length) schema.required = req;
        return { name, title: annotations.title, description, inputSchema: schema, annotations };
      });
    const lpSchema = requireSession
      ? { ...listProjects.inputSchema, required: ['session'] }
      : listProjects.inputSchema;
    return [
      { ...listProjects, inputSchema: lpSchema, annotations: withAccessHints(listProjects.annotations, 'read') },
      { ...listSessions, annotations: withAccessHints(listSessions.annotations, 'read') },
      ...tools,
    ];
  }

  async function call(name, args, opts) {
    const { projects, active } = registry.current();
    if (name === 'list_sessions') {
      if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) return { isError: true, text: 'arguments must be an object' };
      const listNow = typeof getSessions === 'function'
        ? getSessions()
        : [{ id: settings.sessionId || active || 'main', project: active || null, folder: settings.cwd ? path.basename(settings.cwd) : '', readOnly: !!settings.readOnly, isolated: !!settings.isolated }];
      return { text: formatSessionsList(listNow) };
    }
    if (name === 'list_projects') {
      if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) return { isError: true, text: 'arguments must be an object' };
      if (args && args.session !== undefined && typeof args.session !== 'string') return { isError: true, text: '"session" must be a string' };
      if (args && args.active_only !== undefined && typeof args.active_only !== 'boolean') return { isError: true, text: '"active_only" must be true or false' };
      if (!projects.length) return { text: 'No projects are shared yet. Ask the owner to run: tether add <folder>' };
      const extra = typeof extraActiveProjects === 'function' ? extraActiveProjects() : null;
      const shown = args && args.active_only ? projects.filter((p) => !p.inactive || (extra && extra.has(p.name.toLowerCase()))) : projects;
      if (!shown.length) return { text: `No active project (${projects.length} read-only). Run \`tether use <name>\`.` };
      return { text: shown.map((p) => {
        let tasks = [];
        try { tasks = Object.keys(instance(p).tools.tasks()); } catch {}
        const remoteActive = p.readOnly && extra && extra.has(p.name.toLowerCase());
        const statusTag = remoteActive ? ' (active in another tether session)' : p.readOnly ? ' (read-only)' : '';
        const desc = p.description ? ` — ${p.description}` : '';
        const taskPart = tasks.length ? ` | tasks: ${tasks.join(', ')}` : '';
        return `${p.name}${statusTag}${desc}${taskPart}`;
      }).join('\n') };
    }
    if (!template.all().some((t) => t.name === name)) return { unknown: true };
    if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) return { isError: true, text: 'arguments must be an object' };
    const { session, project, ...rest } = args || {};
    if (session !== undefined && typeof session !== 'string') return { isError: true, text: '"session" must be a string' };
    if (project !== undefined && typeof project !== 'string') return { isError: true, text: '"project" must be a string' };
    const names = projects.map((p) => p.name);
    let target;
    if (project === undefined || project === '') {
      if (template.all().some((t) => t.name === name && t.global)) return template.call(name, rest, opts);
      if (name === 'task_status') {
        const job = rest && rest.job_id ? shared.jobs.get(rest.job_id) : null;
        if (job && job.project) {
          const p = projects.find((x) => x.name === job.project);
          if (!p) return { isError: true, text: `Unknown or inaccessible job "${rest.job_id}"` };
          return instance(p).tools.call(name, rest, opts);
        }
        if (projects.length === 1) return instance(projects[0]).tools.call(name, rest, opts);
        return { isError: true, text: `Pass "project" to read task or output status when multiple projects are shared: ${names.join(', ') || 'none'}` };
      }
      if (projects.length === 1) target = projects[0];
      else if (!projects.length) return { isError: true, text: 'No projects are shared yet. Ask the owner to run: tether add <folder>' };
      else return { isError: true, text: `Say which project: ${names.join(', ') || 'none'} (see list_projects)` };
    } else {
      target = projects.find((p) => p.name === project) || projects.find((p) => p.name.toLowerCase() === project.toLowerCase());
      if (!target) return { isError: true, text: `Unknown project "${project}". Shared projects: ${names.join(', ') || 'none'}` };
    }
    let inst;
    try { inst = instance(target); } catch (e) { return { isError: true, text: `Project "${target.name}" is not available right now (${e.message})` }; }
    const r = await inst.tools.call(name, rest, opts);
    if (r.unknown) return { isError: true, text: `Tool "${name}" is not available for project "${target.name}"${target.readOnly ? ' (read-only)' : ''}${target.inactive ? `. It is a reference project: run \`tether use ${target.name}\` in the tether window to make it the active project` : ''}` };
    return r;
  }

  /** read | write | command for a tool name (list_projects/list_sessions are reads), or undefined for an unknown tool. */
  const accessOf = (name) => (name === 'list_projects' || name === 'list_sessions' ? 'read' : (template.all().find((t) => t.name === name) || {}).access);

  /** Extra lines for the server instructions: which project is active, and the enabled skills. */
  function extraInstructions() {
    const { projects, active } = registry.current();
    const lines = [];
    if (projects.length) {
      lines.push(active
        ? `The active project is "${active}": it is the only one you can change. Every other project is a read-only reference: you can list, read, search and use git status/diff/log on it, but changes are refused until the owner runs \`tether use <name>\`.`
        : 'No project is active, so every project is read-only until the owner runs `tether use <name>`.');
    }
    const block = skills.instructionsBlock();
    if (block) lines.push(block);
    return lines.join('\n');
  }

  return { list, call, accessOf, extraInstructions, skills };
}

module.exports = { createWorkspace, createRegistry, formatSessionsList, SESSION_ARG, withAccessHints };
