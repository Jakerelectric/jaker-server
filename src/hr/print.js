'use strict';
/** 列印用紙本：版面照現行 Excel 表單，核准過的關卡貼上簽名檔 */
const fs = require('fs'), path = require('path');
// 品牌：Logo、英文 Oswald 字體（依 CIS 規範：主色藍 #0064F3、英文 Oswald、中文黑體）
const BRAND = path.join(__dirname, '..', '..', 'public', 'hr', 'brand');
const b64 = f => { try { return fs.readFileSync(path.join(BRAND, f)).toString('base64'); } catch (e) { return ''; } };
const LOGO = b64('logo.png'), OSWALD = b64('Oswald-Medium.ttf');
const EN = { '請假單': 'LEAVE APPLICATION', '加班申請單': 'OVERTIME APPLICATION', '請款單': 'PAYMENT REQUEST', '請購／需求單': 'PURCHASE / REQUEST FORM',
  '國內出差費用申請單': 'DOMESTIC TRAVEL EXPENSE', '國外出差費用申請單': 'OVERSEAS TRAVEL EXPENSE', '國外出差計畫審核表': 'OVERSEAS TRAVEL PLAN' };
/** 頁首：左邊公司 Logo、右邊單據名稱（中＋英），下方藍線（同信紙範本） */
const brandHead = zh => '<div class="bh">' + (LOGO ? '<img class="logo" src="data:image/png;base64,' + LOGO + '" alt="傑克電機股份有限公司 JAKER ELECTRIC CO., LTD.">' : '<b>傑克電機股份有限公司</b>') +
  '<div class="tt"><div class="zh">' + zh + '</div><div class="en">' + (EN[zh] || '') + '</div></div></div>';
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => (n == null || n === '' ? '' : Math.round(Number(n)).toLocaleString('en-US'));
const d10 = s => String(s || '').slice(0, 10), d16 = s => String(s || '').slice(0, 16);

const CSS = `
*{box-sizing:border-box}body{font-family:"Noto Sans TC","Microsoft JhengHei","微軟正黑體","PingFang TC",sans-serif;color:#1a1a1a;margin:0;background:#eee;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.bh{display:flex;align-items:flex-end;justify-content:space-between;gap:10mm;border-bottom:2px solid #0064F3;padding-bottom:3mm;margin-bottom:5mm}.bh .logo{height:13mm;width:auto;display:block}
.bh .tt{text-align:right}.bh .zh{font-size:24px;font-weight:700;letter-spacing:4px;line-height:1.2}.bh .en{font-family:"Oswald","Arial Narrow",sans-serif;font-weight:500;font-size:11px;letter-spacing:2px;color:#0064F3}
.foot{margin-top:5mm;padding-top:2mm;border-top:.5px solid #c9cdd3;font-size:9.5px;color:#6B7280;display:flex;justify-content:space-between}.foot .co{font-family:"Oswald","Noto Sans TC",sans-serif;letter-spacing:.5px}
.page{width:210mm;min-height:148mm;margin:10px auto;background:#fff;padding:12mm 12mm 10mm;position:relative}
h1{font-size:20px;text-align:center;margin:0 0 2px;letter-spacing:6px}.co{text-align:center;font-size:13px;margin-bottom:8px}
.meta{display:flex;justify-content:space-between;font-size:12px;margin:6px 0}
table{width:100%;border-collapse:collapse;font-size:13px}td,th{border:1px solid #000;padding:5px 6px;vertical-align:middle}th{background:#eef4fe;font-weight:600;white-space:nowrap}
.r{text-align:right}.c{text-align:center}.sig td{height:22mm;text-align:center;vertical-align:bottom;padding:2px}.sig th{width:16.6%}
.sig img{max-width:100%;max-height:14mm;display:block;margin:0 auto}.sig .when{font-size:10px;color:#333}
.stamp{position:absolute;top:13mm;right:62mm;background:#fff;border:3px solid #c00;color:#c00;font-size:22px;font-weight:700;padding:2px 10px;transform:rotate(-8deg)}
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
  const font = OSWALD ? '@font-face{font-family:"Oswald";font-weight:500;src:url(data:font/ttf;base64,' + OSWALD + ') format("truetype")}' : '';
  return '<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><title>' + esc(title) + '</title><style>' + font + CSS + '</style></head><body>' +
    '<div class="bar"><button onclick="print()">列印</button></div>' + (body.includes('class="foot"') ? body : body.replace(/<\/div>$/, '<div class="foot"><span class="co">傑克電機股份有限公司　JAKER ELECTRIC CO., LTD.</span><span></span></div></div>')) + '</body></html>';
}

function leave(doc, o) {
  const e = o.emp, t = o.type || {};
  const body = '<div class="page">' + brandHead('請假單') +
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
  const body = '<div class="page">' + (doc.urgent ? '<div class="stamp">急件</div>' : '') + brandHead(esc(TRIP_TITLE[doc.kind])) +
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
  const body = '<div class="page">' + brandHead('加班申請單') +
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

/* ===== 請購單、請款單：照現行 Excel 表單的版面 ===== */
const XCSS = `
.xf{font-size:13.5px}
.xf h1{font-size:30px;letter-spacing:2px;margin:0 0 10px;font-weight:700}
.xf table{font-size:14px}.xf td{border:1px solid #000;padding:3px 6px;height:8.2mm}
.xf .hd td{border:1px solid #000}.xf .lb{white-space:nowrap}
.xf .it th{background:#fff;font-weight:400;text-align:center;border:1px solid #000}
.xf .it td.n{text-align:center;width:6%}.xf .it td.m{text-align:right;white-space:nowrap}.xf .it td.c{text-align:center}
.xf .it td.cur::before{content:"$";float:left}
.xf .tot td{border:none}.xf .tot td.m{border-bottom:3px double #000}
.xf .rmk{font-size:12.5px;line-height:1.7;margin:10px 0 0 6%}.xf .rmk b{display:block;margin-bottom:2px}
.xf .why{font-weight:700;font-size:13px;margin:8px 0 0 6%;min-height:22mm;white-space:pre-wrap}
.xf .sg{margin-top:4mm;border:none}.xf .sg td{border:none;height:16mm;vertical-align:bottom;padding:2px 6px;width:33%}
.xf .sg .s{display:inline-block;vertical-align:bottom;min-width:30mm}.xf .sg img{height:12mm;width:auto;max-width:40mm;display:block}
.xf .sg .w{font-size:9px;color:#444;display:block}.xf .rej{color:#c00;font-size:11px}
.xf .sub{font-size:11px;color:#333}`;
/** 某個簽核欄位（主管／廠長/部長／總經理）的簽名：可能不只一位主管 */
function slotSig(slot, o) {
  const a = (o.approvals || []).filter(x => x.slot === slot && x.result !== '略過');
  return a.map(x => x.result === '核准'
    ? '<span class="s">' + (o.sigs[x.approver_id] ? '<img src="' + o.sigs[x.approver_id] + '" alt="">' : esc(x.approver_name)) + '<span class="w">' + esc(d16(x.acted_at)) + '</span></span>'
    : x.result === '退回' ? '<span class="rej">' + esc(x.approver_name) + ' 退回：' + esc(x.comment || '') + '</span>' : '<span class="w">' + esc(x.approver_name) + '（待簽）</span>').join(' ');
}
const personSig = (id, name, when, o) => !id ? '' : '<span class="s">' + (o.sigs[id] ? '<img src="' + o.sigs[id] + '" alt="">' : esc(name || '')) + (when ? '<span class="w">' + esc(d16(when)) + '</span>' : '') + '</span>';
const ymd = s => s ? d10(s).replace(/-/g, '/') : '';
function rows10(items, render, cols) {
  const n = Math.max(10, items.length); let h = '';
  for (let i = 0; i < n; i++) h += '<tr><td class="n">' + (i + 1) + '</td>' + (items[i] ? render(items[i]) : '<td></td>'.repeat(cols)) + '</tr>';
  return h;
}
function pay(doc, o) {
  const e = o.emp, items = o.items || [], urgent = Number(doc.urgent);
  const why = [Number(doc.advance) ? '申請人先行代付：' + (doc.advance_reason || '') : '', urgent ? '急件：' + (doc.urgent_reason || '') : '', doc.bank_info ? '廠商資訊：' + doc.bank_info : '', doc.self_check && doc.self_check !== '額度內' ? '代墊金額' + (doc.self_check === '超出' ? '超出代墊人本人購買額度' : '：代墊人沒有購買額度') + '，經主管同意' : '', doc.pr_no ? '請購／需求單號：' + doc.pr_no + (Number(doc.over_amount) > 0 ? '（超出核准金額 $' + money(doc.over_amount) + '，已依金額授權簽核）' : '') : doc.basis === '固定' ? '固定費用（財務直接請款）' : '未先請購：急件代墊，事後補請購', doc.note || '', doc.pay_note || ''].filter(Boolean).join('\n');
  const rmk = urgent
    ? ['此請款單需由單位主管（組長/課長）說明急件原因，當日15:00前收到請款單核對無誤後，於隔日匯款，如遇假日則順延至下一個上班日匯款。', '付款方式請填寫：現金、匯款、支票。', '請提供完整的廠商資訊（廠商名稱、匯款銀行、帳號）', '如有上述資料不完整經會計部門退件，待補齊資料繳交後，需按照補交日期重新計算匯款時間。']
    : ['收到請款單核對無誤後，於3-5個工作天匯款，急單貨款需填寫急件單。', '付款方式請填寫：現金、匯款、支票。', '請提供完整的廠商資訊（廠商名稱、匯款銀行、帳號）', '如申請人已經先行代付貨款給廠商，需再下方說明原因填寫並附上發票或收據，經單位主管（組長/課長）確認無誤後繳交請款單。', '如有上述資料不完整經會計部門退件，待補齊資料繳交後，需按照補交日期重新計算匯款時間。'];
  const body = '<div class="page xf">' + (urgent ? '<div class="stamp">急件</div>' : '') + brandHead('請款單') +
    '<table class="hd"><colgroup><col style="width:62%"><col></colgroup>' +
    '<tr><td>申請日期:' + esc(ymd(doc.created_at)) + '</td><td>申請人：' + esc(e.name) + '</td></tr>' +
    '<tr><td>請款廠商:' + esc(doc.payee || '') + '</td><td>申請部門:' + esc(o.unit) + '</td></tr>' +
    '<tr><td>請款目的:' + esc(doc.purpose || '') + '</td><td>付款方式:' + esc(doc.method || '') + '</td></tr></table>' +
    '<table class="it" style="border-top:none"><colgroup><col style="width:5%"><col style="width:30%"><col style="width:9%"><col style="width:12%"><col style="width:14%"><col style="width:17%"><col style="width:13%"></colgroup>' +
    '<tr><th></th><th>付款科目/明細</th><th>數量</th><th>單價</th><th>金額</th><th>發票號碼/收據</th><th>匯款日期</th></tr>' +
    rows10(items, x => '<td>' + esc(x.detail) + '</td><td class="c">' + esc(x.qty == null ? '' : x.qty) + '</td><td class="m' + (x.price != null ? ' cur' : '') + '">' + money(x.price) + '</td><td class="m cur">' + money(x.amount) + '</td><td class="c">' + esc(x.invoice || '') + '</td><td class="c">' + esc(ymd(doc.paid_on)) + '</td>', 6) +
    '<tr class="tot"><td colspan="4" class="r">合計：</td><td class="m cur">' + money(doc.total) + '</td><td colspan="2"></td></tr></table>' +
    '<div class="rmk"><b>備註事項:</b>' + rmk.map((t, i) => (i + 1) + '. ' + esc(t)).join('<br>') + '</div>' +
    '<div class="why">說明原因：' + esc(why) + '</div>' +
    '<table class="sg"><tr><td>申請人:' + personSig(doc.emp_id, e.name, doc.created_at, o) + '</td><td>財務:' + personSig(doc.acc_id, o.accName, null, o) + '</td><td>會計收件日期:' + esc(ymd(doc.acc_received_at)) +
      (doc.expected_pay_on ? '<span class="sub"><br>預計匯款日 ' + esc(ymd(doc.expected_pay_on)) + '</span>' : '') + (doc.paid_by ? '<span class="sub"><br>付款登記：' + esc(o.paidName || '') + ' ' + esc(ymd(doc.paid_at)) + '</span>' : '') + '</td></tr>' +
    '<tr><td>主管:' + slotSig('主管', o) + '</td><td>' + (urgent ? '廠長/部長:' : '部長:') + slotSig('廠長/部長', o) + '</td><td>總經理:' + slotSig('總經理', o) + '</td></tr></table>' +
    '<div class="foot"><span class="co">傑克電機股份有限公司　JAKER ELECTRIC CO., LTD.</span><span>單號 ' + esc(doc.no) + '　狀態：' + esc(doc.status) + '</span></div></div>';
  return wrap('請款單 ' + doc.no, body).replace('</style>', XCSS + '</style>');
}
function pr(doc, o) {
  const e = o.emp, items = o.items || [], urgent = Number(doc.urgent);
  const note = [doc.vendor ? '指定廠商原因：' + (doc.vendor_reason || '') : '', urgent ? '急件原因：' + (doc.urgent_reason || '') : '', Number(doc.gm_required) ? '電腦設備／生產設備，簽核至總經理' : '', Number(doc.self_buy) ? '申請人自行購買' + (doc.self_check === '超出' ? '（超出本人購買額度，經主管同意）：' + (doc.self_reason || '') : doc.self_check === '無權限' ? '（無購買額度，經主管指定）：' + (doc.self_reason || '') : '（本人額度內）') : '', doc.note || '', doc.buyer_note ? '採購說明：' + doc.buyer_note : ''].filter(Boolean).join('；');
  const rmk = urgent
    ? ['請購單統一交由總務分類處理。', '此請購單需由單位主管（組長/課長）說明急件原因，經確認請購資料無誤，總務/採購需再1-3個工作天內進行採購事宜，如需要多家廠商報價比價，則不再此限。', '請購需求日期填寫並非實際交期，需依照總務/採購與廠商訂購後實際交貨日期為準。', '此單急件需自行購買時，按照主管授權金額權限，呈報給不同主管簽核完成後購買，並在填寫請款單時連同此筆請購單一併繳交給會計處理。', '如請購單資料不完整經總務/採購退件，待補齊資料繳交後，需按照補交日期重新計算採購交期。']
    : ['請購單統一交由總務分類處理。', '各單位生產常用耗材（如：手套、口罩、紙張．．．等）用品，請自行管理庫存並提前提出申請採購。', '請購單收件後，經確認請購資料無誤，總務/採購需再3-5個工作天內進行採購事宜，如需要多家廠商報價比價，則不再此限。', '請購需求日期填寫並非實際交期，需依照總務/採購與廠商訂購後實際交貨日期為準。', '如請購單資料不完整經總務/採購退件，待補齊資料繳交後，需按照補交日期重新計算採購交期。'];
  const body = '<div class="page xf">' + (urgent ? '<div class="stamp">急件</div>' : '') + brandHead('請購／需求單') +
    '<table class="hd"><colgroup><col style="width:52%"><col></colgroup>' +
    '<tr><td>請購日期:' + esc(ymd(doc.created_at)) + '</td><td>申請人：' + esc(e.name) + '</td></tr>' +
    '<tr><td>需求日期:' + esc(ymd(doc.need_date)) + '</td><td>申請部門:' + esc(o.unit) + '</td></tr>' +
    '<tr><td>請購事由:' + esc(doc.reason || '') + '</td><td>指定廠商:' + esc(doc.vendor || '') + '</td></tr></table>' +
    '<table class="it" style="border-top:none"><colgroup><col style="width:5%"><col style="width:33%"><col style="width:17%"><col style="width:10%"><col style="width:8%"><col style="width:12%"><col style="width:15%"></colgroup>' +
    '<tr><th></th><th>品名規格</th><th>用途</th><th>數量</th><th>單位</th><th>單價</th><th>金額</th></tr>' +
    rows10(items, x => '<td>' + esc((x.item_code ? x.item_code + ' ' : '') + x.name) + '</td><td>' + esc(x.purpose || '') + '</td><td class="c">' + esc(x.qty == null ? '' : x.qty) + '</td><td class="c">' + esc(x.unit || '') + '</td><td class="m' + (x.price != null ? ' cur' : '') + '">' + money(x.price) + '</td><td class="m cur">' + money(x.amount) + '</td>', 6) +
    '<tr><td colspan="6" class="r">合計</td><td class="m cur">' + money(doc.total) + '</td></tr>' +
    '<tr><td colspan="7" style="font-size:15px;height:10mm">備註:' + esc(note) + '</td></tr></table>' +
    '<div class="rmk"><b>備註事項:</b>' + rmk.map((t, i) => (i + 1) + '. ' + esc(t)).join('<br>') + '</div>' +
    '<table class="sg" style="margin-top:8mm"><tr><td>申請人:' + personSig(doc.emp_id, e.name, doc.created_at, o) + '</td><td>總務:' + personSig(doc.ga_id, o.gaName, null, o) + '<br>採購:' + personSig(doc.buyer_id, o.buyerName, doc.purchased_at, o) + '</td><td>總務收件日期:' + esc(ymd(doc.ga_received_at)) + '</td></tr>' +
    '<tr><td>主管:' + slotSig('主管', o) + '</td><td>廠長/部長:' + slotSig('廠長/部長', o) + '</td><td>總經理:' + slotSig('總經理', o) + '</td></tr></table>' +
    '<div class="foot"><span class="co">傑克電機股份有限公司　JAKER ELECTRIC CO., LTD.</span><span>單號 ' + esc(doc.no) + (doc.erp_no ? '　鼎新 ' + esc(doc.erp_no) : '') + '　狀態：' + esc(doc.status) + '</span></div></div>';
  return wrap('請購需求單 ' + doc.no, body).replace('</style>', XCSS + '</style>');
}

function renderPrint(type, doc, o) { return type === 'leave' ? leave(doc, o) : type === 'ot' ? ot(doc, o) : type === 'pr' ? pr(doc, o) : type === 'pay' ? pay(doc, o) : trip(doc, o); }
module.exports = { renderPrint };
