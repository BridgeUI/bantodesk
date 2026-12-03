'use strict';
// DESK1: 「このプロジェクトを Claude アプリで続ける」 — a project (folder) is handed over to the Claude desktop app as ONE
// new session. The window first stops the folder's sessions (renderer.js desktopHandoff); then here:
//   1. a memo is put together from what the app has, no model call: each session's name, first request, last request and
//      the tail of its last answer (its transcript under ~/.claude/projects), the folder's backlog items not done, and the
//      PROGRESS.md rows not 完了 (src/main/progress.js);
//   2. `claude -p --session-id <new id>` in the folder makes a session whose first turn is that memo (no tools, a short
//      answer: what comes next), so the session exists on disk with the folder as its cwd;
//   3. `claude --desktop --resume <id>` opens it in the Claude desktop app (Claude Code's own handoff; Claude Code
//      2.1.285+, macOS / x64 Windows, a Claude subscription: docs "Manage sessions"). It refuses to run without a
//      terminal ("can't run non-interactively … redirected output"), so main runs it in a pty of the pty host, as a tab's
//      claude (openFn; on a Mac it printed "Opening session <id> in Claude Desktop" and ended in 0.7 s).
// The memo goes only to that claude, which the app starts as it starts every tab; no file is written for it.
// No Electron imports (tests: tmp/desktop-handoff/unit.js).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MEMO_MAX = 16000;
const PER_SESSION_REPLY = 1500;
const PER_PROMPT = 400;
const TAIL_BYTES = 512 * 1024;
const ITEMS_MAX = 20;
const ROWS_MAX = 20;
const RUN_TIMEOUT_MS = 5 * 60 * 1000;
const OPEN_TIMEOUT_MS = 60 * 1000;
const BUDGET_USD = '1';

const oneLine = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const clip = (s, n) => {
  const t = String(s || '').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

// The user's own words in a transcript line (not a tool result, not a command / reminder wrapper). -> string | ''
function userText(o) {
  if (!o || o.type !== 'user' || o.isSidechain || o.isMeta) return '';
  const c = o.message && o.message.content;
  let t = '';
  if (typeof c === 'string') t = c;
  else if (Array.isArray(c)) {
    if (c.some((b) => b && b.type === 'tool_result')) return '';
    t = c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n');
  }
  t = t.trim();
  if (!t || /^<(command-|local-command|system-reminder|bash-)/.test(t)) return '';
  return t;
}
function assistantText(o) {
  if (!o || o.type !== 'assistant' || o.isSidechain) return '';
  const c = o.message && o.message.content;
  if (!Array.isArray(c)) return '';
  return c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n').trim();
}

// The last request and the last answer in the last TAIL_BYTES of a transcript. -> { lastPrompt, lastReply, at }
function tailTurn(file, bytes = TAIL_BYTES) {
  const res = { lastPrompt: '', lastReply: '', at: null };
  let fd;
  try {
    const size = fs.statSync(file).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fd = fs.openSync(file, 'r');
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0 && !(res.lastPrompt && res.lastReply); i--) {
      if (!lines[i].trim()) continue;
      let o;
      try {
        o = JSON.parse(lines[i]);
      } catch {
        continue; // the first, cut line
      }
      if (!res.at && o.timestamp) res.at = o.timestamp;
      if (!res.lastReply) {
        const a = assistantText(o);
        if (a) res.lastReply = a;
      }
      if (!res.lastPrompt) {
        const u = userText(o);
        if (u) res.lastPrompt = u;
      }
    }
  } catch {
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  return res;
}

// data = { folder, sessions: [{ id, name, firstPrompt, lastPrompt, lastReply, at, transcript }], items: [{ no, title,
// status }], rows: [{ n, item, state, next }] } -> the memo (Japanese, ≤ MEMO_MAX)
function buildMemo(data) {
  const out = [];
  const name = path.basename(String(data.folder || '')) || String(data.folder || '');
  out.push(`# 引き継ぎ: ${name}（BantoDesk から）`);
  out.push('');
  out.push(`フォルダ: ${data.folder}`);
  out.push('このフォルダで BantoDesk が動かしていたセッションを止め、状況をこの 1 つのセッションに集めました。ここから作業を続けます。');
  const ss = data.sessions || [];
  out.push('');
  out.push(`## セッション（${ss.length} 件）`);
  if (!ss.length) out.push('- なし');
  ss.forEach((s, i) => {
    out.push('');
    out.push(`### ${i + 1}. ${oneLine(s.name, 80) || '(無題)'}`);
    if (s.firstPrompt) out.push(`- 最初の依頼: ${oneLine(s.firstPrompt, PER_PROMPT)}`);
    if (s.lastPrompt && s.lastPrompt !== s.firstPrompt) out.push(`- 最後の依頼: ${oneLine(s.lastPrompt, PER_PROMPT)}`);
    if (s.at) out.push(`- 最後の動き: ${s.at}`);
    if (s.transcript) out.push(`- 会話の記録（必要なときだけ読む）: ${s.transcript}`);
    if (s.lastReply) {
      out.push('- 最後の返答（末尾）:');
      const tail = s.lastReply.length > PER_SESSION_REPLY ? `…${s.lastReply.slice(-PER_SESSION_REPLY)}` : s.lastReply;
      out.push(tail.split('\n').map((l) => `  > ${l}`).join('\n'));
    }
  });
  const items = (data.items || []).slice(0, ITEMS_MAX);
  out.push('');
  out.push('## 残っている作業（BantoDesk のバックログ）');
  if (!items.length) out.push('- なし');
  for (const it of items) out.push(`- ${it.no ? `${it.no} ` : ''}${oneLine(it.title, 160)}（${it.status}）`);
  const rows = (data.rows || []).slice(0, ROWS_MAX);
  out.push('');
  out.push('## PROGRESS.md の完了していない行');
  if (!rows.length) out.push('- なし（または PROGRESS.md が無い）');
  for (const r of rows) out.push(`- ${r.n} ${oneLine(r.item, 120)}: ${r.state}${r.next && r.next !== '—' ? ` / 次: ${oneLine(r.next, 160)}` : ''}`);
  let text = out.join('\n');
  if (text.length > MEMO_MAX) text = `${text.slice(0, MEMO_MAX)}\n…（長いので切りました）`;
  return text;
}

const firstTurn = (memo) =>
  `${memo}\n\n---\nこれは BantoDesk からの引き継ぎです。まだ何も実行しないでください（ツールも使わない）。内容を読み、次にやることの候補を 3 行以内で答えてください。`;

// The memo's data from the transcripts. sessions: [{ id, name }] (the window's tabs), find(id) -> transcript path | null,
// head(file) -> { firstPrompt } (sessions.js readHead). -> [{ id, name, firstPrompt, lastPrompt, lastReply, at, transcript }]
function sessionData(sessions, { find, head }) {
  const out = [];
  for (const s of sessions || []) {
    if (!s || typeof s.id !== 'string') continue;
    const file = find(s.id);
    const h = file ? head(file) : {};
    const t = file ? tailTurn(file) : {};
    out.push({ id: s.id, name: String(s.name || ''), firstPrompt: (h && h.firstPrompt) || '', lastPrompt: t.lastPrompt || '', lastReply: t.lastReply || '', at: t.at || null, transcript: file || '' });
  }
  return out;
}

// run({ folder, memo, program, runClaude, openFn, env, newId? }) -> { ok: true, sessionId, answer } | { ok: false, step, error, sessionId? }
// runClaude = triage.runClaude (prompt on stdin). program = triage.claudeProgram(...).
// openFn(file, args, { cwd, env, timeoutMs }) -> Promise<{ ok, error?, output? }>: runs the program in a pty (main.js).
async function run({ folder, memo, program, runClaude, openFn, env = process.env, newId = () => crypto.randomUUID() }) {
  if (!program || !program.file) return { ok: false, step: 'claude', error: 'claude が見つかりません' };
  if (!folder || !path.isAbsolute(folder)) return { ok: false, step: 'folder', error: 'フォルダが分かりません' };
  const sessionId = newId();
  // --tools "" last (it may swallow what follows; triage.js)
  const args = ['-p', '--session-id', sessionId, '--output-format', 'json', '--max-budget-usd', BUDGET_USD, '--strict-mcp-config', '--disable-slash-commands', '--tools', ''];
  const r1 = await runClaude(firstTurn(memo), { program, args, cwd: folder, env, timeoutMs: RUN_TIMEOUT_MS });
  if (!r1 || !r1.ok) return { ok: false, step: 'create', error: (r1 && r1.error) || 'failed', sessionId };
  let answer = '';
  try {
    const j = JSON.parse(r1.stdout);
    answer = String((j && j.result) || '').slice(0, 600);
  } catch {}
  if (typeof openFn !== 'function') return { ok: false, step: 'open', error: 'no terminal to open it from', sessionId };
  const r2 = await openFn(program.file, [...(program.pre || []), '--desktop', '--resume', sessionId], { cwd: folder, env: program.env ? { ...env, ...program.env } : env, timeoutMs: OPEN_TIMEOUT_MS });
  if (!r2 || !r2.ok) return { ok: false, step: 'open', error: (r2 && r2.error) || 'failed', sessionId };
  return { ok: true, sessionId, answer };
}

module.exports = { buildMemo, tailTurn, sessionData, run, firstTurn, userText, assistantText, MEMO_MAX };
