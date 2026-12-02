'use strict';
// STALL: records what stops the app, in normal use, so a window that stops answering for seconds can be traced to its cause.
// On Windows a window shows (応答なし) when the main process does not pump messages for ~5 s, so the main thread is
// the first suspect: every synchronous fs / child_process call made in main is timed (one performance.now() pair) and
// a slow one (>= SLOW_MS) is kept with the caller (the first frames under src/); an IPC handler whose synchronous part
// is slow is kept with its channel; the event loop lag (a 250 ms timer that fired late) is kept with the IPC / fs call
// that ran meanwhile. A window whose renderer stops answering ('unresponsive' / 'responsive') and long tasks reported
// by the windows (stall:report) are kept too.
// One file: <userData>/logs/stalls.jsonl, lines { at, kind, ms, ... }, written in the background every FLUSH_MS (one
// append per flush), cut to its last half above MAX_BYTES. Local only; nothing is sent anywhere. What is kept: times,
// durations, fs function names, the file name's last two parts, channel names, src/ frames. No file contents.
// AGENT_TERMINAL_STALL_MS: the threshold (tests).
const path = require('path');
const { performance } = require('perf_hooks');

const SLOW_MS = Math.max(1, Number(process.env.AGENT_TERMINAL_STALL_MS) || 200);
const LAG_TICK_MS = 250;
const FLUSH_MS = 10_000;
const MAX_BYTES = 1024 * 1024;
const KEEP_IN_MEMORY = 500;

const FS_SYNC = ['readFileSync', 'writeFileSync', 'appendFileSync', 'statSync', 'lstatSync', 'existsSync', 'readdirSync', 'renameSync', 'unlinkSync', 'mkdirSync', 'rmSync', 'rmdirSync', 'copyFileSync', 'openSync', 'readSync', 'writeSync', 'closeSync', 'fstatSync', 'realpathSync', 'accessSync', 'utimesSync', 'opendirSync'];
const CP_SYNC = ['execFileSync', 'execSync', 'spawnSync'];

let lines = []; // waiting for the next flush
const recent = []; // the last KEEP_IN_MEMORY, for status()
let file = null;
let current = ''; // the IPC handler / fs call running now (what a late timer tick ran into)
let installed = false;

const short = (p) => {
  if (typeof p !== 'string') return typeof p === 'number' ? `fd${p}` : '';
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.slice(-2).join('/').slice(0, 120);
};
function caller() {
  const st = String(new Error().stack || '').split('\n').slice(3);
  const own = st.filter((l) => /[\\/]src[\\/]/.test(l) && !/stall-log\.js/.test(l)).slice(0, 3);
  return own.map((l) => l.trim().replace(/^at /, '').replace(/\(.*[\\/]src[\\/]/, '(src/').slice(0, 160));
}

function record(entry) {
  const e = { at: new Date().toISOString(), ...entry };
  lines.push(JSON.stringify(e));
  recent.push(e);
  if (recent.length > KEEP_IN_MEMORY) recent.shift();
  if (lines.length > 2000) lines = lines.slice(-1000);
}

function wrap(mod, names, kind) {
  for (const name of names) {
    const orig = mod[name];
    if (typeof orig !== 'function' || orig.__stall) continue;
    const w = function (...args) {
      const t0 = performance.now();
      const prev = current;
      current = `${kind}.${name} ${short(args[0])}`;
      try {
        return orig.apply(this, args);
      } finally {
        current = prev;
        const ms = performance.now() - t0;
        if (ms >= SLOW_MS) record({ kind, fn: name, ms: Math.round(ms), target: kind === 'fs' ? short(args[0]) : short(String(args[0] || '')), from: caller() });
      }
    };
    w.__stall = true;
    mod[name] = w;
  }
}

function wrapIpc(ipcMain) {
  for (const method of ['handle', 'on', 'once', 'handleOnce']) {
    const orig = ipcMain[method];
    if (typeof orig !== 'function') continue;
    ipcMain[method] = function (channel, fn) {
      if (typeof fn !== 'function') return orig.call(this, channel, fn);
      const timed = function (...args) {
        const t0 = performance.now();
        const prev = current;
        current = `ipc ${channel}`;
        try {
          return fn.apply(this, args); // an async handler: its synchronous part up to the first await
        } finally {
          current = prev;
          const ms = performance.now() - t0;
          if (ms >= SLOW_MS) record({ kind: 'ipc', channel: String(channel).slice(0, 80), ms: Math.round(ms) });
        }
      };
      return orig.call(this, channel, timed);
    };
  }
}

function watchLag() {
  let last = performance.now();
  const t = setInterval(() => {
    const now = performance.now();
    const lag = now - last - LAG_TICK_MS;
    last = now;
    if (lag >= Math.max(SLOW_MS, 500)) record({ kind: 'main-lag', ms: Math.round(lag), during: current || undefined });
  }, LAG_TICK_MS);
  if (t.unref) t.unref();
}

async function flush() {
  if (!file || !lines.length) return;
  const out = lines.join('\n') + '\n';
  lines = [];
  const fsp = require('fs').promises;
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.appendFile(file, out);
    const st = await fsp.stat(file);
    if (st.size > MAX_BYTES) {
      const text = await fsp.readFile(file, 'utf8');
      await fsp.writeFile(file, text.slice(text.indexOf('\n', text.length - MAX_BYTES / 2) + 1));
    }
  } catch {}
}

// install({ ipcMain, userData }) – as early as possible in main.js (before modules call fs / child_process)
function install({ ipcMain, userData }) {
  if (installed) return;
  installed = true;
  file = path.join(userData, 'logs', 'stalls.jsonl');
  wrap(require('fs'), FS_SYNC, 'fs');
  wrap(require('child_process'), CP_SYNC, 'proc');
  if (ipcMain) wrapIpc(ipcMain);
  watchLag();
  const t = setInterval(() => void flush(), FLUSH_MS);
  if (t.unref) t.unref();
  record({ kind: 'start', ms: 0, pid: process.pid, platform: process.platform });
}

// A window: renderer 'unresponsive' / 'responsive' (role: 'manager' | 'project' | …)
function watchWindow(win, role) {
  let since = 0;
  const wc = win && win.webContents;
  if (!wc) return;
  wc.on('unresponsive', () => {
    since = performance.now();
    record({ kind: 'window-unresponsive', ms: 0, role: role || '', during: current || undefined });
  });
  wc.on('responsive', () => {
    if (!since) return;
    record({ kind: 'window-responsive', ms: Math.round(performance.now() - since), role: role || '' });
    since = 0;
  });
}

// stall:report from a window: { ms, what } (a long task of the page)
function fromWindow(role, r) {
  const ms = Math.round(Number(r && r.ms) || 0);
  if (!(ms >= SLOW_MS)) return;
  record({ kind: 'window-longtask', ms, role: role || '', what: String((r && r.what) || '').slice(0, 80) || undefined });
}

module.exports = { install, watchWindow, fromWindow, flush, recent: () => recent.slice(), SLOW_MS };
