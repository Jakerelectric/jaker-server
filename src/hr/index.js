'use strict';
/**
 * 人資系統（/hr）：Express＋MySQL，資料只放在資料庫（hr_ 開頭的表）。
 *   /hr/            網頁（public/hr）
 *   /hr/login、/hr/setup、/hr/apply、/hr/logout  登入、第一次設定密碼、申請帳號、登出（人資系統自己的帳密）
 *   /hr/api         所有讀寫：POST {fn, arg}，標頭 X-Token
 *   /hr/file/:id    上傳的檔案（要登入；簽名檔不提供下載）
 *   /hr/print/:type/:no  列印用的紙本（有簽名檔）
 */
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { ensureSchema } = require('./schema');
const { seed } = require('./seed');
const core = require('./core');
const { Org, route, ROLES } = require('./org');
const { renderPrint } = require('./print');
const { createAuth } = require('./auth');
const OT = require('./overtime');
const expenseApi = require('./expense');
const payrollApi = require('./payroll');
const KB = require('./textract');
const gaApi = require('./ga');

const { nowStr, todayStr, addDays, annualPeriod, seniority, leaveHours, nextNo } = core;

class UserError extends Error {}
// 關係與反向關係
const REL_INV = { '配偶': '配偶', '父母': '子女', '子女': '父母', '兄弟姊妹': '兄弟姊妹', '祖父母': '孫子女', '孫子女': '祖父母', '叔伯姑舅姨': '姪甥', '姪甥': '叔伯姑舅姨', '姻親': '姻親', '其他親屬': '其他親屬' };
const fail = m => { throw new UserError(m); };
const S = v => (v == null ? '' : String(v)).trim();
const num = v => { if (v === '' || v == null) return null; const n = Number(String(v).replace(/,/g, '')); return isFinite(n) ? n : null; };
const dateOrNull = v => (/^\d{4}-\d{2}-\d{2}$/.test(S(v)) ? S(v) : null);
const dtOrNull = v => { const s = S(v).replace('T', ' '); return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s) ? s.slice(0, 16) + ':00' : null; };
const clip = (v, n) => S(v).slice(0, n);

async function setupHr(app, { cfg, ROOT, log }) {
  const pool = core.createPool(cfg.db);
  await ensureSchema(pool, log);
  await seed(pool, log);
  const driveDir = path.join(cfg.driveDir || path.join(cfg.dataDir, 'drive'), 'hr');
  fs.mkdirSync(driveDir, { recursive: true });
  const bootAdmins = String(process.env.HR_ADMINS || '').split(/[,\s]+/).filter(Boolean);
  log('人資系統：資料庫已連線');

  const sql = (q, p) => pool.query(q, p).then(r => r[0]);
  const one = async (q, p) => (await sql(q, p))[0] || null;
  const audit = (who, action, target, detail) => sql('INSERT INTO hr_audit_log (emp_id,action,target,detail,created_at) VALUES (?,?,?,?,?)',
    [who || null, action, clip(target, 100), detail == null ? null : String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 4000), nowStr()]).catch(e => log('操作紀錄寫入失敗', e));

  async function loadOrg() {
    const [emps, units, roles, limits] = await Promise.all([
      sql('SELECT * FROM hr_employees'), sql('SELECT * FROM hr_units'), sql('SELECT emp_id, role FROM hr_roles'), sql('SELECT * FROM hr_approval_limits')]);
    return new Org(emps, units, roles, limits);
  }
  async function settings() { const rows = await sql('SELECT k, v FROM hr_settings'); return Object.fromEntries(rows.map(r => [r.k, r.v])); }

  /* ---------- 登入（人資系統自己的帳號密碼，見 auth.js） ---------- */
  const auth = createAuth({ pool, nowStr, addDays, log, bootAdmins });
  const session = token => auth.session(token);

  /* ---------- 檔案 ---------- */
  const MIME_OK = /^(image\/(png|jpeg|gif|webp)|application\/pdf|application\/vnd\.openxmlformats-officedocument\.[\w.]+|application\/msword|application\/vnd\.ms-excel|text\/plain)$/;
  async function saveFile(me, f, purpose) {
    if (!f || !f.data) return null;
    const mime = S(f.mime).toLowerCase();
    if (!MIME_OK.test(mime)) fail('不支援這種檔案（請用圖片、PDF、Word、Excel）。');
    const buf = Buffer.from(String(f.data).replace(/^data:[^,]*,/, ''), 'base64');
    if (!buf.length) fail('檔案是空的。');
    if (buf.length > 15 * 1024 * 1024) fail('檔案太大（上限 15 MB）。');
    const sub = todayStr().slice(0, 7).replace('-', ''), dir = path.join(driveDir, sub);
    fs.mkdirSync(dir, { recursive: true });
    const ext = (path.extname(S(f.name)).toLowerCase().match(/^\.[a-z0-9]{1,5}$/) || [''])[0];
    const rel = path.join(sub, crypto.randomBytes(12).toString('hex') + ext);
    fs.writeFileSync(path.join(driveDir, rel), buf);
    const r = await sql('INSERT INTO hr_files (name,mime,size,path,purpose,created_at,updated_by) VALUES (?,?,?,?,?,?,?)',
      [clip(f.name, 200) || '檔案', mime, buf.length, rel, purpose, nowStr(), me.id]);
    if (KB_PURPOSE.includes(purpose)) await indexFile(r.insertId, buf, mime, f.name);
    return r.insertId;
  }
  /* ---------- 知識查詢：規章、SOP、公告附件上傳時抽出文字，供搜尋（之後接問答也用這份文字） ---------- */
  const KB_PURPOSE = ['doc', 'ann'];
  async function indexFile(id, buf, mime, name) {
    try {
      const t = await KB.extractText(buf, mime, name);
      await sql('UPDATE hr_files SET text_content=?, text_at=? WHERE id=?', [t, nowStr(), id]);
    } catch (e) { log('人資系統：抽取文字失敗 ' + name + '：' + e.message); await sql('UPDATE hr_files SET text_at=? WHERE id=?', [nowStr(), id]).catch(() => {}); }
  }
  // 啟動後補抽以前上傳、還沒抽過文字的檔案（背景執行，不影響啟動）
  setTimeout(async () => {
    try {
      const rows = await sql("SELECT * FROM hr_files WHERE purpose IN ('doc','ann') AND (text_at IS NULL OR (mime='application/pdf' AND text_at < '2026-12-09 15:10:00')) LIMIT 500");   // 舊的 PDF 用新規則重抽一次（判斷是不是掃描檔）
      for (const r of rows) { let buf; try { buf = fs.readFileSync(fileAbs(r)); } catch (e) { await sql('UPDATE hr_files SET text_at=? WHERE id=?', [nowStr(), r.id]); continue; } await indexFile(r.id, buf, r.mime, r.name); }
      if (rows.length) log('人資系統：知識查詢已補抽 ' + rows.length + ' 個檔案的文字');
    } catch (e) { log('人資系統：補抽文字失敗：' + e.message); }
  }, 5000);
  /** 搜尋規章與表單（最新版）、公告（含附件）；每個關鍵字都要出現（標題或內文） */
  async function kbSearch(q) {
    const terms = KB.terms(q); if (!terms.length) return { q, terms, results: [] };
    const t = todayStr(), res = [];
    const groups = terms.map(w => KB.expand(w));   // 每個關鍵字連同同義詞一組，組內任一個出現就算
    const allWords = Array.from(new Set([].concat(...groups)));
    const has1 = (s, w) => String(s || '').toLowerCase().includes(w);
    const has = (s, w) => (KB.expand(w)).some(x => has1(s, x));
    const count1 = (s, w) => { s = String(s || '').toLowerCase(); let n = 0, i = 0; while ((i = s.indexOf(w, i)) >= 0 && n < 50) { n++; i += w.length; } return n; };
    const count = (s, w) => KB.expand(w).reduce((n, x) => n + count1(s, x) * (x === w ? 2 : 1), 0);   // 原本查的字權重高一點
    const hitParas = txt => String(txt || '').split(/\n+/).filter(p => { const l = p.toLowerCase(); return allWords.some(w => l.includes(w)); }).length;   // 文件裡有幾段提到
    const docs = await sql('SELECT d.id, d.category, d.title, d.version, d.effective_on, d.file_id, f.name AS file_name, f.text_content AS txt FROM hr_documents d LEFT JOIN hr_files f ON f.id=d.file_id WHERE d.latest=1');
    for (const d of docs) {
      const head = d.title + ' ' + d.category;
      if (!terms.every(w => has(head, w) || has(d.txt, w))) continue;
      res.push({ kind: 'doc', id: d.id, category: d.category, title: d.title, version: d.version, effective_on: d.effective_on, file_id: d.file_id, file_name: d.file_name,
        noText: d.txt == null || d.txt === '', score: terms.reduce((n, w) => n + (has(d.title, w) ? 20 : 0) + Math.min(count(d.txt, w), 10), 0), snippets: KB.snippets(d.txt, allWords, 3), hits: hitParas(d.txt) });
    }
    const anns = await sql('SELECT a.id, a.title, a.body, a.publish_on, a.file_id, f.name AS file_name, f.text_content AS txt FROM hr_announcements a LEFT JOIN hr_files f ON f.id=a.file_id WHERE (a.publish_on IS NULL OR a.publish_on<=?) AND (a.expire_on IS NULL OR a.expire_on>=?)', [t, t]);
    for (const a of anns) {
      const all = (a.body || '') + '\n' + (a.txt || '');
      if (!terms.every(w => has(a.title, w) || has(all, w))) continue;
      res.push({ kind: 'ann', id: a.id, category: '公告', title: a.title, publish_on: a.publish_on, file_id: a.file_id, file_name: a.file_name,
        score: terms.reduce((n, w) => n + (has(a.title, w) ? 20 : 0) + Math.min(count(all, w), 10), 0), snippets: KB.snippets(all, allWords, 3), hits: hitParas(all) });
    }
    res.sort((x, y) => y.score - x.score);
    const st = (await one("SELECT COUNT(*) AS n, SUM(f.text_content IS NOT NULL AND f.text_content<>'') AS ok, SUM(f.text_at IS NULL) AS wait FROM hr_documents d LEFT JOIN hr_files f ON f.id=d.file_id WHERE d.latest=1")) || {};
    return { q, terms, marks: allWords, results: res.slice(0, 40), stats: { docs: Number(st.n) || 0, searchable: Number(st.ok) || 0, pending: Number(st.wait) || 0 } };
  }
  const fileAbs = row => path.join(driveDir, row.path);

  /* ---------- 權限 ---------- */
  function ctx(org, me) {
    const roles = new Set(org.rolesOf(me.id));
    return {
      org, me, roles,
      admin: roles.has('系統管理員'), gm: roles.has('總經理'), hr: roles.has('人資主管') || roles.has('人資'), hrLead: roles.has('人資主管'),
      ga: roles.has('總務'), fin: roles.has('財務'),
      rel: target => { const r = org.relation(me.id, target); return r === 'none' && roles.has('系統管理員') ? 'admin' : r; }
    };
  }
  const canSee = (c, target) => c.rel(target) !== 'none';
  const canPublish = c => c.admin || c.gm || c.hr || c.ga;

  /* ---------- 簽核 ---------- */
  async function usage(id) {
    const m = todayStr().slice(0, 7), y = todayStr().slice(0, 4);
    const [[r]] = await pool.query("SELECT COALESCE(SUM(CASE WHEN LEFT(acted_at,7)=? THEN amount END),0) AS month, COALESCE(SUM(CASE WHEN LEFT(acted_at,4)=? THEN amount END),0) AS year FROM hr_approvals a WHERE approver_id=? AND result='核准' AND amount IS NOT NULL" +
      " AND NOT EXISTS (SELECT 1 FROM hr_purchases x WHERE a.doc_type='pr' AND x.no=a.doc_no AND x.status='已取消')" +
      " AND NOT EXISTS (SELECT 1 FROM hr_payments x WHERE a.doc_type='pay' AND x.no=a.doc_no AND x.status='已取消')", [m, y, id]);   // 作廢或取消的單不佔主管額度
    return { month: Number(r.month) || 0, year: Number(r.year) || 0 };
  }
  /** 主管的組員：自己當主管的單位（含下層單位）的同仁，以及直屬主管是自己的人 */
  function teamOf(c) {
    const org = c.org, me = c.me.id, codes = new Set();
    for (const u of org.units.values()) if (org.unitManager(u.code) === me) codes.add(u.code);
    let grow = true;
    while (grow) { grow = false; for (const u of org.units.values()) if (u.parent_code && codes.has(u.parent_code) && !codes.has(u.code)) { codes.add(u.code); grow = true; } }
    return Array.from(org.emps.values()).filter(e => e.status !== '離職' && e.emp_id !== me && (codes.has(e.unit_code) || org.bossOf(e.emp_id) === me)).map(e => e.emp_id);
  }
  async function startApproval(c, docType, no, applicant, kind, opt) {
    const [[rd]] = await pool.query('SELECT COALESCE(MAX(round),0) AS r FROM hr_approvals WHERE doc_type=? AND doc_no=?', [docType, no]);
    const round = Number(rd.r) + 1;
    await sql("UPDATE hr_approvals SET result='略過' WHERE doc_type=? AND doc_no=? AND result='待簽'", [docType, no]);
    let use = {};
    if (kind === 'amount') for (const id of c.org.chain(applicant)) use[id] = await usage(id);
    const steps = route(c.org, applicant, kind, Object.assign({}, opt, { usage: id => use[id] || { month: 0, year: 0 } }));
    if (!steps.length) fail('找不到簽核主管：請人資先設定你的直屬主管。');
    if (opt && opt.filedBy) for (const s of steps) if (s.approver === opt.filedBy) s.byFiler = true;   // 主管幫組員申請：自己那一關視為已核准
    const now = nowStr();
    for (const [i, s] of steps.entries()) {
      await sql('INSERT INTO hr_approvals (doc_type,doc_no,seq,round,approver_id,slot,amount,result,acted_at,comment,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [docType, no, i + 1, round, s.approver, s.slot, s.final && kind === 'amount' ? Number(opt.amount) || 0 : null, s.self || s.byFiler ? '核准' : '待簽', s.self || s.byFiler ? now : null, s.self ? '本人為總經理' : s.byFiler ? '主管代為申請' : null, now]);
    }
    return steps.every(s => s.self || s.byFiler) ? 'done' : 'pending';
  }
  async function currentStep(docType, no) {
    return one("SELECT * FROM hr_approvals WHERE doc_type=? AND doc_no=? AND result='待簽' ORDER BY round DESC, seq LIMIT 1", [docType, no]);
  }
  async function approvalsOf(docType, no) {
    return sql('SELECT a.*, e.name AS approver_name FROM hr_approvals a LEFT JOIN hr_employees e ON e.emp_id = a.approver_id WHERE a.doc_type=? AND a.doc_no=? AND a.round = (SELECT MAX(round) FROM hr_approvals WHERE doc_type=? AND doc_no=?) ORDER BY a.seq', [docType, no, docType, no]);
  }
  const DOC = { leave: { table: 'hr_leave_requests', label: '請假單' }, trip: { table: 'hr_trips', label: '出差單' }, ot: { table: 'hr_overtime', label: '加班單' }, pr: { table: 'hr_purchases', label: '請購／需求單' }, pay: { table: 'hr_payments', label: '請款單' } };
  /** 個人通知：單據有進度（核准、退回、收件、付款）時通知申請人，登入後右上角 🔔 看得到 */
  async function notify(empId, title, body, link) {
    if (!empId) return;
    try { await sql('INSERT INTO hr_notices (emp_id,title,body,link,created_at,updated_at) VALUES (?,?,?,?,?,?)', [empId, String(title).slice(0, 200), body ? String(body).slice(0, 500) : null, link || null, nowStr(), nowStr()]); } catch (e) { /* 通知失敗不影響單據 */ }
  }
  const DOC_LINK = { leave: 'leave', trip: 'trip', ot: 'ot', pr: 'expview/pr/', pay: 'expview/pay/' };
  async function setDocStatus(docType, no, status) {
    await sql('UPDATE `' + DOC[docType].table + '` SET status=?, updated_at=? WHERE no=?', [status, nowStr(), no]);
  }

  /* ---------- 人員資料的組合 ---------- */
  function annualSummary(emp, leaves, adjust, onDate) {
    if (emp.staffing === '非編制') return null;   // 非編制（只支薪）沒有特休
    const p = annualPeriod(emp.join_date, onDate);
    if (!p) return null;
    const inP = l => l.is_annual && String(l.start_at).slice(0, 10) >= p.start && String(l.start_at).slice(0, 10) < p.end;
    const sum = st => leaves.filter(l => inP(l) && st.includes(l.status)).reduce((a, l) => a + Number(l.hours || 0), 0);
    const adj = adjust.filter(a => String(a.period_start) === p.start).reduce((a, x) => a + Number(x.days || 0), 0);
    const totalH = (p.days + adj) * 8;
    const used = sum(['已核准']), booked = sum(['簽核中']), plan = sum(['預計']);
    return { period: p, adjustDays: adj, totalHours: totalH, used, booked, plan, left: totalH - used - booked - plan, seniorityMonths: seniority(emp.join_date, onDate) };
  }
  function empPublic(org, e) {
    const u = org.units.get(e.unit_code);
    return { emp_id: e.emp_id, name: e.name, unit_code: e.unit_code, unit: u ? u.name : (e.admin_dept || ''), title: e.title, ext: e.ext, status: e.status, staffing: e.staffing || '編制內' };
  }

  /* ---------- API ---------- */
  const API = {
    async me(c) {
      const e = c.org.emp(c.me.id);
      const [[p]] = await pool.query("SELECT COUNT(*) AS n FROM hr_approvals WHERE approver_id=? AND result='待簽'", [c.me.id]);
      const inbox = (await sql("SELECT doc_type, doc_no, seq, round FROM hr_approvals WHERE approver_id=? AND result='待簽'", [c.me.id]));
      let mine = 0; for (const a of inbox) { const cur = await currentStep(a.doc_type, a.doc_no); if (cur && cur.seq === a.seq && cur.round === a.round) mine++; }
      const sig = await one('SELECT id FROM hr_signatures WHERE emp_id=? AND active=1 ORDER BY id DESC LIMIT 1', [c.me.id]);
      const [[unack]] = await pool.query('SELECT COUNT(*) AS n FROM hr_announcements a WHERE need_ack=1 AND (publish_on IS NULL OR publish_on<=?) AND (expire_on IS NULL OR expire_on>=?) AND NOT EXISTS (SELECT 1 FROM hr_announcement_reads r WHERE r.ann_id=a.id AND r.emp_id=?)', [todayStr(), todayStr(), c.me.id]);
      const [[ar]] = await pool.query("SELECT COUNT(*) AS n FROM hr_account_requests WHERE status='待審'");
      return { id: c.me.id, name: e ? e.name : c.me.name, roles: Array.from(c.roles), pendingApprovals: mine, canPay: PAY.canPay(c), accountRequests: c.hr || c.admin ? ar.n : 0, hasSignature: !!sig, unacked: unack.n,
        notices: Number((await one('SELECT COUNT(*) AS n FROM hr_notices WHERE emp_id=? AND read_at IS NULL', [c.me.id])).n), isManager: Array.from(c.org.emps.keys()).some(id => c.org.chain(id)[0] === c.me.id), canPublish: canPublish(c), today: todayStr() };
    },

    /* ===== 單據作廢（系統管理員）：測試單或開錯的單，任何狀態都能作廢；保留單據與紀錄，寫明誰、何時、原因 ===== */
    async docLookup(c, a) {
      if (!c.admin) fail('只有系統管理員可以作廢單據。');
      const docType = S(a.doc_type), no = S(a.doc_no).toUpperCase();
      if (!DOC[docType]) fail('單據種類不對。');
      const d = await one('SELECT * FROM `' + DOC[docType].table + '` WHERE no=?', [no]); if (!d) fail('找不到 ' + DOC[docType].label + ' ' + no + '。');
      const sum = await docSummary(c, docType, no) || {};
      const pays = docType === 'pr' ? await sql("SELECT no, total, status FROM hr_payments WHERE pr_no=? AND status<>'已取消'", [no]) : [];
      return { doc_type: docType, doc_no: no, label: DOC[docType].label, who: (c.org.emp(d.emp_id) || {}).name || d.emp_id, status: d.status, title: sum.title || '', detail: sum.detail || '', pays };
    },
    async docVoid(c, a) {
      if (!c.admin) fail('只有系統管理員可以作廢單據。');
      const docType = S(a.doc_type), no = S(a.doc_no).toUpperCase(), why = S(a.reason).slice(0, 300);
      if (!DOC[docType]) fail('單據種類不對。');
      if (!why) fail('作廢要寫原因（例如：測試單、開錯單）。');
      const d = await one('SELECT * FROM `' + DOC[docType].table + '` WHERE no=?', [no]); if (!d) fail('找不到這張單。');
      if (d.status === '已取消') fail('這張單已經是取消狀態。');
      const voidOne = async (t, n) => {
        await sql("UPDATE hr_approvals SET result='略過', comment=COALESCE(comment, ?) WHERE doc_type=? AND doc_no=? AND result='待簽'", ['系統管理員作廢', t, n]);
        await setDocStatus(t, n, '已取消');
        audit(c.me.id, '作廢單據', DOC[t].label + ' ' + n, why);
      };
      const done = [];
      if (docType === 'pr') {
        const pays = await sql("SELECT no FROM hr_payments WHERE pr_no=? AND status<>'已取消'", [no]);
        if (pays.length && !a.withPays) fail('這張請購／需求單還有請款單：' + pays.map(p => p.no).join('、') + '。要一起作廢請勾「連同請款單一起作廢」。');
        for (const p of pays) { await voidOne('pay', p.no); done.push(p.no); }
      }
      await voidOne(docType, no); done.unshift(no);
      if (d.emp_id !== c.me.id && !a.silent) await notify(d.emp_id, DOC[docType].label + ' ' + no + ' 已由系統管理員作廢', '作廢人：' + ((c.org.emp(c.me.id) || {}).name || c.me.id) + '；原因：' + why, DOC_LINK[docType] + (DOC_LINK[docType].endsWith('/') ? no : ''));
      return { ok: true, voided: done };
    },

    /* ===== 知識查詢（搜尋規章、SOP、公告；之後接 AI 問答時，先用這個找出條文再交給 AI 整理） ===== */
    async kbSearch(c, a) { const q = S(a.q).slice(0, 100); if (!q) fail('請輸入要查的字。'); return kbSearch(q); },
    /** 查詢結果「在文件中看」：回傳抽出來的全文（只限現行規章、公告），前端標出所有提到的位置 */
    async kbRead(c, a) {
      const id = num(a.id);
      if (a.kind === 'ann') { const x = await one('SELECT a.title, a.body, a.publish_on, a.file_id, f.text_content AS txt FROM hr_announcements a LEFT JOIN hr_files f ON f.id=a.file_id WHERE a.id=?', [id]); if (!x) fail('找不到這則公告。');
        return { title: x.title, category: '公告', file_id: x.file_id, text: [x.body, x.txt].filter(Boolean).join('\n') }; }
      const d = await one('SELECT d.title, d.category, d.version, d.effective_on, d.file_id, f.text_content AS txt FROM hr_documents d LEFT JOIN hr_files f ON f.id=d.file_id WHERE d.id=?', [id]); if (!d) fail('找不到這份文件。');
      return { title: d.title, category: d.category, version: d.version, effective_on: d.effective_on, file_id: d.file_id, text: d.txt || '' };
    },

    /* ===== 永久刪除測試單（系統管理員）：只能刪「已取消」（作廢過）的單；刪之前整筆資料另存一份 JSON 備查 ===== */
    async docPurgeList(c) {
      if (!c.admin) fail('只有系統管理員可以永久刪除單據。');
      const out = [];
      for (const [t, d] of Object.entries(DOC)) {
        const rows = await sql("SELECT no, emp_id, updated_at FROM `" + d.table + "` WHERE status='已取消' ORDER BY updated_at DESC LIMIT 500");
        for (const r of rows) { const sum = await docSummary(c, t, r.no) || {};
          out.push({ doc_type: t, doc_no: r.no, label: d.label, who: (c.org.emp(r.emp_id) || {}).name || r.emp_id, title: sum.title || '', detail: sum.detail || '', at: r.updated_at }); }
      }
      return out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    },
    async docPurge(c, a) {
      if (!c.admin) fail('只有系統管理員可以永久刪除單據。');
      if (S(a.confirm) !== '刪除') fail('請輸入「刪除」確認。');
      const list = (Array.isArray(a.items) ? a.items : []).map(x => ({ t: S(x.doc_type), no: S(x.doc_no) })).filter(x => DOC[x.t] && x.no).slice(0, 300);
      if (!list.length) fail('請勾選要刪除的單據。');
      const ITEMS = { pr: ['hr_purchase_items', 'pr_no'], pay: ['hr_payment_items', 'pay_no'], trip: ['hr_trip_items', 'trip_no'] };
      const dump = { purged_at: nowStr(), by: c.me.id, docs: [] };
      for (const x of list) {
        const d = await one('SELECT * FROM `' + DOC[x.t].table + '` WHERE no=?', [x.no]);
        if (!d) fail('找不到 ' + x.no + '。');
        if (d.status !== '已取消') fail(DOC[x.t].label + ' ' + x.no + ' 不是「已取消」，要先作廢才能永久刪除。');
        if (x.t === 'pr') {
          const pays = await sql("SELECT no FROM hr_payments WHERE pr_no=?", [x.no]);
          const left = pays.filter(p => !list.some(y => y.t === 'pay' && y.no === p.no));
          if (left.length) fail('請購／需求單 ' + x.no + ' 還有請款單 ' + left.map(p => p.no).join('、') + '，要一起勾選刪除。');
        }
        const files = await sql('SELECT f.* FROM hr_doc_files df JOIN hr_files f ON f.id=df.file_id WHERE df.doc_type=? AND df.doc_no=?', [x.t, x.no]);
        if (d.file_id) { const f = await one('SELECT * FROM hr_files WHERE id=?', [d.file_id]); if (f) files.push(f); }
        dump.docs.push({ doc_type: x.t, doc: d, items: ITEMS[x.t] ? await sql('SELECT * FROM `' + ITEMS[x.t][0] + '` WHERE `' + ITEMS[x.t][1] + '`=?', [x.no]) : [],
          approvals: await sql('SELECT * FROM hr_approvals WHERE doc_type=? AND doc_no=?', [x.t, x.no]),
          doc_files: await sql('SELECT * FROM hr_doc_files WHERE doc_type=? AND doc_no=?', [x.t, x.no]), files: files.map(f => { const o = Object.assign({}, f); delete o.text_content; return o; }) });
      }
      // 先存備份，存不了就不刪
      const dir = path.join(cfg.dataDir, 'purged'); fs.mkdirSync(dir, { recursive: true });
      const fn = path.join(dir, 'purge-' + nowStr().replace(/[-: ]/g, '').slice(0, 14) + '.json');
      fs.writeFileSync(fn, JSON.stringify(dump, null, 1));
      for (const x of dump.docs) {
        const no = x.doc.no;
        if (ITEMS[x.doc_type]) await sql('DELETE FROM `' + ITEMS[x.doc_type][0] + '` WHERE `' + ITEMS[x.doc_type][1] + '`=?', [no]);
        await sql('DELETE FROM hr_approvals WHERE doc_type=? AND doc_no=?', [x.doc_type, no]);
        await sql('DELETE FROM hr_doc_files WHERE doc_type=? AND doc_no=?', [x.doc_type, no]);
        for (const f of x.files) await sql('DELETE FROM hr_files WHERE id=?', [f.id]);   // 實體檔案留在主機上，不刪
        await sql("DELETE FROM hr_notices WHERE link=? OR link=? OR (title LIKE ? AND link LIKE ?)", [DOC_LINK[x.doc_type] + no, 'admin?void=' + no, '%' + no + '%', DOC_LINK[x.doc_type] + '%']);
        await sql('DELETE FROM `' + DOC[x.doc_type].table + '` WHERE no=?', [no]);
      }
      audit(c.me.id, '永久刪除單據', dump.docs.length + ' 張', dump.docs.map(x => x.doc.no).join('、').slice(0, 900) + '｜備份：' + path.basename(fn));
      return { deleted: dump.docs.map(x => x.doc.no), backup: path.basename(fn) };
    },

    /* ===== 永久刪除人員（系統管理員）：給「測試用」這類不該存在的帳號用。
       會刪掉這個人自己的所有單據、簽核、帳號、登入、通知、便當、場地、薪資設定等；別人單據上「曾經由他簽過」的紀錄保留（歷史不改），
       有薪資條的人不能刪（真的員工請改成離職）。刪除前整份資料另存 JSON 備查；操作紀錄不刪。 ===== */
    async empPurgeInfo(c, a) {
      if (!c.admin) fail('只有系統管理員可以刪除人員。');
      const id = S(a.emp_id).toUpperCase();
      const e = await one('SELECT * FROM hr_employees WHERE UPPER(emp_id)=?', [id]); if (!e) fail('找不到這個工號。');
      if (e.emp_id.toUpperCase() === String(c.me.id).toUpperCase()) fail('不能刪除自己。');
      const n = async (q, p) => Number(((await one(q, p)) || {}).n || 0);
      const docs = {};
      for (const [t, d] of Object.entries(DOC)) docs[d.label] = await n('SELECT COUNT(*) n FROM `' + d.table + '` WHERE emp_id=?', [e.emp_id]);
      const block = [];
      const slips = await n('SELECT COUNT(*) n FROM hr_payslips WHERE emp_id=?', [e.emp_id]);
      if (slips) block.push('有 ' + slips + ' 張薪資條，真的員工請改成「離職」，不要刪除。');
      const waiting = await sql("SELECT doc_type, doc_no FROM hr_approvals WHERE approver_id=? AND result='待簽'", [e.emp_id]);
      for (const w of waiting) { const d = DOC[w.doc_type] && await one('SELECT emp_id FROM `' + DOC[w.doc_type].table + '` WHERE no=?', [w.doc_no]);
        if (d && d.emp_id !== e.emp_id) block.push((DOC[w.doc_type] || {}).label + ' ' + w.doc_no + ' 正在等他簽核，請先作廢或改簽核人。'); }
      const prPays = await sql('SELECT p.no FROM hr_payments p JOIN hr_purchases r ON r.no=p.pr_no WHERE r.emp_id=? AND p.emp_id<>?', [e.emp_id, e.emp_id]);
      if (prPays.length) block.push('他的請購單被別人拿去請款（' + prPays.map(x => x.no).join('、') + '），請先處理那些請款單。');
      return { emp_id: e.emp_id, name: e.name, status: e.status, docs, block,
        other: { '下屬（直屬主管是他）': await n('SELECT COUNT(*) n FROM hr_employees WHERE supervisor_id=?', [e.emp_id]),
          '單位主管': await n('SELECT COUNT(*) n FROM hr_units WHERE manager_id=?', [e.emp_id]),
          '別人單據上他簽過的紀錄（保留）': await n("SELECT COUNT(*) n FROM hr_approvals WHERE approver_id=? AND result<>'待簽'", [e.emp_id]),
          '登入帳號': await n('SELECT COUNT(*) n FROM hr_accounts WHERE emp_id=?', [e.emp_id]),
          '系統角色': await n('SELECT COUNT(*) n FROM hr_roles WHERE emp_id=?', [e.emp_id]),
          '便當登記': await n('SELECT COUNT(*) n FROM hr_meal_orders WHERE emp_id=?', [e.emp_id]),
          '場地預約': await n('SELECT COUNT(*) n FROM hr_room_bookings WHERE emp_id=?', [e.emp_id]),
          '薪資設定': await n('SELECT COUNT(*) n FROM hr_emp_pay WHERE emp_id=?', [e.emp_id]),
          '通知': await n('SELECT COUNT(*) n FROM hr_notices WHERE emp_id=?', [e.emp_id]) } };
    },
    async empPurge(c, a) {
      const info = await API.empPurgeInfo(c, a);
      if (info.block.length) fail(info.block.join('\n'));
      if (S(a.confirm).replace(/\s/g, '') !== String(info.name).replace(/\s/g, '')) fail('請輸入這個人的姓名「' + info.name + '」確認。');
      const id = info.emp_id, by = (q, p) => sql(q, p);
      const ITEMS = { pr: ['hr_purchase_items', 'pr_no'], pay: ['hr_payment_items', 'pay_no'], trip: ['hr_trip_items', 'trip_no'] };
      const dump = { purged_at: nowStr(), by: c.me.id, emp_id: id, tables: {}, docs: [] };
      const keep = async (t, q, p) => { const rows = await sql(q, p); if (rows.length) dump.tables[t] = (dump.tables[t] || []).concat(rows); return rows; };
      // 1. 他自己的單據（任何狀態）連同明細、簽核、附件紀錄、通知
      for (const [t, d] of Object.entries(DOC)) {
        for (const doc of await sql('SELECT * FROM `' + d.table + '` WHERE emp_id=?', [id])) {
          dump.docs.push({ doc_type: t, doc, items: ITEMS[t] ? await sql('SELECT * FROM `' + ITEMS[t][0] + '` WHERE `' + ITEMS[t][1] + '`=?', [doc.no]) : [],
            approvals: await sql('SELECT * FROM hr_approvals WHERE doc_type=? AND doc_no=?', [t, doc.no]),
            doc_files: await sql('SELECT * FROM hr_doc_files WHERE doc_type=? AND doc_no=?', [t, doc.no]) });
        }
      }
      // 2. 他自己的其他資料
      const own = ['hr_roles', 'hr_job_descriptions', 'hr_leave_adjustments', 'hr_reviews', 'hr_signatures', 'hr_announcement_reads', 'hr_meal_orders',
        'hr_room_bookings', 'hr_notices', 'hr_emp_pay', 'hr_accounts', 'hr_sessions'];
      for (const t of own) await keep(t, 'SELECT * FROM `' + t + '` WHERE emp_id=?', [id]);
      await keep('hr_relatives', 'SELECT * FROM hr_relatives WHERE emp_id=? OR relative_id=?', [id, id]);
      await keep('hr_account_requests', 'SELECT * FROM hr_account_requests WHERE emp_id=? OR final_emp_id=?', [id, id]);
      await keep('hr_employees', 'SELECT * FROM hr_employees WHERE emp_id=?', [id]);
      dump.refs = { subordinates: (await sql('SELECT emp_id FROM hr_employees WHERE supervisor_id=?', [id])).map(r => r.emp_id),
        units: (await sql('SELECT * FROM hr_units WHERE manager_id=?', [id])).map(r => r.code || r.id) };
      // 先存備份，存不了就不刪
      const dir = path.join(cfg.dataDir, 'purged'); fs.mkdirSync(dir, { recursive: true });
      const fn = path.join(dir, 'emp-' + id + '-' + nowStr().replace(/[-: ]/g, '').slice(0, 14) + '.json');
      fs.writeFileSync(fn, JSON.stringify(dump, null, 1));
      for (const x of dump.docs) {
        const no = x.doc.no;
        if (ITEMS[x.doc_type]) await by('DELETE FROM `' + ITEMS[x.doc_type][0] + '` WHERE `' + ITEMS[x.doc_type][1] + '`=?', [no]);
        await by('DELETE FROM hr_approvals WHERE doc_type=? AND doc_no=?', [x.doc_type, no]);
        await by('DELETE FROM hr_doc_files WHERE doc_type=? AND doc_no=?', [x.doc_type, no]);
        await by("DELETE FROM hr_notices WHERE link=? OR (title LIKE ? AND link LIKE ?)", [DOC_LINK[x.doc_type] + no, '%' + no + '%', DOC_LINK[x.doc_type] + '%']);
        await by('DELETE FROM `' + DOC[x.doc_type].table + '` WHERE no=?', [no]);
      }
      for (const t of own) await by('DELETE FROM `' + t + '` WHERE emp_id=?', [id]);
      await by('DELETE FROM hr_relatives WHERE emp_id=? OR relative_id=?', [id, id]);
      await by('DELETE FROM hr_account_requests WHERE emp_id=? OR final_emp_id=?', [id, id]);
      await by('UPDATE hr_employees SET supervisor_id=NULL WHERE supervisor_id=?', [id]);
      await by('UPDATE hr_units SET manager_id=NULL WHERE manager_id=?', [id]);
      await by('DELETE FROM hr_employees WHERE emp_id=?', [id]);
      audit(c.me.id, '永久刪除人員', id + ' ' + info.name, '單據 ' + dump.docs.length + ' 張｜備份：' + path.basename(fn));
      return { emp_id: id, name: info.name, docs: dump.docs.length, backup: path.basename(fn) };
    },

    /* ===== 個人通知 ===== */
    async notices(c) {
      const list = await sql('SELECT id, title, body, link, created_at, read_at FROM hr_notices WHERE emp_id=? ORDER BY id DESC LIMIT 50', [c.me.id]);
      await sql('UPDATE hr_notices SET read_at=? WHERE emp_id=? AND read_at IS NULL', [nowStr(), c.me.id]);
      return list;
    },

    /* ===== 公佈欄 ===== */
    async board(c) {
      const t = todayStr();
      const anns = await sql('SELECT a.*, (SELECT COUNT(*) FROM hr_announcement_reads r WHERE r.ann_id=a.id AND r.emp_id=?) AS acked FROM hr_announcements a WHERE (publish_on IS NULL OR publish_on<=?) AND (expire_on IS NULL OR expire_on>=?) ORDER BY pinned DESC, publish_on DESC, id DESC', [c.me.id, t, t]);
      const year = t.slice(0, 4);
      const cal = await sql('SELECT * FROM hr_calendar WHERE day >= ? AND day < ? ORDER BY day', [year + '-01-01', (Number(year) + 2) + '-01-01']);
      const docs = await sql('SELECT d.*, f.name AS file_name, f.text_at, CHAR_LENGTH(f.text_content) AS text_len, (SELECT COUNT(*) FROM hr_documents o WHERE o.category=d.category AND o.title=d.title) AS versions FROM hr_documents d LEFT JOIN hr_files f ON f.id=d.file_id WHERE d.latest=1 ORDER BY d.category, d.title');
      const exts = await sql('SELECT * FROM hr_extensions ORDER BY sort, id');
      // 分機表依「部」分組：往上找到總經理室下面那一層；董事會、總經理室合成一組
      const deptOf = code => { let u = c.org.units.get(code), guard = 0;
        while (u && u.parent_code && u.parent_code !== 'GM' && u.parent_code !== 'BOD' && guard++ < 10) u = c.org.units.get(u.parent_code);
        if (!u || u.code === 'GM' || u.code === 'BOD') return { dept: '董事長、總經理室', dsort: -1 };
        return { dept: u.name, dsort: Number(u.sort) || 0 }; };
      const people = Array.from(c.org.emps.values()).filter(e => e.status !== '離職' && e.ext).map(e => Object.assign(empPublic(c.org, e), deptOf(e.unit_code), { usort: Number((c.org.units.get(e.unit_code) || {}).sort) || 0 }));
      // 本週休假人員（不顯示假別）
      const d0 = new Date(t + 'T00:00:00Z'), mon = addDays(t, -((d0.getUTCDay() + 6) % 7)), sun = addDays(mon, 6);
      const away = await sql("SELECT l.emp_id, l.start_at, l.end_at, l.hours, l.agent_id FROM hr_leave_requests l WHERE l.status='已核准' AND l.start_at <= ? AND l.end_at >= ? ORDER BY l.start_at", [sun + ' 23:59:59', mon + ' 00:00:00']);
      return {
        anns: anns.map(a => Object.assign(a, { acked: !!a.acked })), cal, docs, exts, people,
        week: { from: mon, to: sun, away: away.map(a => ({ name: (c.org.emp(a.emp_id) || {}).name, unit: empPublic(c.org, c.org.emp(a.emp_id) || { emp_id: a.emp_id }).unit, start_at: a.start_at, end_at: a.end_at, hours: a.hours, agent: a.agent_id ? (c.org.emp(a.agent_id) || {}).name : '' })) },
        canPublish: canPublish(c), publishers: (await settings()).ann_publishers
      };
    },
    async annSave(c, a) {
      if (!canPublish(c)) fail('你沒有發布公告的權限。');
      const title = clip(a.title, 200); if (!title) fail('請填標題。');
      const fileId = a.file ? await saveFile(c.me, a.file, 'ann') : (num(a.file_id) || null);
      const v = [title, S(a.body).slice(0, 20000), clip(a.publisher, 40), a.pinned ? 1 : 0, dateOrNull(a.publish_on) || todayStr(), dateOrNull(a.expire_on), a.need_ack ? 1 : 0, a.notify_line ? 1 : 0, fileId, nowStr(), c.me.id];
      if (a.id) await sql('UPDATE hr_announcements SET title=?,body=?,publisher=?,pinned=?,publish_on=?,expire_on=?,need_ack=?,notify_line=?,file_id=?,updated_at=?,updated_by=? WHERE id=?', v.concat([a.id]));
      else await sql('INSERT INTO hr_announcements (title,body,publisher,pinned,publish_on,expire_on,need_ack,notify_line,file_id,updated_at,updated_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', v.concat([nowStr()]));
      audit(c.me.id, a.id ? '修改公告' : '發布公告', title);
      return API.board(c);
    },
    async annRemove(c, a) {
      if (!canPublish(c)) fail('你沒有權限。');
      await sql('UPDATE hr_announcements SET expire_on=?, updated_at=?, updated_by=? WHERE id=?', [addDays(todayStr(), -1), nowStr(), c.me.id, a.id]);
      audit(c.me.id, '下架公告', String(a.id));
      return API.board(c);
    },
    async annAck(c, a) {
      await sql('INSERT IGNORE INTO hr_announcement_reads (ann_id,emp_id,created_at) VALUES (?,?,?)', [a.id, c.me.id, nowStr()]);
      return API.board(c);
    },
    async annReads(c, a) {
      if (!canPublish(c)) fail('你沒有權限。');
      const reads = await sql('SELECT emp_id, created_at FROM hr_announcement_reads WHERE ann_id=?', [a.id]);
      const got = new Map(reads.map(r => [r.emp_id, r.created_at]));
      const all = Array.from(c.org.emps.values()).filter(e => e.status !== '離職');
      return { read: all.filter(e => got.has(e.emp_id)).map(e => ({ name: e.name, at: got.get(e.emp_id) })), unread: all.filter(e => !got.has(e.emp_id)).map(e => ({ name: e.name, unit: empPublic(c.org, e).unit })) };
    },
    async calSave(c, a) {
      if (!canPublish(c)) fail('你沒有權限。');
      const d = dateOrNull(a.day); if (!d) fail('請填日期。');
      const v = [d, ['假日', '公司', '人事'].includes(a.kind) ? a.kind : '公司', clip(a.title, 200), a.workday ? 1 : 0, nowStr(), c.me.id];
      if (a.id) await sql('UPDATE hr_calendar SET day=?,kind=?,title=?,workday=?,updated_at=?,updated_by=? WHERE id=?', v.concat([a.id]));
      else await sql('INSERT INTO hr_calendar (day,kind,title,workday,updated_at,updated_by,created_at) VALUES (?,?,?,?,?,?,?)', v.concat([nowStr()]));
      return API.board(c);
    },
    /** 匯入行事曆：rows=[{day,kind,title,workday}]；replaceYear 時先刪掉那一年同類別的資料 */
    async calImport(c, a) {
      if (!canPublish(c)) fail('你沒有權限。');
      const rows = (Array.isArray(a.rows) ? a.rows : []).slice(0, 1000).map(r => ({ day: dateOrNull(r.day), kind: ['假日', '公司', '人事'].includes(r.kind) ? r.kind : '公司', title: clip(r.title, 200), workday: r.workday ? 1 : 0 })).filter(r => r.day && (r.title || r.workday));
      if (!rows.length) fail('沒有可以匯入的資料（請確認日期格式）。');
      const years = Array.from(new Set(rows.map(r => r.day.slice(0, 4))));
      let removed = 0;
      if (a.replaceYear) for (const y of years) for (const k of Array.from(new Set(rows.map(r => r.kind)))) {
        const r = await sql('DELETE FROM hr_calendar WHERE day BETWEEN ? AND ? AND kind=?', [y + '-01-01', y + '-12-31', k]); removed += r.affectedRows;
      }
      let added = 0, skipped = 0;
      for (const r of rows) {
        const dup = await one('SELECT id FROM hr_calendar WHERE day=? AND title=? AND kind=?', [r.day, r.title, r.kind]);
        if (dup) { skipped++; continue; }
        await sql('INSERT INTO hr_calendar (day,kind,title,workday,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?,?)', [r.day, r.kind, r.title, r.workday, nowStr(), nowStr(), c.me.id]);
        added++;
      }
      audit(c.me.id, '匯入行事曆', years.join(','), { added, skipped, removed });
      return Object.assign(await API.board(c), { imported: { added, skipped, removed } });
    },
    async calRemove(c, a) { if (!canPublish(c)) fail('你沒有權限。'); await sql('DELETE FROM hr_calendar WHERE id=?', [a.id]); audit(c.me.id, '刪除行事曆', String(a.id)); return API.board(c); },
    async extSave(c, a) {
      if (!canPublish(c)) fail('你沒有權限。');
      const v = [clip(a.dept, 60), clip(a.name, 60), clip(a.title, 60), clip(a.ext, 20), num(a.sort), nowStr(), c.me.id];
      if (a.id) await sql('UPDATE hr_extensions SET dept=?,name=?,title=?,ext=?,sort=?,updated_at=?,updated_by=? WHERE id=?', v.concat([a.id]));
      else await sql('INSERT INTO hr_extensions (dept,name,title,ext,sort,updated_at,updated_by,created_at) VALUES (?,?,?,?,?,?,?,?)', v.concat([nowStr()]));
      return API.board(c);
    },
    /** 分機批次更新：rows = [{emp_id 或 name, ext}]，先用工號、沒有再用姓名（同名不自動對）；ext 空白＝清掉分機 */
    async extImport(c, a) {
      if (!canPublish(c)) fail('你沒有權限。');
      const rows = (Array.isArray(a.rows) ? a.rows : []).slice(0, 1000);
      const byName = new Map(), dup = new Set();
      for (const e of c.org.emps.values()) if (e.status !== '離職') { const n = S(e.name).replace(/\s+/g, ''); if (byName.has(n)) dup.add(n); byName.set(n, e); }
      let updated = 0, same = 0; const unknown = [];
      for (const r of rows) {
        const n = S(r.name).replace(/\s+/g, ''), e = (S(r.emp_id) && c.org.emp(S(r.emp_id))) || (!dup.has(n) && byName.get(n));
        if (!e) { unknown.push(S(r.name) || S(r.emp_id)); continue; }
        const ext = clip(r.ext, 20) || null;
        if (S(e.ext) === S(ext)) { same++; continue; }
        await sql('UPDATE hr_employees SET ext=?, updated_at=?, updated_by=? WHERE emp_id=?', [ext, nowStr(), c.me.id, e.emp_id]); updated++;
      }
      // 共用分機（會議室、守衛室、各樓層…）：同名或同分機號碼的就更新，沒有就新增
      let shared = 0; const ex = await sql('SELECT * FROM hr_extensions');
      const nz = v => S(v).replace(/[\s　]+/g, '');
      for (const x of (Array.isArray(a.shared) ? a.shared : []).slice(0, 300)) {
        const name = clip(x.name, 60), ext = clip(x.ext, 20); if (!S(name) || !S(ext)) continue;
        const hit = ex.find(y => nz(y.name) === nz(name)) || ex.find(y => nz(y.ext) === nz(ext));
        if (hit) { if (nz(hit.name) === nz(name) && nz(hit.ext) === nz(ext)) continue;
          await sql('UPDATE hr_extensions SET name=?, ext=?, updated_at=?, updated_by=? WHERE id=?', [name, ext, nowStr(), c.me.id, hit.id]); hit.name = name; hit.ext = ext; }
        else { await sql('INSERT INTO hr_extensions (dept,name,title,ext,sort,updated_at,updated_by,created_at) VALUES (?,?,?,?,?,?,?,?)', [clip(x.dept, 60) || '公共區域', name, null, ext, num(x.sort), nowStr(), c.me.id, nowStr()]); ex.push({ name, ext }); }
        shared++;
      }
      audit(c.me.id, '批次更新分機', '', { updated, same, unknown: unknown.length, shared });
      c.org = await loadOrg();
      return { updated, same, unknown, shared, board: await API.board(c) };
    },
    async extRemove(c, a) { if (!canPublish(c)) fail('你沒有權限。'); await sql('DELETE FROM hr_extensions WHERE id=?', [a.id]); return API.board(c); },
    async docSave(c, a) {
      if (!canPublish(c)) fail('你沒有權限。');
      const title = clip(a.title, 120); if (!title) fail('請填名稱。');
      const fileId = a.file ? await saveFile(c.me, a.file, 'doc') : null;
      if (!fileId && !a.id) fail('請選擇檔案。');
      // 新版本：同分類同名稱的舊版自動下架
      await sql('UPDATE hr_documents SET latest=0 WHERE category=? AND title=?', [clip(a.category, 40), title]);
      await sql('INSERT INTO hr_documents (category,title,version,effective_on,file_id,latest,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,1,?,?,?)',
        [clip(a.category, 40) || '規章制度', title, clip(a.version, 40), dateOrNull(a.effective_on), fileId, nowStr(), nowStr(), c.me.id]);
      audit(c.me.id, '上傳規章表單', title + ' ' + S(a.version));
      return API.board(c);
    },
    /** 規章的所有版本（新到舊）：上傳新版時舊版不會刪，都留在這裡可以查 */
    async docVersions(c, a) {
      const d = await one('SELECT category, title FROM hr_documents WHERE id=?', [num(a.id)]); if (!d) fail('找不到這份文件。');
      const rows = await sql('SELECT d.id, d.version, d.effective_on, d.latest, d.file_id, d.created_at, d.updated_by, f.name AS file_name, e.name AS by_name FROM hr_documents d LEFT JOIN hr_files f ON f.id=d.file_id LEFT JOIN hr_employees e ON e.emp_id=d.updated_by WHERE d.category=? AND d.title=? ORDER BY d.id DESC', [d.category, d.title]);
      return { title: d.title, category: d.category, rows };
    },
    async docRemove(c, a) { if (!canPublish(c)) fail('你沒有權限。'); await sql('UPDATE hr_documents SET latest=0, updated_at=?, updated_by=? WHERE id=?', [nowStr(), c.me.id, a.id]); return API.board(c); },

    /* ===== 人員 ===== */
    async people(c) {
      const list = Array.from(c.org.emps.values()).filter(e => canSee(c, e.emp_id)).map(e => Object.assign(empPublic(c.org, e), { rel: c.rel(e.emp_id) }));
      const units = Array.from(c.org.units.values()).sort((a, b) => (a.sort || 0) - (b.sort || 0)).map(u => ({ code: u.code, name: u.name, parent_code: u.parent_code, level: u.level }));
      return { list, units, canEdit: c.hr || c.admin };
    },
    async person(c, a) {
      const id = S(a.id) || c.me.id, e = c.org.emp(id);
      if (!e) fail('找不到這位同仁。');
      const rel = c.rel(id); if (rel === 'none') fail('你沒有權限查看這位同仁的資料。');
      const boss = c.org.bossOf(id), u = c.org.units.get(e.unit_code);
      const jd = await one('SELECT * FROM hr_job_descriptions WHERE emp_id=?', [id]);
      const leaves = await sql('SELECT l.*, t.name AS type_name, t.is_annual FROM hr_leave_requests l LEFT JOIN hr_leave_types t ON t.code=l.type_code WHERE l.emp_id=? ORDER BY l.start_at DESC LIMIT 200', [id]);
      const adjust = await sql('SELECT * FROM hr_leave_adjustments WHERE emp_id=?', [id]);
      const reviews = await sql('SELECT * FROM hr_reviews WHERE emp_id=? ORDER BY period DESC', [id]);
      const acct = c.hr || c.admin || rel === 'self' ? await one('SELECT enabled, last_login_at, pw_changed_at, locked_until FROM hr_accounts WHERE emp_id=?', [id]) : undefined;
      const canRel = c.hr || c.gm || c.admin;
      const relatives = canRel ? (await sql('SELECT relative_id, relation, note FROM hr_relatives WHERE emp_id=?', [id])).map(r => ({ id: r.relative_id, name: (c.org.emp(r.relative_id) || {}).name || r.relative_id,
        unit: c.org.emp(r.relative_id) ? empPublic(c.org, c.org.emp(r.relative_id)).unit : '', status: (c.org.emp(r.relative_id) || {}).status, relation: r.relation, note: r.note })) : null;
      if (rel !== 'self') audit(c.me.id, '查看人員資料', id);
      const yr = todayStr().slice(0, 4);
      const otherTypes = {};
      leaves.filter(l => l.status === '已核准' && !l.is_annual && String(l.start_at).startsWith(yr)).forEach(l => { otherTypes[l.type_name] = (otherTypes[l.type_name] || 0) + Number(l.hours || 0); });
      return {
        rel, canEditAll: c.hr || c.admin, canEditContact: rel === 'self' || c.hr || c.admin,
        canReview: c.org.chain(id).slice(0, 2).includes(c.me.id), canSelfNote: rel === 'self',
        emp: Object.assign({}, e, { unit: u ? u.name : (e.admin_dept || ''), boss_id: boss, boss_name: boss ? (c.org.emp(boss) || {}).name : '', roles: c.org.rolesOf(id) }),
        compHours: rel === 'self' || c.hr || c.admin || rel === 'boss' || rel === 'gm' ? await compBalance(id) : null,
        account: acct === undefined ? undefined : (acct ? { set: true, last_login_at: acct.last_login_at, pw_changed_at: acct.pw_changed_at, locked: !!(acct.locked_until && String(acct.locked_until) > nowStr()) } : { set: false }), canResetPw: c.hr || c.admin,
        jd, relatives, canEditRelatives: c.hr || c.admin, relationNames: Object.keys(REL_INV), annual: annualSummary(e, leaves, adjust), otherTypes, leaves, adjust: c.hr || c.admin || rel === 'self' ? adjust : [], reviews,
        units: Array.from(c.org.units.values()).map(x => ({ code: x.code, name: x.name, parent_code: x.parent_code })),
        staff: Array.from(c.org.emps.values()).filter(x => x.status !== '離職').map(x => ({ emp_id: x.emp_id, name: x.name }))
      };
    },
    async personSave(c, a) {
      const id = S(a.emp_id), e = c.org.emp(id);
      const all = c.hr || c.admin;
      if (a.is_new && e) fail('員工編號 ' + id + ' 已經是「' + e.name + '」在用，請換一個（可以按「依原則編號」重新產生）。');   // 新增時不能蓋掉別人
      if (!e && !all) fail('找不到這位同仁。');
      if (!all && id !== c.me.id) fail('你沒有權限修改這位同仁的資料。');
      const contact = { ext: clip(a.ext, 20), mobile: clip(a.mobile, 40), email: clip(a.email, 120), emg_name: clip(a.emg_name, 60), emg_relation: clip(a.emg_relation, 20), emg_phone: clip(a.emg_phone, 40) };
      let f = contact;
      if (all) {
        if (!id || !/^[A-Za-z0-9_-]{1,40}$/.test(id)) fail('員工編號只能用英文、數字。');
        const sup = S(a.supervisor_id) || null;
        if (sup && sup === id) fail('直屬主管不能是自己。');
        if (sup && c.org.chain(sup).includes(id)) fail('直屬主管設定會形成循環（對方是你的部屬）。');
        f = Object.assign({ name: clip(a.name, 60), unit_code: S(a.unit_code) || null, title: clip(a.title, 60), grade: num(a.grade), step: num(a.step), supervisor_id: sup,
          join_date: dateOrNull(a.join_date), leave_date: dateOrNull(a.leave_date), status: ['在職', '留停', '離職'].includes(a.status) ? a.status : '在職' }, contact);
        if (a.staffing !== undefined || !e) f.staffing = a.staffing === '非編制' || /^JO/i.test(id) && a.staffing === undefined ? '非編制' : '編制內';
        if (f.grade != null && (f.grade < 1 || f.grade > 10)) fail('職等要在 1 到 10 之間。');
      }
      if (a.photo) f.photo_file = await saveFile(c.me, a.photo, 'photo');
      const cols = Object.keys(f);
      if (e) await sql('UPDATE hr_employees SET ' + cols.map(k => '`' + k + '`=?').join(',') + ', updated_at=?, updated_by=? WHERE emp_id=?', cols.map(k => f[k]).concat([nowStr(), c.me.id, id]));
      else await sql('INSERT INTO hr_employees (emp_id,' + cols.map(k => '`' + k + '`').join(',') + ',created_at,updated_at,updated_by) VALUES (?' + ',?'.repeat(cols.length) + ',?,?,?)', [id].concat(cols.map(k => f[k]), [nowStr(), nowStr(), c.me.id]));
      audit(c.me.id, e ? '修改人員資料' : '新增人員', id, f);
      return API.person(Object.assign(c, { org: await loadOrg() }), { id });
    },
    /** 人員批次匯入：rows=[{emp_id,name,unit_code,title,grade,join_date,status,supervisor_name}]；空白欄位不覆蓋原資料 */
    async peopleImport(c, a) {
      if (!(c.hr || c.admin)) fail('只有人資可以匯入人員。');
      const rows = (Array.isArray(a.rows) ? a.rows : []).slice(0, 1000);
      if (!rows.length) fail('沒有資料。');
      const units = new Set(c.org.units.keys());
      let added = 0, updated = 0; const bad = [];
      for (const r of rows) {
        const id = S(r.emp_id);
        if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || !S(r.name)) { bad.push((r.name || '') + ' ' + id + '：沒有工號或姓名'); continue; }
        const f = { name: clip(r.name, 60).replace(/\s+/g, '') };
        if (S(r.unit_code) && units.has(S(r.unit_code))) f.unit_code = S(r.unit_code);
        if (S(r.title)) f.title = clip(r.title, 60);
        if (num(r.grade) && num(r.grade) >= 1 && num(r.grade) <= 10) f.grade = num(r.grade);
        if (dateOrNull(r.join_date)) f.join_date = r.join_date;
        if (['在職', '留停', '離職'].includes(r.status)) f.status = r.status;
        const cols = Object.keys(f), old = c.org.emp(id);
        if (old) { await sql('UPDATE hr_employees SET ' + cols.map(k => '`' + k + '`=?').join(',') + ', updated_at=?, updated_by=? WHERE emp_id=?', cols.map(k => f[k]).concat([nowStr(), c.me.id, id])); updated++; }
        else { await sql('INSERT INTO hr_employees (emp_id,' + cols.map(k => '`' + k + '`').join(',') + ',created_at,updated_at,updated_by) VALUES (?' + ',?'.repeat(cols.length) + ',?,?,?)', [id].concat(cols.map(k => f[k]), [nowStr(), nowStr(), c.me.id])); added++; }
      }
      // 直屬主管：用姓名對到人員（同名的不自動對）
      const org = await loadOrg(), byName = new Map(), dupName = new Set();
      for (const e of org.emps.values()) { const n = String(e.name || '').replace(/\s+/g, ''); if (byName.has(n)) dupName.add(n); byName.set(n, e.emp_id); }
      const noBoss = new Set();
      for (const r of rows) {
        const n = S(r.supervisor_name).replace(/\s+/g, ''), id = S(r.emp_id);
        if (!n || !org.emps.has(id)) continue;
        if (!byName.has(n) || dupName.has(n)) { noBoss.add(n + (dupName.has(n) ? '（同名不只一位）' : '')); continue; }
        const bid = byName.get(n); if (bid === id) continue;
        await sql('UPDATE hr_employees SET supervisor_id=? WHERE emp_id=?', [bid, id]);
      }
      audit(c.me.id, '匯入人員', '', { added, updated, bad: bad.length });
      return { added, updated, bad, noBoss: Array.from(noBoss) };
    },
    /** 依「傑克電機人員編碼方式」產生下一個員工編號：J＋身分碼＋民國年3碼＋月2碼＋流水號2碼；
        流水號是同年同月「所有身分一起」往下編（例如 JF1120501、JM1120502、JF1120503） */
    async empNextId(c, a) {
      if (!(c.hr || c.admin)) fail('只有人資可以新增人員。');
      const kind = S(a.kind).toUpperCase(); if (!'ACEFIMPO'.includes(kind) || kind.length !== 1) fail('請選工作身分。');   // O＝非編制（有支薪但不在公司編制）
      const d = dateOrNull(a.join_date) || todayStr(), roc = Number(d.slice(0, 4)) - 1911, ym = String(roc).padStart(3, '0') + d.slice(5, 7);
      const used = new Set(Array.from(c.org.emps.keys()).map(x => String(x).toUpperCase()));
      (await sql("SELECT emp_id FROM hr_account_requests WHERE status='待審' AND emp_id IS NOT NULL")).forEach(r => used.add(String(r.emp_id).toUpperCase()));
      let max = 0; for (const x of used) { const m = /^J[A-Z](\d{5})(\d{2})$/.exec(x); if (m && m[1] === ym) max = Math.max(max, Number(m[2])); }
      if (max >= 99) fail('這個月的流水號已經用到 99。');
      return { emp_id: 'J' + kind + ym + String(max + 1).padStart(2, '0'), seq: max + 1, ym };
    },
    async jdSave(c, a) {
      if (!(c.hr || c.admin)) fail('只有人資可以修改職務說明書。');
      const id = S(a.emp_id); if (!c.org.emp(id)) fail('找不到這位同仁。');
      const f = ['goal', 'purpose', 'duties', 'authority', 'erp', 'iso', 'kpi', 'agent', 'subordinates', 'pending', 'version'];
      const v = f.map(k => (k === 'goal' || k === 'agent' || k === 'subordinates' ? clip(a[k], 200) : k === 'version' ? clip(a[k], 40) : S(a[k]).slice(0, 8000)));
      await sql('INSERT INTO hr_job_descriptions (emp_id,' + f.join(',') + ',created_at,updated_at,updated_by) VALUES (?' + ',?'.repeat(f.length) + ',?,?,?) ON DUPLICATE KEY UPDATE ' + f.map(k => k + '=VALUES(' + k + ')').join(',') + ', updated_at=VALUES(updated_at), updated_by=VALUES(updated_by)',
        [id].concat(v, [nowStr(), nowStr(), c.me.id]));
      audit(c.me.id, '修改職務說明書', id);
      return API.person(c, { id });
    },
    /** 在職親屬：雙向記錄（A 的配偶是 B ＝ B 的配偶是 A；A 的父母是 B ＝ B 的子女是 A） */
    async relativeSave(c, a) {
      if (!(c.hr || c.admin)) fail('只有人資可以設定在職親屬。');
      const id = S(a.emp_id), rid = S(a.relative_id), r = S(a.relation);
      if (!c.org.emp(id) || !c.org.emp(rid)) fail('找不到這位同仁。');
      if (id === rid) fail('不能選自己。');
      if (!REL_INV[r]) fail('請選關係。');
      const note = clip(a.note, 200) || null, now = nowStr();
      const up = 'INSERT INTO hr_relatives (emp_id,relative_id,relation,note,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE relation=VALUES(relation), note=VALUES(note), updated_at=VALUES(updated_at), updated_by=VALUES(updated_by)';
      await sql(up, [id, rid, r, note, now, now, c.me.id]);
      await sql(up, [rid, id, REL_INV[r], note, now, now, c.me.id]);
      audit(c.me.id, '設定在職親屬', id + '↔' + rid, r);
      return API.person(c, { id });
    },
    async relativeRemove(c, a) {
      if (!(c.hr || c.admin)) fail('只有人資可以設定在職親屬。');
      const id = S(a.emp_id), rid = S(a.relative_id);
      await sql('DELETE FROM hr_relatives WHERE (emp_id=? AND relative_id=?) OR (emp_id=? AND relative_id=?)', [id, rid, rid, id]);
      audit(c.me.id, '移除在職親屬', id + '↔' + rid);
      return API.person(c, { id });
    },
    /* ===== 帳號 ===== */
    async passwordChange(c, a) {
      const r = await one('SELECT pw_hash FROM hr_accounts WHERE emp_id=?', [c.me.id]);
      if (!r || !auth.verifyPw(String(a.old || ''), r.pw_hash)) fail('目前的密碼不對。');
      const bad = auth.pwProblem(a.pin, c.me.id); if (bad) fail(bad);
      await sql('UPDATE hr_accounts SET pw_hash=?, pw_changed_at=?, updated_at=?, updated_by=? WHERE emp_id=?', [auth.hashPw(a.pin), nowStr(), nowStr(), c.me.id, c.me.id]);
      await sql('DELETE FROM hr_sessions WHERE emp_id=? AND token_hash<>?', [c.me.id, require('crypto').createHash('sha256').update(String(c.token || '')).digest('hex')]);
      audit(c.me.id, '變更密碼', c.me.id);
      return { ok: true };
    },
    async accountReset(c, a) {
      if (!(c.hr || c.admin)) fail('只有人資或系統管理員可以重設密碼。');
      const id = S(a.emp_id); if (!c.org.emp(id)) fail('找不到這位同仁。');
      if (c.org.has(id, '系統管理員') && !c.admin) fail('系統管理員的密碼只有系統管理員能重設。');
      await sql('DELETE FROM hr_accounts WHERE emp_id=?', [id]);
      await sql('DELETE FROM hr_sessions WHERE emp_id=?', [id]);
      auth.forget(id);
      audit(c.me.id, '重設密碼', id);
      return API.person(c, { id });
    },
    async accountRequests(c) {
      if (!(c.hr || c.admin)) fail('你沒有權限。');
      const rows = await sql("SELECT id, emp_id, name, dept, title, join_date, mobile, note, status, reviewer_id, reviewed_at, result_note, final_emp_id, created_at FROM hr_account_requests WHERE status='待審' OR created_at >= ? ORDER BY status='待審' DESC, id DESC LIMIT 100", [addDays(todayStr(), -60)]);
      return { rows: rows.map(r => Object.assign(r, { reviewer: r.reviewer_id ? (c.org.emp(r.reviewer_id) || {}).name : '' })),
        units: Array.from(c.org.units.values()).map(u => ({ code: u.code, name: u.name })), staff: Array.from(c.org.emps.values()).filter(e => e.status !== '離職').map(e => ({ emp_id: e.emp_id, name: e.name })) };
    },
    /** 清除已處理的帳號申請（駁回／核准的紀錄）：id＝清一筆；all＝清掉全部已駁回。待審的不能清。操作紀錄會留。 */
    async accountReqClear(c, a) {
      if (!(c.hr || c.admin)) fail('只有人資或系統管理員可以清除。');
      let n = 0;
      if (a.all) n = (await sql("DELETE FROM hr_account_requests WHERE status='駁回'")).affectedRows || 0;
      else { const r = await one('SELECT id, name, status FROM hr_account_requests WHERE id=?', [num(a.id)]); if (!r) fail('找不到這筆申請。');
        if (r.status === '待審') fail('待審的申請請先核准或駁回。'); await sql('DELETE FROM hr_account_requests WHERE id=?', [r.id]); n = 1; }
      audit(c.me.id, '清除帳號申請紀錄', a.all ? '全部已駁回' : String(a.id), { n });
      return Object.assign(await API.accountRequests(c), { cleared: n });
    },
    async accountDecide(c, a) {
      if (!(c.hr || c.admin)) fail('只有人資或系統管理員可以核准帳號。');
      const r = await one("SELECT * FROM hr_account_requests WHERE id=? AND status='待審'", [num(a.id)]); if (!r) fail('這筆申請已經處理過了。');
      if (!a.approve) {
        await sql("UPDATE hr_account_requests SET status='駁回', pw_hash='', reviewer_id=?, reviewed_at=?, result_note=?, updated_at=? WHERE id=?", [c.me.id, nowStr(), clip(a.note, 500) || null, nowStr(), r.id]);   // 駁回後密碼雜湊用不到，清掉
        audit(c.me.id, '駁回帳號申請', r.name);
        return API.accountRequests(c);
      }
      const id = S(a.emp_id).toUpperCase(); if (!/^[A-Z0-9_-]{1,40}$/.test(id)) fail('請填工號（英文、數字）。');
      if (await one('SELECT emp_id FROM hr_accounts WHERE emp_id=?', [id])) fail('這個工號已經有帳號了。');
      const e = c.org.emp(id);
      // 申請人工號打錯時，會多建一個同名的人：已有同名在職同仁、又不是同一個工號 → 要勾「確定是不同人」才建
      if (!e && !a.new_person) { const nm = S(a.name || r.name).replace(/\s+/g, ''), same = Array.from(c.org.emps.values()).filter(x => x.status !== '離職' && S(x.name).replace(/\s+/g, '') === nm);
        if (same.length) fail('系統裡已經有在職的「' + nm + '」（工號 ' + same.map(x => x.emp_id).join('、') + '）。如果是同一個人，工號請改成 ' + same[0].emp_id + '；確定是不同人才勾「同名但是不同人，另外建立」。'); }
      if (e) { if (a.supervisor_id || a.unit_code) await sql('UPDATE hr_employees SET unit_code=COALESCE(?,unit_code), supervisor_id=COALESCE(?,supervisor_id), updated_at=?, updated_by=? WHERE emp_id=?', [S(a.unit_code) || null, S(a.supervisor_id) || null, nowStr(), c.me.id, id]); }
      else await sql('INSERT INTO hr_employees (emp_id,name,unit_code,title,supervisor_id,join_date,mobile,status,admin_dept,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        [id, clip(a.name || r.name, 60), S(a.unit_code) || null, clip(a.title || r.title, 60) || null, S(a.supervisor_id) || null, dateOrNull(a.join_date) || r.join_date || null, r.mobile, '在職', r.dept, nowStr(), nowStr(), c.me.id]);
      await sql('INSERT INTO hr_accounts (emp_id,pw_hash,enabled,failed,pw_changed_at,created_at,updated_at,updated_by) VALUES (?,?,1,0,?,?,?,?)', [id, r.pw_hash, nowStr(), nowStr(), nowStr(), c.me.id]);
      await sql("UPDATE hr_account_requests SET status='核准', reviewer_id=?, reviewed_at=?, result_note=?, final_emp_id=?, updated_at=? WHERE id=?", [c.me.id, nowStr(), clip(a.note, 500) || null, id, nowStr(), r.id]);
      audit(c.me.id, '核准帳號申請', id + ' ' + r.name);
      return API.accountRequests(Object.assign(c, { org: await loadOrg() }));
    },
    async adjustSave(c, a) {
      if (!(c.hr || c.admin)) fail('只有人資可以調整特休。');
      const id = S(a.emp_id), e = c.org.emp(id); if (!e) fail('找不到這位同仁。');
      const p = annualPeriod(e.join_date); if (!p) fail('請先填到職日。');
      const d = num(a.days); if (!d) fail('請填天數（可以是負數）。');
      await sql('INSERT INTO hr_leave_adjustments (emp_id,period_start,days,reason,created_at,updated_by) VALUES (?,?,?,?,?,?)', [id, p.start, d, clip(a.reason, 200), nowStr(), c.me.id]);
      audit(c.me.id, '特休調整', id, { days: d, reason: a.reason });
      return API.person(c, { id });
    },

    /* ===== 請假 ===== */
    async leaveTypes() { return sql('SELECT * FROM hr_leave_types WHERE enabled=1 ORDER BY sort, id'); },
    async leaveCalc(c, a) {
      const s = dtOrNull(a.start_at), e = dtOrNull(a.end_at); if (!s || !e) return { hours: 0 };
      return { hours: await calcHours(s, e) };
    },
    async leaveSubmit(c, a) {
      const forOther = S(a.emp_id) && S(a.emp_id) !== c.me.id;
      if (forOther && !(c.hr || c.admin)) fail('只有人資可以幫同仁補登請假。');
      const empId = forOther ? S(a.emp_id) : c.me.id, emp = c.org.emp(empId); if (!emp) fail('找不到這位同仁。');
      const type = await one('SELECT * FROM hr_leave_types WHERE code=? AND enabled=1', [S(a.type_code)]); if (!type) fail('請選假別。');
      const s = dtOrNull(a.start_at), e = dtOrNull(a.end_at); if (!s || !e || e <= s) fail('請確認請假的開始與結束時間。');
      const hours = await calcHours(s, e);
      if (!hours) fail('這段時間沒有上班時數（可能是假日或下班時間）。');
      const min = Number(type.min_hours) || 1;
      if (Math.abs(hours / min - Math.round(hours / min)) > 1e-6) fail(type.name + '的最小單位是 ' + min + ' 小時，請調整時間。');
      const overlap = await one("SELECT no FROM hr_leave_requests WHERE emp_id=? AND status IN ('簽核中','已核准') AND start_at < ? AND end_at > ? AND no <> ?", [empId, e, s, S(a.no)]);
      if (overlap) fail('這段時間已經有請假（' + overlap.no + '）。');
      if (type.yearly_cap_hours) {
        const [[u]] = await pool.query("SELECT COALESCE(SUM(hours),0) AS h FROM hr_leave_requests WHERE emp_id=? AND type_code=? AND status IN ('簽核中','已核准') AND LEFT(start_at,4)=? AND no<>?", [empId, type.code, s.slice(0, 4), S(a.no)]);
        if (Number(u.h) + hours > Number(type.yearly_cap_hours)) fail(type.name + '今年已請 ' + u.h + ' 小時，上限 ' + type.yearly_cap_hours + ' 小時。');
      }
      const plan = !!a.plan && !forOther;   // 預計休假：本人先登記，不送簽
      if (type.code === 'comp' && !plan) {
        const bal = await compBalance(empId) + (S(a.no) ? Number((await one('SELECT hours FROM hr_leave_requests WHERE no=? AND status IN (\'簽核中\',\'已核准\')', [S(a.no)]) || {}).hours || 0) : 0);
        if (bal < hours) fail('補休不足：目前可補休 ' + bal + ' 小時（加班選「換補休」並確認實際時數後才會累積）。');
      }
      if (type.is_annual && !plan) {
        const leaves = await sql("SELECT l.*, t.is_annual FROM hr_leave_requests l LEFT JOIN hr_leave_types t ON t.code=l.type_code WHERE l.emp_id=? AND l.no<>?", [empId, S(a.no)]);
        const sum = annualSummary(emp, leaves, await sql('SELECT * FROM hr_leave_adjustments WHERE emp_id=?', [empId]), s.slice(0, 10));
        if (!sum || sum.totalHours - sum.used - sum.booked < hours) fail('特休不足：這個特休年度剩 ' + (sum ? sum.totalHours - sum.used - sum.booked : 0) + ' 小時。');
      }
      const fileId = a.file ? await saveFile(c.me, a.file, 'leave') : null;
      const no = S(a.no) || await nextNo(pool, 'hr_leave_requests', 'L');
      if (S(a.no)) {
        const old = await one('SELECT * FROM hr_leave_requests WHERE no=?', [no]);
        if (!old || (old.emp_id !== c.me.id && !(c.hr || c.admin))) fail('找不到這張假單。');
        if (!['退回', '預計', '草稿'].includes(old.status)) fail('這張假單已送出，不能修改。');
        await sql('UPDATE hr_leave_requests SET type_code=?,start_at=?,end_at=?,hours=?,reason=?,agent_id=?,file_id=COALESCE(?,file_id),updated_at=?,updated_by=? WHERE no=?',
          [type.code, s, e, hours, S(a.reason).slice(0, 2000), S(a.agent_id) || null, fileId, nowStr(), c.me.id, no]);
      } else {
        await sql('INSERT INTO hr_leave_requests (no,emp_id,type_code,start_at,end_at,hours,reason,agent_id,status,paper,file_id,entered_by,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          [no, empId, type.code, s, e, hours, S(a.reason).slice(0, 2000), S(a.agent_id) || null, plan ? '預計' : '草稿', a.paper ? 1 : 0, fileId, forOther ? c.me.id : null, nowStr(), nowStr(), c.me.id]);
      }
      if (plan) { audit(c.me.id, '登記預計休假', no); return { no, status: '預計' }; }
      if (forOther && a.approved) {   // 人資補登已核准的紙本假單
        await setDocStatus('leave', no, '已核准');
        await sql('UPDATE hr_leave_requests SET paper=1 WHERE no=?', [no]);
        audit(c.me.id, '補登紙本假單', no);
        return { no, status: '已核准' };
      }
      const st = await startApproval(c, 'leave', no, empId, 'leave', { hours });
      await setDocStatus('leave', no, st === 'done' ? '已核准' : '簽核中');
      audit(c.me.id, '送出假單', no, { hours, type: type.code });
      return { no, status: st === 'done' ? '已核准' : '簽核中' };
    },
    async leaveCancel(c, a) {
      const l = await one('SELECT * FROM hr_leave_requests WHERE no=?', [S(a.no)]); if (!l) fail('找不到這張假單。');
      if (l.emp_id !== c.me.id && !(c.hr || c.admin)) fail('你沒有權限。');
      if (l.status === '已核准' && !(c.hr || c.admin) && String(l.start_at) <= nowStr()) fail('已經開始的假不能自己取消，請找人資。');
      await sql("UPDATE hr_approvals SET result='略過' WHERE doc_type='leave' AND doc_no=? AND result='待簽'", [l.no]);
      await setDocStatus('leave', l.no, '已取消');
      audit(c.me.id, '取消假單', l.no);
      return { ok: true };
    },
    async leavePaper(c, a) {
      if (!(c.hr || c.admin)) fail('只有人資可以勾選紙本已收。');
      await sql('UPDATE hr_leave_requests SET paper=?, updated_at=?, updated_by=? WHERE no=?', [a.paper ? 1 : 0, nowStr(), c.me.id, S(a.no)]);
      return { ok: true };
    },
    /* ===== 加班 ===== */
    async otInfo(c, a) {
      const day = dateOrNull(a.day); const st = await settings();
      const out = { limit: Number(st.ot_month_cap) || 46, unit: Number(st.ot_unit) || 0.5 };
      if (!day) return out;
      const empId = S(a.emp_id) && (c.hr || c.admin || teamOf(c).includes(S(a.emp_id))) ? S(a.emp_id) : c.me.id;
      out.kind = OT.otKind(day, await otCal(day, day));
      out.month = (await otMonth(empId, day.slice(0, 7), S(a.no))).cap;
      if (a.start_at && a.end_at) out.hours = OT.otHours(dtOrNull(a.start_at), dtOrNull(a.end_at), st);
      return out;
    },
    async otList(c) {
      const mine = await sql('SELECT * FROM hr_overtime WHERE emp_id=? ORDER BY day DESC, id DESC LIMIT 100', [c.me.id]);
      const ym = todayStr().slice(0, 7);
      return { mine, month: await otMonth(c.me.id, ym), comp: await compBalance(c.me.id), now: nowStr(),
        staff: c.hr || c.admin ? Array.from(c.org.emps.values()).filter(e => e.status !== '離職').map(e => ({ emp_id: e.emp_id, name: e.name })) : [], isHr: c.hr || c.admin || c.gm,
        team: await (async () => { const ids = teamOf(c); if (!ids.length) return null;
          const un = id => { const e = c.org.emp(id) || {}; const u = c.org.units.get(e.unit_code); return u ? u.name : ''; };
          const ots = await sql("SELECT * FROM hr_overtime WHERE emp_id IN (?) AND (status IN ('簽核中','已核准') OR day >= ?) AND status<>'已取消' ORDER BY day DESC, id DESC LIMIT 200", [ids, addDays(todayStr(), -31)]);
          const dn = id => { const d = c.org.deptOf((c.org.emp(id) || {}).unit_code), u = d && c.org.units.get(d); return u ? u.name : '總經理室'; };
          return { myDept: dn(c.me.id), members: ids.map(id => ({ emp_id: id, name: (c.org.emp(id) || {}).name || id, unit: un(id), dept: dn(id) })).sort((x, y) => x.unit.localeCompare(y.unit, 'zh-Hant') || x.name.localeCompare(y.name, 'zh-Hant')),
            ots: ots.map(o => Object.assign(o, { name: (c.org.emp(o.emp_id) || {}).name || o.emp_id })) }; })() };
    },
    async otSubmit(c, a) {
      const forOther = S(a.emp_id) && S(a.emp_id) !== c.me.id;
      const lead = forOther && !(c.hr || c.admin) && teamOf(c).includes(S(a.emp_id));
      if (forOther && !(c.hr || c.admin || lead)) fail('只有人資或該同仁的主管可以幫他申請加班。');
      const empId = forOther ? S(a.emp_id) : c.me.id; if (!c.org.emp(empId)) fail('找不到這位同仁。');
      const s = dtOrNull(a.start_at), e = dtOrNull(a.end_at); if (!s || !e || e <= s) fail('請確認加班的開始與結束時間。');
      const day = s.slice(0, 10), st = await settings();
      const kind = OT.otKind(day, await otCal(day, day));
      if (kind === '例假') fail('週日是例假日，依勞基法原則上不能安排加班（天災、突發事件除外，請找人資處理）。');
      const h = OT.otHours(s, e, st);
      if (h < 0) fail('加班最多只能到隔天，請分成兩張申請。');
      if (!h) fail('時數太短（最小單位 ' + (Number(st.ot_unit) || 0.5) + ' 小時）。');
      if (h > OT.dayMax(kind)) fail(kind + '一天加班最多 ' + OT.dayMax(kind) + ' 小時（含正常工時一天不超過 12 小時）。');
      if (kind === '平日' && s.slice(11, 16) < (st.work_end || '17:00') && e.slice(11, 16) > (st.work_start || '08:00') && e.slice(0, 10) === day) fail('平日加班要在下班（' + (st.work_end || '17:00') + '）之後，或上班之前。');
      const no = S(a.no) || await nextNo(pool, 'hr_overtime', 'OT');
      const old = S(a.no) ? await one('SELECT * FROM hr_overtime WHERE no=?', [no]) : null;
      if (old && ((old.emp_id !== c.me.id && old.entered_by !== c.me.id) || old.status !== '退回')) fail('這張加班單不能修改。');
      const dup = await one("SELECT no FROM hr_overtime WHERE emp_id=? AND status IN ('簽核中','已核准','已完成') AND COALESCE(actual_start,plan_start) < ? AND COALESCE(actual_end,plan_end) > ? AND no<>?", [empId, e, s, no]);
      if (dup) fail('這段時間已經有加班單（' + dup.no + '）。');
      const m = await otMonth(empId, day.slice(0, 7), no);
      if (m.cap + OT.capHours(kind, h) > m.limit) fail('超過每月加班上限：本月已 ' + m.cap + ' 小時，加上這次 ' + OT.capHours(kind, h) + ' 小時會超過 ' + m.limit + ' 小時。');
      const paperOk = forOther && a.approved && (c.hr || c.admin);
      const v = [empId, day, kind, s, e, h, S(a.reason).slice(0, 2000), a.comp ? 1 : 0, paperOk ? 1 : 0, forOther ? c.me.id : null, nowStr(), c.me.id];
      if (old) await sql('UPDATE hr_overtime SET emp_id=?,day=?,kind=?,plan_start=?,plan_end=?,plan_hours=?,reason=?,comp=?,paper=?,entered_by=?,updated_at=?,updated_by=? WHERE no=?', v.concat([no]));
      else await sql('INSERT INTO hr_overtime (emp_id,day,kind,plan_start,plan_end,plan_hours,reason,comp,paper,entered_by,updated_at,updated_by,no,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', v.concat([no, '簽核中', nowStr()]));
      if (paperOk) {   // 人資補登已簽好的紙本：直接記為已完成
        await sql("UPDATE hr_overtime SET status='已完成', actual_start=plan_start, actual_end=plan_end, actual_hours=plan_hours, confirmed_at=? WHERE no=?", [nowStr(), no]);
        audit(c.me.id, '補登紙本加班單', no); return { no, status: '已完成', hours: h, kind };
      }
      const r = await startApproval(c, 'ot', no, empId, 'leave', { hours: 0, filedBy: forOther ? c.me.id : null });
      await setDocStatus('ot', no, r === 'done' ? '已核准' : '簽核中');
      audit(c.me.id, forOther ? '幫同仁申請加班' : '送出加班單', no, { kind, h, emp: empId });
      if (forOther) await notify(empId, '主管幫你申請了加班 ' + no, day + ' ' + s.slice(11, 16) + '–' + e.slice(11, 16) + '（' + h + ' 小時，' + (a.comp ? '換補休' : '領加班費') + '）；申請人：' + ((c.org.emp(c.me.id) || {}).name || ''), 'ot');
      return { no, status: r === 'done' ? '已核准' : '簽核中', hours: h, kind };
    },
    /** 加完班確認實際時數：沒有超過核准時數直接完成；超過就再送主管確認 */
    async otConfirm(c, a) {
      const o = await one('SELECT * FROM hr_overtime WHERE no=?', [S(a.no)]); if (!o) fail('找不到這張加班單。');
      if (o.emp_id !== c.me.id && !(c.hr || c.admin || teamOf(c).includes(o.emp_id))) fail('你沒有權限。');
      if (o.status !== '已核准') fail('這張加班單目前不能確認（' + o.status + '）。');
      const s = dtOrNull(a.start_at), e = dtOrNull(a.end_at); if (!s || !e || e <= s) fail('請確認實際的開始與結束時間。');
      if (s.slice(0, 10) !== String(o.day).slice(0, 10)) fail('實際開始日期要跟申請的加班日期同一天。');
      if (s > nowStr()) fail('還沒開始加班，不能確認。');
      const h = OT.otHours(s, e, await settings());
      if (h < 0) fail('加班最多只能到隔天。');
      if (h > OT.dayMax(o.kind)) fail(o.kind + '一天加班最多 ' + OT.dayMax(o.kind) + ' 小時。');
      if (h > Number(o.plan_hours)) {
        const m = await otMonth(o.emp_id, String(o.day).slice(0, 7), o.no);
        if (m.cap + OT.capHours(o.kind, h) > m.limit) fail('實際時數會超過每月加班上限（本月其他加班 ' + m.cap + ' 小時，上限 ' + m.limit + '）。');
      }
      await sql('UPDATE hr_overtime SET actual_start=?, actual_end=?, actual_hours=?, confirmed_at=?, updated_at=?, updated_by=? WHERE no=?', [s, e, h, nowStr(), nowStr(), c.me.id, o.no]);
      if (h <= Number(o.plan_hours)) { await setDocStatus('ot', o.no, '已完成'); audit(c.me.id, '確認加班時數', o.no, h); return { status: '已完成', hours: h }; }
      const r = await startApproval(c, 'ot', o.no, o.emp_id, 'leave', { hours: 0 });
      await setDocStatus('ot', o.no, r === 'done' ? '已完成' : '簽核中');
      audit(c.me.id, '確認加班時數（超過核准，送主管）', o.no, h);
      return { status: r === 'done' ? '已完成' : '簽核中', hours: h };
    },
    /** 主管一次幫多位組員申請同一段加班：每人各一張，各自檢查上限與重複，回傳每人的結果 */
    async otBatch(c, a) {
      const ids = Array.from(new Set((Array.isArray(a.emp_ids) ? a.emp_ids : []).map(S).filter(Boolean))).slice(0, 80);
      if (!ids.length) fail('請勾選要申請加班的同仁。');
      const out = [];
      for (const id of ids) {
        try { const r = await API.otSubmit(c, { emp_id: id, start_at: a.start_at, end_at: a.end_at, reason: a.reason, comp: a.comp }); out.push({ emp_id: id, ok: true, no: r.no, status: r.status, hours: r.hours, kind: r.kind }); }
        catch (e) { if (!(e instanceof UserError)) throw e; out.push({ emp_id: id, ok: false, error: e.message }); }
      }
      return out.map(x => Object.assign(x, { name: (c.org.emp(x.emp_id) || {}).name || x.emp_id }));
    },
    /** 主管一次確認組員的實際時數（照申請的時間） */
    async otConfirmBatch(c, a) {
      const nos = (Array.isArray(a.nos) ? a.nos : []).map(S).filter(Boolean).slice(0, 200), out = [];
      for (const no of nos) {
        const o = await one('SELECT * FROM hr_overtime WHERE no=?', [no]); if (!o) { out.push({ no, ok: false, error: '找不到' }); continue; }
        if (String(o.plan_end) > nowStr()) { out.push({ no, ok: false, error: '加班還沒結束' }); continue; }
        try { const r = await API.otConfirm(c, { no, start_at: o.plan_start, end_at: o.plan_end }); out.push({ no, ok: true, status: r.status }); }
        catch (e) { out.push({ no, ok: false, error: e.message }); }
      }
      return out;
    },
    async otCancel(c, a) {
      const o = await one('SELECT * FROM hr_overtime WHERE no=?', [S(a.no)]); if (!o) fail('找不到這張加班單。');
      if (o.emp_id !== c.me.id && !(c.hr || c.admin)) fail('你沒有權限。');
      if (o.status === '已完成' && !(c.hr || c.admin)) fail('已完成的加班單要取消請找人資。');
      await sql("UPDATE hr_approvals SET result='略過' WHERE doc_type='ot' AND doc_no=? AND result='待簽'", [o.no]);
      await setDocStatus('ot', o.no, '已取消');
      audit(c.me.id, '取消加班單', o.no);
      return { ok: true };
    },
    async otExport(c, a) {
      if (!(c.hr || c.admin || c.gm)) fail('只有人資可以匯出。');
      const m = /^\d{4}-\d{2}$/.test(S(a.month)) ? S(a.month) : todayStr().slice(0, 7);
      const rows = await sql("SELECT o.*, e.name FROM hr_overtime o LEFT JOIN hr_employees e ON e.emp_id=o.emp_id WHERE LEFT(o.day,7)=? AND o.status IN ('已核准','簽核中','已完成') ORDER BY o.emp_id, o.day", [m]);
      const by = new Map();
      for (const r of rows) {
        const k = r.emp_id, x = by.get(k) || { emp_id: k, name: r.name, wd134: 0, wd167: 0, rd134: 0, rd167: 0, rd267: 0, hol8: 0, hol134: 0, hol167: 0, comp: 0, total: 0, unconfirmed: 0 };
        if (r.status !== '已完成') { x.unconfirmed++; by.set(k, x); continue; }
        const h = Number(r.actual_hours) || 0;
        if (Number(r.comp)) x.comp += h;
        else {
          const t = OT.otTiers(r.kind, h);
          if (r.kind === '休息日') { x.rd134 += t.r134; x.rd167 += t.r167; x.rd267 += t.r267; }
          else if (r.kind === '國定假日') { x.hol8 += t.holiday8; x.hol134 += t.r134; x.hol167 += t.r167; }
          else { x.wd134 += t.r134; x.wd167 += t.r167; }
        }
        x.total += h; by.set(k, x);
      }
      audit(c.me.id, '匯出加班統計', m);
      return { month: m, rows: Array.from(by.values()) };
    },
    async leaveExport(c, a) {
      if (!(c.hr || c.admin || c.gm)) fail('只有人資可以匯出。');
      const m = /^\d{4}-\d{2}$/.test(S(a.month)) ? S(a.month) : todayStr().slice(0, 7);
      const rows = await sql("SELECT l.emp_id, e.name, t.name AS type_name, t.paid, SUM(l.hours) AS hours FROM hr_leave_requests l LEFT JOIN hr_employees e ON e.emp_id=l.emp_id LEFT JOIN hr_leave_types t ON t.code=l.type_code WHERE l.status='已核准' AND LEFT(l.start_at,7)=? GROUP BY l.emp_id, e.name, t.name, t.paid ORDER BY l.emp_id", [m]);
      audit(c.me.id, '匯出請假統計', m);
      return { month: m, rows };
    },

    /** 部門休假一覽：主管看自己部門／部屬，人資、總經理看全公司；不顯示假別與事由（人資除外） */
    async teamLeaves(c, a) {
      const from = dateOrNull(a.from) || todayStr(), to = dateOrNull(a.to) || addDays(from, 13);
      const all = c.hr || c.gm || c.admin;
      const ids = all ? Array.from(c.org.emps.keys()) : Array.from(new Set(teamOf(c, c.me.id).concat([c.me.id])));
      const isMgr = Array.from(c.org.emps.keys()).some(id => c.org.chain(id).includes(c.me.id));
      if (!all && !isMgr) fail('只有主管可以看部門休假一覽。');
      const rows = ids.length ? await sql("SELECT l.no, l.emp_id, l.start_at, l.end_at, l.hours, l.status, l.agent_id, t.name AS type_name FROM hr_leave_requests l LEFT JOIN hr_leave_types t ON t.code=l.type_code WHERE l.emp_id IN (?) AND l.status IN ('簽核中','已核准','預計') AND l.start_at <= ? AND l.end_at >= ? ORDER BY l.start_at", [ids, to + ' 23:59:59', from + ' 00:00:00']) : [];
      return { from, to, rows: rows.map(r => ({ no: r.no, name: (c.org.emp(r.emp_id) || {}).name, unit: empPublic(c.org, c.org.emp(r.emp_id) || { emp_id: r.emp_id }).unit, start_at: r.start_at, end_at: r.end_at, hours: r.hours, status: r.status,
        type: c.hr || c.admin ? r.type_name : undefined, agent: r.agent_id ? (c.org.emp(r.agent_id) || {}).name : '' })) };
    },

    /* ===== 簽核 ===== */
    async inbox(c) {
      const rows = await sql("SELECT * FROM hr_approvals WHERE approver_id=? AND result='待簽' ORDER BY created_at", [c.me.id]);
      const out = [];
      for (const a of rows) {
        const cur = await currentStep(a.doc_type, a.doc_no);
        if (!cur || cur.id !== a.id) continue;
        out.push(await docSummary(c, a.doc_type, a.doc_no));
      }
      const done = await sql("SELECT doc_type, doc_no, result, acted_at FROM hr_approvals WHERE approver_id=? AND result IN ('核准','退回') ORDER BY acted_at DESC LIMIT 30", [c.me.id]);
      const recent = [];
      for (const d of done) recent.push(Object.assign(await docSummary(c, d.doc_type, d.doc_no), { myResult: d.result, actedAt: d.acted_at }));
      return { pending: out.filter(Boolean), recent: recent.filter(Boolean) };
    },
    async decide(c, a) {
      const docType = S(a.doc_type), no = S(a.doc_no);
      if (!DOC[docType]) fail('單據種類不對。');
      const cur = await currentStep(docType, no);
      if (!cur || cur.approver_id !== c.me.id) fail('這張單目前不是由你簽核（可能已被處理）。');
      const ok = a.result === '核准';
      if (!ok && !S(a.comment)) fail('退回請寫原因。');
      if (ok && docType === 'trip') {
        const t = await one('SELECT * FROM hr_trips WHERE no=?', [no]);
        if (t.kind === 'overseas_plan' && c.gm && a.granted_amount !== undefined) await sql('UPDATE hr_trips SET granted_amount=? WHERE no=?', [num(a.granted_amount), no]);
      }
      await sql('UPDATE hr_approvals SET result=?, comment=?, acted_at=? WHERE id=?', [ok ? '核准' : '退回', S(a.comment).slice(0, 1000) || null, nowStr(), cur.id]);
      const ot = docType === 'ot' ? await one('SELECT * FROM hr_overtime WHERE no=?', [no]) : null;
      if (!ok) {
        await sql("UPDATE hr_approvals SET result='略過' WHERE doc_type=? AND doc_no=? AND result='待簽'", [docType, no]);
        if (ot && ot.actual_hours != null) {   // 實際時數超過核准時數、主管不同意：以原核准時數計
          await sql("UPDATE hr_overtime SET actual_hours=plan_hours, status='已完成', note=CONCAT(COALESCE(note,''), ?), updated_at=? WHERE no=?", ['［超過核准時數的部分主管未同意：' + S(a.comment).slice(0, 200) + '］', nowStr(), no]);
        } else await setDocStatus(docType, no, '退回');
      } else if (!(await currentStep(docType, no))) await setDocStatus(docType, no, ot && ot.actual_hours != null ? '已完成' : '已核准');
      const fin = !ok || !(await currentStep(docType, no));
      if (fin) {
        const d = await one('SELECT * FROM `' + DOC[docType].table + '` WHERE no=?', [no]);
        const link = DOC_LINK[docType] + (DOC_LINK[docType].endsWith('/') ? no : '');
        if (d) await notify(d.emp_id, DOC[docType].label + ' ' + no + (ok ? ' 已核准' : ' 被退回'), ok ? (docType === 'pr' ? (d && Number(d.self_buy) ? '請自行購買，買好後在單據頁按「購買完成」。' : '已轉給總務／採購處理。') : docType === 'pay' ? '接下來由財務收件、安排付款。' : '') : '退回人：' + ((c.org.emp(c.me.id) || {}).name || c.me.id) + '；原因：' + S(a.comment).slice(0, 300), link);
      }
      audit(c.me.id, ok ? '核准' : '退回', docType + ' ' + no, a.comment);
      return API.inbox(c);
    },

    /* ===== 考績 ===== */
    /** 考績總表：主管看自己底下（含下下層）所有人某一季的考績，可以直接填；人資、總經理看全部（只能填自己底下的人） */
    async reviewBoard(c, a) {
      const period = /^\d{4}Q[1-4]$/.test(S(a.period)) ? S(a.period) : (() => { const t = todayStr(); return t.slice(0, 4) + 'Q' + Math.ceil(Number(t.slice(5, 7)) / 3); })();
      const all = c.hr || c.admin || c.gm;
      const dn = code => { const d = c.org.deptOf(code), u = d && c.org.units.get(d); return { dept: u ? u.name : '總經理室', dsort: u ? Number(u.sort) || 0 : -1 }; };
      const list = Array.from(c.org.emps.values()).filter(e => e.status === '在職' && e.staffing !== '非編制' && e.emp_id !== c.me.id && (all || c.org.chain(e.emp_id).includes(c.me.id)));
      if (!list.length) fail('你沒有需要打考績的同仁。');
      const rows = list.length ? await sql('SELECT * FROM hr_reviews WHERE period=? AND emp_id IN (?)', [period, list.map(e => e.emp_id)]) : [];
      const by = new Map(rows.map(r => [r.emp_id, r]));
      const out = list.map(e => { const r = by.get(e.emp_id) || {}, u = c.org.units.get(e.unit_code), boss = c.org.bossOf(e.emp_id);
        return Object.assign({ emp_id: e.emp_id, name: e.name, title: e.title, unit: u ? u.name : '', usort: u ? Number(u.sort) || 0 : 0, boss: boss ? (c.org.emp(boss) || {}).name : '',
          canEdit: c.org.chain(e.emp_id).slice(0, 2).includes(c.me.id), direct: boss === c.me.id,
          score: r.score == null ? null : Number(r.score), rank: r.rank || '', comment: r.comment || '', improve: r.improve || '', self_note: r.self_note || '',
          score1: r.score1 != null ? Number(r.score1) : (r.score != null && r.score2 == null ? Number(r.score) : null), score2: r.score2 == null ? null : Number(r.score2), comment2: r.comment2 || '', status: r.status || '',
          role: c.org.chain(e.emp_id)[0] === c.me.id ? 'direct' : c.org.chain(e.emp_id)[1] === c.me.id ? 'indirect' : 'view', hasInd: c.org.chain(e.emp_id).length >= 2,
          indirect: (() => { const x = c.org.chain(e.emp_id)[1]; return x ? (c.org.emp(x) || {}).name : ''; })(),
          reviewer: r.reviewer_id ? (c.org.emp(r.reviewer_id) || {}).name : '', updated_at: r.updated_at || null }, dn(e.unit_code)); })
        .sort((x, y) => (x.dsort - y.dsort) || x.dept.localeCompare(y.dept, 'zh-Hant') || (x.usort - y.usort) || x.unit.localeCompare(y.unit, 'zh-Hant') || String(x.emp_id).localeCompare(String(y.emp_id)));
      return { period, all, myDept: dn((c.org.emp(c.me.id) || {}).unit_code).dept, rows: out };
    },
    /** 考績（依《薪資與獎金管理辦法》）：每季一次；80 分＝符合標準與預期、100 分＝超出預期，分數要有數據佐證；
        考績分數＝直屬主管 80%＋間接主管（直屬主管的主管）20%，沒有間接主管就是直屬主管的分數；低於 60 分當季不發獎金 */
    async reviewSave(c, a) {
      const id = S(a.emp_id), period = S(a.period);
      if (!/^\d{4}Q[1-4]$/.test(period)) fail('期別格式是 2026Q1。');
      const rel = c.rel(id), e = c.org.emp(id); if (!e) fail('找不到這位同仁。');
      const chain = c.org.chain(id), role = chain[0] === c.me.id ? 'direct' : chain[1] === c.me.id ? 'indirect' : chain.includes(c.me.id) ? 'upper' : null;
      const old = await one('SELECT * FROM hr_reviews WHERE emp_id=? AND period=?', [id, period]);
      if (a.self_note !== undefined && rel === 'self') {
        if (!old) fail('主管還沒填這一季的考績。');
        await sql('UPDATE hr_reviews SET self_note=?, updated_at=?, updated_by=? WHERE id=?', [S(a.self_note).slice(0, 4000), nowStr(), c.me.id, old.id]);
      } else {
        if (!role) fail('只有直屬主管或上層主管可以填考績。');
        if (role === 'upper') fail('考績由直屬主管（80%）和間接主管（20%）評分；你是更上層的主管，可以看但不用評。');
        const score = a.score === '' || a.score == null ? null : num(a.score); if (score != null && (score < 0 || score > 100)) fail('分數要在 0 到 100。');
        const o = old || {};
        let s1 = o.score1 != null ? Number(o.score1) : (o.score != null && o.score2 == null ? Number(o.score) : null), s2 = o.score2 != null ? Number(o.score2) : null;
        const f = {};
        if (role === 'direct') { s1 = score; Object.assign(f, { score1: score, comment: S(a.comment).slice(0, 4000), improve: S(a.improve).slice(0, 4000), reviewer_id: c.me.id }); }
        else { s2 = score; Object.assign(f, { score2: score, comment2: S(a.comment2 !== undefined ? a.comment2 : a.comment).slice(0, 4000), reviewer2_id: c.me.id }); }
        const hasInd = chain.length >= 2;
        const fin = s1 == null ? null : hasInd && s2 != null ? Math.round((s1 * 0.8 + s2 * 0.2) * 10) / 10 : s1;
        Object.assign(f, { score: fin, rank: fin == null ? null : fin < 60 ? '不發' : '', status: s1 == null ? '待直屬' : hasInd && s2 == null ? '待間接' : '已評' });
        const cols = Object.keys(f);
        if (old) await sql('UPDATE hr_reviews SET ' + cols.map(k => '`' + k + '`=?').join(',') + ', updated_at=?, updated_by=? WHERE id=?', cols.map(k => f[k]).concat([nowStr(), c.me.id, old.id]));
        else await sql('INSERT INTO hr_reviews (emp_id,period,' + cols.map(k => '`' + k + '`').join(',') + ',created_at,updated_at,updated_by) VALUES (?,?' + ',?'.repeat(cols.length) + ',?,?,?)', [id, period].concat(cols.map(k => f[k]), [nowStr(), nowStr(), c.me.id]));
      }
      audit(c.me.id, '考績', id + ' ' + period);
      if (a.quiet) { const r = await one('SELECT score, score1, score2, status FROM hr_reviews WHERE emp_id=? AND period=?', [id, period]) || {}; return { ok: true, score: r.score, status: r.status }; }
      return API.person(c, { id });
    },

    /* ===== 出差 ===== */
    async trips(c, a) {
      const mine = await sql('SELECT * FROM hr_trips WHERE emp_id=? ORDER BY id DESC LIMIT 100', [c.me.id]);
      let desk = [];
      if (c.ga || c.fin || c.admin || c.gm) desk = await sql("SELECT * FROM hr_trips WHERE status IN ('已核准','已收件','已付款') ORDER BY id DESC LIMIT 200");
      const name = id => (c.org.emp(id) || {}).name || id;
      return { mine, desk: desk.map(t => Object.assign(t, { emp_name: name(t.emp_id) })), plans: mine.filter(t => t.kind === 'overseas_plan' && t.status === '已核准').map(t => ({ no: t.no, destination: t.destination })), canDesk: c.ga || c.fin || c.admin || c.gm, isFin: c.fin || c.admin };
    },
    async trip(c, a) {
      const t = await one('SELECT * FROM hr_trips WHERE no=?', [S(a.no)]); if (!t) fail('找不到這張出差單。');
      if (!(await canSeeDoc(c, 'trip', t))) fail('你沒有權限查看這張出差單。');
      const items = await sql('SELECT * FROM hr_trip_items WHERE trip_no=? ORDER BY sort, id', [t.no]);
      return { trip: Object.assign(t, { emp_name: (c.org.emp(t.emp_id) || {}).name }), items, approvals: await approvalsOf('trip', t.no) };
    },
    async tripSave(c, a) {
      const kind = ['domestic', 'overseas_plan', 'overseas'].includes(a.kind) ? a.kind : fail('請選出差單種類。');
      const s = dtOrNull(a.start_at), e = dtOrNull(a.end_at); if (!s || !e || e < s) fail('請確認出差時間。');
      if (!S(a.destination)) fail('請填出差目的地。');
      const items = (Array.isArray(a.items) ? a.items : []).filter(x => S(x.category) && (num(x.amount) || num(x.twd))).slice(0, 40);
      const isForeign = kind !== 'domestic';
      const cleaned = items.map((x, i) => ({ category: clip(x.category, 30), detail: clip(x.detail, 200), qty: num(x.qty), currency: isForeign ? clip(x.currency || a.currency || 'USD', 10) : 'TWD',
        amount: num(x.amount), twd: isForeign ? num(x.twd) : num(x.amount), receipt: clip(x.receipt, 60), sort: i + 1 }));
      const total = cleaned.reduce((t, x) => t + (Number(x.twd) || 0), 0);
      const submit = !!a.submit;
      if (submit && kind !== 'overseas_plan' && !cleaned.length) fail('請至少填一筆費用。');
      if (submit && kind === 'overseas' && cleaned.some(x => !x.twd)) fail('國外出差請在每筆費用填上約當台幣，作為簽核金額；實際金額由總務／會計依臺銀匯率換算。');
      let late = S(a.late_reason);
      if (submit && kind !== 'overseas_plan' && addDays(e.slice(0, 10), 14) < todayStr() && !late) fail('出差回來已超過 2 週，請在「逾期說明」寫原因。');
      const no = S(a.no) || await nextNo(pool, 'hr_trips', 'T');
      const old = S(a.no) ? await one('SELECT * FROM hr_trips WHERE no=?', [no]) : null;
      if (old && (old.emp_id !== c.me.id || !['草稿', '退回'].includes(old.status))) fail('這張出差單不能修改。');
      const f = { kind, companions: clip(a.companions, 200), start_at: s, end_at: e, destination: clip(a.destination, 200), route: clip(a.route, 200), summary: S(a.summary).slice(0, 4000),
        currency: clip(a.currency, 10) || (isForeign ? 'USD' : 'TWD'), est_amount: kind === 'overseas_plan' ? num(a.est_amount) : null, total_twd: kind === 'overseas_plan' ? num(a.est_twd) : total,
        note: S(a.note).slice(0, 2000), late_reason: late.slice(0, 1000) || null, plan_no: kind === 'overseas' ? clip(a.plan_no, 20) || null : null, urgent: a.urgent ? 1 : 0, status: submit ? '簽核中' : '草稿' };
      const cols = Object.keys(f);
      if (old) await sql('UPDATE hr_trips SET ' + cols.map(k => '`' + k + '`=?').join(',') + ',updated_at=?,updated_by=? WHERE no=?', cols.map(k => f[k]).concat([nowStr(), c.me.id, no]));
      else await sql('INSERT INTO hr_trips (no,emp_id,' + cols.join(',') + ',created_at,updated_at,updated_by) VALUES (?,?' + ',?'.repeat(cols.length) + ',?,?,?)', [no, c.me.id].concat(cols.map(k => f[k]), [nowStr(), nowStr(), c.me.id]));
      await sql('DELETE FROM hr_trip_items WHERE trip_no=?', [no]);
      for (const x of cleaned) await sql('INSERT INTO hr_trip_items (trip_no,category,detail,qty,currency,amount,twd,receipt,sort,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)', [no, x.category, x.detail, x.qty, x.currency, x.amount, x.twd, x.receipt, x.sort, nowStr()]);
      if (submit) {
        const st = kind === 'overseas_plan' ? await startApproval(c, 'trip', no, c.me.id, 'gm', {}) : await startApproval(c, 'trip', no, c.me.id, 'amount', { amount: total });
        if (st === 'done') await setDocStatus('trip', no, '已核准');
        audit(c.me.id, '送出出差單', no, { kind, total });
      }
      return API.trip(c, { no });
    },
    async tripDesk(c, a) {
      const t = await one('SELECT * FROM hr_trips WHERE no=?', [S(a.no)]); if (!t) fail('找不到這張出差單。');
      if (a.action === 'ga') { if (!(c.ga || c.admin)) fail('只有總務可以收件。'); await sql('UPDATE hr_trips SET ga_received_at=?, status=IF(status=\'已核准\',\'已收件\',status) WHERE no=?', [nowStr(), t.no]); }
      else if (a.action === 'acc') { if (!(c.fin || c.admin)) fail('只有財務可以收件。'); await sql('UPDATE hr_trips SET acc_received_at=?, status=IF(status=\'已核准\',\'已收件\',status) WHERE no=?', [nowStr(), t.no]); }
      else if (a.action === 'twd') {
        if (!(c.fin || c.ga || c.admin)) fail('只有總務、財務可以換算台幣。');
        for (const x of (a.items || [])) await sql('UPDATE hr_trip_items SET twd=? WHERE id=? AND trip_no=?', [num(x.twd), x.id, t.no]);
        await sql('UPDATE hr_trips SET total_twd=(SELECT COALESCE(SUM(twd),0) FROM hr_trip_items WHERE trip_no=?) WHERE no=?', [t.no, t.no]);
      } else if (a.action === 'paid') {
        if (!(c.fin || c.admin)) fail('只有財務可以登記付款。');
        await sql("UPDATE hr_trips SET paid_on=?, status='已付款' WHERE no=?", [dateOrNull(a.paid_on) || todayStr(), t.no]);
      } else if (a.action === 'remain') {
        if (!(c.fin || c.admin)) fail('只有財務可以填剩餘金額。');
        await sql('UPDATE hr_trips SET remain_amount=? WHERE no=?', [num(a.remain_amount), t.no]);
      } else fail('不支援的動作。');
      audit(c.me.id, '出差單處理 ' + a.action, t.no);
      return API.trip(c, { no: t.no });
    },
    async tripCancel(c, a) {
      const t = await one('SELECT * FROM hr_trips WHERE no=?', [S(a.no)]); if (!t || t.emp_id !== c.me.id) fail('找不到這張出差單。');
      if (!['草稿', '退回', '簽核中'].includes(t.status)) fail('已核准的出差單不能取消，請找總務。');
      await sql("UPDATE hr_approvals SET result='略過' WHERE doc_type='trip' AND doc_no=? AND result='待簽'", [t.no]);
      await setDocStatus('trip', t.no, '已取消');
      return API.trips(c);
    },

    /* ===== 簽名檔 ===== */
    async signatureSave(c, a) {
      if (!a.file) fail('請選擇簽名圖檔。');
      if (!/^image\/(png|jpeg)$/.test(S(a.file.mime))) fail('簽名檔請用 PNG 或 JPG 圖片。');
      const fid = await saveFile(c.me, a.file, 'sig');
      await sql('UPDATE hr_signatures SET active=0 WHERE emp_id=?', [c.me.id]);
      await sql('INSERT INTO hr_signatures (emp_id,file_id,active,created_at) VALUES (?,?,1,?)', [c.me.id, fid, nowStr()]);
      audit(c.me.id, '更新簽名檔', c.me.id);
      return { ok: true, preview: await sigDataUrl(c.me.id) };
    },
    async signaturePreview(c) { return { preview: await sigDataUrl(c.me.id) }; },

    /* ===== 管理 ===== */
    async adminData(c) {
      if (!(c.admin || c.hr)) fail('你沒有權限。');
      const roles = await sql('SELECT r.emp_id, r.role, e.name FROM hr_roles r LEFT JOIN hr_employees e ON e.emp_id=r.emp_id ORDER BY r.role');
      return { roles, roleNames: ROLES, limits: await sql('SELECT * FROM hr_approval_limits ORDER BY grade DESC'), types: await sql('SELECT * FROM hr_leave_types ORDER BY sort, id'),
        settings: await settings(), units: await sql('SELECT * FROM hr_units ORDER BY sort, id'), staff: Array.from(c.org.emps.values()).map(e => ({ emp_id: e.emp_id, name: e.name })),
        isAdmin: c.admin, isHr: c.hr };
    },
    async roleSet(c, a) {
      if (!c.admin) fail('只有系統管理員可以設定角色。');
      if (!ROLES.includes(a.role)) fail('沒有這個角色。');
      if (a.on && a.role === '薪資管理' && c.org.has(S(a.emp_id), '總務')) fail('總務不能看全部人的薪資，所以不能給「薪資管理」角色。');
      if (a.on && a.role === '總務' && c.org.has(S(a.emp_id), '薪資管理')) fail('這位同仁有「薪資管理」角色，總務不能看全部人的薪資，請先移除。');
      if (a.on) await sql('INSERT IGNORE INTO hr_roles (emp_id,role,created_at,updated_by) VALUES (?,?,?,?)', [S(a.emp_id), a.role, nowStr(), c.me.id]);
      else {
        if (a.role === '系統管理員' && S(a.emp_id) === c.me.id) fail('不能移除自己的系統管理員。');
        await sql('DELETE FROM hr_roles WHERE emp_id=? AND role=?', [S(a.emp_id), a.role]);
      }
      audit(c.me.id, a.on ? '加角色' : '移除角色', S(a.emp_id), a.role);
      return API.adminData(Object.assign(c, { org: await loadOrg() }));
    },
    async limitSave(c, a) {
      if (!c.admin) fail('只有系統管理員可以改金額授權。');
      for (const l of (a.limits || [])) await sql('UPDATE hr_approval_limits SET title=?, per_txn=?, per_month=?, per_year=?, enabled=?, updated_at=?, updated_by=? WHERE grade=?',
        [clip(l.title, 30), num(l.per_txn) || 0, num(l.per_month) || 0, num(l.per_year) || 0, l.enabled ? 1 : 0, nowStr(), c.me.id, l.grade]);
      audit(c.me.id, '修改金額授權表', '', a.limits);
      return API.adminData(c);
    },
    async typeSave(c, a) {
      if (!(c.hr || c.admin)) fail('只有人資可以改假別。');
      const t = a.type || {}; const code = S(t.code); if (!/^[a-z0-9_]{1,20}$/.test(code)) fail('代碼請用小寫英文。');
      await sql('INSERT INTO hr_leave_types (code,name,paid,min_hours,need_proof,yearly_cap_hours,is_annual,sort,enabled,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE name=VALUES(name),paid=VALUES(paid),min_hours=VALUES(min_hours),need_proof=VALUES(need_proof),yearly_cap_hours=VALUES(yearly_cap_hours),is_annual=VALUES(is_annual),sort=VALUES(sort),enabled=VALUES(enabled),updated_at=VALUES(updated_at),updated_by=VALUES(updated_by)',
        [code, clip(t.name, 40), clip(t.paid, 20), num(t.min_hours) || 1, t.need_proof ? 1 : 0, num(t.yearly_cap_hours), t.is_annual ? 1 : 0, num(t.sort), t.enabled === false ? 0 : 1, nowStr(), nowStr(), c.me.id]);
      return API.adminData(c);
    },
    async settingSave(c, a) {
      if (!(c.admin || c.hrLead)) fail('你沒有權限。');
      const ok = ['work_start', 'work_end', 'lunch_start', 'lunch_end', 'ann_publishers', 'ot_month_cap', 'ot_unit'];
      for (const k of ok) if (a[k] !== undefined) await sql('INSERT INTO hr_settings (k,v,created_at,updated_at,updated_by) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v), updated_at=VALUES(updated_at), updated_by=VALUES(updated_by)', [k, clip(a[k], 200), nowStr(), nowStr(), c.me.id]);
      return API.adminData(c);
    },
    async unitSave(c, a) {
      if (!(c.hr || c.admin)) fail('只有人資可以改組織。');
      const u = a.unit || {}; const code = S(u.code).toUpperCase(); if (!/^[A-Z0-9_-]{1,20}$/.test(code)) fail('單位代碼請用英文、數字。');
      if (u.parent_code && S(u.parent_code).toUpperCase() === code) fail('上層單位不能是自己。');
      await sql('INSERT INTO hr_units (code,name,parent_code,level,manager_id,sort,enabled,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE name=VALUES(name),parent_code=VALUES(parent_code),level=VALUES(level),manager_id=VALUES(manager_id),sort=VALUES(sort),enabled=VALUES(enabled),updated_at=VALUES(updated_at),updated_by=VALUES(updated_by)',
        [code, clip(u.name, 60), S(u.parent_code).toUpperCase() || null, ['董事會', '部', '課', '組'].includes(u.level) ? u.level : '課', S(u.manager_id) || null, num(u.sort), u.enabled === false ? 0 : 1, nowStr(), nowStr(), c.me.id]);
      audit(c.me.id, '修改組織單位', code);
      return API.adminData(Object.assign(c, { org: await loadOrg() }));
    }
  };

  // 請購、請款、薪資（各自的檔案）
  const H = { settingsGet: settings, notify, pool, sql, one, fail, S, num, clip, dateOrNull, nowStr, todayStr, addDays, nextNo, startApproval, setDocStatus, saveFile, audit, approvalsOf };
  const PAY = payrollApi(H);
  Object.assign(API, expenseApi(H), PAY.api, gaApi(H));

  async function calcHours(s, e) {
    const st = await settings();
    const cal = await sql('SELECT day, kind, workday FROM hr_calendar WHERE day BETWEEN ? AND ?', [s.slice(0, 10), e.slice(0, 10)]);
    const holidays = new Set(cal.filter(x => x.kind === '假日' && !Number(x.workday)).map(x => String(x.day).slice(0, 10)));
    const workdays = new Set(cal.filter(x => Number(x.workday)).map(x => String(x.day).slice(0, 10)));
    return leaveHours(s, e, st, holidays, workdays);
  }
  async function canSeeDoc(c, docType, doc) {
    if (doc.emp_id === c.me.id || c.admin || c.gm) return true;
    if ((docType === 'leave' || docType === 'ot') && (c.hr || c.rel(doc.emp_id) === 'boss')) return true;
    if (docType === 'pr' && (c.ga || c.roles.has('採購') || c.rel(doc.emp_id) === 'boss')) return true;
    if (docType === 'pay' && (c.fin || c.ga || c.rel(doc.emp_id) === 'boss')) return true;
    if (docType === 'trip' && (c.ga || c.fin)) return true;
    const [[r]] = await pool.query('SELECT COUNT(*) AS n FROM hr_approvals WHERE doc_type=? AND doc_no=? AND approver_id=?', [docType, doc.no, c.me.id]);
    return r.n > 0;
  }
  /** 某人某月的加班時數（算上限的時數）：已完成用實際，其他用預計 */
  async function otMonth(empId, ym, exceptNo) {
    const rows = await sql("SELECT kind, COALESCE(actual_hours, plan_hours) AS h FROM hr_overtime WHERE emp_id=? AND LEFT(day,7)=? AND status IN ('簽核中','已核准','已完成') AND no<>?", [empId, ym, exceptNo || '']);
    const st = await settings();
    return { cap: Math.round(rows.reduce((t, r) => t + OT.capHours(r.kind, r.h), 0) * 100) / 100, limit: Number(st.ot_month_cap) || 46 };
  }
  /** 補休餘額（小時）：換補休的已完成加班 − 已請（含簽核中）的補休 */
  async function compBalance(empId) {
    const [[a]] = await pool.query("SELECT COALESCE(SUM(actual_hours),0) AS h FROM hr_overtime WHERE emp_id=? AND comp=1 AND status='已完成'", [empId]);
    const [[b]] = await pool.query("SELECT COALESCE(SUM(hours),0) AS h FROM hr_leave_requests WHERE emp_id=? AND type_code='comp' AND status IN ('簽核中','已核准')", [empId]);
    return Math.round((Number(a.h) - Number(b.h)) * 100) / 100;
  }
  async function otCal(d0, d1) { return sql('SELECT day, kind, workday FROM hr_calendar WHERE day BETWEEN ? AND ?', [d0, d1]); }
  async function relationTo(approver, empId) {
    const r = await one('SELECT relation FROM hr_relatives WHERE emp_id=? AND relative_id=?', [approver, empId]);
    return r ? r.relation : null;
  }
  async function docSummary(c, docType, no) {
    if (docType === 'leave') {
      const l = await one('SELECT l.*, t.name AS type_name FROM hr_leave_requests l LEFT JOIN hr_leave_types t ON t.code=l.type_code WHERE l.no=?', [no]);
      if (!l) return null;
      return { doc_type: 'leave', doc_no: no, label: '請假單', who: (c.org.emp(l.emp_id) || {}).name, title: l.type_name + ' ' + l.hours + ' 小時', detail: String(l.start_at).slice(0, 16) + ' ～ ' + String(l.end_at).slice(0, 16) + (l.reason ? '｜' + l.reason : ''), status: l.status,
        agent: l.agent_id ? (c.org.emp(l.agent_id) || {}).name : '',
        sameTime: await overlapLeaves(c, l.emp_id, String(l.start_at), String(l.end_at), no), relative: await relationTo(c.me.id, l.emp_id) };
    }
    if (docType === 'pr' || docType === 'pay') {
      const d = await one('SELECT * FROM `' + DOC[docType].table + '` WHERE no=?', [no]); if (!d) return null;
      const its = docType === 'pr' ? await sql('SELECT name AS t FROM hr_purchase_items WHERE pr_no=? ORDER BY sort LIMIT 3', [no]) : await sql('SELECT detail AS t FROM hr_payment_items WHERE pay_no=? ORDER BY sort LIMIT 3', [no]);
      return { doc_type: docType, doc_no: no, label: DOC[docType].label + (docType === 'pr' && Number(d.gm_required) ? '（設備，簽到總經理）' : ''), who: (c.org.emp(d.emp_id) || {}).name,
        title: (docType === 'pr' ? d.reason : (d.payee + '｜' + d.purpose)) + '　$' + Math.round(Number(d.total) || 0).toLocaleString(),
        detail: its.map(x => x.t).join('、') + (docType === 'pr' && d.vendor ? '｜指定廠商：' + d.vendor + '（' + (d.vendor_reason || '') + '）' : '') + (d.urgent ? '｜急件：' + (d.urgent_reason || '') : '') + (docType === 'pr' && Number(d.self_buy) ? '｜申請人自行購買' + (d.self_check === '超出' ? '：⚠ 超出本人購買額度，核准即同意由申請人購買（' + (d.self_reason || '') + '）' : d.self_check === '無權限' ? '：⚠ 申請人沒有購買額度，核准即指定由申請人購買（' + (d.self_reason || '') + '）' : '（本人額度內）') : '') + (docType === 'pay' && d.self_check && d.self_check !== '額度內' ? '｜⚠ 代墊金額' + (d.self_check === '超出' ? '超出代墊人本人購買額度' : '：代墊人沒有購買額度') : '') + (docType === 'pay' && Number(d.advance) ? '｜代墊：' + (d.advance_reason || '') : '') + (docType === 'pay' ? (d.pr_no ? '｜請購／需求單 ' + d.pr_no : d.basis === '固定' ? '｜固定費用' : '｜⚠ 未先請購（急件代墊，事後補請購）') + (Number(d.over_amount) > 0 ? '｜⚠ 超出請購核准金額 $' + Math.round(Number(d.over_amount)).toLocaleString() : '') : ''),
        status: d.status, urgent: !!Number(d.urgent), relative: await relationTo(c.me.id, d.emp_id) };
    }
    if (docType === 'ot') {
      const o = await one('SELECT * FROM hr_overtime WHERE no=?', [no]); if (!o) return null;
      const m = await otMonth(o.emp_id, String(o.day).slice(0, 7), no);
      const confirm = o.actual_hours != null;
      return { doc_type: 'ot', doc_no: no, label: confirm ? '加班單（實際時數超過核准）' : '加班單', who: (c.org.emp(o.emp_id) || {}).name,
        title: o.kind + ' ' + (confirm ? '實際 ' + o.actual_hours + ' 小時（原核准 ' + o.plan_hours + '）' : o.plan_hours + ' 小時') + '・' + (Number(o.comp) ? '換補休' : '領加班費'),
        detail: String(confirm ? o.actual_start : o.plan_start).slice(0, 16) + ' ～ ' + String(confirm ? o.actual_end : o.plan_end).slice(11, 16) + (o.reason ? '｜' + o.reason : '') + '｜本月已加班 ' + m.cap + ' 小時（上限 ' + m.limit + '）',
        status: o.status, relative: await relationTo(c.me.id, o.emp_id) };
    }
    const t = await one('SELECT * FROM hr_trips WHERE no=?', [no]); if (!t) return null;
    const kinds = { domestic: '國內出差費用', overseas_plan: '國外出差計畫', overseas: '國外出差費用' };
    return { doc_type: 'trip', doc_no: no, label: kinds[t.kind], kind: t.kind, who: (c.org.emp(t.emp_id) || {}).name, title: t.destination,
      detail: String(t.start_at).slice(0, 10) + ' ～ ' + String(t.end_at).slice(0, 10) + '｜' + (t.kind === 'overseas_plan' ? '預估 ' + (t.est_amount || 0) + ' ' + (t.currency || '') : '台幣 ' + Math.round(Number(t.total_twd) || 0).toLocaleString()), status: t.status, urgent: !!t.urgent, relative: await relationTo(c.me.id, t.emp_id) };
  }
  /** 主管簽假參考：同部門（同一個最上層單位）＋主管自己的部屬，在這段時間也請假的人（不顯示假別與事由） */
  function teamOf(c, empId) {
    const top = code => c.org.deptOf(code);
    const e = c.org.emp(empId), t = e ? top(e.unit_code) : null;
    return Array.from(c.org.emps.values()).filter(x => x.status !== '離職' && x.staffing !== '非編制' && x.emp_id !== empId &&
      ((t && top(x.unit_code) === t) || c.org.chain(x.emp_id).includes(c.me.id))).map(x => x.emp_id);
  }
  async function overlapLeaves(c, empId, s, e, exceptNo) {
    const ids = teamOf(c, empId); if (!ids.length) return [];
    const rows = await sql("SELECT emp_id, start_at, end_at, hours, status, agent_id FROM hr_leave_requests WHERE emp_id IN (?) AND status IN ('簽核中','已核准','預計') AND start_at < ? AND end_at > ? AND no <> ? ORDER BY start_at", [ids, e, s, exceptNo || '']);
    return rows.map(r => ({ name: (c.org.emp(r.emp_id) || {}).name, unit: empPublic(c.org, c.org.emp(r.emp_id)).unit, start_at: r.start_at, end_at: r.end_at, hours: r.hours, status: r.status,
      agent: r.agent_id ? (c.org.emp(r.agent_id) || {}).name : '' }));
  }
  async function sigDataUrl(empId) {
    const s = await one('SELECT f.* FROM hr_signatures s JOIN hr_files f ON f.id=s.file_id WHERE s.emp_id=? AND s.active=1 ORDER BY s.id DESC LIMIT 1', [empId]);
    if (!s) return null;
    try { return 'data:' + s.mime + ';base64,' + fs.readFileSync(fileAbs(s)).toString('base64'); } catch (e) { return null; }
  }

  /* ---------- 路由 ---------- */
  const tokenOf = req => { const h = S(req.get('x-token')); if (h) return h; const m = String(req.headers.cookie || '').match(/(?:^|;\s*)jk_t=([^;]+)/); try { return m ? decodeURIComponent(m[1]) : ''; } catch (e) { return ''; } };

  const authRoute = fn => [express.json({ limit: '10kb' }), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(await fn(req.body || {}, req.ip || '')); }
    catch (e) { log('人資系統 登入錯誤', e); res.json({ ok: false, error: '伺服器發生錯誤，請稍後再試。' }); }
  }];
  app.post('/hr/login', ...authRoute((b, ip) => auth.login(b, ip)));
  app.post('/hr/setup', ...authRoute((b, ip) => auth.setup(b, ip)));
  app.post('/hr/apply', ...authRoute((b, ip) => auth.apply(b, ip)));
  app.post('/hr/logout', ...authRoute((b, ip) => auth.logout(b.token)));

  app.post('/hr/api', express.json({ limit: '25mb' }), async (req, res) => {
    const t0 = Date.now(), b = req.body || {}, fn = S(b.fn);
    res.set('Cache-Control', 'no-store');
    try {
      if (!Object.prototype.hasOwnProperty.call(API, fn)) return res.status(400).json({ ok: false, error: '不支援的操作。' });
      const me = await session(tokenOf(req));
      if (!me) return res.json({ ok: false, login: true, error: '請先登入。' });
      const c = ctx(await loadOrg(), me); c.token = tokenOf(req);
      const v = await API[fn](c, b.arg || {});
      const ms = Date.now() - t0; if (ms > 1500) log('人資系統 較慢的請求 ' + fn + ' ' + ms + 'ms');
      res.json({ ok: true, v });
    } catch (e) {
      if (e instanceof UserError) return res.json({ ok: false, error: e.message });
      log('人資系統 API 錯誤 ' + fn, e);
      res.status(500).json({ ok: false, error: '伺服器發生錯誤，這次的修改沒有存進去。' });
    }
  });

  // 檔案：要登入；簽名檔一律不提供；請假附件只有看得到那張假單的人能開
  app.get('/hr/file/:id', async (req, res) => {
    try {
      const me = await session(tokenOf(req)); if (!me) return res.status(401).send('請先登入人資系統。');
      const f = await one('SELECT * FROM hr_files WHERE id=?', [Number(req.params.id) || 0]);
      if (!f || f.purpose === 'sig') return res.status(404).send('找不到檔案');
      if (f.purpose === 'leave') {
        const l = await one('SELECT * FROM hr_leave_requests WHERE file_id=?', [f.id]);
        if (!l || !(await canSeeDoc(ctx(await loadOrg(), me), 'leave', l))) return res.status(403).send('你沒有權限開這個檔案。');
      }
      if (f.purpose === 'photo') {
        const e = await one('SELECT emp_id FROM hr_employees WHERE photo_file=?', [f.id]);
        if (e && ctx(await loadOrg(), me).rel(e.emp_id) === 'none') return res.status(403).send('你沒有權限開這個檔案。');
      }
      res.set('Content-Type', f.mime || 'application/octet-stream');
      res.set('Content-Disposition', (req.query.dl ? 'attachment' : 'inline') + "; filename*=UTF-8''" + encodeURIComponent(f.name));
      res.set('Content-Security-Policy', 'sandbox');
      res.set('Cache-Control', 'private, no-store');
      res.sendFile(fileAbs(f));
    } catch (e) { log('人資系統 檔案錯誤', e); res.status(500).send('伺服器發生錯誤'); }
  });

  app.get('/hr/print/:type/:no', async (req, res) => {
    try {
      const me = await session(tokenOf(req)); if (!me) return res.status(401).send('請先登入人資系統。');
      const c = ctx(await loadOrg(), me), type = req.params.type, no = S(req.params.no);
      if (!DOC[type]) return res.status(404).send('找不到');
      const doc = await one('SELECT * FROM `' + DOC[type].table + '` WHERE no=?', [no]);
      if (!doc || !(await canSeeDoc(c, type, doc))) return res.status(404).send('找不到這張單，或你沒有權限。');
      const approvals = await approvalsOf(type, no);
      const sigs = {};
      for (const a of approvals) if (a.result === '核准' && !sigs[a.approver_id]) sigs[a.approver_id] = await sigDataUrl(a.approver_id);
      if (!sigs[doc.emp_id]) sigs[doc.emp_id] = await sigDataUrl(doc.emp_id);
      const emp = c.org.emp(doc.emp_id) || {}, unit = c.org.units.get(emp.unit_code);
      let extra = {};
      if (type === 'leave') extra.type = await one('SELECT * FROM hr_leave_types WHERE code=?', [doc.type_code]), extra.agent = doc.agent_id ? (c.org.emp(doc.agent_id) || {}).name : '';
      if (type === 'trip') extra.items = await sql('SELECT * FROM hr_trip_items WHERE trip_no=? ORDER BY sort, id', [no]);
      if (type === 'ot') extra.month = await otMonth(doc.emp_id, String(doc.day).slice(0, 7), '');
      if (type === 'pr') extra.items = await sql('SELECT * FROM hr_purchase_items WHERE pr_no=? ORDER BY sort', [no]);
      if (type === 'pay') extra.items = await sql('SELECT * FROM hr_payment_items WHERE pay_no=? ORDER BY sort', [no]);
      // 總務、採購、財務收件人的簽名與姓名
      for (const [k, n] of [['ga_id', 'gaName'], ['buyer_id', 'buyerName'], ['acc_id', 'accName'], ['paid_by', 'paidName']]) if (doc[k]) { extra[n] = (c.org.emp(doc[k]) || {}).name; if (!sigs[doc[k]]) sigs[doc[k]] = await sigDataUrl(doc[k]); }
      audit(me.id, '列印', type + ' ' + no);
      res.set('Cache-Control', 'no-store').set('Content-Security-Policy', "default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'")
        .type('html').send(renderPrint(type, doc, { emp, unit: unit ? unit.name : (emp.admin_dept || ''), approvals, sigs, ...extra }));
    } catch (e) { log('人資系統 列印錯誤', e); res.status(500).send('伺服器發生錯誤'); }
  });

  // 系統更新入口：人資系統的「系統管理員」才能用（拆分服務後只更新人資）
  require('../updater').getUpdater({ cfg, ROOT, log }).mount(app, '/hr/admin/update', async (req, res, next) => {
    try {
      const me = await session(tokenOf(req));
      if (me && (await one("SELECT 1 AS x FROM hr_roles WHERE emp_id=? AND role='系統管理員'", [me.id]))) { req.who = me; return next(); }
    } catch (e) { log('人資系統 更新頁登入檢查失敗', e); }
    res.status(403).type('html').send('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:system-ui,\'Microsoft JhengHei\',sans-serif;padding:32px;line-height:1.8">只有人資系統的「系統管理員」可以使用這一頁。<p><a href="/hr/">先登入人資系統</a>，再回到這一頁。</p></body>');
  });

  // 網頁
  const pub = path.join(ROOT, 'public', 'hr');
  app.get(['/hr', '/hr/'], (req, res) => { if (req.path === '/hr') return res.redirect('/hr/'); res.set('Cache-Control', 'no-store').sendFile(path.join(pub, 'index.html')); });
  app.use('/hr/static', express.static(pub, { maxAge: 0, setHeaders: r => r.set('Cache-Control', 'no-cache') }));

  return { pool, API };
}

module.exports = { setupHr };
