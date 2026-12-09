'use strict';
// One event stream for what Gemini does. Every tool call is published here; consumers (the terminal now, a
// supervisor feed later) subscribe. Runs of read-only calls collapse into one summary; anything that changes
// something, asks, fails or is refused is its own event and closes the open summary first, so order stays honest.
// audit.log is written elsewhere from the raw events and is not affected by any of this.
//
// Event shapes (all have id, at, text):
//   { type: 'event',   kind: 'read'|'write'|'command'|'log'|'error', name, project, target, ms, error }
//   { type: 'summary', kind: 'read', count, tools: { git_diff: 6 }, projects: [..], firstAt, lastAt, open }
// subscribe(fn) gets only closed events and summaries. subscribe(fn, { live: true }) also gets the open summary
// each time it changes ({ open: true }), which is what a terminal needs to update one line in place.

const { GLYPHS } = require('./ui');

const DEFAULTS = { mergeMs: 2000, quietMs: 3000, ring: 500 };

const label = (name) => String(name).replace(/_/g, ' ');

/** "git diff ×6 in 4 projects" / "read file ×9, search ×2, git diff ×6 in 4 projects". */
function summaryText(s) {
  const parts = Object.entries(s.tools).map(([name, n]) => `${label(name)} ${GLYPHS.times}${n}`);
  const where = s.projects.length > 1 ? ` in ${s.projects.length} projects` : s.projects.length === 1 ? ` in ${s.projects[0]}` : '';
  return `${parts.join(', ')}${where}`;
}

/**
 * options: { classify(name) -> 'read'|'write'|'command'|undefined, now, setTimer, clearTimer, mergeMs, quietMs, ring }.
 * Time sources are injectable so tests are deterministic.
 */
function createActivity(options = {}) {
  const { classify = () => undefined, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = options;
  const mergeMs = options.mergeMs || DEFAULTS.mergeMs;
  const quietMs = options.quietMs || DEFAULTS.quietMs;
  const ringSize = options.ring || DEFAULTS.ring;
  const listeners = new Set(); // { fn, live }
  const ring = [];
  let seq = 0;
  let open = null; // the summary being built
  let timer = null;
  let idle = null; // consecutive empty waits for supervisor work, shown as one line

  const deliver = (event, live) => { for (const l of listeners) if (!live || l.live) { try { l.fn(event); } catch {} } };
  const record = (event) => {
    event.id = ++seq;
    ring.push(event);
    if (ring.length > ringSize) ring.shift();
    deliver(event, false);
  };
  const stopTimer = () => { if (timer !== null) { clearTimer(timer); timer = null; } };
  const view = (s, isOpen) => ({ ...s, tools: { ...s.tools }, projects: [...s.projects], open: isOpen, text: summaryText(s) });

  const idleView = (isOpen) => ({ type: 'summary', kind: 'idle', count: idle.count, tools: {}, projects: [], firstAt: idle.firstAt, lastAt: idle.lastAt, open: isOpen, text: idle.count > 1 ? `waiting for supervisor work ${GLYPHS.times}${idle.count}` : 'waiting for supervisor work' });
  function closeIdle() {
    if (!idle) return;
    const v = idleView(false);
    idle = null;
    record(v);
  }

  /** Closes the open read summary (if any) and delivers it. */
  function closeOpen() {
    stopTimer();
    if (!open) return;
    const s = open;
    open = null;
    record(view(s, false));
  }
  /** Closes everything open, in order. */
  function flush() { closeIdle(); closeOpen(); }

  function publish(raw) {
    const t = now();
    if (raw.idle) {
      // A wait that came back empty: one open line that counts up, closed by the next thing that happens.
      closeOpen();
      if (!idle) idle = { count: 0, firstAt: t, lastAt: t };
      idle.count++;
      idle.lastAt = t;
      deliver(idleView(true), true);
      return;
    }
    closeIdle();
    const access = raw.kind === 'log' ? undefined : classify(raw.name);
    const mergeable = access === 'read' && !raw.error && raw.kind !== 'log';
    if (!mergeable) {
      flush();
      const kind = raw.error ? 'error' : raw.kind === 'log' ? 'log' : access || 'event';
      const event = { type: 'event', kind, name: raw.name || '', project: raw.project || '', target: raw.target || '', ms: raw.ms, error: raw.error || '', detail: raw.detail || '', logKind: raw.logKind || '', at: t };
      event.text = raw.text || (kind === 'log' ? [event.logKind, event.name, event.detail] : [event.name, event.project ? `[${event.project}]` : '', event.target, event.error ? `failed: ${event.error}` : '']).filter(Boolean).join(' ');
      record(event);
      return;
    }
    if (open && t - open.lastAt > mergeMs) flush();
    if (!open) open = { type: 'summary', kind: 'read', count: 0, tools: {}, projects: [], firstAt: t, lastAt: t };
    open.count++;
    open.lastAt = t;
    open.tools[raw.name] = (open.tools[raw.name] || 0) + 1;
    if (raw.project && !open.projects.includes(raw.project)) open.projects.push(raw.project);
    stopTimer();
    timer = setTimer(flush, quietMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    deliver(view(open, true), true);
  }

  return {
    publish,
    flush,
    subscribe(fn, { live = false } = {}) { const l = { fn, live }; listeners.add(l); return () => listeners.delete(l); },
    /** The last closed events, oldest first, each with a monotonic id. `sinceId` returns only newer ones. */
    recent: (sinceId = 0) => ring.filter((e) => e.id > sinceId),
    hasOpen: () => !!open || !!idle,
  };
}

/**
 * Prints the stream. On a terminal the open summary is one line rewritten in place and printed for good when it
 * closes; elsewhere only closed events are printed. format(event) returns the line text (no newline); filter(event)
 * false hides an event.
 */
function attachTerminal(activity, { write, isTTY, format, filter = () => true }) {
  let openLine = false;
  const clear = () => { if (openLine) { write('\r\x1b[2K'); openLine = false; } };
  return activity.subscribe((event) => {
    if (!filter(event)) return;
    if (event.open) {
      if (!isTTY) return;
      write(`\r\x1b[2K${format(event)}`);
      openLine = true;
      return;
    }
    clear();
    write(`${format(event)}\n`);
  }, { live: true });
}

module.exports = { createActivity, attachTerminal, summaryText, DEFAULTS };
