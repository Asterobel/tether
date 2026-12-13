'use strict';
const path = require('node:path');
const { discover, applyFolders } = require('./discovery');
const { createBlock, watchResize, slideViewport, rowsOf, columnsOf } = require('./listview');
const { renderPanel, renderDashboard, hstack, controlBar, alignKV, padCell, cellWidth, wrapText, outerWidth } = require('./frame');
const { createTheme, GLYPHS } = require('./ui');
const { iconFor } = require('./file-icons');
const { stripControl } = require('./termsafe');

function inventory(projects) {
  const groups = new Map();
  for (const p of projects) {
    if (!p.workspace) continue;
    if (!groups.has(p.workspace)) groups.set(p.workspace, {
      path: p.workspace, name: path.basename(p.workspace), type: 'workspace', children: [],
    });
    groups.get(p.workspace).children.push(p);
  }
  const roots = [...groups.values(), ...projects.filter(p => !p.workspace)];
  return { groups, roots, all: [...groups.values(), ...projects] };
}

function visible(state) {
  if (state.review) return state.review;
  const { groups, roots, all } = state.index;
  if (state.query != null) {
    const q = state.query.toLowerCase();
    return all.filter(p => p.name.toLowerCase().includes(q));
  }
  return groups.get(state.workspace)?.children || roots;
}

function scopeText(item) {
  if (item.scope === 'marked') return 'Current and future child projects with recognized markers.';
  if (item.scope === 'members') return 'Only the listed members.';
  return 'Entire project folder.';
}

function chunks(value, width) {
  const out = [];
  let line = '';
  for (const char of stripControl(value)) {
    if (cellWidth(line + char) > width) { out.push(line); line = ''; }
    line += char;
  }
  return [...out, line];
}

function details(item, review, width, theme, setup) {
  if (!item) return [];
  const workspace = item.type === 'workspace';
  const metadata = [['Workspace', item.workspace && path.basename(item.workspace)], ['Path', item.path],
    ['Type', workspace ? 'Workspace' : 'Project']];
  if (workspace) {
    metadata.push(['Projects', item.children.length]);
    if (!review) metadata.push(['Active', item.children.find(p => !p.inactive)?.name]);
  } else if (!review) {
    if (!setup) metadata.push(['Access', item.readOnly ? 'Read-Only' : 'Read-Write']);
    metadata.push(['Status', item.inactive ? 'Inactive' : setup ? 'Selected' : 'Active']);
  }
  const rows = metadata.filter(([, v]) => v != null).map(([label, value]) => [label, stripControl(value)]);
  const labelWidth = Math.max(...rows.map(([label]) => label.length));
  const wrapped = rows.flatMap(([label, value]) => {
    const lines = chunks(value, width - labelWidth - 2);
    return lines.map((line, i) => [i ? '' : label, line]);
  });
  const lines = [theme.bold(stripControl(item.name)), ...alignKV(wrapped, width, { theme })];
  if (review) {
    lines.push(...wrapText(scopeText(item), width));
    if (item.scope === 'members') for (const name of item.children) lines.push(...chunks(name, width));
  }
  return lines;
}

function layout(state) {
  const { cols = 80, rows = 24, query, theme = createTheme(false), setup, review, workspace, action, iconStyle } = state;
  const outerW = outerWidth(cols);
  const list = visible(state);
  const searching = query != null;
  const compact = outerW < 51;
  const controlsH = compact ? 2 : rows < 10 ? 1 : 3;
  const searchH = searching ? (rows < 10 ? 1 : 3) : 0;
  const height = Math.max(1, rows - controlsH - searchH - 2);
  const { cursor, offset } = slideViewport({ ...state, cursor: state.cursor || 0, offset: state.offset || 0, total: list.length, rows: height });
  const item = list[cursor];
  const split = outerW >= 59 && height + 2 >= 6;
  const left = split ? Math.min(outerW - 32, Math.max(24, Math.min(42, state.preferred))) : outerW;
  const right = outerW - left - 1;
  const width = left - 4;
  const enter = review ? (action ? (setup ? 'Continue' : 'Confirm Sharing') : 'Details')
    : item?.type === 'workspace' ? 'Open' : setup ? 'Select' : 'Switch';
  const title = review ? 'Share Folders' : workspace && !searching ? 'Projects / ' + stripControl(path.basename(workspace)) : 'Projects';
  const lines = list.slice(offset, offset + height).map((p, i) => {
    const group = p.type === 'workspace';
    const icon = iconFor({ name: p.name, workspace: group, isDir: true }, iconStyle);
    const name = stripControl(p.name) + (group ? ' (' + p.children.length + ')' : '');
    const active = !review && (group ? p.children.some(c => !c.inactive) : !p.inactive);
    const label = padCell(icon + ' ' + name, width);
    if (i + offset === cursor && !action) return theme.selected(active && theme.enabled ? '\x1b[92m' + label : label);
    return active ? theme.success(label) : label;
  });
  if (!list.length) lines.push(theme.dim('No matching projects.'));
  const more = details(item, review, (split ? right : left) - 4, theme, setup);
  const showAction = review && split && height > 2;
  const detailsHeight = height - (showAction ? 1 : 0);
  const maxScroll = Math.max(0, more.length - detailsHeight);
  const scroll = Math.min(state.scroll || 0, maxScroll);
  const showDetails = state.expanded && !split;
  const panel = renderPanel({ title: showDetails ? 'Details' : title, lines: showDetails ? more.slice(scroll) : lines,
    height: height + 2, width: left, theme });
  const side = more.slice(scroll, scroll + detailsHeight);
  if (showAction) {
    while (side.length < detailsHeight) side.push('');
    const label = padCell((setup ? 'Continue' : 'Confirm Sharing') + ' ' + GLYPHS.arrow, right - 4);
    side.push(action ? theme.selected(label) : theme.dim(label));
  }
  const result = split ? hstack([panel, renderPanel({ title: 'Details', width: right, height: height + 2,
    lines: side, theme })]) : panel;
  if (searching) {
    const text = stripControl(query) + '_';
    result.push(...(searchH === 1 ? [padCell('/ ' + text, outerW)] : renderPanel({ title: 'Search', lines: [text], width: outerW, theme })));
  }
  const controls = [
    ...(!action ? [[GLYPHS.up + GLYPHS.down, 'Navigate', 4]] : []),
    ...(item && (!review || action || !split) ? [['enter', enter, 1]] : []),
    ...(review ? [['tab', action ? 'Folders' : setup ? 'Continue' : 'Confirm Sharing', 1]] : !searching ? [['/', 'Search', 3]] : []),
    ...(maxScroll || (!split && !review) ? [[GLYPHS.left + GLYPHS.right, 'Details', 3]] : []),
    ['esc', searching ? 'Clear' : 'Back', 0],
    ...(setup && !searching ? [['q', 'Cancel Setup', 0]] : []),
  ];
  const visibleCount = Math.min(height, Math.max(0, list.length - offset));
  const hitRegions = {
    visibleCount,
    mainContentRect: { left: 3, right: Math.max(3, left - 2), top: 2, bottom: Math.max(2, 2 + Math.max(0, visibleCount) - 1) },
    mainPanelRect: { left: 1, right: left, top: 1, bottom: height + 2 },
    sidePanelRect: split ? { left: left + 2, right: outerW, top: 1, bottom: height + 2 } : null,
    actionRect: showAction ? { left: left + 3, right: Math.max(left + 3, outerW - 2), top: height + 1, bottom: height + 1 } : null,
  };
  if (compact) {
    const bar = pairs => padCell(controlBar(pairs, { width: outerW, theme, gap: 1 }), outerW);
    const primary = review ? [[action ? 'enter' : 'tab', action ? enter : setup ? 'Continue' : 'Confirm Sharing', 1], ['left/right', 'Details', 2]]
      : controls.filter(p => p[2] > 0);
    result.push(bar(primary), bar(controls.filter(p => p[2] === 0)));
    return { lines: result, cursor, offset, height, left, split, scroll, maxScroll, item, ...hitRegions };
  }
  const bar = controlBar(controls, { width: controlsH === 1 ? outerW : outerW - 4, theme, gap: outerW < 79 ? 1 : 3 });
  result.push(...(controlsH === 1 ? [padCell(bar, outerW)] : renderPanel({ title: 'Controls', lines: [bar], theme, width: outerW })));
  return { lines: result, cursor, offset, height, left, split, scroll, maxScroll, item, ...hitRegions };
}

function initial(options) {
  const index = inventory(options.projects || []);
  const preferred = (options.review || index.all).reduce((w, p) => Math.max(w, cellWidth(stripControl(p.name)) + (p.children ? 12 : 6)), 28);
  return { cursor: 0, offset: 0, index, preferred, ...options };
}

const renderProjects = options => layout(initial(options)).lines;

function chooseProject(options) {
  const state = initial(options);
  const { io, review, setup } = state;
  const block = createBlock(io.output);
  let frame, parent, beforeSearch;
  const draw = () => {
    frame = layout({ ...state, cols: columnsOf(io.output),
      rows: rowsOf(io.output) - (io.output.tetherFullscreen ? 0 : 1), theme: io.theme });
    state.cursor = frame.cursor;
    state.offset = frame.offset;
    state.scroll = frame.scroll;
    block.draw(frame.lines);
  };
  const position = () => ({ cursor: state.cursor, offset: state.offset, workspace: state.workspace, query: state.query });
  const reset = () => Object.assign(state, { cursor: 0, offset: 0, scroll: 0, expanded: false });
  return new Promise(resolve => {
    const stop = watchResize(io.output, draw);
    io.setMouse?.(true);
    const finish = value => { restore(); stop(); io.setMouse?.(false); block.clear(); resolve(value); };
    const restore = io.setHandler((str, key = {}) => {
      const { name } = key;
      const searching = state.query != null;
      if (key.ctrl || key.meta) return;
      if (name === 'paste' || key.pasted) {
        if (!searching) return;
        state.query = (state.query + stripControl(str)).slice(0, 256);
        reset();
      } else if (name === 'escape') {
        if (searching) Object.assign(reset(), beforeSearch);
        else if (state.expanded || state.scroll) Object.assign(state, { expanded: false, scroll: 0 });
        else if (state.workspace) Object.assign(reset(), parent);
        else return finish(null);
      } else if (name === 'mouse') {
        const { rectContains } = require('./frame');
        if (key.action === 'wheelup' || key.action === 'wheeldown') {
          const step = key.action === 'wheelup' ? -1 : 1;
          if ((frame.sidePanelRect && rectContains(frame.sidePanelRect, key.col, key.row)) || state.expanded) {
            state.scroll = Math.max(0, state.scroll + step);
          } else if (frame.mainPanelRect && rectContains(frame.mainPanelRect, key.col, key.row)) {
            state.cursor += step;
            state.scroll = 0;
          } else return;
        } else if (key.button === 0 && key.action === 'down') {
          if (frame.actionRect && rectContains(frame.actionRect, key.col, key.row)) {
            return finish(review);
          }
          if (frame.visibleCount > 0 && frame.mainContentRect && rectContains(frame.mainContentRect, key.col, key.row)) {
            state.cursor = state.offset + key.row - frame.mainContentRect.top;
            state.action = false;
            state.scroll = 0;
          } else return;
        } else return;
      } else if (name === 'tab' && review) state.action = !state.action;
      else if (name === 'return' || name === 'enter') {
        if (review) {
          if (state.action) return finish(review);
          if (!frame.split) state.expanded = !state.expanded;
        } else if (frame.item?.type === 'workspace') {
          parent = position();
          Object.assign(reset(), { workspace: frame.item.path, query: null });
        } else if (frame.item) return finish(frame.item);
      } else if (name === 'up' || name === 'down') {
        if (state.action) return;
        state.cursor += name === 'up' ? -1 : 1;
        state.scroll = 0;
      } else if (name === 'right' || name === 'left') {
        if (name === 'right' && !frame.split && !state.expanded) state.expanded = true;
        else if (name === 'left' && !state.scroll) state.expanded = false;
        else state.scroll = Math.max(0, state.scroll + (name === 'right' ? 1 : -1));
      } else if (searching) {
        if (name === 'backspace') state.query = [...state.query].slice(0, -1).join('');
        else if (str && stripControl(str) === str) state.query = (state.query + str).slice(0, 256);
        reset();
      } else if (setup && str?.toLowerCase() === 'q') return finish('cancel');
      else if (!review && str === '/') {
        beforeSearch = position();
        reset();
        state.query = '';
      } else return;
      draw();
    });
    draw();
  });
}

async function reviewFolders(options) {
  const { io, folders, setup, cache } = options;
  const controller = new AbortController();
  let cancelled;
  const block = createBlock(io.output);
  const restore = io.setHandler((str, key = {}) => {
    if (key.pasted || key.name === 'paste' || key.meta || key.ctrl || controller.signal.aborted) return;
    if (key.name === 'escape' || (setup && str?.toLowerCase() === 'q')) {
      cancelled = key.name === 'escape' ? null : 'cancel';
      controller.abort();
    }
  });
  let review;
  try {
    const controls = [['esc', 'Back'], ...(setup ? [['q', 'Cancel Setup']] : [])];
    const cols = columnsOf(io.output);
    const rows = rowsOf(io.output) - (io.output.tetherFullscreen ? 0 : 1);
    const width = outerWidth(cols);
    block.draw(renderDashboard({
      main: { title: 'Share Folders', lines: ['Checking folders' + GLYPHS.ellipsis] },
      controlsText: controlBar(controls, { width: rows >= 10 ? width - 4 : width, theme: io.theme, gap: 1 }),
      rows, cols, theme: io.theme, fullscreen: !!io.output.tetherFullscreen,
    }));
    review = await discover(folders, { signal: controller.signal, cache });
  } catch (error) {
    if (controller.signal.aborted) return cancelled;
    throw error;
  } finally { restore(); block.clear(); }
  return review.length ? chooseProject({ ...options, review }) : null;
}

module.exports = { chooseProject, renderProjects, reviewFolders, applyFolders };
