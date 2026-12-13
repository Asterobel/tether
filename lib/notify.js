'use strict';
// Event-driven transient notification manager for Tether's conditional Notification panel.
// Zero background polling or permanent timers: a single unref'd setTimeout exists ONLY while a notification is visible.
// Coalesces identical consecutive messages (`×N`) and restores full panel space immediately on expiry or dismissal.

const DEFAULT_TTL = Object.freeze({
  ok: 3000,
  info: 3000,
  warn: 7000,
  error: 7000,
  update: 8000,
});

function createNotifier({
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onChange = () => {},
} = {}) {
  let current = null; // { id, kind, title, text, count, createdAt, expiresAt }
  let seq = 0;
  let timer = null;
  let closed = false;

  const stopTimer = () => {
    if (timer !== null) { clearTimer(timer); timer = null; }
  };

  function emit() {
    if (closed) return;
    try { onChange(get()); } catch {}
  }

  function get() {
    return current ? { ...current } : null;
  }

  function show(text, { kind = 'ok', title = 'Notification', ttlMs = null } = {}) {
    if (closed) return null;
    const clean = String(text || '').trim();
    if (!clean) return get();
    const ttl = ttlMs === Infinity ? Infinity : Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : (DEFAULT_TTL[kind] || 3000);
    const t = now();
    stopTimer();
    if (current && current.kind === kind && current.text === clean && current.title === title) {
      current = { ...current, count: current.count + 1, expiresAt: t + ttl };
    } else {
      current = { id: ++seq, kind, title, text: clean, count: 1, createdAt: t, expiresAt: t + ttl };
    }
    if (ttl === Infinity) { emit(); return get(); }
    timer = setTimer(() => {
      timer = null;
      if (closed) return;
      current = null;
      emit();
    }, ttl);
    if (timer && typeof timer.unref === 'function') timer.unref();
    emit();
    return get();
  }

  function dismiss() {
    stopTimer();
    if (!current) return false;
    current = null;
    emit();
    return true;
  }

  function close() {
    closed = true;
    stopTimer();
    current = null;
  }

  return {
    show,
    dismiss,
    get,
    close,
    get active() { return current !== null; },
    get hasTimer() { return timer !== null; },
  };
}

module.exports = { createNotifier, DEFAULT_TTL };
