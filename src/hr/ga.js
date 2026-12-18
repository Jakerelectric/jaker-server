'use strict';
/**
 * 行政服務（從 Apps Script 行政服務搬過來）：第一批 便當登記、場地借用
 *
 * 便當：每天午餐、晚餐；過了截止時間（系統設定）一般人就不能改；只統計份數、不算錢。
 *   - 每位同仁登記自己的；單位主管可以幫自己單位（含下層單位）的同仁登記
 *   - 管理人員（總務、系統管理員、人資）可以幫任何人登記、截止後補登，也能登記客人的份數
 *   - 「高級便當」（給客人）只有管理人員能選；主管和客人吃一樣的時，管理人員可以把同仁設成高級便當
 * 場地：選場地和時段預約，同一場地時段不能重疊；本人或管理人員可以取消；不再同步 Google 行事曆。
 */
module.exports = function gaApi(h) {
  const { sql, one, fail, S, num, clip, nowStr, todayStr, addDays, audit, settingsGet } = h;
  const MEALS = ['午餐', '晚餐'];
  const isMgr = c => c.admin || c.ga || c.hr;   // 行政管理人員
  const dateOk = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) ? String(d) : null;
  const nowHM = () => nowStr().slice(11, 16);

  /** 主管可以登記的人：自己單位以及下層單位的同仁（人員的直屬主管是自己的也算） */
  function myTeam(c) {
    const org = c.org, me = c.me.id, codes = new Set();
    for (const u of org.units.values()) if (org.unitManager(u.code) === me) codes.add(u.code);
    let grow = true;
    while (grow) { grow = false; for (const u of org.units.values()) if (u.parent_code && codes.has(u.parent_code) && !codes.has(u.code)) { codes.add(u.code); grow = true; } }
    const out = [];
    for (const e of org.emps.values()) {
      if (e.status === '離職' || e.emp_id === me) continue;
      if (codes.has(e.unit_code) || org.bossOf(e.emp_id) === me) out.push(e.emp_id);
    }
    return out;
  }
  const active = c => Array.from(c.org.emps.values()).filter(e => e.status !== '離職' && e.staffing !== '非編制');   // 非編制（只支薪）不列在便當名單
  const unitName = (c, code) => { const u = c.org.units.get(code); return u ? u.name : ''; };
  // 所屬的「部」（便當畫面依部門分組用）；董事會、總經理室算同一組
  const deptName = (c, code) => { const d = c.org.deptOf(code), u = d && c.org.units.get(d); return u ? u.name : '總經理室'; };
  const deptSort = (c, code) => { const d = c.org.deptOf(code), u = d && c.org.units.get(d); return u ? Number(u.sort) || 0 : -1; };

  async function mealCutoff() {
    const st = await settingsGet();
    return { 午餐: st.meal_cutoff_lunch || '09:30', 晚餐: st.meal_cutoff_dinner || '15:00' };
  }
  /** 這一餐現在還能不能由一般人登記 */
  async function open(day, meal) {
    const t = todayStr(); if (day > t) return true; if (day < t) return false;
    return nowHM() < (await mealCutoff())[meal];
  }

  const api = {
    /* ===== 便當 ===== */
    async mealDay(c, a) {
      const day = dateOk(a.day) || todayStr();
      const types = await sql('SELECT id, name, guest FROM hr_meal_types WHERE enabled=1 ORDER BY sort, id');
      const rows = await sql('SELECT * FROM hr_meal_orders WHERE day=? ORDER BY meal, id', [day]);
      const mgr = isMgr(c), team = myTeam(c), cut = await mealCutoff();
      const canEdit = new Set(mgr ? active(c).map(e => e.emp_id) : [c.me.id].concat(team));
      const people = active(c).filter(e => canEdit.has(e.emp_id)).map(e => ({ emp_id: e.emp_id, name: e.name, unit: unitName(c, e.unit_code), unit_code: e.unit_code, dept: deptName(c, e.unit_code), dsort: deptSort(c, e.unit_code) }))
        .sort((x, y) => (x.emp_id === c.me.id ? -1 : y.emp_id === c.me.id ? 1 : 0) || String(x.unit).localeCompare(String(y.unit), 'zh-Hant') || String(x.emp_id).localeCompare(String(y.emp_id)));
      const mine = rows.filter(r => !r.emp_id ? mgr : canEdit.has(r.emp_id)).map(r => Object.assign(r, { name: r.emp_id ? ((c.org.emp(r.emp_id) || {}).name || r.emp_id) : '' }));
      // 統計：每餐各種類份數、各單位份數（大家都看得到份數，名單只看得到自己能登記的人）
      const sum = {}; for (const m of MEALS) sum[m] = { total: 0, byType: {}, byUnit: {} };
      for (const r of rows) {
        const s = sum[r.meal]; if (!s) continue; const q = Number(r.qty) || 0, tn = (types.find(t => t.id === r.type_id) || {}).name || '一般';
        s.total += q; s.byType[tn] = (s.byType[tn] || 0) + q;
        const un = r.emp_id ? unitName(c, r.unit_code) || '（未分單位）' : '客人'; s.byUnit[un] = (s.byUnit[un] || 0) + q;
      }
      return { day, today: todayStr(), now: nowHM(), cutoff: cut, open: { 午餐: await open(day, '午餐'), 晚餐: await open(day, '晚餐') },
        types, people, orders: mine, sum, mgr, isLead: team.length > 0, myDept: deptName(c, (c.org.emp(c.me.id) || {}).unit_code), myUnit: unitName(c, (c.org.emp(c.me.id) || {}).unit_code) };
    },
    /** 一次存一個人一天的午餐／晚餐勾選：{ day, emp_id, meals: { 午餐: type_id|null, 晚餐: type_id|null } } */
    async mealSet(c, a) {
      const day = dateOk(a.day); if (!day) fail('日期不對。');
      const id = S(a.emp_id) || c.me.id, e = c.org.emp(id); if (!e || e.status === '離職') fail('找不到這位同仁。');
      const mgr = isMgr(c);
      if (!(id === c.me.id || mgr || myTeam(c).includes(id))) fail('你只能登記自己或自己單位同仁的便當。');
      if (!mgr && day < todayStr()) fail('不能登記過去的日期。');
      const types = await sql('SELECT id, name, guest FROM hr_meal_types WHERE enabled=1');
      for (const m of MEALS) {
        if (!a.meals || !(m in a.meals)) continue;
        const want = a.meals[m] == null || a.meals[m] === '' || a.meals[m] === false ? null : Number(a.meals[m]);
        const cur = await one('SELECT * FROM hr_meal_orders WHERE day=? AND meal=? AND emp_id=?', [day, m, id]);
        if ((cur ? cur.type_id : null) === want || (!cur && want === null)) continue;
        if (!mgr && !(await open(day, m))) fail(m + '已經過了截止時間（' + (await mealCutoff())[m] + '），要改請找總務。');
        if (want !== null) {
          const t = types.find(x => x.id === want); if (!t) fail('便當種類不對。');
          if (Number(t.guest) && !mgr) fail('「' + t.name + '」只有管理人員能登記。');
          if (cur && Number((types.find(x => x.id === cur.type_id) || {}).guest) && !mgr) fail('這份已被管理人員設成高級便當，要改請找總務。');
        } else if (cur && Number((types.find(x => x.id === cur.type_id) || {}).guest) && !mgr) fail('這份已被管理人員設成高級便當，要取消請找總務。');
        if (cur) await sql('DELETE FROM hr_meal_orders WHERE id=?', [cur.id]);
        if (want !== null) await sql('INSERT INTO hr_meal_orders (day,meal,emp_id,type_id,qty,unit_code,created_at,updated_at,updated_by) VALUES (?,?,?,?,1,?,?,?,?)', [day, m, id, want, e.unit_code || null, nowStr(), nowStr(), c.me.id]);
      }
      return api.mealDay(c, { day });
    },
    /** 客人便當（管理人員）：新增或刪除一筆份數 */
    async mealGuest(c, a) {
      if (!isMgr(c)) fail('只有管理人員可以登記客人便當。');
      if (a.remove) { await sql('DELETE FROM hr_meal_orders WHERE id=? AND emp_id IS NULL', [num(a.remove)]); return api.mealDay(c, { day: a.day }); }
      const day = dateOk(a.day), meal = S(a.meal), qty = Math.round(num(a.qty));
      if (!day || !MEALS.includes(meal)) fail('日期或餐別不對。'); if (!(qty > 0 && qty <= 200)) fail('份數請填 1–200。');
      const t = await one('SELECT id FROM hr_meal_types WHERE id=? AND enabled=1', [num(a.type_id)]); if (!t) fail('請選便當種類。');
      await sql('INSERT INTO hr_meal_orders (day,meal,emp_id,guest_name,type_id,qty,note,created_at,updated_at,updated_by) VALUES (?,?,NULL,?,?,?,?,?,?,?)',
        [day, meal, clip(a.guest_name, 60) || '客人', t.id, qty, clip(a.note, 200) || null, nowStr(), nowStr(), c.me.id]);
      audit(c.me.id, '登記客人便當', day + ' ' + meal, qty + ' 份');
      return api.mealDay(c, { day });
    },
    /** 便當設定（管理人員）：種類、截止時間 */
    async mealTypes(c) { return { types: await sql('SELECT * FROM hr_meal_types ORDER BY sort, id'), cutoff: await mealCutoff(), mgr: isMgr(c) }; },
    async mealTypeSave(c, a) {
      if (!isMgr(c)) fail('只有管理人員可以設定便當。');
      const f = [clip(a.name, 40), a.guest ? 1 : 0, Math.round(num(a.sort)) || 0, a.enabled === false ? 0 : 1];
      if (!f[0]) fail('請填便當名稱。');
      if (a.id) await sql('UPDATE hr_meal_types SET name=?, guest=?, sort=?, enabled=?, updated_at=?, updated_by=? WHERE id=?', f.concat([nowStr(), c.me.id, num(a.id)]));
      else await sql('INSERT INTO hr_meal_types (name,guest,sort,enabled,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?,?)', f.concat([nowStr(), nowStr(), c.me.id]));
      return api.mealTypes(c);
    },
    async mealCutoffSave(c, a) {
      if (!isMgr(c)) fail('只有管理人員可以設定截止時間。');
      for (const [k, v] of [['meal_cutoff_lunch', a.lunch], ['meal_cutoff_dinner', a.dinner]]) {
        if (!/^\d{2}:\d{2}$/.test(S(v))) fail('時間格式請用 09:30。');
        await sql('INSERT INTO hr_settings (k,v,created_at,updated_at,updated_by) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v), updated_at=VALUES(updated_at), updated_by=VALUES(updated_by)', [k, S(v), nowStr(), nowStr(), c.me.id]);
      }
      return api.mealTypes(c);
    },
    /** 便當統計（管理人員）：一段期間每天的份數，給總務對帳 */
    async mealReport(c, a) {
      if (!isMgr(c)) fail('只有管理人員可以看統計。');
      const from = dateOk(a.from) || todayStr().slice(0, 8) + '01', to = dateOk(a.to) || todayStr();
      const rows = await sql('SELECT DATE_FORMAT(o.day, \'%Y-%m-%d\') AS day, o.meal, t.name AS type, SUM(o.qty) AS qty FROM hr_meal_orders o LEFT JOIN hr_meal_types t ON t.id=o.type_id WHERE o.day BETWEEN ? AND ? GROUP BY o.day, o.meal, t.name ORDER BY o.day, o.meal, t.name', [from, to]);
      return { from, to, rows };
    },

    /* ===== 場地 ===== */
    async roomData(c, a) {
      const day = dateOk(a.day) || todayStr(), days = Math.min(14, Math.max(1, num(a.days) || 1));
      const rooms = await sql('SELECT * FROM hr_rooms WHERE enabled=1 OR ? ORDER BY sort, id', [isMgr(c) ? 1 : 0]);
      const end = addDays(day, days);
      const bk = await sql("SELECT b.*, DATE_FORMAT(b.start_at,'%Y-%m-%d %H:%i') AS s, DATE_FORMAT(b.end_at,'%Y-%m-%d %H:%i') AS e FROM hr_room_bookings b WHERE b.status='已預約' AND b.start_at < ? AND b.end_at > ? ORDER BY b.start_at", [end + ' 00:00:00', day + ' 00:00:00']);
      const mine = await sql("SELECT b.*, r.name AS room, DATE_FORMAT(b.start_at,'%Y-%m-%d %H:%i') AS s, DATE_FORMAT(b.end_at,'%Y-%m-%d %H:%i') AS e FROM hr_room_bookings b JOIN hr_rooms r ON r.id=b.room_id WHERE b.emp_id=? AND b.status='已預約' AND b.end_at >= ? ORDER BY b.start_at LIMIT 50", [c.me.id, nowStr()]);
      const nm = id => ((c.org.emp(id) || {}).name || id);
      return { day, days, rooms, mgr: isMgr(c), me: c.me.id,
        bookings: bk.map(b => ({ id: b.id, room_id: b.room_id, s: b.s, e: b.e, purpose: b.purpose, people: b.people, who: nm(b.emp_id), mine: b.emp_id === c.me.id, unit: unitName(c, (c.org.emp(b.emp_id) || {}).unit_code) })),
        mine: mine.map(b => ({ id: b.id, room: b.room, s: b.s, e: b.e, purpose: b.purpose })) };
    },
    async roomBook(c, a) {
      const room = await one('SELECT * FROM hr_rooms WHERE id=? AND enabled=1', [num(a.room_id)]); if (!room) fail('請選場地。');
      const s = S(a.start_at).replace('T', ' ').slice(0, 16), e = S(a.end_at).replace('T', ' ').slice(0, 16);
      if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s) || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(e)) fail('請填開始和結束時間。');
      if (e <= s) fail('結束時間要晚於開始時間。');
      if (s < nowStr().slice(0, 16) && !isMgr(c)) fail('不能預約已經過去的時間。');
      if (s.slice(0, 10) > addDays(todayStr(), 180)) fail('最多只能預約半年內。');
      if (!S(a.purpose)) fail('請填用途。');
      const clash = await one("SELECT b.*, DATE_FORMAT(b.start_at,'%H:%i') AS s, DATE_FORMAT(b.end_at,'%H:%i') AS e FROM hr_room_bookings b WHERE room_id=? AND status='已預約' AND start_at < ? AND end_at > ? LIMIT 1", [room.id, e + ':00', s + ':00']);
      if (clash) fail(room.name + ' 在 ' + clash.s + '–' + clash.e + ' 已經被' + ((c.org.emp(clash.emp_id) || {}).name || '') + '預約（' + (clash.purpose || '') + '）。');
      await sql("INSERT INTO hr_room_bookings (room_id,emp_id,start_at,end_at,purpose,people,note,status,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,'已預約',?,?,?)",
        [room.id, c.me.id, s + ':00', e + ':00', clip(a.purpose, 200), Math.round(num(a.people)) || null, clip(a.note, 300) || null, nowStr(), nowStr(), c.me.id]);
      return api.roomData(c, { day: s.slice(0, 10), days: a.days });
    },
    async roomCancel(c, a) {
      const b = await one('SELECT * FROM hr_room_bookings WHERE id=?', [num(a.id)]); if (!b) fail('找不到這筆預約。');
      if (b.emp_id !== c.me.id && !isMgr(c)) fail('只能取消自己的預約。');
      await sql("UPDATE hr_room_bookings SET status='已取消', cancel_by=?, updated_at=?, updated_by=? WHERE id=?", [c.me.id, nowStr(), c.me.id, b.id]);
      if (b.emp_id !== c.me.id) { audit(c.me.id, '取消他人場地預約', 'room ' + b.id, S(a.reason)); if (h.notify) await h.notify(b.emp_id, '你的場地預約被取消了', '取消人：' + ((c.org.emp(c.me.id) || {}).name || '') + (S(a.reason) ? '；原因：' + S(a.reason).slice(0, 200) : ''), 'ga/room'); }
      return api.roomData(c, { day: a.day, days: a.days });
    },
    async roomSave(c, a) {
      if (!isMgr(c)) fail('只有管理人員可以設定場地。');
      const f = [clip(a.name, 60), clip(a.location, 100) || null, Math.round(num(a.capacity)) || null, clip(a.note, 300) || null, Math.round(num(a.sort)) || 0, a.enabled === false ? 0 : 1];
      if (!f[0]) fail('請填場地名稱。');
      if (a.id) await sql('UPDATE hr_rooms SET name=?, location=?, capacity=?, note=?, sort=?, enabled=?, updated_at=?, updated_by=? WHERE id=?', f.concat([nowStr(), c.me.id, num(a.id)]));
      else await sql('INSERT INTO hr_rooms (name,location,capacity,note,sort,enabled,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,?,?)', f.concat([nowStr(), nowStr(), c.me.id]));
      return api.roomData(c, { day: a.day });
    }
  };
  return api;
};
