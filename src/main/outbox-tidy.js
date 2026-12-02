'use strict';
// OBX-TIDY: keeps an outbox's done/ and failed/ small. The ルーター's manager/outbox and each folder's .bantodesk/outbox
// move every processed file into done/ (+ <name>.result.json) or failed/ (+ <name>.error.txt), one or two files per
// action, and nothing removed them (AT-202 only moved old ones into done/<YYYY-MM-DD>/): about 3,000 files in a month
// on one PC, each one opened and scanned by the security software on a managed PC. Files older than the keep time are
// written as one line each into <outbox>/log/<YYYY-MM>.jsonl and then removed, so done/ holds about two days of files
// (where the agents read a recent <name>.result.json back) and the history stays in one file per month.
// The former day folders (done/<YYYY-MM-DD>/) are folded the same way and removed.
// A file is removed only after its line was appended; a failed append leaves the file for the next run.
// Runs in the background with fs.promises, a streamed listing, and appends in batches (one open of the log per batch).
const fs = require('fs');
const path = require('path');

const DONE_KEEP_MS = 2 * 24 * 3600 * 1000;
const FAILED_KEEP_MS = 14 * 24 * 3600 * 1000;
const LOG_KEEP_MONTHS = 6;
const LOG_DIR = 'log';
const BODY_MAX = 64 * 1024; // a larger file is kept in the line as the first BODY_MAX characters (text)
const BATCH = 200;
const DAY_DIR_RE = /^\d{4}-\d{2}-\d{2}$/;
const LOG_RE = /^(\d{4})-(\d{2})\.jsonl$/;

const pad = (n) => String(n).padStart(2, '0');
const monthOf = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
};

async function readBody(file) {
  const text = await fs.promises.readFile(file, 'utf8');
  if (text.length > BODY_MAX) return { body: text.slice(0, BODY_MAX), cut: true };
  const t = text.replace(/^﻿/, '').trim();
  if (/\.json$/i.test(file)) {
    try {
      return { body: JSON.parse(t) };
    } catch {}
  }
  return { body: t };
}

// Folds the files of one listing. entries: [{ file, name, mtimeMs }] -> { logged, failed }
async function fold(outbox, box, entries) {
  const res = { logged: 0, failed: 0 };
  const logDir = path.join(outbox, LOG_DIR);
  for (let i = 0; i < entries.length; i += BATCH) {
    const lines = new Map(); // month -> [line]
    const files = new Map(); // month -> [file]
    for (const e of entries.slice(i, i + BATCH)) {
      let b;
      try {
        b = await readBody(e.file);
      } catch {
        res.failed++; // gone meanwhile / held open
        continue;
      }
      const m = monthOf(e.mtimeMs);
      const line = JSON.stringify({ at: new Date(e.mtimeMs).toISOString(), box, name: e.name, ...(b.cut ? { cut: true } : {}), body: b.body });
      if (!lines.has(m)) {
        lines.set(m, []);
        files.set(m, []);
      }
      lines.get(m).push(line);
      files.get(m).push(e.file);
    }
    for (const [m, ls] of lines) {
      try {
        await fs.promises.mkdir(logDir, { recursive: true });
        await fs.promises.appendFile(path.join(logDir, `${m}.jsonl`), ls.join('\n') + '\n');
      } catch {
        res.failed += ls.length; // the files stay; the next run tries again
        continue;
      }
      for (const f of files.get(m)) {
        try {
          await fs.promises.unlink(f);
          res.logged++;
        } catch {
          res.failed++; // logged but not removed: the next run logs it once more (a duplicate line, nothing lost)
        }
      }
    }
  }
  return res;
}

// Files of dir (not sub-folders) older than keepMs (all of them with keepMs 0). -> { old: [{ file, name, mtimeMs }], kept, dirs: [name] }
async function listOld(dir, now, keepMs, prefix = '') {
  const out = { old: [], kept: 0, dirs: [] };
  let d;
  try {
    d = await fs.promises.opendir(dir);
  } catch {
    return out;
  }
  try {
    for await (const ent of d) {
      if (ent.isDirectory()) {
        out.dirs.push(ent.name);
        continue;
      }
      if (!ent.isFile()) continue;
      const file = path.join(dir, ent.name);
      try {
        const st = await fs.promises.stat(file);
        if (now - st.mtimeMs < keepMs) out.kept++;
        else out.old.push({ file, name: prefix + ent.name, mtimeMs: st.mtimeMs });
      } catch {}
    }
  } finally {
    await d.close().catch(() => {});
  }
  return out;
}

// Removes monthly logs older than keepMonths. -> number removed
async function pruneLogs(outbox, now, keepMonths) {
  let names;
  try {
    names = await fs.promises.readdir(path.join(outbox, LOG_DIR));
  } catch {
    return 0;
  }
  const d = new Date(now);
  const limit = d.getFullYear() * 12 + d.getMonth() - keepMonths; // months before this one are removed
  let n = 0;
  for (const name of names) {
    const m = LOG_RE.exec(name);
    if (!m || Number(m[1]) * 12 + Number(m[2]) - 1 >= limit) continue;
    try {
      await fs.promises.unlink(path.join(outbox, LOG_DIR, name));
      n++;
    } catch {}
  }
  return n;
}

// One tidy of an outbox folder. -> { logged, kept, failed, prunedLogs }
async function tidyOutbox(outbox, { now = Date.now(), doneKeepMs = DONE_KEEP_MS, failedKeepMs = FAILED_KEEP_MS, keepMonths = LOG_KEEP_MONTHS } = {}) {
  const res = { logged: 0, kept: 0, failed: 0, prunedLogs: 0 };
  const add = (r) => {
    res.logged += r.logged;
    res.failed += r.failed;
  };
  for (const [box, keepMs] of [['done', doneKeepMs], ['failed', failedKeepMs]]) {
    const dir = path.join(outbox, box);
    const top = await listOld(dir, now, keepMs);
    res.kept += top.kept;
    add(await fold(outbox, box, top.old));
    if (box !== 'done') continue;
    // the former day folders (AT-202): every file in them is older than the keep time already
    for (const day of top.dirs.filter((n) => DAY_DIR_RE.test(n))) {
      const sub = path.join(dir, day);
      const inner = await listOld(sub, now, 0, `${day}/`);
      add(await fold(outbox, box, inner.old));
      await fs.promises.rmdir(sub).catch(() => {}); // only when empty
    }
  }
  res.prunedLogs = await pruneLogs(outbox, now, keepMonths);
  return res;
}

module.exports = { DONE_KEEP_MS, FAILED_KEEP_MS, LOG_KEEP_MONTHS, LOG_DIR, tidyOutbox, monthOf };
