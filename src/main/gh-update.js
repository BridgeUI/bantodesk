'use strict';
// GHUP: updates from GitHub. The app runs as a released copy (scripts/release.js); RELEASE.json's `from` is the clone it
// was released from (on a user's PC: a clone of the published repository). Every so often this looks at that clone:
//   1. git fetch of its upstream branch (only the fetch; nothing in the folder changes);
//   2. decides: an update is needed when the upstream has commits HEAD does not, HEAD can move to it by fast-forward,
//      and the clone has no uncommitted change to a tracked file and no commit of its own (a clone someone works in is
//      never touched: the reason is told instead);
//   3. per the setting (app-settings.json ghUpdate): 'ask' (default) asks first, 'auto' goes on, 'off' only looks when
//      asked from the palette;
//   4. update: git merge --ff-only, npm ci when package.json / package-lock.json changed, then the release into this
//      app's folder (main.js runRelease). The RELEASE.json it writes makes the app restart once its sessions are idle
//      (src/main/autorestart.js). No tests are run: the new version is simply started.
// Starting a fetched program without a person's yes is what endpoint security rules keep away from, so 'ask' is the
// default. No Electron imports (tests: tmp/gh-update/unit.js).
const MODES = Object.freeze(['ask', 'auto', 'off']);
const DEFAULT_MODE = 'ask';
const FIRST_MS = 5 * 60 * 1000;
const EVERY_MS = 6 * 3600 * 1000;
const SUBJECTS_MAX = 10;

const lines = (s) => String(s || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
const tail = (r) => String((r && (r.stderr || r.stdout || (r.err && r.err.message))) || '').trim().slice(-300);
const ok = (r) => r && !r.err && (r.code === undefined || r.code === 0);

// deps: { repo() -> folder | null, git(args, { cwd, timeoutMs }) -> Promise<{ err?, code?, stdout, stderr }>,
//         npmCi(cwd) -> Promise<{ ok, text }>, release() -> Promise<{ ok, text }>,
//         mode() -> 'ask'|'auto'|'off', ask(info) -> Promise<'update'|'later'|'skip'>, skipped() -> sha | null,
//         setSkipped(sha), notify(text), record(ev) }
function create(deps) {
  let running = null;

  // -> { state: 'none'|'available'|'blocked'|'error', repo, upstream, head, target, behind, ahead, subjects, reason }
  async function check() {
    const repo = deps.repo();
    if (!repo) return { state: 'blocked', reason: 'このアプリは release されたコピーではありません（元のフォルダが分かりません）' };
    const g = (args, timeoutMs = 60_000) => deps.git(args, { cwd: repo, timeoutMs });
    const up = await g(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    const upstream = ok(up) ? lines(up.stdout)[0] : '';
    if (!upstream || !upstream.includes('/')) return { state: 'blocked', repo, reason: `元のフォルダに追跡するブランチがありません（${repo}）` };
    const slash = upstream.indexOf('/');
    const remote = upstream.slice(0, slash);
    const branch = upstream.slice(slash + 1);
    const f = await g(['fetch', '--quiet', remote, branch], 120_000);
    if (!ok(f)) return { state: 'error', repo, upstream, reason: `GitHub から取得できませんでした: ${tail(f)}` };
    const head = lines((await g(['rev-parse', 'HEAD'])).stdout)[0] || '';
    const target = lines((await g(['rev-parse', '@{u}'])).stdout)[0] || '';
    const cnt = await g(['rev-list', '--left-right', '--count', 'HEAD...@{u}']);
    const [ahead, behind] = (lines(cnt.stdout)[0] || '').split(/\s+/).map((n) => Number(n));
    if (!ok(cnt) || !Number.isFinite(ahead) || !Number.isFinite(behind)) return { state: 'error', repo, upstream, reason: `比べられませんでした: ${tail(cnt)}` };
    const base = { repo, upstream, head, target, ahead, behind };
    if (!behind) return { ...base, state: 'none', subjects: [] };
    const subjects = lines((await g(['log', '--format=%s', `-n`, String(SUBJECTS_MAX), 'HEAD..@{u}'])).stdout);
    if (ahead) return { ...base, state: 'blocked', subjects, reason: `元のフォルダに GitHub に無いコミットが ${ahead} 件あります（分岐しているので取り込みません）` };
    const st = await g(['status', '--porcelain', '--untracked-files=no']);
    if (!ok(st)) return { ...base, state: 'error', subjects, reason: `状態を読めませんでした: ${tail(st)}` };
    if (lines(st.stdout).length) return { ...base, state: 'blocked', subjects, reason: '元のフォルダにコミットしていない変更があります（取り込みません）' };
    return { ...base, state: 'available', subjects };
  }

  // the update itself (after check said 'available'). -> { ok, text, npm?: boolean }
  async function update(c) {
    const repo = c.repo;
    const g = (args, timeoutMs = 120_000) => deps.git(args, { cwd: repo, timeoutMs });
    const m = await g(['merge', '--ff-only', '@{u}']);
    if (!ok(m)) return { ok: false, text: `取り込めませんでした（git merge --ff-only）: ${tail(m)}` };
    const changed = lines((await g(['diff', '--name-only', c.head, 'HEAD', '--', 'package.json', 'package-lock.json'])).stdout);
    let npm = false;
    if (changed.length) {
      npm = true;
      const n = await deps.npmCi(repo);
      if (!n || !n.ok) return { ok: false, npm, text: `依存を入れ直せませんでした（npm ci）: ${(n && n.text) || ''}`.slice(0, 600) };
    }
    const r = await deps.release();
    if (!r || !r.ok) return { ok: false, npm, text: `release できませんでした: ${(r && r.text) || ''}`.slice(-600) };
    return { ok: true, npm, text: r.text || '' };
  }

  // One round. manual: from the palette (asks even when off, says "最新です" too). -> { state, ... , updated?, result? }
  async function run({ manual = false } = {}) {
    if (running) return running;
    running = (async () => {
      const mode = MODES.includes(deps.mode()) ? deps.mode() : DEFAULT_MODE;
      if (mode === 'off' && !manual) return { state: 'off' };
      let c;
      try {
        c = await check();
      } catch (err) {
        c = { state: 'error', reason: String((err && err.message) || err).slice(0, 300) };
      }
      deps.record({ ev: 'gh-check', state: c.state, behind: c.behind, ahead: c.ahead, target: c.target ? c.target.slice(0, 12) : undefined, reason: c.reason, manual });
      if (c.state !== 'available') {
        if (manual) await deps.ask({ ...c, kind: 'info' });
        return c;
      }
      if (!manual && deps.skipped() === c.target) return { ...c, state: 'skipped' };
      let answer = 'update';
      if (mode !== 'auto' || manual) answer = await deps.ask({ ...c, kind: 'ask' });
      if (answer === 'skip') deps.setSkipped(c.target);
      if (answer !== 'update') return { ...c, answer };
      deps.notify(`GitHub の新しい版（${c.behind} 件）を取り込んでいます…`);
      const r = await update(c);
      deps.record({ ev: 'gh-update', ok: r.ok, npm: r.npm, target: c.target.slice(0, 12), text: r.ok ? undefined : r.text.slice(0, 300) });
      deps.notify(r.ok ? '新しい版を取り込みました。セッションが手すきになったら再起動します。' : r.text);
      return { ...c, answer, updated: r.ok, result: r };
    })().finally(() => (running = null));
    return running;
  }

  return { check, update, run };
}

module.exports = { create, MODES, DEFAULT_MODE, FIRST_MS, EVERY_MS };
