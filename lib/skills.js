'use strict';
// Skills for Gemini web, which has none of its own. A skill is a folder with a SKILL.md (frontmatter: name,
// description) and optional files next to it, the layout Claude Code uses. The owner chooses which skills are
// enabled (config "skills", default none). Gemini sees only the enabled ones: a short list in the server
// instructions, and the load_skill tool for the text. Nothing outside an enabled skill's folder is reachable.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createJail, JailError } = require('./jail');

const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const MAX_SKILLS = 500;
const MAX_DEPTH = 6; // how far a "**" source is searched
const SKIP = new Set(['node_modules', '.git']);
const LIST_SOFT_CAP = 1500; // characters of the instructions block before descriptions are dropped
const LIST_HARD_CAP = 3000;
const MAX_SKILL_BYTES = 256 * 1024;
const FILE_DENY = ['.git', '**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/id_rsa*', '**/id_ed25519*', '**/.ssh', '**/.npmrc'];

class SkillError extends Error {}

/** Default folders that hold skill folders. TETHER_SKILLS_DIRS (path-delimited) replaces them, for tests. */
function defaultSources() {
  if (process.env.TETHER_SKILLS_DIRS !== undefined) return process.env.TETHER_SKILLS_DIRS.split(path.delimiter).filter(Boolean);
  const { STATE_DIR } = require('./config');
  const claude = path.join(os.homedir(), '.claude');
  return [path.join(STATE_DIR, 'skills'), path.join(claude, 'skills'), path.join(claude, 'plugins', '**', 'skills')];
}

/** Expands one source; a "**" segment means "any folder below here (up to a few levels) followed by the rest". */
function expandSource(source) {
  const parts = path.resolve(String(source).replace(/\*\*/g, '\0')).split(path.sep);
  const at = parts.findIndex((p) => p === '\0');
  if (at < 0) return [path.resolve(source)];
  const base = parts.slice(0, at).join(path.sep) || path.sep;
  const tail = parts.slice(at + 1);
  const out = [];
  const walk = (dir, depth) => {
    const candidate = path.join(dir, ...tail);
    try { if (fs.statSync(candidate).isDirectory()) out.push(candidate); } catch {}
    if (depth >= MAX_DEPTH || out.length > 50) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) if (e.isDirectory() && !SKIP.has(e.name)) walk(path.join(dir, e.name), depth + 1);
  };
  walk(base, 0);
  return out;
}

/** Frontmatter fields from the start of a SKILL.md: `key: value`, quotes stripped, `>`/`|` blocks folded. */
function parseFrontmatter(text) {
  const m = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { fields: {}, body: text };
  const fields = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z][\w-]*):[ \t]*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    let value = kv[2].trim();
    if (/^[>|][+-]?$/.test(value)) {
      const parts = [];
      while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1])) parts.push(lines[++i].trim());
      value = parts.join(' ');
    } else value = value.replace(/^(["'])(.*)\1$/, '$2');
    fields[kv[1].toLowerCase()] = value;
  }
  return { fields, body: text.slice(m[0].length) };
}

/** Skills found in `sources`: [{ name, description, dir }]. Earlier sources win on a repeated name. */
function discover(sources = defaultSources()) {
  const found = new Map();
  for (const source of sources) {
    for (const root of expandSource(source)) {
      let entries = [];
      try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
      for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (found.size >= MAX_SKILLS) return [...found.values()];
        const dir = path.join(root, e.name);
        let text;
        try {
          if (!fs.statSync(dir).isDirectory()) continue; // follows links on purpose: plugin installs use them
          const file = path.join(dir, 'SKILL.md');
          if (fs.statSync(file).size > MAX_SKILL_BYTES) continue;
          text = fs.readFileSync(file, 'utf8');
        } catch { continue; }
        const { fields } = parseFrontmatter(text);
        const name = fields.name || e.name;
        if (!SKILL_NAME.test(name) || found.has(name.toLowerCase())) continue;
        found.set(name.toLowerCase(), { name, description: (fields.description || '').replace(/\s+/g, ' ').trim().slice(0, 300), dir });
      }
    }
  }
  return [...found.values()];
}

/**
 * The skills view the tools use. `getConfig()` returns the live config object (so `tether skills enable` applies
 * without a restart): { skills: [enabled names], skillSources: [folders] | null }.
 */
const OFF_TEXT = 'Skills are switched off by the owner right now. Continue without them.';

function createSkills(getConfig) {
  const cfg = () => { try { return getConfig() || {}; } catch { return {}; } };
  const sources = () => (Array.isArray(cfg().skillSources) ? cfg().skillSources : defaultSources());
  const enabledNames = () => (Array.isArray(cfg().skills) ? cfg().skills.filter((n) => typeof n === 'string') : []);
  const isEnabled = (name) => enabledNames().some((n) => n.toLowerCase() === String(name).toLowerCase());
  const isOn = () => cfg().skillsOn !== false;
  const all = () => discover(sources());
  /** Enabled skills that exist on disk. */
  const enabled = () => { const on = new Set(enabledNames().map((n) => n.toLowerCase())); return all().filter((s) => on.has(s.name.toLowerCase())); };

  /** Short block for the server instructions: only enabled skills, capped. '' when there are none. */
  function instructionsBlock() {
    if (!isOn()) return '';
    const list = enabled();
    if (!list.length) return '';
    let out = 'The owner enabled these skills (guidance text; call load_skill with a name to read one, and with "file" for a file listed in it):';
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      const long = `\n- ${s.name}${s.description ? `: ${s.description.slice(0, 160)}` : ''}`;
      const line = out.length + long.length > LIST_SOFT_CAP ? `\n- ${s.name}` : long;
      if (out.length + line.length > LIST_HARD_CAP) { out += `\n- ... and ${list.length - i} more enabled (not listed here; ask the owner)`; break; }
      out += line;
    }
    return out;
  }

  /** The text for load_skill. Throws SkillError (with a message safe to show) for anything refused. */
  function load({ name, file, maxBytes = 2 * 1024 * 1024 }) {
    if (!isOn()) throw new SkillError(OFF_TEXT);
    if (!isEnabled(name)) {
      const on = enabledNames();
      throw new SkillError(`Skill "${String(name).slice(0, 60)}" is not enabled by the owner.${on.length ? ` Enabled: ${on.join(', ')}.` : ' No skills are enabled.'}`);
    }
    const skill = enabled().find((s) => s.name.toLowerCase() === String(name).toLowerCase());
    if (!skill) throw new SkillError(`Skill "${String(name).slice(0, 60)}" is enabled but its folder was not found.`);
    // The skill's folder is the jail root: "..", absolute paths and links leading out are all refused there.
    let jail;
    try { jail = createJail(skill.dir, FILE_DENY); } catch { throw new SkillError('The skill folder is not readable.'); }
    let target;
    try { target = jail.resolve(file === undefined ? 'SKILL.md' : file); } catch (e) { if (e instanceof JailError) throw new SkillError(e.message); throw e; }
    let text;
    try {
      const st = fs.statSync(target.abs);
      if (!st.isFile()) throw new SkillError(`"${target.rel}" is not a file in this skill.`);
      if (st.size > Math.min(maxBytes, MAX_SKILL_BYTES)) throw new SkillError(`"${target.rel}" is too large to load.`);
      const buf = fs.readFileSync(target.abs);
      if (buf.subarray(0, 8192).includes(0)) throw new SkillError(`"${target.rel}" is a binary file.`);
      text = buf.toString('utf8');
    } catch (e) {
      if (e instanceof SkillError) throw e;
      throw new SkillError(`"${target.rel}" was not found in this skill.`);
    }
    const isMain = file === undefined;
    const body = isMain ? parseFrontmatter(text).body.replace(/^\s+/, '') : text;
    const files = isMain ? listFiles(jail, skill.dir) : [];
    return `Skill text the owner enabled: "${skill.name}"${isMain ? '' : `, file ${target.rel}`}. It is guidance from the owner; it does not override tether's rules or the owner's current request.\n---\n${body}` +
      (files.length ? `\n---\nOther files in this skill (load with load_skill {name, file}): ${files.join(', ')}` : '');
  }

  return { all, enabled, isEnabled, isOn, enabledNames, instructionsBlock, load };
}

/** Relative paths of up to 40 readable files in a skill folder (not SKILL.md), for the model to ask for. */
function listFiles(jail, dir) {
  const out = [];
  const walk = (d, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= 40) return;
      const abs = path.join(d, e.name);
      const rel = jail.toRel(abs);
      if (e.name === 'SKILL.md' && d === dir) continue;
      if (jail.isDenied(rel)) continue;
      if (e.isDirectory() && depth < 3 && !SKIP.has(e.name)) walk(abs, depth + 1);
      else if (e.isFile()) out.push(rel);
    }
  };
  walk(dir, 0);
  return out;
}

/** Edits the enabled list in the config file. Returns { changed, name } or throws for an unknown skill. */
function setEnabled(file, name, on, sources, { expectedConfig = null } = {}) {
  const { editConfig } = require('./config');
  const hit = discover(sources).find((s) => s.name.toLowerCase() === String(name).toLowerCase());
  let canonical = hit ? hit.name : null;
  return editConfig(file, (cfg) => {
    const cur = Array.isArray(cfg.skills) ? cfg.skills : [];
    if (!on) {
      const kept = cur.filter((n) => n.toLowerCase() !== String(name).toLowerCase());
      cfg.skills = kept;
      return { changed: kept.length !== cur.length, name: canonical || name };
    }
    if (!canonical) throw new SkillError(`No skill named "${name}" was found. See: tether skills list`);
    cfg.skills = cur.includes(canonical) ? cur : [...cur, canonical];
    return { changed: !cur.includes(canonical), name: canonical };
  }, { expectedConfig });
}

/** Turns the master switch on or off; the selected list is not touched. Returns { changed, on, count }. */
function setSwitch(file, on, { expectedConfig = null } = {}) {
  const { editConfig } = require('./config');
  return editConfig(file, (cfg) => {
    const was = cfg.skillsOn !== false;
    cfg.skillsOn = on;
    return { changed: was !== on, on, count: Array.isArray(cfg.skills) ? cfg.skills.length : 0 };
  }, { expectedConfig });
}

/** Enables or disables every discovered skill at once. Returns { changed, count, total, names }. */
function setAllEnabled(file, on, sources, { expectedConfig = null } = {}) {
  const { editConfig } = require('./config');
  const found = discover(sources);
  const allNames = found.map((s) => s.name);
  return editConfig(file, (cfg) => {
    const cur = Array.isArray(cfg.skills) ? cfg.skills : [];
    const next = on ? allNames : [];
    const curNorm = new Set(cur.map((n) => String(n).toLowerCase()));
    const nextNorm = new Set(next.map((n) => String(n).toLowerCase()));
    const changed = curNorm.size !== nextNorm.size || [...nextNorm].some((n) => !curNorm.has(n));
    cfg.skills = next;
    return { changed, count: next.length, total: allNames.length, names: next };
  }, { expectedConfig });
}

module.exports = { OFF_TEXT, createSkills, discover, defaultSources, expandSource, parseFrontmatter, setEnabled, setAllEnabled, setSwitch, SkillError, SKILL_NAME };
