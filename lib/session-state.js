'use strict';
// Authoritative real-time session activity tracker for one Tether terminal session.
// Tracks live in-flight MCP tool executions, approval waits, pause state, connected clients, and last-active time.
// Schedules at most one adaptive unref'd timer for the next relative-time display boundary (zero wasteful polling).
const { ago } = require('./banner');
const { stripControl } = require('./termsafe');

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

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

/** Computes milliseconds until `ago(lastActiveAt, now)` will visibly change, or 0 if no refresh is needed. */
function nextRelativeTickMs(lastActiveAt, now) {
  if (!lastActiveAt || lastActiveAt <= 0) return 0;
  const age = Math.max(0, now - lastActiveAt);
  if (age < 30_000) return Math.max(1000, 30_000 - age + 100); // banner.ago rounds minutes: <0.5m = "just now", >=0.5m = "1 min ago"
  if (age < HOUR_MS) {
    const curMin = Math.round(age / MINUTE_MS);
    const nextEdge = (curMin + 0.5) * MINUTE_MS;
    return Math.max(1000, Math.ceil(nextEdge - age) + 100);
  }
  if (age < 48 * HOUR_MS) {
    const curH = Math.round(age / HOUR_MS);
    const nextEdge = (curH + 0.5) * HOUR_MS;
    return Math.max(5000, Math.ceil(nextEdge - age) + 250);
  }
  const curD = Math.round(age / DAY_MS);
  const nextEdge = (curD + 0.5) * DAY_MS;
  return Math.max(60_000, Math.ceil(nextEdge - age) + 500);
}

/** Compact relative age string: "just now", "1m ago", "12m ago", "2h ago", "3d ago". */
function compactAgo(ts, now = Date.now()) {
  if (!ts || ts <= 0) return '';
  const age = Math.max(0, now - ts);
  const mins = Math.round(age / MINUTE_MS);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  if (mins < 48 * 60) return `${Math.round(mins / 60)}h ago`;
  return `${Math.round(mins / 1440)}d ago`;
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
  let closed = false;

  const stopTimer = () => {
    if (tickTimer !== null) { clearTimer(tickTimer); tickTimer = null; }
  };

  function scheduleTick() {
    stopTimer();
    if (closed || !lastActiveAt || activeCalls.size > 0 || awaitingApproval) return;
    const delay = nextRelativeTickMs(lastActiveAt, now());
    if (!delay || delay > DAY_MS * 2) return;
    tickTimer = setTimer(() => {
      tickTimer = null;
      if (closed) return;
      emit();
      scheduleTick();
    }, delay);
    if (tickTimer && typeof tickTimer.unref === 'function') tickTimer.unref();
  }

  function emit() {
    if (closed) return;
    try { onChange(snapshot()); } catch {}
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
   * Note: idle long-poll `supervisor_inbox(wait_s)` waits pass `background: true` so waiting does not claim "working".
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
      emit();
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
      emit();
      scheduleTick();
    }
  }

  /** Records a non-tool meaningful authenticated event (e.g., OAuth approval, initial client connect). */
  function touchActivity({ clientName = '', ts = null } = {}) {
    if (closed) return;
    const t = ts !== null ? Number(ts) : now();
    if (!Number.isFinite(t) || t <= 0) return;
    connected = true;
    if (t > lastActiveAt) lastActiveAt = t;
    updateClientUsage(clientName, t);
    emit();
    scheduleTick();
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
    emit();
    scheduleTick();
  }

  function setConnected(val) {
    const next = !!val;
    if (connected === next) return;
    connected = next;
    emit();
    scheduleTick();
  }

  function setAwaitingApproval(info) {
    awaitingApproval = info ? { tool: info.tool || 'command', command: info.command || '' } : null;
    if (awaitingApproval) stopTimer();
    emit();
    if (!awaitingApproval) scheduleTick();
  }

  function setPause(p) {
    pause = p ? {
      paused: !!p.paused,
      state: p.state || (p.paused ? 'paused' : 'running'),
      ownerReason: p.ownerReason || '',
      supervisorReason: p.supervisorReason || '',
    } : { paused: false, state: 'running', ownerReason: '', supervisorReason: '' };
    emit();
    scheduleTick();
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

  if (lastActiveAt > 0) scheduleTick();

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
  };
}

module.exports = { createSessionState, createAdmissionGate, isBackgroundSupervisorWait, compactAgo, nextRelativeTickMs };
