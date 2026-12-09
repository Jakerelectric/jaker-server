'use strict';
/** 第一次啟動時填入的預設資料（只在表是空的時候） */
const { nowStr } = require('./core');

const LEAVE_TYPES = [
  // 代碼, 名稱, 給薪, 年度上限(小時), 需證明, 特休
  ['annual', '特休', '全薪', null, 0, 1],
  ['personal', '事假', '無薪', 14 * 8, 0, 0],
  ['family', '家庭照顧假', '無薪', 7 * 8, 0, 0],
  ['sick', '普通傷病假', '半薪', 30 * 8, 1, 0],
  ['menstrual', '生理假', '半薪', null, 0, 0],
  ['official', '公假', '全薪', null, 1, 0],
  ['marriage', '婚假', '全薪', 8 * 8, 1, 0],
  ['funeral', '喪假', '全薪', null, 1, 0],
  ['injury', '公傷病假', '全薪', null, 1, 0],
  ['maternity', '產假', '依法', null, 1, 0],
  ['paternity', '陪產檢及陪產假', '全薪', 7 * 8, 1, 0],
  ['comp', '補休', '全薪', null, 0, 0]
];
// 主管金額授權表（2026-12 修正版）
const LIMITS = [
  [10, '總經理', 100000, 2000000, 24000000, 1], [9, '部長', 50000, 1000000, 12000000, 1], [8, '次長', 10000, 200000, 2400000, 1],
  [7, '課長', 3000, 60000, 720000, 1], [6, '副課長', 2000, 40000, 480000, 1], [5, '組長', 1500, 30000, 360000, 1], [4, '副組長', 1000, 20000, 240000, 1],
  [3, '高級技術員', 0, 0, 0, 0], [2, '中階技術員', 0, 0, 0, 0], [1, '初階技術員', 0, 0, 0, 0]
];
const SETTINGS = { work_start: '08:00', work_end: '17:00', lunch_start: '12:00', lunch_end: '13:00', day_hours: '8', ann_publishers: '總經理室、人資、總務、福委會', ot_month_cap: '46', ot_unit: '0.5' };

const PAY_ITEMS = [
  // 代碼, 名稱, 加／扣, 應稅, 計入時薪基數
  ['base', '本薪', 'earn', 1, 1], ['meal', '伙食津貼', 'earn', 0, 1], ['duty', '職務加給', 'earn', 1, 1], ['skill', '技術津貼', 'earn', 1, 1],
  ['attend', '全勤獎金', 'earn', 1, 0], ['other_e', '其他加給', 'earn', 1, 0],
  ['labor', '勞保費', 'deduct', 0, 0], ['health', '健保費', 'deduct', 0, 0], ['pension', '勞退自提', 'deduct', 0, 0], ['tax', '所得稅', 'deduct', 0, 0],
  ['welfare', '福利金', 'deduct', 0, 0], ['other_d', '其他扣款', 'deduct', 0, 0]
];
async function seed(pool, log) {
  const now = nowStr();
  const empty = async t => { const [[r]] = await pool.query('SELECT COUNT(*) AS n FROM `' + t + '`'); return !r.n; };
  if (await empty('hr_meal_types')) {   // 行政：便當種類（總務可在「行政 → 設定」修改）
    for (const [n, g, i] of [['一般便當', 0, 1], ['素食便當', 0, 2], ['高級便當', 1, 9]])
      await pool.query('INSERT INTO hr_meal_types (name,guest,sort,enabled,created_at) VALUES (?,?,?,1,?)', [n, g, i, now]);
  }
  if (await empty('hr_leave_types')) {
    for (const [i, x] of LEAVE_TYPES.entries())
      await pool.query('INSERT INTO hr_leave_types (code,name,paid,min_hours,need_proof,yearly_cap_hours,is_annual,sort,enabled,created_at) VALUES (?,?,?,?,?,?,?,?,1,?)',
        [x[0], x[1], x[2], 1, x[4], x[3], x[5], i + 1, now]);
    log('人資系統：已建立預設假別');
  }
  if (await empty('hr_approval_limits')) {
    for (const x of LIMITS) await pool.query('INSERT INTO hr_approval_limits (grade,title,per_txn,per_month,per_year,enabled,created_at) VALUES (?,?,?,?,?,?,?)', x.concat([now]));
    log('人資系統：已建立主管金額授權表');
  }
  if (await empty('hr_pay_items')) {
    for (const [i, x] of PAY_ITEMS.entries()) await pool.query('INSERT INTO hr_pay_items (code,name,kind,taxable,ot_base,sort,enabled,created_at) VALUES (?,?,?,?,?,?,1,?)', [x[0], x[1], x[2], x[3], x[4], i + 1, now]);
    log('人資系統：已建立預設薪資項目');
  }
  for (const [k, v] of Object.entries(SETTINGS)) await pool.query('INSERT IGNORE INTO hr_settings (k,v,created_at) VALUES (?,?,?)', [k, v, now]);
  // 組織：從專案系統的單位表複製一次（人資系統之後是主檔）
  if (await empty('hr_units')) {
    try {
      const [t] = await pool.query("SHOW TABLES LIKE 'pm_units'");
      if (t.length) {
        const [rows] = await pool.query('SELECT * FROM pm_units');
        const byName = new Map(rows.map(r => [String(r.name || '').trim(), String(r.code || '').trim().toUpperCase()]));
        let n = 0;
        for (const [i, r] of rows.entries()) {
          const code = String(r.code || '').trim().toUpperCase(); if (!code) continue;
          const parent = byName.get(String(r.parent || '').trim()) || null, name = String(r.name || '').trim();
          const level = !parent ? '部' : /組$/.test(name) ? '組' : '課';
          await pool.query('INSERT IGNORE INTO hr_units (code,name,parent_code,level,manager_name,sort,enabled,created_at) VALUES (?,?,?,?,?,?,?,?)',
            [code, name, parent, level, String(r.manager || '').trim() || null, i + 1, String(r.enabled) === '否' ? 0 : 1, now]);
          n++;
        }
        log('人資系統：已從專案系統複製 ' + n + ' 個單位');
      }
    } catch (e) { log('人資系統：複製專案系統單位失敗（可在人資系統自行建立）', e); }
  }
}

module.exports = { seed, LIMITS };
