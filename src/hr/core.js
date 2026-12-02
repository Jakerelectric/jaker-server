'use strict';
/**
 * 人資系統的共用工具：資料庫、時間、組織關係、簽核路線、特休計算。
 */
const mysql = require('mysql2/promise');

function createPool(db) {
  const pool = mysql.createPool({
    host: db.DB_HOST || '127.0.0.1', port: Number(db.DB_PORT || 3306), user: db.DB_USER, password: db.DB_PASSWORD, database: db.DB_NAME,
    charset: 'utf8mb4', connectionLimit: 6, dateStrings: true, multipleStatements: false
  });
  // 嚴格模式：放不下的資料直接報錯，不會被偷偷截斷
  pool.pool.on('connection', c => { c.query("SET SESSION sql_mode = 'STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION'"); c.query("SET time_zone = '+08:00'"); });
  return pool;
}

/* ---------- 時間（一律台灣時間字串） ---------- */
const tw = d => new Date((d ? new Date(d) : new Date()).getTime() + 8 * 3600e3);
const nowStr = () => tw().toISOString().slice(0, 19).replace('T', ' ');
const todayStr = () => tw().toISOString().slice(0, 10);
const pad = n => String(n).padStart(2, '0');
/** 'YYYY-MM-DD' → UTC 午夜的 Date（只拿來算日期） */
const day = s => new Date(String(s).slice(0, 10) + 'T00:00:00Z');
const dayStr = d => d.toISOString().slice(0, 10);
const addDays = (s, n) => { const d = day(s); d.setUTCDate(d.getUTCDate() + n); return dayStr(d); };
function addMonths(s, n) {
  const d = day(s), y = d.getUTCFullYear(), m = d.getUTCMonth() + n, dd = d.getUTCDate();
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return dayStr(new Date(Date.UTC(y, m, Math.min(dd, last))));
}
const hm = s => { const m = /^(\d{1,2}):(\d{2})/.exec(String(s || '')); return m ? +m[1] * 60 + +m[2] : null; };

/* ---------- 特休（勞基法第 38 條，週年制：依到職日） ---------- */
/** 滿 years 年（≥1）那一年的特休天數 */
function annualDaysFor(years) {
  if (years < 2) return 7;
  if (years < 3) return 10;
  if (years < 5) return 14;
  if (years < 10) return 15;
  return Math.min(30, 15 + (years - 9));
}
/**
 * 某一天所在的特休年度：{start, end(不含), days}
 *   滿 6 個月未滿 1 年：3 天（到職滿半年那天起算到滿一年）
 *   之後每到到職週年重算
 */
function annualPeriod(joinDate, onDate) {
  if (!joinDate) return null;
  const on = String(onDate || todayStr()).slice(0, 10);
  const half = addMonths(joinDate, 6), one = addMonths(joinDate, 12);
  if (on < half) return { start: joinDate, end: half, days: 0, label: '到職未滿半年' };
  if (on < one) return { start: half, end: one, days: 3, label: '滿半年未滿一年' };
  let y = 1;
  while (addMonths(joinDate, 12 * (y + 1)) <= on) y++;
  return { start: addMonths(joinDate, 12 * y), end: addMonths(joinDate, 12 * (y + 1)), days: annualDaysFor(y), label: '第 ' + y + ' 年' };
}
function seniority(joinDate, onDate) {
  if (!joinDate) return null;
  const a = day(joinDate), b = day(onDate || todayStr());
  let m = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth());
  if (b.getUTCDate() < a.getUTCDate()) m--;
  return Math.max(0, m);
}

/* ---------- 請假時數：依上班時間、扣午休、跳過假日 ---------- */
/**
 * settings: {work_start:'08:00', work_end:'17:00', lunch_start:'12:00', lunch_end:'13:00'}
 * holidays: Set('YYYY-MM-DD')（假日）；workdays: Set（補班日）
 */
function leaveHours(startAt, endAt, settings, holidays, workdays) {
  const ws = hm(settings.work_start) ?? 480, we = hm(settings.work_end) ?? 1020, ls = hm(settings.lunch_start) ?? 720, le = hm(settings.lunch_end) ?? 780;
  const s = String(startAt).replace('T', ' '), e = String(endAt).replace('T', ' ');
  if (!(e > s)) return 0;
  let total = 0;
  for (let d = s.slice(0, 10); d <= e.slice(0, 10); d = addDays(d, 1)) {
    const wd = day(d).getUTCDay();
    const isWork = workdays.has(d) || (wd !== 0 && wd !== 6 && !holidays.has(d));
    if (!isWork) continue;
    const a = Math.max(ws, d === s.slice(0, 10) ? hm(s.slice(11)) : ws), b = Math.min(we, d === e.slice(0, 10) ? hm(e.slice(11)) : we);
    if (b <= a) continue;
    let mins = b - a;
    mins -= Math.max(0, Math.min(b, le) - Math.max(a, ls));   // 扣掉午休
    total += mins;
  }
  return Math.round(total / 60 * 100) / 100;
}

/* ---------- 單號：前置字＋年月日＋3 碼流水號 ---------- */
async function nextNo(pool, table, prefix) {
  const base = prefix + todayStr().replace(/-/g, '');
  const [[r]] = await pool.query('SELECT MAX(`no`) AS m FROM `' + table + '` WHERE `no` LIKE ?', [base + '%']);
  const n = r && r.m ? Number(String(r.m).slice(base.length)) + 1 : 1;
  return base + String(n).padStart(3, '0');
}

module.exports = { createPool, nowStr, todayStr, addDays, addMonths, annualPeriod, seniority, leaveHours, nextNo, pad, hm };
