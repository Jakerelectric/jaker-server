'use strict';
/** 列印用紙本：版面照現行 Excel 表單，核准過的關卡貼上簽名檔 */
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => (n == null || n === '' ? '' : Math.round(Number(n)).toLocaleString('en-US'));
const d10 = s => String(s || '').slice(0, 10), d16 = s => String(s || '').slice(0, 16);

const CSS = `
*{box-sizing:border-box}body{font-family:"Microsoft JhengHei","PingFang TC","Noto Sans TC",sans-serif;color:#000;margin:0;background:#eee}
.page{width:210mm;min-height:148mm;margin:10px auto;background:#fff;padding:12mm 12mm 10mm;position:relative}
h1{font-size:20px;text-align:center;margin:0 0 2px;letter-spacing:6px}.co{text-align:center;font-size:13px;margin-bottom:8px}
.meta{display:flex;justify-content:space-between;font-size:12px;margin:6px 0}
table{width:100%;border-collapse:collapse;font-size:13px}td,th{border:1px solid #000;padding:5px 6px;vertical-align:middle}th{background:#f2f2f2;font-weight:600;white-space:nowrap}
.r{text-align:right}.c{text-align:center}.sig td{height:22mm;text-align:center;vertical-align:bottom;padding:2px}.sig th{width:16.6%}
.sig img{max-width:100%;max-height:14mm;display:block;margin:0 auto}.sig .when{font-size:10px;color:#333}
.stamp{position:absolute;top:10mm;right:14mm;border:3px solid #c00;color:#c00;font-size:22px;font-weight:700;padding:2px 10px;transform:rotate(-8deg)}
.note{font-size:11px;line-height:1.6;margin-top:6px}.rej{color:#c00;font-size:10px}
.bar{text-align:center;margin:10px}.bar button{font-size:15px;padding:6px 18px}
@media print{body{background:#fff}.page{margin:0;width:auto;min-height:0}.bar{display:none}@page{size:A4;margin:8mm}}`;

/** 簽核欄：依固定欄位排，每欄放核准者簽名；退回的顯示退回 */
function sigRow(slots, approvals, sigs, applicant, extra) {
  const cell = slot => {
    if (slot === '申請人') return sigCell(sigs[applicant.emp_id], applicant.name, extra.appliedAt);
    const a = approvals.filter(x => x.slot === slot && x.result !== '略過');
    if (!a.length) return slot === '總務' || slot === '財務' ? sigCell(null, '', extra[slot]) : '<td></td>';
    return '<td>' + a.map(x => x.result === '核准' ? sigInner(sigs[x.approver_id], x.approver_name, x.acted_at)
      : x.result === '退回' ? '<div class="rej">' + esc(x.approver_name) + ' 退回<br>' + esc(x.comment || '') + '</div>' : '<div class="when">' + esc(x.approver_name) + '（待簽）</div>').join('') + '</td>';
  };
  return '<table class="sig"><tr>' + slots.map(s => '<th>' + esc(s) + '</th>').join('') + '</tr><tr>' + slots.map(cell).join('') + '</tr></table>';
}
const sigInner = (img, name, when) => (img ? '<img src="' + img + '" alt="">' : '<div style="font-size:15px">' + esc(name || '') + '</div>') + (when ? '<div class="when">' + esc(d16(when)) + '</div>' : '');
const sigCell = (img, name, when) => '<td>' + (img || name || when ? sigInner(img, name, when) : '') + '</td>';

function wrap(title, body) {
  return '<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><title>' + esc(title) + '</title><style>' + CSS + '</style></head><body>' +
    '<div class="bar"><button onclick="print()">列印</button></div>' + body + '</body></html>';
}

function leave(doc, o) {
  const e = o.emp, t = o.type || {};
  const body = '<div class="page"><h1>請假單</h1><div class="co">傑克電機股份有限公司</div>' +
    '<div class="meta"><span>單號：' + esc(doc.no) + (doc.paper ? '（紙本已收）' : '') + '</span><span>申請日期：' + esc(d10(doc.created_at)) + '</span></div>' +
    '<table><tr><th>姓名</th><td>' + esc(e.name) + '</td><th>員工編號</th><td>' + esc(doc.emp_id) + '</td><th>部門</th><td>' + esc(o.unit) + '</td></tr>' +
    '<tr><th>假別</th><td>' + esc(t.name || doc.type_code) + '</td><th>時數</th><td>' + esc(doc.hours) + ' 小時（' + (Math.round(Number(doc.hours) / 8 * 100) / 100) + ' 天）</td><th>職務代理人</th><td>' + esc(o.agent || '') + '</td></tr>' +
    '<tr><th>請假期間</th><td colspan="5">' + esc(d16(doc.start_at)) + '　至　' + esc(d16(doc.end_at)) + '</td></tr>' +
    '<tr><th>事由</th><td colspan="5" style="height:18mm">' + esc(doc.reason || '') + '</td></tr>' +
    '<tr><th>證明文件</th><td colspan="5">' + (t.need_proof ? (doc.file_id ? '已上傳' : '需檢附（請附在本單後面）') : '免附') + '</td></tr></table>' +
    '<div style="height:6px"></div>' + sigRow(['申請人', '主管', '廠長/部長', '總經理'], o.approvals, o.sigs, Object.assign({ emp_id: doc.emp_id }, e), { appliedAt: doc.created_at }) +
    '<div class="note">狀態：' + esc(doc.status) + '　｜　請假 3 天（含）以上需部門主管核准。</div></div>';
  return wrap('請假單 ' + doc.no, body);
}

const TRIP_TITLE = { domestic: '國內出差費用申請單', overseas: '國外出差費用申請單', overseas_plan: '國外出差計畫審核表' };
function trip(doc, o) {
  const e = o.emp, items = o.items || [], foreign = doc.kind !== 'domestic';
  let rows = '', tot = 0;
  for (const x of items) {
    tot += Number(x.twd) || 0;
    rows += '<tr><td>' + esc(x.category) + '</td><td>' + esc(x.detail) + '</td><td class="c">' + esc(x.qty == null ? '' : x.qty) + '</td>' +
      (foreign ? '<td class="c">' + esc(x.currency) + '</td><td class="r">' + money(x.amount) + '</td>' : '') + '<td class="r">' + money(foreign ? x.twd : x.amount) + '</td><td>' + esc(x.receipt || '') + '</td></tr>';
  }
  for (let i = items.length; i < 6; i++) rows += '<tr><td>&nbsp;</td><td></td><td></td>' + (foreign ? '<td></td><td></td>' : '') + '<td></td><td></td></tr>';
  const head = '<tr><th>項目</th><th>說明</th><th>數量/公里</th>' + (foreign ? '<th>幣別</th><th>外幣金額</th><th>約當台幣</th>' : '<th>金額</th>') + '<th>單據</th></tr>';
  let money_block;
  if (doc.kind === 'overseas_plan') {
    money_block = '<table><tr><th>預估費用</th><td class="r">' + esc(doc.currency || '') + ' ' + money(doc.est_amount) + '</td><th>約當台幣</th><td class="r">' + money(doc.total_twd) + '</td></tr>' +
      '<tr><th>實際核發費用（總經理）</th><td class="r">' + money(doc.granted_amount) + '</td><th>剩餘金額</th><td class="r">' + money(doc.remain_amount) + '</td></tr></table>' +
      (items.length ? '<div style="height:6px"></div><table>' + head + rows + '</table>' : '');
  } else money_block = '<table>' + head + rows + '<tr><th colspan="' + (foreign ? 5 : 3) + '" class="r">合計（新台幣）</th><td class="r"><b>' + money(doc.total_twd != null ? doc.total_twd : tot) + '</b></td><td></td></tr></table>';
  const body = '<div class="page">' + (doc.urgent ? '<div class="stamp">急件</div>' : '') + '<h1>' + esc(TRIP_TITLE[doc.kind]) + '</h1><div class="co">傑克電機股份有限公司</div>' +
    '<div class="meta"><span>單號：' + esc(doc.no) + (doc.plan_no ? '　計畫單號：' + esc(doc.plan_no) : '') + '</span><span>申請日期：' + esc(d10(doc.created_at)) + '</span></div>' +
    '<table><tr><th>申請人</th><td>' + esc(e.name) + '（' + esc(doc.emp_id) + '）</td><th>部門</th><td>' + esc(o.unit) + '</td></tr>' +
    '<tr><th>出差期間</th><td>' + esc(d16(doc.start_at)) + ' 至 ' + esc(d16(doc.end_at)) + '</td><th>同行人員</th><td>' + esc(doc.companions || '') + '</td></tr>' +
    '<tr><th>地點／客戶</th><td colspan="3">' + esc(doc.destination) + (doc.route ? '　路線：' + esc(doc.route) : '') + '</td></tr>' +
    '<tr><th>' + (doc.kind === 'overseas_plan' ? '出差目的與計畫' : '工作摘要') + '</th><td colspan="3" style="height:16mm;white-space:pre-wrap">' + esc(doc.summary || '') + '</td></tr>' +
    (doc.late_reason ? '<tr><th>逾期說明</th><td colspan="3">' + esc(doc.late_reason) + '</td></tr>' : '') + '</table><div style="height:6px"></div>' + money_block +
    '<div style="height:6px"></div>' + sigRow(['申請人', '主管', '廠長/部長', '總經理', '總務', '財務'], o.approvals, o.sigs, Object.assign({ emp_id: doc.emp_id }, e),
      { appliedAt: doc.created_at, 總務: doc.ga_received_at, 財務: doc.acc_received_at }) +
    '<div class="note">' + (doc.kind === 'overseas_plan' ? '國外出差計畫一律簽至總經理；需預支現金者請於出發前 2 週送出。'
      : '出差回來 2 週內申請；不可跨月申請（出差 2 日以上除外）；月底出差可於次月 5 日前申請，20 日前付款。' + (foreign ? '外幣由總務／會計依臺灣銀行匯率換算台幣。' : '')) +
    (doc.paid_on ? '　付款日：' + esc(d10(doc.paid_on)) : '') + '</div></div>';
  return wrap(TRIP_TITLE[doc.kind] + ' ' + doc.no, body);
}

function ot(doc, o) {
  const e = o.emp, done = doc.actual_hours != null;
  const body = '<div class="page"><h1>加班申請單</h1><div class="co">傑克電機股份有限公司</div>' +
    '<div class="meta"><span>單號：' + esc(doc.no) + (doc.paper ? '（紙本已收）' : '') + '</span><span>申請日期：' + esc(d10(doc.created_at)) + '</span></div>' +
    '<table><tr><th>姓名</th><td>' + esc(e.name) + '</td><th>員工編號</th><td>' + esc(doc.emp_id) + '</td><th>部門</th><td>' + esc(o.unit) + '</td></tr>' +
    '<tr><th>加班日期</th><td>' + esc(d10(doc.day)) + '</td><th>類別</th><td>' + esc(doc.kind) + '</td><th>處理方式</th><td>' + (Number(doc.comp) ? '換補休' : '領加班費') + '</td></tr>' +
    '<tr><th>預計時間</th><td colspan="3">' + esc(d16(doc.plan_start)) + '　至　' + esc(d16(doc.plan_end)) + '</td><th>預計時數</th><td>' + esc(doc.plan_hours) + ' 小時</td></tr>' +
    '<tr><th>實際時間</th><td colspan="3">' + (done ? esc(d16(doc.actual_start)) + '　至　' + esc(d16(doc.actual_end)) : '（加班後確認）') + '</td><th>實際時數</th><td>' + (done ? esc(doc.actual_hours) + ' 小時' : '') + '</td></tr>' +
    '<tr><th>事由</th><td colspan="5" style="height:18mm;white-space:pre-wrap">' + esc(doc.reason || '') + '</td></tr>' +
    (doc.note ? '<tr><th>備註</th><td colspan="5">' + esc(doc.note) + '</td></tr>' : '') + '</table>' +
    '<div style="height:6px"></div>' + sigRow(['申請人', '主管', '廠長/部長', '總經理'], o.approvals, o.sigs, Object.assign({ emp_id: doc.emp_id }, e), { appliedAt: doc.created_at }) +
    '<div class="note">狀態：' + esc(doc.status) + (o.month ? '　｜　本月加班（計入上限）' + o.month.cap + ' 小時，上限 ' + o.month.limit + ' 小時' : '') + '　｜　加班須事前申請，加班後確認實際時數。</div></div>';
  return wrap('加班申請單 ' + doc.no, body);
}

function itemTable(head, rows, cols, total, min) {
  let h = '<table><tr>' + head.map(x => '<th>' + x + '</th>').join('') + '</tr>';
  rows.forEach((r, i) => { h += '<tr><td class="c">' + (i + 1) + '</td>' + cols.map(k => '<td' + (/qty|price|amount/.test(k) ? ' class="r"' : '') + '>' + (/price|amount/.test(k) ? money(r[k]) : esc(r[k] == null ? '' : r[k])) + '</td>').join('') + '</tr>'; });
  for (let i = rows.length; i < (min || 6); i++) h += '<tr><td class="c">' + (i + 1) + '</td>' + cols.map(() => '<td>&nbsp;</td>').join('') + '</tr>';
  return h + '<tr><th colspan="' + (cols.length) + '" class="r">合計</th><td class="r"><b>' + money(total) + '</b></td></tr></table>';
}
function pr(doc, o) {
  const e = o.emp, items = o.items || [];
  const body = '<div class="page">' + (Number(doc.urgent) ? '<div class="stamp">急件</div>' : '') + '<h1>請購單</h1><div class="co">傑克電機股份有限公司</div>' +
    '<div class="meta"><span>單號：' + esc(doc.no) + (doc.erp_no ? '　鼎新：' + esc(doc.erp_no) : '') + '</span><span>請購日期：' + esc(d10(doc.created_at)) + '</span></div>' +
    '<table><tr><th>申請人</th><td>' + esc(e.name) + '</td><th>申請部門</th><td>' + esc(o.unit) + '</td></tr>' +
    '<tr><th>需求日期</th><td>' + esc(d10(doc.need_date)) + '</td><th>指定廠商</th><td>' + esc(doc.vendor || '') + '</td></tr>' +
    '<tr><th>請購事由</th><td colspan="3">' + esc(doc.reason || '') + '</td></tr>' +
    (doc.vendor ? '<tr><th>指定原因</th><td colspan="3">' + esc(doc.vendor_reason || '') + '</td></tr>' : '') +
    (Number(doc.urgent) ? '<tr><th>急件原因</th><td colspan="3">' + esc(doc.urgent_reason || '') + '</td></tr>' : '') + '</table><div style="height:6px"></div>' +
    itemTable(['#', '品名規格', '用途', '數量', '單位', '單價', '金額'], items.map(x => Object.assign({}, x, { name: (x.item_code ? x.item_code + ' ' : '') + x.name })), ['name', 'purpose', 'qty', 'unit', 'price'], doc.total) +
    (doc.note ? '<div class="note">備註：' + esc(doc.note) + '</div>' : '') + '<div style="height:6px"></div>' +
    sigRow(['申請人', '主管', '廠長/部長', '總經理', '總務'], o.approvals, o.sigs, Object.assign({ emp_id: doc.emp_id }, e), { appliedAt: doc.created_at, 總務: doc.ga_received_at }) +
    '<div class="note">' + (Number(doc.gm_required) ? '電腦設備或工廠生產設備，簽核至總經理。' : '依主管金額授權表簽核。') + '請購需求日期並非實際交期，以總務／採購與廠商訂購後的實際交貨日期為準。' +
    (Number(doc.urgent) ? '急件：總務／採購 1–3 個工作天內採購。' : '總務／採購 3–5 個工作天內採購。') + (doc.buyer_note ? '　採購說明：' + esc(doc.buyer_note) : '') + '</div></div>';
  return wrap('請購單 ' + doc.no, body);
}
function pay(doc, o) {
  const e = o.emp, items = o.items || [];
  const body = '<div class="page">' + (Number(doc.urgent) ? '<div class="stamp">急件</div>' : '') + '<h1>請款單</h1><div class="co">傑克電機股份有限公司</div>' +
    '<div class="meta"><span>單號：' + esc(doc.no) + (doc.pr_no ? '　請購單：' + esc(doc.pr_no) : '') + '</span><span>申請日期：' + esc(d10(doc.created_at)) + '</span></div>' +
    '<table><tr><th>申請人</th><td>' + esc(e.name) + '</td><th>申請部門</th><td>' + esc(o.unit) + '</td></tr>' +
    '<tr><th>請款廠商</th><td>' + esc(doc.payee || '') + '</td><th>付款方式</th><td>' + esc(doc.method || '') + '</td></tr>' +
    '<tr><th>請款目的</th><td colspan="3">' + esc(doc.purpose || '') + '</td></tr>' +
    (doc.bank_info ? '<tr><th>廠商資訊</th><td colspan="3">' + esc(doc.bank_info) + '</td></tr>' : '') + '</table><div style="height:6px"></div>' +
    itemTable(['#', '付款科目／明細', '數量', '單價', '發票號碼／收據', '金額'], items, ['detail', 'qty', 'price', 'invoice'], doc.total) +
    ((Number(doc.advance) || Number(doc.urgent)) ? '<table style="margin-top:6px"><tr><th style="width:18%">說明原因</th><td>' + (Number(doc.advance) ? '申請人先行代付：' + esc(doc.advance_reason || '') : '') + (Number(doc.urgent) ? (Number(doc.advance) ? '<br>' : '') + '急件：' + esc(doc.urgent_reason || '') : '') + '</td></tr></table>' : '') +
    '<div style="height:6px"></div>' +
    sigRow(['申請人', '主管', '廠長/部長', '總經理', '財務'], o.approvals, o.sigs, Object.assign({ emp_id: doc.emp_id }, e), { appliedAt: doc.created_at, 財務: doc.acc_received_at }) +
    '<div class="note">' + (Number(doc.urgent) ? '急件：會計當日 15:00 前收到並核對無誤，隔日匯款（遇假日順延）。' : '會計收到並核對無誤後，3–5 個工作天匯款。') + '資料不完整經會計退件，補齊後依補交日期重新計算匯款時間。' +
    (doc.expected_pay_on ? '　預計匯款日：' + esc(d10(doc.expected_pay_on)) : '') + (doc.paid_on ? '　付款日：' + esc(d10(doc.paid_on)) : '') + '</div></div>';
  return wrap('請款單 ' + doc.no, body);
}

function renderPrint(type, doc, o) { return type === 'leave' ? leave(doc, o) : type === 'ot' ? ot(doc, o) : type === 'pr' ? pr(doc, o) : type === 'pay' ? pay(doc, o) : trip(doc, o); }
module.exports = { renderPrint };
