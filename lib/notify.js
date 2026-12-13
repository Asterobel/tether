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
  scope = 'home',
} = {}) {
  let current = null; // { id, kind, title, text, count, createdAt, expiresAt, scope }
  let seq = 0;
  let timer = null;
  let closed = false;
  let listener = typeof onChange === 'function' ? onChange : () => {};

  const stopTimer = () => {
    if (timer !== null) { clearTimer(timer); timer = null; }
  };

  function emit() {
    if (closed) return;
    try { listener(get()); } catch {}
  }

  function get() {
    return current ? { ...current } : null;
  }

  function show(text, { kind = 'ok', title = 'Notification', ttlMs = null, scope: itemScope = scope } = {}) {
    if (closed) return null;
    const clean = String(text || '').trim();
    if (!clean) return get();
    const ttl = ttlMs === Infinity ? Infinity : Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : (DEFAULT_TTL[kind] || 3000);
    const t = now();
    stopTimer();
    if (current && current.kind === kind && current.text === clean && current.title === title && current.scope === itemScope) {
      current = { ...current, count: current.count + 1, expiresAt: t + ttl };
    } else {
      current = { id: ++seq, kind, title, text: clean, count: 1, createdAt: t, expiresAt: t + ttl, scope: itemScope };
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
    if (closed) return false;
    const had = current !== null;
    closed = true;
    stopTimer();
    current = null;
    listener = () => {};
    return had;
  }

  return {
    show,
    dismiss,
    get,
    close,
    dispose: close,
    scope,
    get active() { return current !== null; },
    get hasTimer() { return timer !== null; },
    get disposed() { return closed; },
  };
}

/**
 * Application notification center with explicit lifecycle ownership:
 * - `app`: application-wide operational notifications (tunnel progress, app connect/sign-out, updates).
 * - `home`: Home-local transient notifications (project switch, folders shared, status lines).
 * - `createScope(name)`: strictly isolated screen/interaction-local notifications (Settings, Commands, overlays)
 *   whose state and timers are disposed immediately on exit and can never leak onto Home.
 */
function createNotificationCenter({
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onChange = () => {},
} = {}) {
  let closed = false;
  let seq = 0;
  let lastKey = '';
  const scopes = new Set();

  const effective = () => {
    const h = home.get();
    const a = app.get();
    if (h && a) return h._order >= a._order ? h : a;
    return h || a || null;
  };
  const publicView = (n) => {
    if (!n) return null;
    const { _order, ...rest } = n;
    return rest;
  };
  const keyOf = (n) => (n ? `${n.scope}:${n.id}:${n.count}:${n.text}` : '');
  const emit = () => {
    if (closed) return;
    const cur = effective();
    const k = keyOf(cur);
    if (k === lastKey) return;
    lastKey = k;
    try { onChange(publicView(cur)); } catch {}
  };

  let homeOrder = 0;
  let appOrder = 0;
  const home = createNotifier({ now, setTimer, clearTimer, scope: 'home', onChange: emit });
  const app = createNotifier({ now, setTimer, clearTimer, scope: 'app', onChange: emit });

  const withOrder = (channel, getOrder) => ({
    ...channel,
    get() {
      const n = channel.get();
      return n ? { ...n, _order: getOrder() } : null;
    },
  });
  const homeOrdered = withOrder(home, () => homeOrder);
  const appOrdered = withOrder(app, () => appOrder);

  function get() {
    const h = homeOrdered.get();
    const a = appOrdered.get();
    const pick = h && a ? (h._order >= a._order ? h : a) : (h || a || null);
    return publicView(pick);
  }

  function show(text, opts = {}) {
    if (closed) return null;
    const scope = opts.scope === 'app' ? 'app' : 'home';
    if (scope === 'app') {
      appOrder = ++seq;
      return app.show(text, { ...opts, scope: 'app' });
    }
    homeOrder = ++seq;
    return home.show(text, { ...opts, scope: 'home' });
  }

  function dismiss() {
    const cur = get();
    if (!cur) return false;
    return cur.scope === 'app' ? app.dismiss() : home.dismiss();
  }

  function dismissScope(scope = 'home') {
    if (scope === 'app') return app.dismiss();
    return home.dismiss();
  }

  function createScope(scopeName = 'overlay', { onChange: scopeOnChange = () => {} } = {}) {
    if (closed) {
      const dead = createNotifier({ now, setTimer, clearTimer, scope: scopeName });
      dead.close();
      dead.createChildScope = () => dead;
      return dead;
    }
    const children = new Set();
    let disposed = false;
    const inner = createNotifier({
      now,
      setTimer,
      clearTimer,
      scope: scopeName,
      onChange: (n) => {
        if (disposed || closed) return;
        try { scopeOnChange(n); } catch {}
      },
    });
    const scopeObj = {
      scope: scopeName,
      show(text, opts = {}) {
        if (disposed || closed) return null;
        return inner.show(text, { ...opts, scope: scopeName });
      },
      dismiss() {
        if (disposed || closed) return false;
        return inner.dismiss();
      },
      get() {
        return disposed || closed ? null : inner.get();
      },
      createChildScope(childName, childOpts = {}) {
        if (disposed || closed) {
          const dead = createNotifier({ now, setTimer, clearTimer, scope: childName });
          dead.close();
          dead.createChildScope = () => dead;
          return dead;
        }
        const child = createScope(childName, childOpts);
        children.add(child);
        const origDispose = child.dispose;
        child.dispose = () => {
          children.delete(child);
          return origDispose();
        };
        child.close = child.dispose;
        return child;
      },
      dispose() {
        if (disposed) return false;
        disposed = true;
        scopes.delete(scopeObj);
        for (const child of [...children]) child.dispose();
        children.clear();
        return inner.close();
      },
      get active() { return !disposed && !closed && inner.active; },
      get hasTimer() {
        if (inner.hasTimer) return true;
        for (const child of children) if (child.hasTimer) return true;
        return false;
      },
      get disposed() { return disposed || closed; },
    };
    scopeObj.close = scopeObj.dispose;
    scopes.add(scopeObj);
    return scopeObj;
  }

  function close() {
    closed = true;
    for (const s of [...scopes]) s.dispose();
    scopes.clear();
    home.close();
    app.close();
  }

  return {
    show,
    dismiss,
    dismissScope,
    get,
    getScope: (s) => (s === 'app' ? app.get() : home.get()),
    createScope,
    close,
    get active() { return get() !== null; },
    get hasTimer() { return home.hasTimer || app.hasTimer; },
    get scopeCount() { return scopes.size; },
    hasScopeTimer() {
      for (const s of scopes) if (s.hasTimer) return true;
      return false;
    },
  };
}

module.exports = { createNotifier, createNotificationCenter, DEFAULT_TTL };
