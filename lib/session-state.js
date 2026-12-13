'use strict';
// Authoritative real-time session activity tracker for one Tether terminal session.
// Tracks live in-flight MCP tool executions, approval waits, pause state, connected clients, and last-active time.
//
// Relative-time stability:
// - Internal `lastActiveAt` updates precisely on every qualifying activity event.
// - Visible `lastActive` displays "Now" for < 60,000 ms, "1m Ago" for 60,000..119,999 ms, "2m Ago" for 120,000..179,999 ms, etc.
// - Schedules at most ONE adaptive unref'd timer for the next exact visible elapsed-time boundary from `lastActiveAt`
//   (zero 1-second polling, zero redundant timer churn when no boundary shifts).
// - Suppresses redundant `onChange` notifications when repeated activity leaves the visible status and `lastActive`
//   representation unchanged (e.g., already displaying "Now").
const { ago } = require('./banner');
const { stripControl } = require('./termsafe');
const { DAY_MS, formatRelativeAge, nextRelativeBoundaryMs } = require('./format');

const cleanClient = (name) => stripControl(String(name || '')).trim().slice(0, 80);

/**
 * Classifies whether a `tools/call` invocation is a pure background supervisor wait (no actionable payload).
 * Only a positive `wait_s` with no `report`, `question`, or non-empty `ack` qualifies; malformed args return false.
 */
function isBackgroundSupervisorWait(name, args) {
  if (name !== 'supervisor_inbox') return false;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  const wait = Number(args.wait_s);
  if (!Number.isFinite(wait) || wait <= 0) return false;
  if (args.report !== undefined && args.report !== null && String(args.report).trim() !== '') return false;
  if (args.question !== undefined && args.question !== null && String(args.question).trim() !== '') return false;
  if (args.ack !== undefined && args.ack !== null) {
    if (Array.isArray(args.ack)) { if (args.ack.length > 0) return false; }
    else if (String(args.ack).trim() !== '') return false;
  }
  return true;
}

/**
 * Synchronous, authoritative request-admission barrier for race-free exclusive transitions (e.g. updates).
 * Independent of Supervisor enablement: once `beginExclusive()` succeeds, no new requests can enter until `restore()`.
 */
function createAdmissionGate() {
  let closed = false;
  let inflight = 0;
  return {
    get closed() { return closed; },
    get inflight() { return inflight; },
    tryEnter() {
      if (closed) return null;
      inflight++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        inflight = Math.max(0, inflight - 1);
      };
    },
    beginExclusive({ isBusy = null } = {}) {
      if (closed) return { ok: false, reason: 'already-closed', inflight };
      closed = true;
      if (inflight > 0 || (typeof isBusy === 'function' && isBusy())) {
        closed = false;
        return { ok: false, reason: 'busy', inflight };
      }
      let restored = false;
      return {
        ok: true,
        restore() {
          if (restored) return;
          restored = true;
          closed = false;
        },
      };
    },
  };
}

/** Exact milliseconds until `compactAgo(lastActiveAt, now)` will visibly change, or 0 if no refresh is needed. */
function nextRelativeTickMs(lastActiveAt, now = Date.now()) {
  return nextRelativeBoundaryMs(lastActiveAt, now);
}

/** Compact relative age string: "Now" (<60s), "1m Ago", "2m Ago", "2h Ago", "3d Ago", or "" when never active. */
function compactAgo(ts, now = Date.now()) {
  return formatRelativeAge(ts, now);
}

/**
 * Creates the authoritative session state store for one Tether session.
 * All timers and clock sources are injectable for deterministic testing.
 */
function createSessionState({
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onChange = () => {},
  initialConnected = false,
  initialLastActiveAt = 0,
  initialConnections = [],
} = {}) {
  const activeCalls = new Map(); // callId -> { id, name, project, startedAt, clientName }
  let seq = 0;
  let connected = !!initialConnected;
  let lastActiveAt = Number(initialLastActiveAt) || 0;
  let connections = Array.isArray(initialConnections) ? initialConnections.slice() : [];
  let awaitingApproval = null; // { tool, command }
  let pause = { paused: false, state: 'running', ownerReason: '', supervisorReason: '' };
  let tickTimer = null;
  let tickDueAt = 0;
  let closed = false;
  let lastViewKey = '';

  const stopTimer = () => {
    if (tickTimer !== null) {
      clearTimer(tickTimer);
      tickTimer = null;
      tickDueAt = 0;
    }
  };

  function viewKeyOf(snap) {
    const connNames = snap.connections.map((c) => c.name).join(',');
    return `${snap.phase}|${snap.connected ? 1 : 0}|${snap.paused ? 1 : 0}|${snap.pausedNote}|${snap.activeCount}|${snap.currentTool}|${snap.lastActive}|${connNames}`;
  }

  function scheduleTick(t = now()) {
    if (closed || !lastActiveAt || activeCalls.size > 0 || awaitingApproval) {
      stopTimer();
      return;
    }
    const delay = nextRelativeTickMs(lastActiveAt, t);
    if (!delay || delay > DAY_MS * 2) {
      stopTimer();
      return;
    }
    const targetDue = t + delay;
    // Coalesce: if an existing timer is already scheduled for this exact boundary, do not churn timers.
    if (tickTimer !== null && tickDueAt === targetDue) return;
    stopTimer();
    tickDueAt = targetDue;
    tickTimer = setTimer(() => {
      tickTimer = null;
      tickDueAt = 0;
      if (closed) return;
      const firedAt = now();
      emit(firedAt);
      scheduleTick(firedAt);
    }, delay);
    if (tickTimer && typeof tickTimer.unref === 'function') tickTimer.unref();
  }

  function emit(t = now(), { force = false } = {}) {
    if (closed) return false;
    const snap = snapshot(t);
    const key = viewKeyOf(snap);
    if (!force && key === lastViewKey) return false;
    lastViewKey = key;
    try { onChange(snap); } catch {}
    return true;
  }

  function updateClientUsage(clientName, ts) {
    const clean = cleanClient(clientName);
    if (!clean) return;
    const idx = connections.findIndex((c) => c && c.name === clean);
    if (idx >= 0) {
      connections = connections.map((c, i) => (i === idx ? { ...c, used: Math.max(c.used || 0, ts) } : c));
    } else {
      connections = [{ name: clean, since: ts, used: ts }, ...connections];
    }
  }

  /**
   * Records the start of an authenticated MCP tool call on this session.
   * Returns a call handle id to pass to `finishCall`.
   * Note: idle long-poll `supervisor_inbox(wait_s)` waits pass `background: true` so waiting does not claim "Working".
   */
  function startCall({ name = 'tool', project = '', clientName = '', background = false } = {}) {
    if (closed) return 0;
    const id = ++seq;
    const t = now();
    const clean = cleanClient(clientName);
    connected = true;
    if (!background) {
      lastActiveAt = Math.max(lastActiveAt, t);
      updateClientUsage(clean, t);
      activeCalls.set(id, { id, name: stripControl(String(name || 'tool')).slice(0, 60), project: stripControl(String(project || '')).slice(0, 80), startedAt: t, clientName: clean });
      stopTimer();
      emit(t);
    }
    return id;
  }

  /**
   * Records completion (success, error, blocked, or canceled) of an MCP tool call.
   * Concurrent calls remain active until the last one finishes.
   */
  function finishCall(id, { name = '', clientName = '', idle = false } = {}) {
    if (closed) return;
    const had = activeCalls.delete(id);
    const t = now();
    if (!idle) {
      connected = true;
      lastActiveAt = Math.max(lastActiveAt, t);
      updateClientUsage(clientName, t);
    }
    if (had || !idle) {
      emit(t);
      scheduleTick(t);
    }
  }

  /**
   * Records a qualifying authenticated activity event.
   * Always updates internal `lastActiveAt` and reschedules the next relative-time boundary,
   * but emits `onChange` ONLY when the visible representation (e.g. `1m Ago` -> `Now`, or new client/connected state) changes.
   */
  function touchActivity({ clientName = '', ts = null } = {}) {
    if (closed) return;
    const t = ts !== null ? Number(ts) : now();
    if (!Number.isFinite(t) || t <= 0) return;
    connected = true;
    if (t > lastActiveAt) lastActiveAt = t;
    updateClientUsage(clientName, t);
    emit(now());
    scheduleTick(now());
  }

  /** Updates the known OAuth connections list from Hub / standalone OAuth without regressing fresher local activity. */
  function syncConnections(list, { isConnected = null } = {}) {
    if (closed) return;
    const arr = Array.isArray(list) ? list.filter((c) => c && typeof c === 'object').map((c) => ({ ...c, name: cleanClient(c.name || 'App') || 'App' })) : [];
    const maxKnown = arr.reduce((m, c) => Math.max(m, (c && c.used) || 0, (c && c.since) || 0), 0);
    // Merge fresher in-memory `used` timestamps per client name so Hub snapshots never rewind live activity.
    const prevByName = new Map(connections.map((c) => [c.name, c]));
    connections = arr.map((c) => {
      const prev = prevByName.get(c.name);
      return prev && (prev.used || 0) > (c.used || 0) ? { ...c, used: prev.used } : c;
    });
    if (maxKnown > lastActiveAt) lastActiveAt = maxKnown;
    if (isConnected !== null) connected = !!isConnected || activeCalls.size > 0;
    else if (arr.length > 0 && maxKnown > 0) connected = true;
    const t = now();
    emit(t);
    scheduleTick(t);
  }

  function setConnected(val) {
    const next = !!val;
    if (connected === next) return;
    connected = next;
    const t = now();
    emit(t);
    scheduleTick(t);
  }

  function setAwaitingApproval(info) {
    awaitingApproval = info ? { tool: info.tool || 'command', command: info.command || '' } : null;
    if (awaitingApproval) stopTimer();
    const t = now();
    emit(t);
    if (!awaitingApproval) scheduleTick(t);
  }

  function setPause(p) {
    pause = p ? {
      paused: !!p.paused,
      state: p.state || (p.paused ? 'paused' : 'running'),
      ownerReason: p.ownerReason || '',
      supervisorReason: p.supervisorReason || '',
    } : { paused: false, state: 'running', ownerReason: '', supervisorReason: '' };
    const t = now();
    emit(t);
    scheduleTick(t);
  }

  function snapshot(t = now()) {
    const calls = [...activeCalls.values()];
    const latestCall = calls.length ? calls[calls.length - 1] : null;
    let phase;
    if (pause.paused) phase = 'paused';
    else if (awaitingApproval) phase = 'awaiting_approval';
    else if (calls.length > 0) phase = 'working';
    else if (connected) phase = 'ready';
    else phase = 'disconnected';

    return {
      phase,
      connected,
      paused: pause.paused,
      pausedNote: pause.ownerReason || pause.supervisorReason || '',
      activeCount: calls.length,
      currentTool: awaitingApproval ? awaitingApproval.tool : (latestCall ? latestCall.name : ''),
      activeCalls: calls,
      lastActiveAt,
      lastActive: lastActiveAt ? compactAgo(lastActiveAt, t) : '',
      lastActiveLong: lastActiveAt ? ago(lastActiveAt, t) : '',
      connections: connections.slice(),
    };
  }

  function close() {
    closed = true;
    stopTimer();
    activeCalls.clear();
  }

  lastViewKey = viewKeyOf(snapshot(now()));
  if (lastActiveAt > 0) scheduleTick(now());

  return {
    startCall,
    finishCall,
    touchActivity,
    syncConnections,
    setConnected,
    setAwaitingApproval,
    setPause,
    snapshot,
    close,
    get hasTimer() { return tickTimer !== null; },
    get nextTickDueAt() { return tickDueAt; },
  };
}

module.exports = {
  createSessionState,
  createAdmissionGate,
  isBackgroundSupervisorWait,
  nextRelativeTickMs,
  compactAgo,
};
