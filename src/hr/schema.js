'use strict';
/**
 * 人資系統資料表（全部 hr_ 開頭）。
 *   - 一筆資料一列；欄位英文，中文寫在 COMMENT
 *   - 啟動時自動建表；之後在這裡加欄位，啟動時會自動補上（不會刪欄位）
 *   - MariaDB 10.1：有索引的 VARCHAR 不超過 191
 */
const V = n => 'VARCHAR(' + n + ') NULL';
const ID = 'VARCHAR(40) NULL';      // 員工編號、單位代碼
const T = 'TEXT NULL';
const I = 'INT NULL';
const D = 'DOUBLE NULL';
const DT = 'DATE NULL';
const TS = 'DATETIME NULL';
const B = 'TINYINT NOT NULL DEFAULT 0';

// 每張表：cols = [欄位, 型別, 中文]，idx = 要建索引的欄位（或 'unique:a,b'）
const TABLES = {
  hr_units: { name: '組織單位', cols: [
    ['code', 'VARCHAR(20) NOT NULL', '單位代碼'], ['name', V(60), '單位名稱'], ['parent_code', 'VARCHAR(20) NULL', '上層單位代碼'],
    ['level', V(10), '層級（部／課／組）'], ['manager_id', ID, '主管員工編號'], ['manager_name', V(60), '主管姓名（從專案系統帶入，對到人員後改用編號）'],
    ['sort', I, '排序'], ['enabled', 'TINYINT NOT NULL DEFAULT 1', '啟用']],
    idx: ['unique:code', 'parent_code'] },
  hr_employees: { name: '人員', cols: [
    ['emp_id', 'VARCHAR(40) NOT NULL', '員工編號'], ['name', V(60), '姓名'], ['unit_code', 'VARCHAR(20) NULL', '單位代碼'], ['title', V(60), '職稱'],
    ['grade', I, '職等（1–10）'], ['step', I, '職級'], ['supervisor_id', ID, '直屬主管員工編號'], ['join_date', DT, '到職日'], ['leave_date', DT, '離職日'],
    ['status', 'VARCHAR(10) NOT NULL DEFAULT \'在職\'', '在職狀態'], ['ext', V(20), '分機'], ['mobile', V(40), '手機'], ['email', V(120), '公司信箱'],
    ['emg_name', V(60), '緊急聯絡人'], ['emg_relation', V(20), '緊急聯絡人關係'], ['emg_phone', V(40), '緊急聯絡電話'], ['photo_file', I, '照片檔案編號'],
    ['admin_dept', V(60), '行政服務的部門（第一次登入帶入）'],
    ['staffing', 'VARCHAR(10) NOT NULL DEFAULT \'編制內\'', '編制（編制內／非編制：有支薪但不在公司員工編制，例如顧問費、非所屬人員）']],
    idx: ['unique:emp_id', 'unit_code', 'supervisor_id', 'status'] },
  hr_roles: { name: '系統角色', cols: [['emp_id', 'VARCHAR(40) NOT NULL', '員工編號'], ['role', 'VARCHAR(20) NOT NULL', '角色']],
    idx: ['unique:emp_id,role'] },
  hr_job_descriptions: { name: '職務說明書', cols: [
    ['emp_id', 'VARCHAR(40) NOT NULL', '員工編號'], ['goal', V(200), '一句話目標'], ['purpose', T, '職務目的'], ['duties', T, '主要職責（一行一項）'],
    ['authority', T, '權限'], ['erp', T, '鼎新負責作業（一行一項）'], ['iso', T, 'ISO 9001 責任'], ['kpi', T, '績效指標'],
    ['agent', V(200), '職務代理人'], ['subordinates', V(200), '管理部屬'], ['pending', T, '待確認事項'], ['version', V(40), '版本']],
    idx: ['unique:emp_id'] },
  hr_leave_types: { name: '假別', cols: [
    ['code', 'VARCHAR(20) NOT NULL', '代碼'], ['name', V(40), '名稱'], ['paid', V(20), '給薪（全薪／半薪／無薪）'], ['min_hours', D, '最小單位（小時）'],
    ['need_proof', B, '需附證明'], ['yearly_cap_hours', D, '年度上限（小時，空白不限）'], ['is_annual', B, '特休（扣特休天數）'], ['sort', I, '排序'], ['enabled', 'TINYINT NOT NULL DEFAULT 1', '啟用']],
    idx: ['unique:code'] },
  hr_leave_requests: { name: '請假申請', cols: [
    ['no', 'VARCHAR(20) NOT NULL', '單號'], ['emp_id', 'VARCHAR(40) NOT NULL', '員工編號'], ['type_code', 'VARCHAR(20) NOT NULL', '假別'],
    ['start_at', TS, '開始時間'], ['end_at', TS, '結束時間'], ['hours', D, '時數'], ['reason', T, '事由'], ['agent_id', ID, '代理人'],
    ['status', 'VARCHAR(10) NOT NULL', '狀態（草稿／簽核中／已核准／退回／已取消／預計）'], ['paper', B, '紙本已收'], ['file_id', I, '附件'],
    ['entered_by', ID, '登記人（人資補登時）']],
    idx: ['unique:no', 'emp_id', 'status', 'start_at'] },
  hr_leave_adjustments: { name: '特休調整', cols: [
    ['emp_id', 'VARCHAR(40) NOT NULL', '員工編號'], ['period_start', DT, '適用的特休年度起日'], ['days', D, '天數（可負）'], ['reason', V(200), '原因']],
    idx: ['emp_id'] },
  hr_reviews: { name: '考績', cols: [
    ['emp_id', 'VARCHAR(40) NOT NULL', '員工編號'], ['period', 'VARCHAR(10) NOT NULL', '期別（例 2026Q1）'], ['score', D, '分數'], ['rank', V(4), '等第'],
    ['comment', T, '主管意見'], ['improve', T, '改善建議'], ['self_note', T, '本人回饋'], ['reviewer_id', ID, '評核人'], ['status', V(10), '狀態'],
    ['score1', D, '直屬主管分數（占 80%）'], ['score2', D, '間接主管分數（占 20%）'], ['comment2', T, '間接主管意見'], ['reviewer2_id', ID, '間接主管']],
    idx: ['unique:emp_id,period', 'period'] },
  hr_trips: { name: '出差單', cols: [
    ['no', 'VARCHAR(20) NOT NULL', '單號'], ['kind', 'VARCHAR(20) NOT NULL', '種類（domestic／overseas_plan／overseas）'], ['emp_id', 'VARCHAR(40) NOT NULL', '申請人'],
    ['companions', V(200), '同行人員'], ['start_at', TS, '出差開始'], ['end_at', TS, '出差結束'], ['destination', V(200), '出差目的地'], ['route', V(200), '起訖地點'],
    ['summary', T, '工作紀要'], ['currency', V(10), '幣別'], ['est_amount', D, '預估費用'], ['granted_amount', D, '實際核發費用（總經理填）'], ['remain_amount', D, '剩餘金額'],
    ['total_twd', D, '總計（台幣）'], ['note', T, '備註'], ['late_reason', T, '逾期說明'], ['plan_no', V(20), '關聯的出差計畫單號'],
    ['status', 'VARCHAR(10) NOT NULL', '狀態'], ['ga_received_at', TS, '總務收件'], ['acc_received_at', TS, '會計收件'], ['paid_on', DT, '匯款／付款日'], ['urgent', B, '急件']],
    idx: ['unique:no', 'emp_id', 'status', 'kind'] },
  hr_trip_items: { name: '出差費用明細', cols: [
    ['trip_no', 'VARCHAR(20) NOT NULL', '出差單號'], ['category', V(30), '類別'], ['detail', V(200), '說明'], ['qty', D, '數量／公里數'],
    ['currency', V(10), '幣別'], ['amount', D, '金額（原幣）'], ['twd', D, '台幣'], ['receipt', V(60), '發票／收據號碼'], ['sort', I, '排序']],
    idx: ['trip_no'] },
  hr_approval_limits: { name: '主管金額授權', cols: [
    ['grade', 'INT NOT NULL', '職等'], ['title', V(30), '職稱'], ['per_txn', D, '單次'], ['per_month', D, '月'], ['per_year', D, '年'], ['enabled', B, '開放簽核']],
    idx: ['unique:grade'] },
  hr_approvals: { name: '簽核紀錄', cols: [
    ['doc_type', 'VARCHAR(20) NOT NULL', '單據種類'], ['doc_no', 'VARCHAR(20) NOT NULL', '單號'], ['seq', 'INT NOT NULL', '順序'], ['round', 'INT NOT NULL DEFAULT 1', '第幾次送出'],
    ['approver_id', 'VARCHAR(40) NOT NULL', '簽核人'], ['slot', V(20), '簽核欄（主管／廠長部長／總經理）'], ['amount', D, '金額（算額度用）'],
    ['result', 'VARCHAR(10) NOT NULL DEFAULT \'待簽\'', '結果（待簽／核准／退回／略過）'], ['comment', T, '意見'], ['acted_at', TS, '簽核時間']],
    idx: ['doc_type,doc_no', 'approver_id,result'] },
  hr_relatives: { name: '在職親屬', cols: [['emp_id', 'VARCHAR(40) NOT NULL', '員工編號'], ['relative_id', 'VARCHAR(40) NOT NULL', '親屬的員工編號'], ['relation', V(20), '對方是本人的什麼人（例：配偶、父母）'], ['note', V(200), '備註']],
    idx: ['unique:emp_id,relative_id', 'relative_id'] },
  hr_signatures: { name: '簽名檔', cols: [['emp_id', 'VARCHAR(40) NOT NULL', '員工編號'], ['file_id', 'INT NOT NULL', '檔案編號'], ['active', 'TINYINT NOT NULL DEFAULT 1', '使用中']],
    idx: ['emp_id'] },
  hr_announcements: { name: '公告', cols: [
    ['title', V(200), '標題'], ['body', T, '內容'], ['publisher', V(40), '發布單位'], ['pinned', B, '置頂'], ['publish_on', DT, '發布日'], ['expire_on', DT, '下架日'],
    ['need_ack', B, '需確認已讀'], ['notify_line', B, 'LINE 通知'], ['file_id', I, '附件']], idx: ['publish_on'] },
  hr_announcement_reads: { name: '公告已讀', cols: [['ann_id', 'INT NOT NULL', '公告編號'], ['emp_id', 'VARCHAR(40) NOT NULL', '員工編號']], idx: ['unique:ann_id,emp_id'] },
  hr_calendar: { name: '年行事曆', cols: [['day', 'DATE NOT NULL', '日期'], ['kind', V(10), '類別（假日／公司／人事）'], ['title', V(200), '內容'], ['workday', B, '補班日']], idx: ['day'] },
  hr_documents: { name: '規章與表單', cols: [
    ['category', V(40), '分類'], ['title', V(120), '名稱'], ['version', V(40), '版本'], ['effective_on', DT, '生效日'], ['file_id', I, '檔案'], ['latest', 'TINYINT NOT NULL DEFAULT 1', '最新版']],
    idx: ['category'] },
  hr_extensions: { name: '共用分機', cols: [['dept', V(60), '部門'], ['name', V(60), '名稱'], ['title', V(60), '說明'], ['ext', V(20), '分機'], ['sort', I, '排序']], idx: [] },
  /* ===== 行政服務：便當、場地（從 Apps Script 行政服務搬過來） ===== */
  hr_meal_types: { name: '便當種類', cols: [['name', 'VARCHAR(40) NOT NULL', '名稱'], ['guest', B, '高級便當（只有管理人員能登記）'], ['sort', 'INT', '排序'], ['enabled', B, '啟用']], idx: [] },
  hr_meal_orders: { name: '便當登記', cols: [
    ['day', 'DATE NOT NULL', '日期'], ['meal', 'VARCHAR(4) NOT NULL', '午餐／晚餐'], ['emp_id', 'VARCHAR(40)', '同仁（客人為空）'], ['guest_name', V(60), '客人說明'],
    ['type_id', 'INT', '便當種類'], ['qty', 'INT NOT NULL', '份數'], ['unit_code', V(40), '登記時的單位'], ['note', V(200), '備註']],
    idx: ['day,meal', 'emp_id'] },
  hr_rooms: { name: '場地', cols: [['name', 'VARCHAR(60) NOT NULL', '名稱'], ['location', V(100), '位置'], ['capacity', 'INT', '可容納人數'], ['note', V(300), '說明（設備等）'], ['sort', 'INT', '排序'], ['enabled', B, '啟用']], idx: [] },
  hr_room_bookings: { name: '場地預約', cols: [
    ['room_id', 'INT NOT NULL', '場地'], ['emp_id', 'VARCHAR(40) NOT NULL', '預約人'], ['start_at', 'DATETIME NOT NULL', '開始'], ['end_at', 'DATETIME NOT NULL', '結束'],
    ['purpose', V(200), '用途'], ['people', 'INT', '人數'], ['note', V(300), '備註'], ['status', 'VARCHAR(10) NOT NULL', '狀態（已預約／已取消）'], ['cancel_by', V(40), '取消人']],
    idx: ['room_id,start_at', 'emp_id', 'start_at'] },
  hr_settings: { name: '系統設定', cols: [['k', 'VARCHAR(60) NOT NULL', '設定'], ['v', T, '值']], idx: ['unique:k'] },
  hr_files: { name: '上傳檔案', cols: [['name', V(200), '檔名'], ['mime', V(100), '類型'], ['size', I, '大小'], ['path', V(300), '存放位置'], ['purpose', V(20), '用途'], ['text_content', 'MEDIUMTEXT', '抽出的文字（知識查詢用）'], ['text_at', TS, '抽文字的時間']], idx: [] },
  hr_overtime: { name: '加班單', cols: [
    ['no', 'VARCHAR(20) NOT NULL', '單號'], ['emp_id', 'VARCHAR(40) NOT NULL', '員工編號'], ['day', DT, '加班日期'], ['kind', V(10), '平日／休息日／國定假日'],
    ['plan_start', TS, '預計開始'], ['plan_end', TS, '預計結束'], ['plan_hours', D, '預計時數'],
    ['actual_start', TS, '實際開始'], ['actual_end', TS, '實際結束'], ['actual_hours', D, '實際時數（確認後）'], ['confirmed_at', TS, '確認實際時數的時間'],
    ['reason', T, '事由'], ['comp', B, '換補休（1）／領加班費（0）'], ['status', V(10), '簽核中／已核准／已完成／退回／已取消'],
    ['note', V(500), '備註'], ['paper', B, '紙本已收'], ['entered_by', ID, '代為登記的人資']],
    idx: ['unique:no', 'emp_id', 'day', 'status'] },
  hr_purchases: { name: '請購單', cols: [
    ['no', 'VARCHAR(20) NOT NULL', '單號'], ['emp_id', 'VARCHAR(40) NOT NULL', '申請人'], ['need_date', DT, '需求日期'], ['reason', T, '請購事由'],
    ['vendor', V(120), '指定廠商'], ['vendor_reason', T, '指定廠商原因'], ['urgent', B, '急件'], ['urgent_reason', T, '急件原因'], ['gm_required', B, '電腦或生產設備（簽到總經理）'],
    ['note', T, '備註'], ['total', D, '合計'], ['status', V(10), '草稿／簽核中／已核准／已收件／已完成／退回／已取消'],
    ['ga_received_at', TS, '總務收件時間'], ['ga_id', ID, '總務收件人'], ['purchased_at', TS, '採購完成時間'], ['buyer_id', ID, '採購人'], ['buyer_note', T, '採購／總務說明'],
    ['erp_no', V(40), '鼎新請購單號（之後串鼎新用）'],
    ['rejected_by', ID, '總務退件人'], ['self_buy', B, '申請人自行購買'], ['self_check', V(10), '本人購買權限：額度內／超出／無權限'], ['self_reason', T, '自行購買原因']],
    idx: ['unique:no', 'emp_id', 'status'] },
  hr_purchase_items: { name: '請購明細', cols: [
    ['pr_no', 'VARCHAR(20) NOT NULL', '請購單號'], ['item_code', V(40), '鼎新品號（之後串鼎新用）'], ['name', V(200), '品名規格'], ['purpose', V(200), '用途'],
    ['qty', D, '數量'], ['unit', V(10), '單位'], ['price', D, '單價'], ['amount', D, '金額'], ['sort', I, '順序']],
    idx: ['pr_no'] },
  hr_payments: { name: '請款單', cols: [
    ['no', 'VARCHAR(20) NOT NULL', '單號'], ['emp_id', 'VARCHAR(40) NOT NULL', '申請人'], ['payee', V(120), '請款廠商／收款人'], ['purpose', T, '請款目的'],
    ['method', V(10), '付款方式（現金／匯款／支票）'], ['bank_info', V(500), '廠商名稱、匯款銀行、帳號'], ['pr_no', V(20), '對應請購單號'],
    ['basis', V(10), '請款依據（請購／代墊／固定）'], ['over_amount', D, '超出請購／需求單核准金額'], ['advance', B, '申請人先行代付'], ['advance_reason', T, '代付原因'], ['urgent', B, '急件'], ['urgent_reason', T, '急件原因'], ['note', T, '備註'], ['total', D, '合計'],
    ['status', V(10), '草稿／簽核中／已核准／已收件／已付款／退回／已取消'], ['acc_received_at', TS, '會計收件時間'], ['acc_id', ID, '會計收件人'],
    ['expected_pay_on', DT, '預計匯款日'], ['paid_on', DT, '付款日'], ['pay_note', V(500), '財務說明'], ['paid_by', ID, '登記付款人'], ['paid_at', TS, '登記付款時間'],
    ['self_check', V(10), '代墊人購買權限：額度內／超出／無權限'], ['rejected_by', ID, '退件人']],
    idx: ['unique:no', 'emp_id', 'status', 'pr_no'] },
  hr_payment_items: { name: '請款明細', cols: [
    ['pay_no', 'VARCHAR(20) NOT NULL', '請款單號'], ['detail', V(200), '付款科目／明細'], ['qty', D, '數量'], ['price', D, '單價'], ['amount', D, '金額'], ['invoice', V(60), '發票號碼／收據'], ['sort', I, '順序']],
    idx: ['pay_no'] },
  hr_notices: { name: '個人通知', cols: [['emp_id', 'VARCHAR(40) NOT NULL', '收通知的人'], ['title', V(200), '標題'], ['body', V(500), '內容'], ['link', V(120), '連結（頁面）'], ['read_at', TS, '已讀時間']],
    idx: ['emp_id,read_at'] },
  hr_doc_files: { name: '單據附件', cols: [['doc_type', 'VARCHAR(10) NOT NULL', '單據種類'], ['doc_no', 'VARCHAR(20) NOT NULL', '單號'], ['file_id', 'INT NOT NULL', '檔案編號']],
    idx: ['doc_type,doc_no'] },
  hr_pay_items: { name: '薪資項目', cols: [
    ['code', 'VARCHAR(20) NOT NULL', '代碼'], ['name', V(40), '名稱'], ['kind', 'VARCHAR(10) NOT NULL DEFAULT \'earn\'', 'earn 加項／deduct 扣項'],
    ['taxable', B, '應稅'], ['ot_base', B, '計入加班費、請假扣款的時薪基數'], ['sort', I, '排序'], ['enabled', 'TINYINT NOT NULL DEFAULT 1', '啟用']],
    idx: ['unique:code'] },
  hr_emp_pay: { name: '每人薪資設定（含歷史）', cols: [
    ['emp_id', 'VARCHAR(40) NOT NULL', '員工編號'], ['item_code', 'VARCHAR(20) NOT NULL', '薪資項目'], ['amount', D, '每月金額'], ['effective_on', 'DATE NOT NULL', '生效日']],
    idx: ['emp_id,item_code,effective_on'] },
  hr_payroll: { name: '每月薪資', cols: [
    ['ym', 'VARCHAR(7) NOT NULL', '年月'], ['status', V(10), '草稿／已發布'], ['pay_date', DT, '發薪日'], ['note', V(500), '備註'], ['published_at', TS, '發布時間'], ['published_by', ID, '發布人'],
    ['trial', 'TINYINT NOT NULL DEFAULT 0', '試行（同仁看得到，但標示實際發放以紙本為準）']],
    idx: ['unique:ym'] },
  hr_payslips: { name: '薪資條', cols: [
    ['ym', 'VARCHAR(7) NOT NULL', '年月'], ['emp_id', 'VARCHAR(40) NOT NULL', '員工編號'], ['lines', T, '明細（JSON）'], ['manual', T, '手動加減項（JSON）'],
    ['gross', D, '應發'], ['deduct', D, '應扣'], ['net', D, '實發'], ['hourly', D, '時薪'], ['note', V(500), '備註']],
    idx: ['unique:ym,emp_id', 'emp_id'] },
  hr_accounts: { name: '登入帳號（人資系統自己的帳密）', cols: [
    ['emp_id', 'VARCHAR(40) NOT NULL', '員工編號'], ['pw_hash', V(200), '密碼雜湊（scrypt，不存明碼）'], ['enabled', 'TINYINT NOT NULL DEFAULT 1', '啟用'],
    ['failed', 'INT NOT NULL DEFAULT 0', '連續登入失敗次數'], ['locked_until', TS, '鎖定到'], ['last_login_at', TS, '最後登入時間'], ['pw_changed_at', TS, '密碼設定時間']],
    idx: ['unique:emp_id'] },
  hr_sessions: { name: '登入狀態', cols: [
    ['token_hash', 'VARCHAR(64) NOT NULL', '登入代碼雜湊'], ['emp_id', 'VARCHAR(40) NOT NULL', '員工編號'], ['expires_at', TS, '到期時間'], ['ip', V(60), '登入位址']],
    idx: ['unique:token_hash', 'emp_id'] },
  hr_account_requests: { name: '帳號申請', cols: [
    ['emp_id', ID, '工號（申請人填，可空白）'], ['name', V(60), '姓名'], ['dept', V(60), '部門'], ['title', V(60), '職稱'], ['join_date', DT, '到職日'],
    ['mobile', V(40), '手機'], ['note', V(500), '說明'], ['pw_hash', V(200), '申請人設定的密碼（雜湊）'], ['status', 'VARCHAR(10) NOT NULL DEFAULT \'待審\'', '待審／核准／駁回'],
    ['reviewer_id', ID, '審核人'], ['reviewed_at', TS, '審核時間'], ['result_note', V(500), '審核說明'], ['final_emp_id', ID, '核准後的工號'], ['ip', V(60), '申請位址']],
    idx: ['status', 'emp_id'] },
  hr_audit_log: { name: '操作紀錄', cols: [['emp_id', ID, '員工編號'], ['action', V(40), '動作'], ['target', V(100), '對象'], ['detail', T, '內容摘要']], idx: ['emp_id', 'created_at'] }
};

const COMMON = [
  ['created_at', 'DATETIME NULL', '建立時間'], ['updated_at', 'DATETIME NULL', '修改時間'], ['updated_by', 'VARCHAR(40) NULL', '修改人']
];

const q = s => '`' + String(s).replace(/`/g, '``') + '`';

async function ensureSchema(pool, log) {
  for (const [tbl, def] of Object.entries(TABLES)) {
    const cols = def.cols.concat(COMMON);
    const [ex] = await pool.query('SELECT COLUMN_NAME AS c FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [tbl]);
    if (!ex.length) {
      const parts = ['`id` INT NOT NULL AUTO_INCREMENT PRIMARY KEY'].concat(cols.map(([c, t, zh]) => q(c) + ' ' + t + ' COMMENT ' + pool.escape(zh)));
      (def.idx || []).forEach(ix => {
        const uniq = ix.startsWith('unique:'), list = (uniq ? ix.slice(7) : ix).split(',');
        parts.push((uniq ? 'UNIQUE KEY ' : 'KEY ') + q('ix_' + list.join('_')) + ' (' + list.map(q).join(',') + ')');
      });
      await pool.query('CREATE TABLE ' + q(tbl) + ' (' + parts.join(', ') + ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT=' + pool.escape(def.name));
      log('人資系統：建立資料表 ' + tbl + '（' + def.name + '）');
      continue;
    }
    const have = new Set(ex.map(r => r.c));
    for (const [c, t, zh] of cols) {
      if (have.has(c)) continue;
      await pool.query('ALTER TABLE ' + q(tbl) + ' ADD COLUMN ' + q(c) + ' ' + t + ' COMMENT ' + pool.escape(zh));
      log('人資系統：' + tbl + ' 新增欄位 ' + c);
    }
  }
}

module.exports = { TABLES, ensureSchema };
