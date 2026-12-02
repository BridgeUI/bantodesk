'use strict';
// Scheduled requests (予定の依頼, docs/ideas-202611-article.md 案 B): at a set time of day a fixed request is put in the inbox.
// Only app-side timers (main.js startSchedules); no OS task scheduler / autostart (CLAUDE.md). Pure functions, no Electron imports.
//
// manager-settings.json { schedules: Schedule[] }
//   Schedule = { id, enabled, time: 'HH:MM' (local), days: number[] (0 = Sunday … 6; [] = every day), folder: absolute path,
//                text, lastRun: 'YYYY-MM-DD' | '' (the local day it last fired, or was created already past its time) }
//
// Rule (dueIds): enabled, today is one of days, lastRun is not today, and now >= time. So
//   - a day the app was closed is caught up ONCE when it opens past the time (only today; earlier days are not replayed),
//   - the same day never fires twice (lastRun is saved before the item is added),
//   - opening before the time waits for the time.
const path = require('path');
const crypto = require('crypto');

const MAX = 20;
const TEXT_MAX = 2000;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_WORDS = ['日', '月', '火', '水', '木', '金', '土'];

const pad = (n) => String(n).padStart(2, '0');
const dayOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const minutesOf = (time) => {
  const m = TIME_RE.exec(time);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const newId = () => 's' + crypto.randomBytes(4).toString('hex');

function sanitizeOne(o) {
  if (!o || typeof o !== 'object') return null;
  const time = typeof o.time === 'string' && TIME_RE.test(o.time.trim()) ? o.time.trim() : null;
  const folder = typeof o.folder === 'string' && path.isAbsolute(o.folder) ? o.folder.slice(0, 1000) : null;
  const text = typeof o.text === 'string' ? o.text.trim().slice(0, TEXT_MAX) : '';
  if (!time || !folder || !text) return null;
  const days = [...new Set((Array.isArray(o.days) ? o.days : []).map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))].sort();
  return {
    id: typeof o.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(o.id) ? o.id : newId(),
    enabled: o.enabled !== false,
    time,
    days: days.length === 7 ? [] : days,
    folder,
    text,
    lastRun: typeof o.lastRun === 'string' && DAY_RE.test(o.lastRun) ? o.lastRun : '',
  };
}

// any value (a hand-edited file) -> clean Schedule[] (bad rows dropped, ids unique, at most MAX)
function normalize(list) {
  const out = [];
  const seen = new Set();
  for (const o of Array.isArray(list) ? list : []) {
    const s = sanitizeOne(o);
    if (!s) continue;
    if (seen.has(s.id)) s.id = newId();
    seen.add(s.id);
    out.push(s);
    if (out.length >= MAX) break;
  }
  return out;
}

// ids of the schedules that fire at `now` (a Date)
function dueIds(list, now) {
  const today = dayOf(now);
  const nowMin = now.getHours() * 60 + now.getMinutes();
  return normalize(list)
    .filter((s) => s.enabled && (!s.days.length || s.days.includes(now.getDay())) && s.lastRun !== today && nowMin >= minutesOf(s.time))
    .map((s) => s.id);
}

// a new schedule from the screen { time, days?, folder, text } -> Schedule | null. One created already past today's time starts
// tomorrow (lastRun = today), so adding at 10:00 a 9:00 request does not fire at once.
function create(o, now) {
  const s = sanitizeOne({ ...o, id: undefined, enabled: true, lastRun: '' });
  if (!s) return null;
  if (now && now.getHours() * 60 + now.getMinutes() >= minutesOf(s.time)) s.lastRun = dayOf(now);
  return s;
}

const whenText = (s) => `${s.days.length ? '毎週' + s.days.map((d) => DAY_WORDS[d]).join('・') : '毎日'} ${s.time}`;
// the inbox item text: the body, then the mark of its schedule
const itemText = (s) => `${s.text}\n\n（予定の依頼: ${whenText(s)}）`;
const itemTitle = (s) => `予定: ${s.text.replace(/\s+/g, ' ').slice(0, 30)}`;

module.exports = { MAX, TEXT_MAX, normalize, dueIds, create, dayOf, whenText, itemText, itemTitle };
