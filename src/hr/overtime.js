'use strict';
/**
 * 加班計算（勞基法第 24、32、39 條）
 *   類別：平日（含補班日）、休息日（週六）、國定假日（行事曆的假日）；例假（週日）原則上不得加班
 *   費率級距（只算時數，金額等薪資上線再算）：
 *     平日：前 2 小時 ×4/3、第 3–4 小時 ×5/3（一天加班最多 4 小時）
 *     休息日：前 2 小時 ×4/3、第 3–8 小時 ×5/3、第 9–12 小時 ×8/3
 *     國定假日：8 小時內加給 1 日工資（照給）；第 9–10 小時 ×4/3、第 11–12 小時 ×5/3
 *   每月上限（hr_settings.ot_month_cap，預設 46）：平日、休息日都算；國定假日 8 小時內不算
 */
const { addDays } = require('./core');

const hm = s => { const m = /(\d{1,2}):(\d{2})/.exec(String(s || '')); return m ? +m[1] * 60 + +m[2] : null; };
const dow = d => new Date(String(d).slice(0, 10) + 'T00:00:00Z').getUTCDay();

/** 某天是哪種加班：cal = [{day, kind, workday}] */
function otKind(day, cal) {
  day = String(day).slice(0, 10);
  const es = (cal || []).filter(c => String(c.day).slice(0, 10) === day);
  if (es.some(c => Number(c.workday))) return '平日';
  if (es.some(c => c.kind === '假日')) return '國定假日';
  const w = dow(day);
  if (w === 6) return '休息日';
  if (w === 0) return '例假';
  return '平日';
}

/** 加班時數：開始、結束（同一天或跨到隔天凌晨），扣掉跟午休重疊的部分，再依最小單位無條件捨去 */
function otHours(startAt, endAt, settings) {
  const s = String(startAt).replace('T', ' '), e = String(endAt).replace('T', ' ');
  if (!(e > s)) return 0;
  const d0 = s.slice(0, 10), d1 = e.slice(0, 10);
  if (d1 !== d0 && d1 !== addDays(d0, 1)) return -1;   // 最多跨到隔天
  const a = hm(s.slice(11)), b = hm(e.slice(11)) + (d1 !== d0 ? 1440 : 0);
  let mins = b - a;
  const ls = hm(settings.lunch_start) ?? 720, le = hm(settings.lunch_end) ?? 780;
  mins -= Math.max(0, Math.min(b, le) - Math.max(a, ls));
  const unit = Math.round((Number(settings.ot_unit) || 0.5) * 60);
  return Math.floor(mins / unit) * unit / 60;
}

/** 依類別拆成費率級距（小時） */
function otTiers(kind, h) {
  h = Number(h) || 0;
  const take = (from, to) => Math.max(0, Math.min(h, to) - from);
  if (kind === '休息日') return { r134: take(0, 2), r167: take(2, 8), r267: take(8, 12) };
  if (kind === '國定假日') return { holiday8: take(0, 8), r134: take(8, 10), r167: take(10, 12) };
  return { r134: take(0, 2), r167: take(2, 4) };
}
/** 算進每月上限的時數 */
const capHours = (kind, h) => kind === '國定假日' ? Math.max(0, (Number(h) || 0) - 8) : (Number(h) || 0);
/** 一天最多可以加幾小時 */
const dayMax = kind => kind === '平日' ? 4 : 12;

module.exports = { otKind, otHours, otTiers, capHours, dayMax };
