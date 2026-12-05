'use strict';
// Several projects behind one bridge. Each project has its own jail, deny list, tasks and read-only flag; the tools
// gain a `project` argument (optional when only one project is shared) and a list_projects tool says what exists.
const { createJail } = require('./jail');
const { createTools } = require('./tools');

const PROJECT_ARG = { type: 'string', description: 'Project name from list_projects' };

function createWorkspace({ config, approve, log }) {
  const shared = { jobs: new Map(), jobSeq: 0, running: null };
  const projects = new Map();
  for (const p of config.projects) {
    const jail = createJail(p.path, p.deny);
    const projectConfig = { ...config, readOnly: p.readOnly, tasks: p.tasks };
    projects.set(p.name, { ...p, jail, tools: createTools({ jail, config: projectConfig, approve, log, shared, label: config.projects.length > 1 ? p.name : '' }) });
  }
  const names = [...projects.keys()];
  const single = names.length === 1;
  const lookup = (name) => projects.get(name) || null;

  const listProjects = {
    name: 'list_projects',
    title: 'List projects',
    description: 'List the projects shared through this bridge, with their tasks and whether they are read-only. Pass the name as "project" to the other tools.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'List projects', readOnlyHint: true, openWorldHint: false },
  };

  function list() {
    // Union of every project's tools; a tool appears if any project offers it (e.g. write tools when one project is writable).
    const byName = new Map();
    for (const p of projects.values()) for (const t of p.tools.list()) if (!byName.has(t.name)) byName.set(t.name, t);
    const tools = [...byName.values()].map((t) => {
      const schema = { ...t.inputSchema, properties: { project: PROJECT_ARG, ...t.inputSchema.properties } };
      if (!single) schema.required = ['project', ...(t.inputSchema.required || [])];
      return { ...t, inputSchema: schema };
    });
    return [listProjects, ...tools];
  }

  async function call(name, args) {
    if (name === 'list_projects') {
      return { text: names.map((n) => {
        const p = projects.get(n);
        const tasks = Object.keys(p.tasks);
        return `${n}${p.readOnly ? ' (read-only)' : ''}${p.description ? ` — ${p.description}` : ''}\n  tasks: ${tasks.join(', ') || 'none'}`;
      }).join('\n') };
    }
    if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) return { isError: true, text: 'arguments must be an object' };
    const { project, ...rest } = args || {};
    if (project !== undefined && typeof project !== 'string') return { isError: true, text: '"project" must be a string' };
    let target;
    if (project === undefined) {
      if (single) target = projects.get(names[0]);
      else if (name === 'task_status') target = [...projects.values()].find((p) => Object.keys(p.tasks).length) || projects.get(names[0]);
      else return { isError: true, text: `Say which project: ${names.join(', ')} (see list_projects)` };
    } else {
      target = lookup(project);
      if (!target) return { isError: true, text: `Unknown project "${project}". Shared projects: ${names.join(', ')}` };
    }
    const r = await target.tools.call(name, rest);
    if (r.unknown && list().some((t) => t.name === name)) {
      return { isError: true, text: `Tool "${name}" is not available for project "${target.name}"${target.readOnly ? ' (read-only)' : ''}` };
    }
    return r;
  }

  return { list, call, projects, names };
}

module.exports = { createWorkspace };
