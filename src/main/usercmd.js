'use strict';
// RUNCMD: a command Claude asks the user to run themselves (a login, an auth step) runs with one press, in a small
// terminal of the app (renderer.js runUserCommand). It runs WITHOUT a shell: the line is split into words, the program is
// found on PATH and started in a pty of the pty host, so it can ask for input (a login's questions, a code to paste).
// No shell means no shell syntax: a pipe, a redirect, && / ;, $VAR, backticks, a glob or a line break -> not run here
// (the user copies it to a terminal instead). On Windows a .cmd / .bat shim is followed to its .exe / node script
// (claude-cmd.js shimTarget); a batch file that is more than a shim needs cmd.exe -> not run here.
// Also refused: commands that change the security of the PC or fetch and run code (the same list the app's own claude
// is kept from, in short). Destructive ones (rm -r, sudo, git push --force …) are run only after a confirm in the window.
// No Electron imports (tests: tmp/runcmd/unit.js).
const path = require('path');

const MAX = 1000;
const META_RE = /[|&;<>`$(){}*?\[\]\r\n]/; // shell syntax: not without a shell
const REFUSE_RE = /\b(?:-EncodedCommand|Invoke-Expression|iex|Set-MpPreference|Add-MpPreference|netsh\s+advfirewall|reg\s+add|schtasks|bitsadmin|certutil|mshta|rundll32|regsvr32)\b/i;
const DANGER_RE = /^(?:sudo|su|doas)\b|\brm\s+-[a-z]*[rf]|\bgit\s+(?:push\s+.*--force|push\s+-f\b|reset\s+--hard|clean\s+-[a-z]*f)|\b(?:mkfs|dd|shutdown|reboot|format|diskpart|del|rd|rmdir|Remove-Item)\b|\bchmod\s+-R\b|\bchown\s+-R\b/i;

// One line -> { argv } | { error }. Quotes ("…" '…') group words; a backslash escapes the next char (POSIX only).
function parse(line, platform = process.platform) {
  let s = String(line || '').trim();
  if (s.startsWith('! ')) s = s.slice(2).trim();
  else if (s.startsWith('!')) s = s.slice(1).trim();
  if (s.startsWith('$ ')) s = s.slice(2).trim();
  if (!s) return { error: 'コマンドがありません' };
  if (s.length > MAX) return { error: '長すぎます' };
  if (REFUSE_RE.test(s)) return { error: 'セキュリティの設定を変えるコマンドや、取ってきたものを実行するコマンドは、ここでは実行しません' };
  const argv = [];
  let cur = '';
  let has = false;
  let q = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === q) q = '';
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      has = true;
      continue;
    }
    if (c === '\\' && platform !== 'win32' && i + 1 < s.length) {
      cur += s[++i];
      has = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (has) argv.push(cur);
      cur = '';
      has = false;
      continue;
    }
    if (META_RE.test(c)) return { error: 'パイプ・リダイレクト・&& などシェルの書き方を含むので、ここでは実行できません（コピーしてターミナルで実行してください）' };
    cur += c;
    has = true;
  }
  if (q) return { error: '引用符が閉じていません' };
  if (has) argv.push(cur);
  if (!argv.length) return { error: 'コマンドがありません' };
  return { argv };
}

const dangerous = (line) => DANGER_RE.test(String(line || '').replace(/^!\s*/, '').trim());

// argv[0] -> { file, pre } | { error }. claudeCmd: findOnPath / findOnPosixPath / shimTarget.
function resolve(argv, { claudeCmd, env = process.env, platform = process.platform, isFile }) {
  const name = argv[0];
  if (path.isAbsolute(name)) return isFile(name) ? { file: name, pre: [] } : { error: `見つかりません: ${name}` };
  if (/[\\/]/.test(name)) return { error: '相対パスのプログラムは実行しません' };
  if (platform !== 'win32') {
    const f = claudeCmd.findOnPosixPath(name, env);
    return f ? { file: f, pre: [] } : { error: `見つかりません: ${name}` };
  }
  const exe = claudeCmd.findOnPath(name, env);
  if (!exe) return { error: `見つかりません: ${name}` };
  if (/\.exe$/i.test(exe)) return { file: exe, pre: [] };
  const t = /\.(cmd|bat)$/i.test(exe) ? claudeCmd.shimTarget(exe, env) : null;
  return t ? { file: t.file, pre: t.pre } : { error: `${path.basename(exe)} はバッチファイルなので、ここでは実行できません（コピーしてターミナルで実行してください）` };
}

module.exports = { parse, resolve, dangerous, MAX };
