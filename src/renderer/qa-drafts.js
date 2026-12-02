'use strict';
// QA-DRAFT: the answers being typed into a QA table are kept in localStorage until they are sent / saved, so they
// survive what redraws the table: a window reload, the restart after an update (src/main/autorestart.js), the home's
// session view opened again (session-view.js), the dashboard's QA entry changed by the ルーター. Before, the
// conversation view's QA table (conversation.js makeQaTables) kept nothing and the dashboard's (dashboard.js qaDraft)
// kept its drafts in memory only, so a half-typed answer was lost.
// One localStorage entry: { [key]: { at, answers: string[], rows?: string[] } }. Entries untouched for MAX_AGE_MS are
// dropped, at most MAX entries (the oldest go). Only what the user typed, on this PC (localStorage of the app's
// userData); nothing is sent anywhere.
//
// window.QaDrafts:
//   get(key) -> { at, answers, rows? } | null
//   set(key, answers, rows?)   – all blank -> removed
//   del(key)
(() => {
  const STORE = 'qaDrafts';
  const MAX = 100;
  const MAX_AGE_MS = 14 * 24 * 3600 * 1000;

  function all() {
    try {
      const v = JSON.parse(localStorage.getItem(STORE) || '{}');
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch {
      return {};
    }
  }
  function write(v) {
    try {
      localStorage.setItem(STORE, JSON.stringify(v));
    } catch (err) {
      console.error('[qa-drafts]', err);
    }
  }
  function prune(v, now) {
    for (const k of Object.keys(v)) if (!v[k] || !(now - (v[k].at || 0) < MAX_AGE_MS)) delete v[k];
    const keys = Object.keys(v);
    if (keys.length > MAX) {
      keys.sort((a, b) => (v[a].at || 0) - (v[b].at || 0));
      for (const k of keys.slice(0, keys.length - MAX)) delete v[k];
    }
    return v;
  }

  function get(key) {
    if (!key) return null;
    const d = all()[key];
    if (!d || !Array.isArray(d.answers) || !(Date.now() - (d.at || 0) < MAX_AGE_MS)) return null;
    return d;
  }
  function set(key, answers, rows) {
    if (!key) return;
    const v = all();
    const list = (answers || []).map((a) => String(a || ''));
    if (list.every((a) => !a.trim())) delete v[key];
    else v[key] = { at: Date.now(), answers: list, ...(Array.isArray(rows) ? { rows: rows.map(String) } : {}) };
    write(prune(v, Date.now()));
  }
  function del(key) {
    if (!key) return;
    const v = all();
    if (!(key in v)) return;
    delete v[key];
    write(v);
  }

  window.QaDrafts = { get, set, del };
})();
