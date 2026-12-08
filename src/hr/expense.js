'use strict';
/**
 * 請購單（pr）與請款單（pay）：照現行 Excel 表單
 *   請購：需求日期、請購事由、指定廠商（要寫原因）、品名規格／用途／數量／單位／單價／金額；電腦設備或生產設備一律簽到總經理
 *   請款：請款廠商、請款目的、付款方式（現金／匯款／支票）、廠商匯款資訊、明細（科目／數量／單價／金額／發票號碼）
 *         申請人先代付要寫原因並附發票收據；急件要寫原因（會計當日 15:00 前收件 → 隔個上班日匯款，一般 3–5 個上班日）
 *   簽核：依主管金額授權表（直屬主管往上，到第一位額度夠的主管）
 *   自行購買／代墊：申請人不是總務、採購時，用申請人自己的金額授權（單筆＋當月＋當年累計）判斷能不能自己付；
 *         額度內照常簽；超出或沒有授權（職等 1–3）標示出來，要直屬主管以上同意（主管核准即視為指定由申請人購買）
 *   處理：請購 → 總務收件 → 採購完成（自行購買由申請人按「購買完成」）；請款 → 財務收件（算預計匯款日）→ 登記付款；財務可退件
 */
module.exports = function expenseApi(h) {
  const { notify, sql, one, fail, S, num, clip, dateOrNull, nowStr, todayStr, addDays, nextNo, startApproval, setDocStatus, saveFile, audit, approvalsOf } = h;

  async function isWorkday(d) {
    const cal = await sql('SELECT kind, workday FROM hr_calendar WHERE day=?', [d]);
    if (cal.some(x => Number(x.workday))) return true;
    if (cal.some(x => x.kind === '假日')) return false;
    const w = new Date(d + 'T00:00:00Z').getUTCDay();
    return w !== 0 && w !== 6;
  }
  async function addWorkdays(d, n) { let x = d, k = 0; while (k < n) { x = addDays(x, 1); if (await isWorkday(x)) k++; } return x; }

  async function files(docType, no) {
    return sql('SELECT f.id, f.name, f.mime, f.size FROM hr_doc_files d JOIN hr_files f ON f.id=d.file_id WHERE d.doc_type=? AND d.doc_no=? ORDER BY d.id', [docType, no]);
  }
  async function addFiles(c, docType, no, list) {
    for (const f of (Array.isArray(list) ? list : []).slice(0, 10)) {
      const id = await saveFile(c.me, f, docType);
      if (id) await sql('INSERT INTO hr_doc_files (doc_type,doc_no,file_id,created_at,updated_by) VALUES (?,?,?,?,?)', [docType, no, id, nowStr(), c.me.id]);
    }
  }
  const cleanItems = (items, keys) => (Array.isArray(items) ? items : []).map((x, i) => {
    const o = {}; keys.forEach(k => { o[k] = x[k]; });
    o.qty = num(x.qty); o.price = num(x.price); o.amount = num(x.amount);
    if (o.qty != null && o.price != null) o.amount = Math.round(o.qty * o.price * 100) / 100;
    o.sort = i + 1; return o;
  }).filter(x => S(x.name || x.detail) && x.amount != null).slice(0, 30);
  const nm = (c, id) => id ? ((c.org.emp(id) || {}).name || id) : null;
  const unitName = (c, empId) => { const e = c.org.emp(empId) || {}, u = c.org.units.get(e.unit_code); return u ? u.name : (e.admin_dept || ''); };
  /** 某張請購／需求單還剩多少可請款（核准金額 − 其他已送出的請款單） */
  async function prRemain(prNo, exceptNo) {
    const pr = await one('SELECT total FROM hr_purchases WHERE no=?', [prNo]);
    const [[u]] = await h.pool.query("SELECT COALESCE(SUM(total),0) AS t FROM hr_payments WHERE pr_no=? AND no<>? AND status NOT IN ('草稿','退回','已取消')", [prNo, exceptNo || '']);
    return Math.max(0, Math.round((Number(pr && pr.total) - Number(u.t)) * 100) / 100);
  }
  /** 可以拿來請款的請購／需求單：自己的；總務、採購、財務可以選全部 */
  async function prsForPay(c) {
    const all = c.ga || c.fin || c.admin || c.roles.has('採購');
    const rows = await sql("SELECT no, emp_id, reason, total FROM hr_purchases WHERE status IN ('已核准','已收件','已完成')" + (all ? '' : ' AND emp_id=?') + ' ORDER BY id DESC LIMIT 300', all ? [] : [c.me.id]);
    const out = [];
    for (const r of rows) out.push({ no: r.no, reason: r.reason, total: r.total, remain: await prRemain(r.no), who: (c.org.emp(r.emp_id) || {}).name });
    return out;
  }
  const isDesk = c => c.ga || c.fin || c.admin || c.gm || c.roles.has('採購');
  const isBuyer = (c, id) => { const r = c.org.rolesOf(id); return r.includes('總務') || r.includes('採購'); };
  /** 本人購買額度：用申請人自己的金額授權，累計他自己買／代墊的金額（自行購買的請購單＋沒有請購單的代墊請款） */
  async function selfUse(empId, except) {
    const m = todayStr().slice(0, 7), y = todayStr().slice(0, 4), ex = except || '';
    const [[a]] = await h.pool.query("SELECT COALESCE(SUM(CASE WHEN LEFT(created_at,7)=? THEN total END),0) AS month, COALESCE(SUM(CASE WHEN LEFT(created_at,4)=? THEN total END),0) AS year FROM hr_purchases WHERE emp_id=? AND self_buy=1 AND no<>? AND status IN ('簽核中','已核准','已收件','已完成')", [m, y, empId, ex]);
    const [[b]] = await h.pool.query("SELECT COALESCE(SUM(CASE WHEN LEFT(created_at,7)=? THEN total END),0) AS month, COALESCE(SUM(CASE WHEN LEFT(created_at,4)=? THEN total END),0) AS year FROM hr_payments WHERE emp_id=? AND basis='代墊' AND no<>? AND status IN ('簽核中','已核准','已收件','已付款')", [m, y, empId, ex]);
    return { month: Number(a.month) + Number(b.month), year: Number(a.year) + Number(b.year) };
  }
  async function selfInfo(c, empId, amount, except) {
    const lim = c.org.limitOf(empId), use = await selfUse(empId, except), amt = Number(amount) || 0;
    const L = lim ? { per_txn: Number(lim.per_txn), per_month: Number(lim.per_month), per_year: Number(lim.per_year) } : null;
    const check = !L ? '無權限' : (amt <= L.per_txn && use.month + amt <= L.per_month && use.year + amt <= L.per_year) ? '額度內' : '超出';
    return { check, limit: L, used: use, buyer: isBuyer(c, empId) };
  }

  const api = {
    /* ===== 清單 ===== */
    async expList(c) {
      const name = id => (c.org.emp(id) || {}).name || id;
      const prs = await sql('SELECT * FROM hr_purchases WHERE emp_id=? ORDER BY id DESC LIMIT 100', [c.me.id]);
      const pays = await sql('SELECT * FROM hr_payments WHERE emp_id=? ORDER BY id DESC LIMIT 100', [c.me.id]);
      const out = { prs, pays, desk: isDesk(c), isGa: c.ga || c.admin || c.roles.has('採購'), isFin: c.fin || c.admin,
        approvedPrs: await prsForPay(c), myBuy: await selfInfo(c, c.me.id, 0) };
      if (out.desk) {
        out.deskPrs = (await sql("SELECT * FROM hr_purchases WHERE status IN ('已核准','已收件','已完成') AND COALESCE(self_buy,0)=0 ORDER BY FIELD(status,'已核准','已收件','已完成'), id DESC LIMIT 200")).map(p => Object.assign(p, { emp_name: name(p.emp_id) }));
        out.deskPays = (await sql("SELECT * FROM hr_payments WHERE status IN ('已核准','已收件','已付款') ORDER BY FIELD(status,'已核准','已收件','已付款'), urgent DESC, id DESC LIMIT 200")).map(p => Object.assign(p, { emp_name: name(p.emp_id) }));
      }
      return out;
    },

    /* ===== 請購單 ===== */
    async prGet(c, a) {
      const p = await one('SELECT * FROM hr_purchases WHERE no=?', [S(a.no)]); if (!p) fail('找不到這張請購單。');
      if (!(p.emp_id === c.me.id || isDesk(c) || c.rel(p.emp_id) === 'boss' || (await one("SELECT 1 AS x FROM hr_approvals WHERE doc_type='pr' AND doc_no=? AND approver_id=?", [p.no, c.me.id])))) fail('你沒有權限查看這張請購單。');
      return { doc: Object.assign(p, { emp_name: (c.org.emp(p.emp_id) || {}).name, unit: unitName(c, p.emp_id), ga_name: nm(c, p.ga_id), buyer_name: nm(c, p.buyer_id) }), items: await sql('SELECT * FROM hr_purchase_items WHERE pr_no=? ORDER BY sort', [p.no]),
        files: await files('pr', p.no), approvals: await approvalsOf('pr', p.no), pays: await sql('SELECT no, total, status FROM hr_payments WHERE pr_no=?', [p.no]) };
    },
    async prSave(c, a) {
      const no = S(a.no) || await nextNo(h.pool, 'hr_purchases', 'PR');
      const old = S(a.no) ? await one('SELECT * FROM hr_purchases WHERE no=?', [no]) : null;
      if (old && (old.emp_id !== c.me.id || !['草稿', '退回'].includes(old.status))) fail('這張請購單不能修改。');
      const items = cleanItems(a.items, ['item_code', 'name', 'purpose', 'unit']).map(x => Object.assign(x, { item_code: clip(x.item_code, 40), name: clip(x.name, 200), purpose: clip(x.purpose, 200), unit: clip(x.unit, 10) }));
      const total = Math.round(items.reduce((t, x) => t + Number(x.amount || 0), 0) * 100) / 100;
      if (a.submit) {
        if (!items.length) fail('請至少填一項品名和金額。');
        if (!S(a.reason)) fail('請填請購事由。');
        if (S(a.vendor) && !S(a.vendor_reason)) fail('有指定廠商時，要寫指定原因（並附上廠商規格、報價）。');
        if (a.urgent && !S(a.urgent_reason)) fail('急件請寫急件原因。');
      }
      const selfBuy = a.self_buy && !isBuyer(c, c.me.id) ? 1 : 0;
      const si = selfBuy ? await selfInfo(c, c.me.id, total, old && old.no) : null;
      if (a.submit && selfBuy && si.check !== '額度內' && !S(a.self_reason)) fail(si.check === '無權限' ? '你沒有購買授權額度，要自行購買請寫原因，由主管核准指定。' : '金額超出你本人的購買額度，要自行購買請寫原因，由上一層主管同意。');
      const f = { emp_id: c.me.id, need_date: dateOrNull(a.need_date), reason: S(a.reason).slice(0, 2000), vendor: clip(a.vendor, 120) || null, vendor_reason: S(a.vendor_reason).slice(0, 1000) || null,
        urgent: a.urgent ? 1 : 0, urgent_reason: S(a.urgent_reason).slice(0, 1000) || null, gm_required: a.gm_required ? 1 : 0, note: S(a.note).slice(0, 2000) || null, total, status: a.submit ? '簽核中' : '草稿',
        self_buy: selfBuy, self_check: si ? si.check : null, self_reason: selfBuy ? (S(a.self_reason).slice(0, 1000) || null) : null };
      const cols = Object.keys(f);
      if (old) await sql('UPDATE hr_purchases SET ' + cols.map(k => '`' + k + '`=?').join(',') + ',updated_at=?,updated_by=? WHERE no=?', cols.map(k => f[k]).concat([nowStr(), c.me.id, no]));
      else await sql('INSERT INTO hr_purchases (no,' + cols.join(',') + ',created_at,updated_at,updated_by) VALUES (?' + ',?'.repeat(cols.length) + ',?,?,?)', [no].concat(cols.map(k => f[k]), [nowStr(), nowStr(), c.me.id]));
      await sql('DELETE FROM hr_purchase_items WHERE pr_no=?', [no]);
      for (const x of items) await sql('INSERT INTO hr_purchase_items (pr_no,item_code,name,purpose,qty,unit,price,amount,sort,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)', [no, x.item_code || null, x.name, x.purpose || null, x.qty, x.unit || null, x.price, x.amount, x.sort, nowStr()]);
      await addFiles(c, 'pr', no, a.files);
      if (a.submit) {
        const st = f.gm_required ? await startApproval(c, 'pr', no, c.me.id, 'gm', {}) : await startApproval(c, 'pr', no, c.me.id, 'amount', { amount: total });
        if (st === 'done') await setDocStatus('pr', no, '已核准');
        audit(c.me.id, '送出請購單', no, { total, gm: f.gm_required, self: f.self_check });
      }
      return api.prGet(c, { no });
    },
    async prDesk(c, a) {
      const p = await one('SELECT * FROM hr_purchases WHERE no=?', [S(a.no)]); if (!p) fail('找不到這張請購單。');
      if (a.action === 'selfdone') {   // 自行購買：申請人自己按購買完成
        if (p.emp_id !== c.me.id || !Number(p.self_buy)) fail('這張不是你自行購買的請購單。');
        if (p.status !== '已核准') fail('核准後才能標記購買完成。');
        await sql("UPDATE hr_purchases SET status='已完成', purchased_at=?, buyer_id=?, buyer_note=?, updated_at=? WHERE no=?", [nowStr(), c.me.id, S(a.note).slice(0, 1000) || null, nowStr(), p.no]);
        audit(c.me.id, '自行購買完成', p.no);
        return api.prGet(c, { no: p.no });
      }
      if (!(c.ga || c.admin || c.roles.has('採購'))) fail('只有總務、採購可以處理請購單。');
      if (Number(p.self_buy) && ['receive', 'done'].includes(a.action)) fail('這張是申請人自行購買，由申請人自己按「購買完成」，不用總務收件。');
      const me = nm(c, c.me.id), link = 'expview/pr/' + p.no;
      if (a.action === 'receive') { if (p.status !== '已核准') fail('這張請購單目前不能收件。'); await sql("UPDATE hr_purchases SET status='已收件', ga_received_at=?, ga_id=?, updated_at=? WHERE no=?", [nowStr(), c.me.id, nowStr(), p.no]);
        await notify(p.emp_id, '請購／需求單 ' + p.no + ' 總務已收件', '收件人：' + me, link); }
      else if (a.action === 'done') { if (!['已核准', '已收件'].includes(p.status)) fail('這張請購單目前不能標記完成。'); await sql("UPDATE hr_purchases SET status='已完成', purchased_at=?, buyer_id=?, buyer_note=?, updated_at=? WHERE no=?", [nowStr(), c.me.id, S(a.note).slice(0, 1000) || null, nowStr(), p.no]);
        await notify(p.emp_id, '請購／需求單 ' + p.no + ' 採購完成', '採購人：' + me + (S(a.note) ? '；' + S(a.note).slice(0, 200) : '') + '。拿到發票或收據後可以轉請款單。', link); }
      else if (a.action === 'reject') { if (!S(a.note)) fail('退件請寫原因。'); await sql("UPDATE hr_purchases SET status='退回', buyer_note=?, rejected_by=?, updated_at=? WHERE no=?", ['總務退件（' + me + '）：' + S(a.note).slice(0, 880), c.me.id, nowStr(), p.no]);
        await notify(p.emp_id, '請購／需求單 ' + p.no + ' 被總務退件', '退件人：' + me + '；原因：' + S(a.note).slice(0, 300), link); }
      else fail('不支援的動作。');
      audit(c.me.id, '請購單處理 ' + a.action, p.no);
      return api.prGet(c, { no: p.no });
    },
    async prCancel(c, a) {
      const p = await one('SELECT * FROM hr_purchases WHERE no=?', [S(a.no)]); if (!p || p.emp_id !== c.me.id) fail('找不到這張請購單。');
      if (!['草稿', '退回', '簽核中'].includes(p.status)) fail('已核准的請購單要取消請找總務。');
      await sql("UPDATE hr_approvals SET result='略過' WHERE doc_type='pr' AND doc_no=? AND result='待簽'", [p.no]);
      await setDocStatus('pr', p.no, '已取消');
      return { ok: true };
    },

    /* ===== 請款單 ===== */
    async payGet(c, a) {
      const p = await one('SELECT * FROM hr_payments WHERE no=?', [S(a.no)]); if (!p) fail('找不到這張請款單。');
      if (!(p.emp_id === c.me.id || c.fin || c.ga || c.admin || c.gm || c.rel(p.emp_id) === 'boss' || (await one("SELECT 1 AS x FROM hr_approvals WHERE doc_type='pay' AND doc_no=? AND approver_id=?", [p.no, c.me.id])))) fail('你沒有權限查看這張請款單。');
      return { doc: Object.assign(p, { emp_name: (c.org.emp(p.emp_id) || {}).name, unit: unitName(c, p.emp_id), acc_name: nm(c, p.acc_id), paid_by_name: nm(c, p.paid_by) }), items: await sql('SELECT * FROM hr_payment_items WHERE pay_no=? ORDER BY sort', [p.no]),
        files: await files('pay', p.no), approvals: await approvalsOf('pay', p.no) };
    },
    async paySave(c, a) {
      const no = S(a.no) || await nextNo(h.pool, 'hr_payments', 'PY');
      const old = S(a.no) ? await one('SELECT * FROM hr_payments WHERE no=?', [no]) : null;
      if (old && (old.emp_id !== c.me.id || !['草稿', '退回'].includes(old.status))) fail('這張請款單不能修改。');
      const items = cleanItems(a.items, ['detail', 'invoice']).map(x => Object.assign(x, { detail: clip(x.detail, 200), invoice: clip(x.invoice, 60) }));
      const total = Math.round(items.reduce((t, x) => t + Number(x.amount || 0), 0) * 100) / 100;
      const method = ['現金', '匯款', '支票'].includes(a.method) ? a.method : '匯款';
      // 請款依據：原則上要有核准的請購／需求單；例外只有急件代墊（事後補請購）、固定費用（財務）
      const basis = ['請購', '代墊', '固定'].includes(a.basis) ? a.basis : '請購';
      const prNo = S(a.pr_no) || null;
      let over = null;
      if (prNo) {
        const pr = await one('SELECT emp_id, status FROM hr_purchases WHERE no=?', [prNo]);
        if (!pr || !['已核准', '已收件', '已完成'].includes(pr.status)) fail('對應的請購／需求單還沒核准，核准後才能請款。');
        if (pr.emp_id !== c.me.id && !(c.ga || c.fin || c.admin || c.roles.has('採購'))) fail('只能用自己的請購／需求單請款（總務、採購、財務除外）。');
        const rem = await prRemain(prNo, no);
        over = total > rem ? Math.round((total - rem) * 100) / 100 : null;
      }
      if (a.submit) {
        if (!items.length) fail('請至少填一筆付款明細和金額。');
        if (!S(a.payee)) fail('請填請款廠商（或收款人）。');
        if (!S(a.purpose)) fail('請填請款目的。');
        if (basis === '請購' && !prNo) fail('請款前要先有核准的請購／需求單，請選擇對應的單號。急件已先代墊的，請款依據選「急件代墊」。');
        if (basis === '代墊' && !(a.advance && a.urgent)) fail('沒有請購／需求單的代墊請款，只限急件：請勾選「申請人已先行代付」和「急件」，並寫原因。');
        if (basis === '固定' && !(c.fin || c.admin)) fail('固定費用（水電、租金、電話等）由財務直接請款。');
        if (method === '匯款' && !S(a.bank_info)) fail('匯款請填完整的廠商資訊：廠商名稱、匯款銀行、帳號。');
        if (a.advance && !S(a.advance_reason)) fail('申請人先行代付，要寫說明原因，並附上發票或收據。');
        if (a.urgent && !S(a.urgent_reason)) fail('急件請寫急件原因。');
        const fileCount = (old ? (await files('pay', no)).length : 0) + (Array.isArray(a.files) ? a.files.length : 0);
        if (a.advance && !fileCount) fail('先行代付要附上發票或收據的照片。');
      }
      const selfCheck = basis === '代墊' && !isBuyer(c, c.me.id) ? (await selfInfo(c, c.me.id, total, old && old.no)).check : null;
      const f = { emp_id: c.me.id, payee: clip(a.payee, 120), purpose: S(a.purpose).slice(0, 1000), method, bank_info: S(a.bank_info).slice(0, 500) || null, pr_no: prNo,
        basis, over_amount: over, advance: a.advance ? 1 : 0, advance_reason: S(a.advance_reason).slice(0, 1000) || null, urgent: a.urgent ? 1 : 0, urgent_reason: S(a.urgent_reason).slice(0, 1000) || null,
        note: S(a.note).slice(0, 2000) || null, total, status: a.submit ? '簽核中' : '草稿', self_check: selfCheck };
      const cols = Object.keys(f);
      if (old) await sql('UPDATE hr_payments SET ' + cols.map(k => '`' + k + '`=?').join(',') + ',updated_at=?,updated_by=? WHERE no=?', cols.map(k => f[k]).concat([nowStr(), c.me.id, no]));
      else await sql('INSERT INTO hr_payments (no,' + cols.join(',') + ',created_at,updated_at,updated_by) VALUES (?' + ',?'.repeat(cols.length) + ',?,?,?)', [no].concat(cols.map(k => f[k]), [nowStr(), nowStr(), c.me.id]));
      await sql('DELETE FROM hr_payment_items WHERE pay_no=?', [no]);
      for (const x of items) await sql('INSERT INTO hr_payment_items (pay_no,detail,qty,price,amount,invoice,sort,created_at) VALUES (?,?,?,?,?,?,?,?)', [no, x.detail, x.qty, x.price, x.amount, x.invoice || null, x.sort, nowStr()]);
      await addFiles(c, 'pay', no, a.files);
      if (a.submit) {
        const st = await startApproval(c, 'pay', no, c.me.id, 'amount', { amount: total });
        if (st === 'done') await setDocStatus('pay', no, '已核准');
        audit(c.me.id, '送出請款單', no, { total, basis, pr: prNo, over, urgent: f.urgent });
      }
      return api.payGet(c, { no });
    },
    async payDesk(c, a) {
      const p = await one('SELECT * FROM hr_payments WHERE no=?', [S(a.no)]); if (!p) fail('找不到這張請款單。');
      if (!(c.fin || c.admin)) fail('只有財務可以處理請款單。');
      const me = nm(c, c.me.id), link = 'expview/pay/' + p.no;
      if (a.action === 'receive') {
        if (p.status !== '已核准') fail('這張請款單目前不能收件。');
        const now = nowStr(), d = now.slice(0, 10);
        // 急件：當日 15:00 前收件 → 隔個上班日；一般：3–5 個上班日（記最晚那天）
        const exp = p.urgent ? await addWorkdays(now.slice(11, 16) < '15:00' ? d : await addWorkdays(d, 1), 1) : await addWorkdays(d, 5);
        await sql("UPDATE hr_payments SET status='已收件', acc_received_at=?, acc_id=?, expected_pay_on=?, updated_at=? WHERE no=?", [now, c.me.id, exp, now, p.no]);
        await notify(p.emp_id, '請款單 ' + p.no + ' 財務已收件', '收件人：' + me + '；預計 ' + exp + ' 付款', link);
      } else if (a.action === 'paid') {
        if (!['已核准', '已收件'].includes(p.status)) fail('這張請款單目前不能登記付款。');
        await sql("UPDATE hr_payments SET status='已付款', paid_on=?, pay_note=?, paid_by=?, paid_at=?, updated_at=? WHERE no=?", [dateOrNull(a.paid_on) || todayStr(), S(a.note).slice(0, 500) || null, c.me.id, nowStr(), nowStr(), p.no]);
        await notify(p.emp_id, '請款單 ' + p.no + ' 已付款 $' + Math.round(Number(p.total)).toLocaleString(), '付款日 ' + (dateOrNull(a.paid_on) || todayStr()) + '（' + p.method + '）；登記人：' + me + (S(a.note) ? '；' + S(a.note).slice(0, 200) : ''), link);
      } else if (a.action === 'reject') {
        if (!S(a.note)) fail('退件請寫要補什麼。');
        await sql("UPDATE hr_payments SET status='退回', pay_note=?, rejected_by=?, acc_received_at=NULL, expected_pay_on=NULL, updated_at=? WHERE no=?", ['會計退件（' + me + '）：' + S(a.note).slice(0, 460), c.me.id, nowStr(), p.no]);
        await notify(p.emp_id, '請款單 ' + p.no + ' 被財務退件', '退件人：' + me + '；要補：' + S(a.note).slice(0, 300) + '。補齊後依補交日期重新計算付款時間。', link);
      } else fail('不支援的動作。');
      audit(c.me.id, '請款單處理 ' + a.action, p.no);
      return api.payGet(c, { no: p.no });
    },
    async payCancel(c, a) {
      const p = await one('SELECT * FROM hr_payments WHERE no=?', [S(a.no)]); if (!p || p.emp_id !== c.me.id) fail('找不到這張請款單。');
      if (!['草稿', '退回', '簽核中'].includes(p.status)) fail('已核准的請款單要取消請找財務。');
      await sql("UPDATE hr_approvals SET result='略過' WHERE doc_type='pay' AND doc_no=? AND result='待簽'", [p.no]);
      await setDocStatus('pay', p.no, '已取消');
      return { ok: true };
    },
    async docFileRemove(c, a) {
      const t = S(a.doc_type); if (!['pr', 'pay'].includes(t)) fail('不支援。');
      const d = await one('SELECT emp_id, status FROM `' + (t === 'pr' ? 'hr_purchases' : 'hr_payments') + '` WHERE no=?', [S(a.no)]);
      if (!d || d.emp_id !== c.me.id || !['草稿', '退回'].includes(d.status)) fail('這張單已送出，不能刪附件。');
      await sql('DELETE FROM hr_doc_files WHERE doc_type=? AND doc_no=? AND file_id=?', [t, S(a.no), num(a.file_id)]);
      return { ok: true };
    }
  };
  return api;
};
