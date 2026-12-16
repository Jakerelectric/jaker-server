'use strict';
/**
 * 薪資：每人薪資結構（有生效日）→ 每月由系統試算 → 薪資管理人員核對、加減項 → 發布 → 本人線上看薪資條
 *   看得到全部人薪資的：系統管理員、總經理、「薪資管理」角色（總務不能有這個角色）
 *   計算：
 *     固定加項（本薪、津貼…）：月中到職／離職依在職日數 ÷ 30 計
 *     時薪 = 計入加班費基數的項目合計 ÷ 240
 *     加班費（選領加班費、已確認時數）：平日、休息日、國定假日依勞基法費率級距（見 overtime.js）
 *     請假扣款：無薪假 時數 × 時薪；半薪假 時數 × 時薪 × 1/2
 *     扣項（勞保、健保、勞退自提、所得稅…）：人資每人填固定金額
 *     其他（生產獎金、獎金減項…）：當月手動加減
 */
const OT = require('./overtime');

const RATE = { wd134: 4 / 3, wd167: 5 / 3, rd134: 4 / 3, rd167: 5 / 3, rd267: 8 / 3, hol8: 1, hol134: 4 / 3, hol167: 5 / 3 };
const monthEnd = ym => { const [y, m] = ym.split('-').map(Number); return ym + '-' + String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0'); };

module.exports = function payrollApi(h) {
  const { sql, one, fail, S, num, clip, dateOrNull, nowStr, todayStr, audit, notify } = h;
  const canPay = c => c.admin || c.gm || c.roles.has('薪資管理');
  const need = c => { if (!canPay(c)) fail('只有薪資管理人員可以使用。'); };
  const okYm = v => /^\d{4}-(0[1-9]|1[0-2])$/.test(S(v)) ? S(v) : fail('月份格式不對（例如 2026-12）。');
  const round = n => Math.round(Number(n) || 0);

  async function items() { return sql('SELECT * FROM hr_pay_items ORDER BY sort, id'); }
  /** 某人在某天有效的薪資設定：每個項目取生效日 ≤ 那天的最後一筆 */
  async function amountsOn(empId, day) {
    const rows = await sql('SELECT item_code, amount, effective_on FROM hr_emp_pay WHERE emp_id=? AND effective_on<=? ORDER BY effective_on, id', [empId, day]);
    const out = {}; rows.forEach(r => { out[r.item_code] = Number(r.amount) || 0; }); return out;
  }

  async function computeSlip(emp, ym, manual) {
    const start = ym + '-01', end = monthEnd(ym), its = (await items()).filter(i => Number(i.enabled));
    const amt = await amountsOn(emp.emp_id, end);
    const lines = [];
    // 在職日數比例
    const from = emp.join_date && String(emp.join_date) > start ? String(emp.join_date).slice(0, 10) : start;
    const to = emp.leave_date && String(emp.leave_date) < end ? String(emp.leave_date).slice(0, 10) : end;
    const days = Math.max(0, Math.round((new Date(to + 'T00:00:00Z') - new Date(from + 'T00:00:00Z')) / 864e5) + 1);
    const full = from === start && to === end, factor = full ? 1 : Math.min(1, days / 30);
    // 月中調薪：在職期間依生效日切段，各段按日數計（整月在職 → 該段天數／當月天數；月中到離職 → 天數／30）
    const mdays = Number(end.slice(8, 10));
    const changes = (await sql('SELECT DISTINCT effective_on FROM hr_emp_pay WHERE emp_id=? AND effective_on>? AND effective_on<=?', [emp.emp_id, from, to])).map(r => String(r.effective_on).slice(0, 10)).sort();
    const cuts = [from].concat(changes), segs = [];
    for (let i = 0; i < cuts.length; i++) {
      const s0 = cuts[i], s1 = i + 1 < cuts.length ? new Date(new Date(cuts[i + 1] + 'T00:00:00Z') - 864e5).toISOString().slice(0, 10) : to;
      const n = Math.round((new Date(s1 + 'T00:00:00Z') - new Date(s0 + 'T00:00:00Z')) / 864e5) + 1;
      segs.push({ from: s0, to: s1, days: n, w: full ? n / mdays : n / 30, amt: await amountsOn(emp.emp_id, s0) });
    }
    // 固定加項、扣項
    let base = 0;
    for (const it of its) {
      if (it.kind === 'earn') {
        const v = segs.reduce((t, g) => t + (g.amt[it.code] || 0) * g.w, 0); if (!v) continue;
        if (Number(it.ot_base)) base += amt[it.code] || 0;
        const split = segs.length > 1 && new Set(segs.map(g => g.amt[it.code] || 0)).size > 1;
        lines.push({ name: it.name, kind: 'earn', amount: round(Math.min(1, factor) === 1 && !split ? (amt[it.code] || 0) : v),
          note: split ? segs.map(g => g.from.slice(5).replace('-', '/') + '起 ' + (g.amt[it.code] || 0) + '×' + g.days + '/' + (full ? mdays : 30)).join('＋') : (full ? '' : '在職 ' + days + ' 天，按 ' + days + '/30 計') });
      } else { const v = amt[it.code]; if (v) lines.push({ name: it.name, kind: 'deduct', amount: round(v) }); }
    }
    const hourly = Math.round(base / 240 * 100) / 100;
    // 加班費
    const ots = await sql("SELECT kind, actual_hours FROM hr_overtime WHERE emp_id=? AND status='已完成' AND comp=0 AND day BETWEEN ? AND ?", [emp.emp_id, start, end]);
    const t = { wd134: 0, wd167: 0, rd134: 0, rd167: 0, rd267: 0, hol8: 0, hol134: 0, hol167: 0 };
    for (const o of ots) {
      const x = OT.otTiers(o.kind, o.actual_hours);
      if (o.kind === '休息日') { t.rd134 += x.r134; t.rd167 += x.r167; t.rd267 += x.r267; }
      else if (o.kind === '國定假日') { t.hol8 += x.holiday8; t.hol134 += x.r134; t.hol167 += x.r167; }
      else { t.wd134 += x.r134; t.wd167 += x.r167; }
    }
    const otPay = Object.keys(t).reduce((s, k) => s + t[k] * hourly * RATE[k], 0);
    const otH = Object.values(t).reduce((s, v) => s + v, 0);
    if (otH) lines.push({ name: '加班費', kind: 'earn', amount: round(otPay), note: otH + ' 小時（時薪 ' + hourly + '）' });
    // 請假扣款
    const lv = await sql("SELECT t.name, t.paid, SUM(l.hours) AS h FROM hr_leave_requests l JOIN hr_leave_types t ON t.code=l.type_code WHERE l.emp_id=? AND l.status='已核准' AND l.start_at BETWEEN ? AND ? AND t.paid IN ('無薪','半薪') GROUP BY t.name, t.paid", [emp.emp_id, start + ' 00:00:00', end + ' 23:59:59']);
    for (const l of lv) {
      const hrs = Number(l.h) || 0, d = hrs * hourly * (l.paid === '半薪' ? 0.5 : 1);
      if (d) lines.push({ name: l.name + '扣款', kind: 'deduct', amount: round(d), note: hrs + ' 小時' + (l.paid === '半薪' ? '，半薪' : '') });
    }
    // 手動加減項
    for (const m of (manual || [])) if (S(m.name) && round(num(m.amount))) lines.push({ name: clip(m.name, 40), kind: m.kind === 'deduct' ? 'deduct' : 'earn', amount: round(num(m.amount)), note: clip(m.note, 100), manual: true });
    const gross = lines.filter(l => l.kind === 'earn').reduce((s, l) => s + l.amount, 0), ded = lines.filter(l => l.kind === 'deduct').reduce((s, l) => s + l.amount, 0);
    return { lines, gross, deduct: ded, net: gross - ded, hourly, days, ot: t };
  }

  const api = {
    /* ===== 本人 ===== */
    async mySlips(c) {
      const rows = await sql("SELECT s.ym, s.gross, s.deduct, s.net, p.pay_date, p.trial FROM hr_payslips s JOIN hr_payroll p ON p.ym=s.ym WHERE s.emp_id=? AND p.status='已發布' ORDER BY s.ym DESC LIMIT 36", [c.me.id]);
      return { rows, canPay: canPay(c) };
    },
    /** 同仁對自己的薪資條回報問題：通知薪資管理、人資主管、總經理、系統管理員 */
    async slipFeedback(c, a) {
      const ym = okYm(a.ym), text = clip(a.text, 500); if (!S(text)) fail('請寫一下哪裡有問題。');
      const s = await one("SELECT s.net FROM hr_payslips s JOIN hr_payroll p ON p.ym=s.ym WHERE s.ym=? AND s.emp_id=? AND p.status='已發布'", [ym, c.me.id]);
      if (!s) fail('找不到這個月的薪資條。');
      const to = await sql("SELECT DISTINCT emp_id FROM hr_roles WHERE role IN ('薪資管理','人資主管','總經理','系統管理員')");
      const e = c.org.emp(c.me.id) || {};
      for (const r of to) if (r.emp_id !== c.me.id) await notify(r.emp_id, '薪資條問題回報：' + (e.name || c.me.id) + '（' + ym + '）', text, '#pay');
      audit(c.me.id, '回報薪資條問題', ym, text);
      return { sent: to.length };
    },
    async mySlip(c, a) {
      const ym = okYm(a.ym), empId = S(a.emp_id) && S(a.emp_id) !== c.me.id ? S(a.emp_id) : c.me.id;
      if (empId !== c.me.id) need(c);
      const s = await one('SELECT s.*, p.status AS run_status, p.pay_date, p.trial FROM hr_payslips s JOIN hr_payroll p ON p.ym=s.ym WHERE s.ym=? AND s.emp_id=?', [ym, empId]);
      if (!s || (empId === c.me.id && s.run_status !== '已發布' && !canPay(c))) fail('這個月的薪資條還沒發布。');
      const e = c.org.emp(empId) || {}, u = c.org.units.get(e.unit_code);
      if (empId !== c.me.id) audit(c.me.id, '查看薪資條', empId + ' ' + ym);
      return Object.assign(s, { lines: JSON.parse(s.lines || '[]'), manual: JSON.parse(s.manual || '[]'), name: e.name, unit: u ? u.name : '', title: e.title });
    },

    /* ===== 薪資項目 ===== */
    async payItems(c) { need(c); return { items: await items() }; },
    async payItemSave(c, a) {
      need(c);
      const it = a.item || {}, code = S(it.code);
      if (!/^[a-z0-9_]{1,20}$/.test(code)) fail('代碼請用小寫英文、數字。');
      if (!S(it.name)) fail('請填名稱。');
      await sql('INSERT INTO hr_pay_items (code,name,kind,taxable,ot_base,sort,enabled,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE name=VALUES(name),kind=VALUES(kind),taxable=VALUES(taxable),ot_base=VALUES(ot_base),sort=VALUES(sort),enabled=VALUES(enabled),updated_at=VALUES(updated_at),updated_by=VALUES(updated_by)',
        [code, clip(it.name, 40), it.kind === 'deduct' ? 'deduct' : 'earn', it.taxable ? 1 : 0, it.ot_base ? 1 : 0, num(it.sort), it.enabled === false ? 0 : 1, nowStr(), nowStr(), c.me.id]);
      audit(c.me.id, '修改薪資項目', code);
      return api.payItems(c);
    },

    /* ===== 每人薪資設定 ===== */
    async empPayList(c) {
      need(c);
      const its = (await items()).filter(i => Number(i.enabled)), t = todayStr();
      const emps = Array.from(c.org.emps.values()).filter(e => e.status !== '離職').sort((a, b) => String(a.unit_code || '').localeCompare(String(b.unit_code || '')) || String(a.emp_id).localeCompare(String(b.emp_id)));
      const rows = [];
      for (const e of emps) { const amt = await amountsOn(e.emp_id, t); const u = c.org.units.get(e.unit_code); rows.push({ emp_id: e.emp_id, name: e.name, unit: u ? u.name : '', amounts: amt }); }
      audit(c.me.id, '查看薪資設定一覽', '');
      return { items: its, rows };
    },
    /** 某一天生效中的金額（匯入預覽用：生效日不是今天時，要跟「那一天」的設定比，才知道哪些要寫） */
    async empPayAt(c, a) {
      need(c);
      const day = dateOrNull(a.date); if (!day) fail('請填日期。');
      const out = {};
      for (const e of Array.from(c.org.emps.values()).filter(e => e.status !== '離職')) out[String(e.emp_id).toUpperCase()] = await amountsOn(e.emp_id, day);
      return out;
    },
    async empPayGet(c, a) {
      need(c);
      const id = S(a.emp_id), e = c.org.emp(id); if (!e) fail('找不到這位同仁。');
      audit(c.me.id, '查看薪資設定', id);
      return { emp: { emp_id: id, name: e.name, join_date: e.join_date }, items: (await items()).filter(i => Number(i.enabled)), current: await amountsOn(id, todayStr()),
        history: await sql('SELECT p.effective_on, p.item_code, p.amount, p.created_at, x.name AS by_name FROM hr_emp_pay p LEFT JOIN hr_employees x ON x.emp_id=p.updated_by WHERE p.emp_id=? ORDER BY p.effective_on DESC, p.id DESC LIMIT 200', [id]) };
    },
    async empPaySave(c, a) {
      need(c);
      const id = S(a.emp_id); if (!c.org.emp(id)) fail('找不到這位同仁。');
      const eff = dateOrNull(a.effective_on); if (!eff) fail('請填生效日（例如調薪從哪天開始）。');
      const its = await items(), cur = await amountsOn(id, eff); let n = 0;
      for (const it of its) {
        if (!a.amounts || !(it.code in a.amounts)) continue;
        const v = a.amounts[it.code] === '' ? 0 : num(a.amounts[it.code]);
        if (v == null || v < 0) fail(it.name + '的金額不對。');
        if ((cur[it.code] || 0) === v) continue;
        await sql('INSERT INTO hr_emp_pay (emp_id,item_code,amount,effective_on,created_at,updated_by) VALUES (?,?,?,?,?,?)', [id, it.code, v, eff, nowStr(), c.me.id]); n++;
      }
      audit(c.me.id, '修改薪資設定', id + ' 生效日 ' + eff + '，' + n + ' 項');
      return api.empPayGet(c, { emp_id: id });
    },

    /** 批次匯入薪資設定：rows=[{emp_id, amounts:{代碼:金額}}]，同一個生效日；沒變的項目不寫 */
    async empPayImport(c, a) {
      need(c);
      const eff = dateOrNull(a.effective_on); if (!eff) fail('請填生效日。');
      const its = await items(), codes = new Set(its.map(i => i.code));
      let people = 0, changed = 0; const unknown = [];
      for (const r of (Array.isArray(a.rows) ? a.rows : []).slice(0, 2000)) {
        const id = S(r.emp_id).toUpperCase(), e = c.org.emp(id) || Array.from(c.org.emps.values()).find(x => String(x.emp_id).toUpperCase() === id);
        if (!e) { unknown.push(S(r.emp_id) + (r.name ? ' ' + S(r.name) : '')); continue; }
        const cur = await amountsOn(e.emp_id, eff); let n = 0;
        for (const [k, v0] of Object.entries(r.amounts || {})) {
          if (!codes.has(k)) continue;
          const v = num(v0); if (v == null || v < 0) continue;
          if ((cur[k] || 0) === v) continue;
          await sql('INSERT INTO hr_emp_pay (emp_id,item_code,amount,effective_on,created_at,updated_by) VALUES (?,?,?,?,?,?)', [e.emp_id, k, v, eff, nowStr(), c.me.id]); n++;
        }
        if (n) { people++; changed += n; }
      }
      audit(c.me.id, '匯入薪資設定', '生效日 ' + eff + '，' + people + ' 人 ' + changed + ' 項');
      return { people, changed, unknown };
    },

    /* ===== 每月薪資 ===== */
    async payrollList(c) {
      need(c);
      return { runs: await sql('SELECT p.*, (SELECT COUNT(*) FROM hr_payslips s WHERE s.ym=p.ym) AS n, (SELECT SUM(net) FROM hr_payslips s WHERE s.ym=p.ym) AS total FROM hr_payroll p ORDER BY ym DESC LIMIT 36') };
    },
    async payrollCompute(c, a) {
      need(c);
      const ym = okYm(a.ym), run = await one('SELECT * FROM hr_payroll WHERE ym=?', [ym]);
      if (run && run.status === '已發布') fail('這個月已經發布，要重算請先「取消發布」。');
      if (!run) await sql("INSERT INTO hr_payroll (ym,status,created_at,updated_at,updated_by) VALUES (?,'草稿',?,?,?)", [ym, nowStr(), nowStr(), c.me.id]);
      const start = ym + '-01', end = monthEnd(ym);
      const emps = Array.from(c.org.emps.values()).filter(e => (!e.join_date || String(e.join_date) <= end) && (!e.leave_date || String(e.leave_date) >= start) && (e.status !== '離職' || (e.leave_date && String(e.leave_date) >= start)));
      const only = S(a.emp_id);
      let n = 0;
      for (const e of emps) {
        if (only && e.emp_id !== only) continue;
        const old = await one('SELECT manual, note FROM hr_payslips WHERE ym=? AND emp_id=?', [ym, e.emp_id]);
        const manual = old ? JSON.parse(old.manual || '[]') : [];
        const r = await computeSlip(e, ym, manual);
        if (!r.gross && !manual.length && !Object.keys(await amountsOn(e.emp_id, end)).length) continue;   // 沒有薪資設定的人先略過
        await sql('INSERT INTO hr_payslips (ym,emp_id,`lines`,manual,gross,deduct,net,hourly,note,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE `lines`=VALUES(`lines`), gross=VALUES(gross), deduct=VALUES(deduct), net=VALUES(net), hourly=VALUES(hourly), updated_at=VALUES(updated_at), updated_by=VALUES(updated_by)',
          [ym, e.emp_id, JSON.stringify(r.lines), JSON.stringify(manual), r.gross, r.deduct, r.net, r.hourly, old ? old.note : null, nowStr(), nowStr(), c.me.id]);
        n++;
      }
      await sql('UPDATE hr_payroll SET updated_at=?, updated_by=? WHERE ym=?', [nowStr(), c.me.id, ym]);
      audit(c.me.id, '試算薪資', ym + (only ? ' ' + only : '') + '，' + n + ' 人');
      return only ? api.mySlip(c, { ym, emp_id: only }) : api.payrollGet(c, { ym });
    },
    async payrollGet(c, a) {
      need(c);
      const ym = okYm(a.ym), run = await one('SELECT * FROM hr_payroll WHERE ym=?', [ym]);
      const rows = await sql('SELECT emp_id, gross, deduct, net, hourly, note, manual FROM hr_payslips WHERE ym=? ORDER BY emp_id', [ym]);
      const noSetting = Array.from(c.org.emps.values()).filter(e => e.status !== '離職' && !rows.some(r => r.emp_id === e.emp_id)).map(e => e.name);
      audit(c.me.id, '查看月薪資', ym);
      return { ym, run, rows: rows.map(r => { const e = c.org.emp(r.emp_id) || {}, u = c.org.units.get(e.unit_code); return Object.assign(r, { name: e.name, unit: u ? u.name : '', manualCount: JSON.parse(r.manual || '[]').length }); }), noSetting };
    },
    async payslipManual(c, a) {
      need(c);
      const ym = okYm(a.ym), run = await one('SELECT status FROM hr_payroll WHERE ym=?', [ym]);
      if (!run || run.status === '已發布') fail('這個月已經發布（或還沒試算），不能修改。');
      const manual = (Array.isArray(a.manual) ? a.manual : []).filter(m => S(m.name) && num(m.amount)).slice(0, 20).map(m => ({ name: clip(m.name, 40), kind: m.kind === 'deduct' ? 'deduct' : 'earn', amount: num(m.amount), note: clip(m.note, 100) }));
      await sql('UPDATE hr_payslips SET manual=?, note=? WHERE ym=? AND emp_id=?', [JSON.stringify(manual), clip(a.note, 500) || null, ym, S(a.emp_id)]);
      audit(c.me.id, '薪資加減項', S(a.emp_id) + ' ' + ym, manual);
      return api.payrollCompute(c, { ym, emp_id: S(a.emp_id) });
    },
    /** 加減項批次匯入：Excel 每列一個工號、每欄一個項目（加班費、點心、借支…）。
        同名的項目會被新的金額取代，其他手動加減項保留；匯完整個月重算一次。 */
    async payslipManualImport(c, a) {
      need(c);
      const ym = okYm(a.ym), run = await one('SELECT status FROM hr_payroll WHERE ym=?', [ym]);
      if (!run) fail('這個月還沒試算，請先按「試算薪資」。');
      if (run.status === '已發布') fail('這個月已經發布，要修改請先「取消發布」。');
      const cols = (Array.isArray(a.cols) ? a.cols : []).map(x => ({ name: clip(x.name, 40), kind: x.kind === 'deduct' ? 'deduct' : 'earn' })).filter(x => x.name);
      if (!cols.length) fail('沒有要匯入的欄位。');
      const names = new Set(cols.map(x => x.name)), rows = Array.isArray(a.rows) ? a.rows.slice(0, 2000) : [];
      let people = 0, lines = 0; const unknown = [];
      for (const r of rows) {
        const id = S(r.emp_id).toUpperCase(); if (!id) continue;
        const slip = await one('SELECT emp_id, manual FROM hr_payslips WHERE ym=? AND UPPER(emp_id)=?', [ym, id]);
        if (!slip) { unknown.push(id); continue; }
        const keep = JSON.parse(slip.manual || '[]').filter(m => !names.has(m.name));
        const add = cols.map((col, i) => ({ name: col.name, kind: col.kind, amount: Math.round(num((r.amounts || [])[i]) * 100) / 100, note: '' })).filter(m => m.amount);
        await sql('UPDATE hr_payslips SET manual=? WHERE ym=? AND emp_id=?', [JSON.stringify(keep.concat(add).slice(0, 40)), ym, slip.emp_id]);
        people++; lines += add.length;
      }
      audit(c.me.id, '匯入薪資加減項', ym + '，' + people + ' 人、' + lines + ' 筆', cols.map(x => x.name).join('、'));
      await api.payrollCompute(c, { ym });
      return { people, lines, unknown };
    },
    async payrollPublish(c, a) {
      need(c);
      const ym = okYm(a.ym), run = await one('SELECT * FROM hr_payroll WHERE ym=?', [ym]); if (!run) fail('這個月還沒試算。');
      if (a.undo) { await sql("UPDATE hr_payroll SET status='草稿', published_at=NULL, updated_at=?, updated_by=? WHERE ym=?", [nowStr(), c.me.id, ym]); audit(c.me.id, '取消發布薪資', ym); }
      else { await sql("UPDATE hr_payroll SET status='已發布', pay_date=?, trial=?, published_at=?, published_by=?, updated_at=? WHERE ym=?", [dateOrNull(a.pay_date) || run.pay_date || null, a.trial ? 1 : 0, nowStr(), c.me.id, nowStr(), ym]); audit(c.me.id, a.trial ? '發布薪資（試行）' : '發布薪資', ym); }
      return api.payrollGet(c, { ym });
    },
    async payrollExport(c, a) {
      need(c);
      const ym = okYm(a.ym), its = await items();
      const slips = await sql('SELECT * FROM hr_payslips WHERE ym=? ORDER BY emp_id', [ym]);
      const names = new Set(); const rows = slips.map(s => {
        const e = c.org.emp(s.emp_id) || {}, u = c.org.units.get(e.unit_code), o = { emp_id: s.emp_id, name: e.name, unit: u ? u.name : '', gross: s.gross, deduct: s.deduct, net: s.net, by: {} };
        JSON.parse(s.lines || '[]').forEach(l => { const k = (l.kind === 'deduct' ? '－' : '＋') + l.name; names.add(k); o.by[k] = (o.by[k] || 0) + l.amount; });
        return o;
      });
      const order = its.map(i => (i.kind === 'deduct' ? '－' : '＋') + i.name);
      const cols = Array.from(names).sort((x, y) => (order.indexOf(x) + 1 || 99) - (order.indexOf(y) + 1 || 99) || (x[0] === '＋' ? -1 : 1));
      audit(c.me.id, '匯出薪資', ym);
      return { ym, cols, rows };
    }
  };
  return { api, canPay };
};
