'use strict';
/**
 * 系統更新：每個資料夾（專案／進銷存／人資）各自更新、各自重新啟動；還沒拆分服務時三個系統在同一個資料夾，會一起更新
 * 每個系統各自掛一個入口：/pm/admin/update、/hr/admin/update，各自用自己的管理員身分把關。
 * 按下更新 → 執行 Windows 排程工作 JakerUpdate（以 SYSTEM 身分跑 update.ps1 -Auto，失敗會自動還原）
 */
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { readEnvFile } = require('./config');

function createUpdater({ cfg, ROOT, log }) {
    // 每個資料夾自己的更新排程（拆分後各系統分開更新）
    const TASK = !cfg.serviceName || cfg.serviceName === 'JakerServer' ? 'JakerUpdate' : cfg.serviceName + 'Update';
    // 按下更新 → 執行 Windows 排程工作 JakerUpdate（以 SYSTEM 身分跑 update.ps1 -Auto，失敗會自動還原）
    const isWin = process.platform === 'win32';
    const run$ = (cmd, args, timeout) => new Promise(ok => execFile(cmd, args, { timeout: timeout || 30000, windowsHide: true },
      (err, out, errOut) => ok({ err, out: String(out || ''), errOut: String(errOut || '') })));
    const ps = script => run$('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script]);
    if (isWin) {
      const arg = '-NoProfile -ExecutionPolicy Bypass -File "' + path.join(ROOT, 'update.ps1') + '" -Auto';
      ps("$a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '" + arg.replace(/'/g, "''") + "' -WorkingDirectory '" + ROOT.replace(/'/g, "''") + "';" +
        "$p = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest;" +
        "$s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 30) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries;" +
        "Register-ScheduledTask -TaskName '" + TASK + "' -Action $a -Principal $p -Settings $s -Force | Out-Null")
        .then(r => { if (r.err) log('建立更新排程 ' + TASK + ' 失敗', r.errOut || r.err.message); });
    }
    function readLog() {
      try {
        const b = fs.readFileSync(path.join(cfg.dataDir, 'logs', 'update.log'));
        const txt = b[0] === 0xff && b[1] === 0xfe ? b.slice(2).toString('utf16le') : b.toString('utf8').replace(/^﻿/, '');
        return txt.split(/\r?\n/).filter(l => l.trim() && !/^\*{5,}|^(Windows PowerShell|開始時間|Start time|Username|RunAs|Machine|Host Application|Process ID|PSVersion|PSEdition|PSCompatible|BuildVersion|CLRVersion|WSManStack|PSRemoting|Serialization|使用者|執行身分|電腦)/.test(l)).slice(-30).join('\n');
      } catch (e) { return ''; }
    }
    let latestCache = { at: 0, v: null };
    async function latest() {
      if (Date.now() - latestCache.at < 15000 && latestCache.v) return latestCache.v;
      const env = readEnvFile(path.join(ROOT, '.env'));
      const token = String(env.GITHUB_TOKEN || '').replace(/[^A-Za-z0-9_]/g, ''), repo = env.GITHUB_REPO || 'Jakerelectric/jaker-server';
      if (!token) return { error: '測試機還沒設定 GitHub 權杖' };
      try {
        const r = await fetch('https://api.github.com/repos/' + repo + '/commits/main?t=' + Date.now(), { headers: { Authorization: 'Bearer ' + token, 'User-Agent': 'jaker-server', Accept: 'application/vnd.github+json', 'Cache-Control': 'no-cache' }, cache: 'no-store' });
        if (!r.ok) return { error: 'GitHub 回應 ' + r.status + '（權杖可能過期）' };
        const c = await r.json();
        const v = { sha: c.sha.slice(0, 7), msg: String(c.commit.message).split('\n')[0], at: c.commit.committer && c.commit.committer.date };
        latestCache = { at: Date.now(), v };
        return v;
      } catch (e) { log('查詢 GitHub 版本失敗', e); return { error: '連不到 GitHub（' + String((e.cause && e.cause.code) || e.message).slice(0, 80) + '）' }; }
    }
    /* ---------- 這個資料夾跑哪些系統、哪些檔案跟它有關：GitHub 上有新版本時，只算「有改到自己」的才提醒更新 ---------- */
    const SHARED = [/^package(-lock)?\.json$/, /^src\/(server|config|updater)\.js$/, /^update\.(ps1|bat)$/, /^public\/update\.html$/];
    const MINE = {
      pm: [/^apps\/pm\//, /^src\/(store|schema|runtime|richmenu|file-store|gateway)\.js$/, /^public\/(pm-loader\.html|richmenu\.png)$/],
      erp: [/^apps\/erp\//, /^src\/(erp|erp-schema|dingxin|store|runtime|file-store)\.js$/],
      hr: [/^src\/hr\//, /^public\/hr\//]
    };
    const apps = (cfg.apps && cfg.apps.length ? cfg.apps : ['pm']);
    const NAMES = { pm: '專案', erp: '進銷存', hr: '人資' };
    const touches = f => SHARED.some(r => r.test(f)) || apps.some(a => (MINE[a] || []).some(r => r.test(f)));
    const commitFiles = new Map();   // sha → 改了哪些檔案（commit 不會變，可以一直快取）
    let diffCache = { key: '', v: null };
    async function changesSince(current, latestSha, token, repo) {
      const key = current + '..' + latestSha; if (diffCache.key === key) return diffCache.v;
      const H = { Authorization: 'Bearer ' + token, 'User-Agent': 'jaker-server', Accept: 'application/vnd.github+json' };
      const r = await fetch('https://api.github.com/repos/' + repo + '/compare/' + current + '...' + latestSha, { headers: H });
      if (!r.ok) return null;
      const cmp = await r.json(); const list = (cmp.commits || []).slice(-40).reverse(), out = [];
      for (const c of list) {
        let files = commitFiles.get(c.sha);
        if (!files) { const x = await fetch('https://api.github.com/repos/' + repo + '/commits/' + c.sha, { headers: H }); if (!x.ok) return null; files = ((await x.json()).files || []).map(f => f.filename); commitFiles.set(c.sha, files); }
        out.push({ sha: c.sha.slice(0, 7), msg: String(c.commit.message).split('\n')[0], at: c.commit.committer && c.commit.committer.date, mine: files.some(touches) });
      }
      const v = { total: cmp.total_commits || out.length, mine: out.filter(x => x.mine), others: out.filter(x => !x.mine).length };
      diffCache = { key, v }; return v;
    }
    const status = async (req, res) => {
      let current = '';
      try { current = fs.readFileSync(path.join(cfg.dataDir, 'version.txt'), 'utf8').trim(); } catch (e) {}
      const L = await latest();
      if (L && L.sha && current && L.sha !== current) {
        try {
          const env = readEnvFile(path.join(ROOT, '.env'));
          const ch = await changesSince(current, L.sha, String(env.GITHUB_TOKEN || '').replace(/[^A-Za-z0-9_]/g, ''), env.GITHUB_REPO || 'Jakerelectric/jaker-server');
          if (ch) Object.assign(L, { relevant: ch.mine.length > 0, changes: ch.mine, otherCount: ch.others, system: apps.map(a => NAMES[a]).join('、') });
        } catch (e) { log('比對版本差異失敗', e); }
      }
      let running = false;
      if (isWin) { const r = await ps("(Get-ScheduledTask -TaskName '" + TASK + "' -ErrorAction SilentlyContinue).State"); running = /Running/i.test(r.out); }
      res.set('Cache-Control', 'no-store').json({ ok: true, current, latest: L, running, log: readLog(), canRun: isWin });
    };
    const runUpdate = async (req, res) => {
      if (!isWin) return res.json({ ok: false, error: '只有 Windows 主機能執行' });
      const r = await ps("Start-ScheduledTask -TaskName '" + TASK + "'");
      if (r.err) { log('啟動更新失敗', r.errOut || r.err.message); return res.json({ ok: false, error: '啟動更新失敗：' + (r.errOut || r.err.message).slice(0, 200) }); }
      log('管理員 ' + ((req.who && req.who.name) || '') + ' 從網頁啟動系統更新');
      res.json({ ok: true });
    };
    /** 掛一個更新入口：base 例如 '/hr/admin/update'；guard 是 Express middleware，通過時設定 req.who */
    // opts.openPage：頁面本身不擋（登入資訊在瀏覽器分頁裡，由頁面帶 X-Token 查狀態、按更新時再檢查）
    function mount(app, base, guard, opts) {
      app.get(base + '/status', guard, status);
      app.post(base + '/run', guard, runUpdate);
      const page = (req, res) => res.set('Cache-Control', 'no-store').sendFile(path.join(ROOT, 'public', 'update.html'));
      if (opts && opts.openPage) app.get(base, page); else app.get(base, guard, page);
    }
    return { mount };
}
let one = null;
module.exports = { getUpdater: o => one || (one = createUpdater(o)) };
