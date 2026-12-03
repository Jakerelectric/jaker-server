'use strict';
/**
 * 組織關係：誰是誰的主管、看得到誰、簽核路線。
 * 每個請求讀一次人員與單位（表很小），建成 Org 物件來查。
 */
const ROLES = ['系統管理員', '總經理', '人資主管', '人資', '總務', '財務', '採購', '薪資管理'];

class Org {
  constructor(emps, units, roles, limits) {
    this.emps = new Map(emps.map(e => [e.emp_id, e]));
    this.byName = new Map(); emps.forEach(e => { if (e.name && !this.byName.has(e.name)) this.byName.set(e.name, e.emp_id); });
    this.units = new Map(units.map(u => [u.code, u]));
    this.roles = new Map(); roles.forEach(r => { if (!this.roles.has(r.emp_id)) this.roles.set(r.emp_id, new Set()); this.roles.get(r.emp_id).add(r.role); });
    this.limits = new Map(limits.map(l => [Number(l.grade), l]));
  }
  emp(id) { return this.emps.get(id) || null; }
  has(id, role) { const s = this.roles.get(id); return !!(s && s.has(role)); }
  rolesOf(id) { return Array.from(this.roles.get(id) || []); }
  gmId() { for (const [id, s] of this.roles) if (s.has('總經理')) return id; return null; }
  unitManager(code) {
    const u = this.units.get(code); if (!u) return null;
    if (u.manager_id && this.emps.has(u.manager_id)) return u.manager_id;
    if (u.manager_name && this.byName.has(u.manager_name)) return this.byName.get(u.manager_name);
    return null;
  }
  /** 直屬主管：人員的「直屬主管」欄 → 沒填就找所屬單位主管（不是自己）→ 再往上層單位找 → 最後是總經理 */
  bossOf(id) {
    const e = this.emp(id); if (!e) return null;
    if (e.supervisor_id && e.supervisor_id !== id && this.emps.has(e.supervisor_id)) return e.supervisor_id;
    let code = e.unit_code, guard = 0;
    while (code && guard++ < 10) {
      const m = this.unitManager(code);
      if (m && m !== id) return m;
      const u = this.units.get(code); code = u ? u.parent_code : null;
    }
    const gm = this.gmId();
    return gm && gm !== id ? gm : null;
  }
  /** 從直屬主管一路往上 */
  chain(id) {
    const out = [], seen = new Set([id]);
    let cur = this.bossOf(id);
    while (cur && !seen.has(cur) && out.length < 12) { out.push(cur); seen.add(cur); cur = this.bossOf(cur); }
    return out;
  }
  /** 所屬的「部」：往上找到最上層、但不算「董事會」那一層 */
  deptOf(code) {
    let last = null, guard = 0;
    while (code && guard++ < 10) {
      const u = this.units.get(code); if (!u) break;
      if (u.level === '董事會') break;
      last = code; code = u.parent_code;
    }
    return last;
  }
  isTopDept(u) { if (u.level === '董事會') return false; const p = u.parent_code && this.units.get(u.parent_code); return !p || p.level === '董事會'; }
  /** 所屬「部」的主管 */
  deptHead(id) {
    const e = this.emp(id); if (!e) return null;
    const d = this.deptOf(e.unit_code);
    return d ? this.unitManager(d) : null;
  }
  /** viewer 是 target 的什麼人：self／gm／hr／boss／none */
  relation(viewer, target) {
    if (viewer === target) return 'self';
    if (this.has(viewer, '總經理')) return 'gm';
    if (this.has(viewer, '人資主管') || this.has(viewer, '人資')) return 'hr';
    if (this.chain(target).includes(viewer)) return 'boss';
    return 'none';
  }
  isManagerLevel(id) {
    const e = this.emp(id); if (!e) return false;
    if (Number(e.grade) >= 8) return true;
    for (const u of this.units.values()) if (this.isTopDept(u) && this.unitManager(u.code) === id) return true;
    return false;
  }
  /** 紙本上的簽核欄 */
  slotOf(id) {
    if (this.has(id, '總經理')) return '總經理';
    return this.isManagerLevel(id) ? '廠長/部長' : '主管';
  }
  limitOf(id) {
    const e = this.emp(id); if (!e) return null;
    if (this.has(id, '總經理')) { const l = this.limits.get(10); return l || { per_txn: Infinity, per_month: Infinity, per_year: Infinity, enabled: 1 }; }
    const l = this.limits.get(Number(e.grade));
    return l && Number(l.enabled) ? l : null;
  }
}

/**
 * 簽核路線
 *   kind = 'leave'：直屬主管；請假 ≥ 3 天（24 小時）再加部門主管
 *   kind = 'amount'：依金額套用授權表，到第一位額度夠的主管停（每位都要簽）；職等 1–3 跳過
 *   kind = 'gm'：一路簽到總經理
 * usage(id) → {month, year} 該主管這個月／今年已核准的金額
 */
function route(org, applicant, kind, opt) {
  opt = opt || {};
  const chain = org.chain(applicant), gm = org.gmId();
  if (org.has(applicant, '總經理')) return [{ approver: applicant, slot: '總經理', self: true, final: true }];
  const steps = [];
  if (kind === 'leave') {
    if (chain[0]) steps.push(chain[0]);
    if (opt.hours >= 24) { const h = org.deptHead(applicant); if (h && h !== applicant && !steps.includes(h)) steps.push(h); }
    return steps.map((id, i) => ({ approver: id, slot: org.slotOf(id), final: i === steps.length - 1 }));
  }
  if (kind === 'gm') {
    for (const id of chain) { steps.push(id); if (id === gm) break; }
    if (gm && !steps.includes(gm)) steps.push(gm);
    return steps.map((id, i) => ({ approver: id, slot: org.slotOf(id), final: i === steps.length - 1 }));
  }
  // 金額
  const amt = Number(opt.amount) || 0, use = opt.usage || (() => ({ month: 0, year: 0 }));
  const out = [];
  for (const id of chain) {
    const lim = org.limitOf(id);
    if (!lim) continue;   // 技術員等不開放簽核
    out.push({ approver: id, slot: org.slotOf(id) });
    const u = use(id);
    if (amt <= Number(lim.per_txn) && u.month + amt <= Number(lim.per_month) && u.year + amt <= Number(lim.per_year)) break;
  }
  if (!out.length && gm) out.push({ approver: gm, slot: '總經理' });
  out[out.length - 1].final = true;
  return out;
}

module.exports = { Org, route, ROLES };
