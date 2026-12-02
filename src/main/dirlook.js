'use strict';
// STALL-1: the outbox looks (manager.js watchOutbox poll, propose.js watch tick) listed their folders with readdirSync +
// statSync on the main thread every 2 s; on a PC with endpoint security software each call waits for it, and the stall log
// (src/main/stall-log.js) caught 236-351 ms per readdirSync even on a Mac, so the main thread (every window) stopped.
// AT-202 chose a synchronous look on purpose (async fs waits for a held libuv thread pool), so the same synchronous
// calls now run on a worker thread: they block only that thread and do not use the pool. No Electron imports.
// When the worker cannot start or dies, the look runs here as before.
//
// look(dirs, { match }) -> Promise<[{ dir, ok, files: [{ name, size, mtimeMs }] }]> (regular files whose name matches
// `match`, a RegExp source + flags; ok false = the folder could not be listed). Never rejects.
const fs = require('fs');
const path = require('path');

function lookSync(dirs, match) {
  const re = match ? new RegExp(match.source, match.flags) : null;
  return dirs.map((dir) => {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return { dir, ok: false, files: [] };
    }
    const files = [];
    for (const name of names) {
      if (re && !re.test(name)) continue;
      try {
        const st = fs.statSync(path.join(dir, name));
        if (st.isFile()) files.push({ name, size: st.size, mtimeMs: st.mtimeMs });
      } catch {}
    }
    return { dir, ok: true, files };
  });
}

const WORKER_SRC = `
const { parentPort } = require('worker_threads');
const fs = require('fs');
const path = require('path');
const lookSync = ${lookSync.toString()};
parentPort.on('message', ({ id, dirs, match }) => {
  let res;
  try { res = lookSync(dirs, match); } catch (e) { res = dirs.map((dir) => ({ dir, ok: false, files: [] })); }
  parentPort.postMessage({ id, res });
});`;

let worker = null;
let seq = 0;
const pending = new Map();

function getWorker() {
  if (worker) return worker;
  if (process.env.AGENT_TERMINAL_DIRLOOK_INPROC === '1') return null;
  try {
    const { Worker } = require('worker_threads');
    const w = new Worker(WORKER_SRC, { eval: true });
    w.on('message', ({ id, res }) => {
      const done = pending.get(id);
      pending.delete(id);
      if (!pending.size) w.unref();
      if (done) done.resolve(res);
    });
    const fail = () => {
      if (worker === w) worker = null;
      for (const p of pending.values()) p.resolve(lookSync(p.dirs, p.match)); // the look here, as before
      pending.clear();
    };
    w.on('error', fail);
    w.on('exit', fail);
    w.unref();
    worker = w;
  } catch {
    worker = null;
  }
  return worker;
}

function look(dirs, { match = null } = {}) {
  const list = (dirs || []).filter((d) => typeof d === 'string' && d);
  const m = match ? { source: match.source, flags: match.flags } : null;
  if (!list.length) return Promise.resolve([]);
  const w = getWorker();
  if (!w) return Promise.resolve(lookSync(list, m));
  return new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, { resolve, dirs: list, match: m });
    w.ref();
    w.postMessage({ id, dirs: list, match: m });
  });
}

module.exports = { look, lookSync };
