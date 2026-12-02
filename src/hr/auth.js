'use strict';
/**
 * 人資系統自己的帳號密碼（不再透過行政服務）
 *   - 人資資料裡有這個工號：本人用「工號＋到職日」第一次設定密碼
 *   - 沒有這個工號：送出帳號申請，人資或系統管理員核准
 *   - 忘記密碼：人資或系統管理員「重設密碼」後，本人再用工號＋到職日重新設定
 *   - 密碼用 scrypt 加鹽雜湊，不存明碼；登入代碼只存雜湊
 *   - 防亂猜：同一帳號連續錯 5 次鎖 15 分鐘；同一位址 15 分鐘內最多 20 次嘗試
 */
const crypto = require('crypto');

const SESSION_DAYS = 30;
const WEAK = new Set(['123456', '1234567', '12345678', '123456789', '000000', '111111', '888888', '666666', 'password', 'qwerty', 'abc123', 'jaker', 'jaker123']);

function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(String(pw), salt, 32, { N: 16384, r: 8, p: 1 });
  return 'scrypt$16384$' + salt.toString('base64') + '$' + h.toString('base64');
}
function verifyPw(pw, stored) {
  const m = /^scrypt\$(\d+)\$([^$]+)\$([^$]+)$/.exec(String(stored || ''));
  if (!m) return false;
  const want = Buffer.from(m[3], 'base64');
  const got = crypto.scryptSync(String(pw), Buffer.from(m[2], 'base64'), want.length, { N: Number(m[1]), r: 8, p: 1 });
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
function pwProblem(pw, empId) {
  pw = String(pw || '');
  if (pw.length < 6) return '密碼至少要 6 個字。';
  if (pw.length > 64) return '密碼太長（最多 64 個字）。';
  if (pw.toLowerCase() === String(empId || '').toLowerCase()) return '密碼不能跟工號一樣。';
  if (WEAK.has(pw.toLowerCase()) || /^(.)\1+$/.test(pw)) return '這個密碼太容易被猜到，請換一個。';
  return '';
}
const sha = t => crypto.createHash('sha256').update(String(t)).digest('hex');

function createAuth({ pool, nowStr, addDays, log, bootAdmins }) {
  const sql = (q, p) => pool.query(q, p).then(r => r[0]);
  const one = async (q, p) => (await sql(q, p))[0] || null;

  // 防亂猜（記在記憶體，重新啟動就清掉）
  const hits = new Map();
  function tooMany(key, max) {
    const now = Date.now(), arr = (hits.get(key) || []).filter(t => now - t < 15 * 60e3);
    hits.set(key, arr);
    if (hits.size > 5000) hits.clear();
    return arr.length >= max;
  }
  const hit = key => { const a = hits.get(key) || []; a.push(Date.now()); hits.set(key, a); };

  async function newSession(empId, ip) {
    const token = crypto.randomBytes(32).toString('base64url');
    const exp = addDays(nowStr().slice(0, 10), SESSION_DAYS) + nowStr().slice(10);
    await sql('INSERT INTO hr_sessions (token_hash,emp_id,expires_at,ip,created_at) VALUES (?,?,?,?,?)', [sha(token), empId, exp, String(ip || '').slice(0, 60), nowStr()]);
    await sql('UPDATE hr_accounts SET failed=0, locked_until=NULL, last_login_at=? WHERE emp_id=?', [nowStr(), empId]);
    await sql('DELETE FROM hr_sessions WHERE expires_at < ?', [nowStr()]).catch(() => {});
    return token;
  }

  const cache = new Map();   // token 雜湊 → {at, who}
  async function session(token) {
    token = String(token || '').trim().slice(0, 200);
    if (!token) return null;
    const k = sha(token), c = cache.get(k);
    if (c && Date.now() - c.at < 30e3) return c.who;
    const r = await one('SELECT s.emp_id, s.expires_at, a.enabled, e.name, e.status FROM hr_sessions s JOIN hr_accounts a ON a.emp_id=s.emp_id LEFT JOIN hr_employees e ON e.emp_id=s.emp_id WHERE s.token_hash=?', [k]);
    let who = null;
    if (r && String(r.expires_at) > nowStr() && Number(r.enabled) && r.status !== '離職') {
      who = { id: r.emp_id, name: r.name || r.emp_id };
      // 使用中就延長期限
      if (String(r.expires_at) < addDays(nowStr().slice(0, 10), SESSION_DAYS - 5)) await sql('UPDATE hr_sessions SET expires_at=? WHERE token_hash=?', [addDays(nowStr().slice(0, 10), SESSION_DAYS) + nowStr().slice(10), k]);
      // 還沒有系統管理員時：.env 的 HR_ADMINS 成為第一位系統管理員
      if (bootAdmins.includes(who.id)) await sql('INSERT IGNORE INTO hr_roles (emp_id,role,created_at,updated_by) VALUES (?,?,?,?)', [who.id, '系統管理員', nowStr(), 'system']);
    }
    cache.set(k, { at: Date.now(), who });
    if (cache.size > 2000) cache.clear();
    return who;
  }
  function forget(empId) { for (const [k, v] of cache) if (!v.who || v.who.id === empId) cache.delete(k); }

  /** 還沒有任何系統管理員設好密碼（第一次安裝）：HR_ADMINS 的人可以不驗到職日先設定，好進去建資料 */
  async function bootstrapOpen(empId) {
    if (!bootAdmins.includes(empId)) return false;
    const r = await one("SELECT COUNT(*) AS n FROM hr_accounts a JOIN hr_roles r ON r.emp_id=a.emp_id AND r.role='系統管理員'");
    return !Number(r.n);
  }

  async function login(b, ip) {
    const empId = String(b.empId || '').trim().toUpperCase().slice(0, 40), pin = String(b.pin || '');
    if (!empId || !pin) return { ok: false, error: '請輸入工號與密碼。' };
    if (tooMany('ip:' + ip, 20)) return { ok: false, error: '嘗試次數太多，請 15 分鐘後再試。' };
    hit('ip:' + ip);
    const a = await one('SELECT a.*, e.status FROM hr_accounts a LEFT JOIN hr_employees e ON e.emp_id=a.emp_id WHERE UPPER(a.emp_id)=?', [empId]);
    if (!a) {
      const e = await one('SELECT emp_id, status FROM hr_employees WHERE UPPER(emp_id)=?', [empId]);
      if (e && e.status !== '離職') return { ok: false, needSetup: true, error: '這個工號還沒設定密碼，請先按「第一次使用」設定。' };
      if (await bootstrapOpen(empId)) return { ok: false, needSetup: true, error: '第一次安裝：請先按「第一次使用」設定系統管理員的密碼。' };
      return { ok: false, needApply: true, error: '系統裡找不到這個工號，請按「申請帳號」送給人資核准。' };
    }
    if (!Number(a.enabled) || a.status === '離職') return { ok: false, error: '這個帳號已停用，請聯絡人資。' };
    if (a.locked_until && String(a.locked_until) > nowStr()) return { ok: false, error: '密碼錯太多次，帳號暫時鎖住，請 15 分鐘後再試，或請人資重設密碼。' };
    if (!verifyPw(pin, a.pw_hash)) {
      const n = Number(a.failed) + 1;
      await sql('UPDATE hr_accounts SET failed=?, locked_until=? WHERE emp_id=?', [n >= 5 ? 0 : n, n >= 5 ? new Date(Date.now() + 8 * 3600e3 + 15 * 60e3).toISOString().slice(0, 19).replace('T', ' ') : null, a.emp_id]);
      log('人資系統：登入密碼錯誤 ' + a.emp_id + '（' + ip + '）');
      return { ok: false, error: n >= 5 ? '密碼錯太多次，帳號暫時鎖住 15 分鐘。' : '工號或密碼不對。' };
    }
    return { ok: true, token: await newSession(a.emp_id, ip) };
  }

  async function setup(b, ip) {
    const empId = String(b.empId || '').trim().toUpperCase().slice(0, 40), pin = String(b.pin || ''), jd = String(b.joinDate || '').trim();
    if (!empId) return { ok: false, error: '請輸入工號。' };
    if (tooMany('setup-ip:' + ip, 10) || tooMany('setup:' + empId, 5)) return { ok: false, error: '嘗試次數太多，請 15 分鐘後再試。' };
    const e = await one('SELECT emp_id, name, join_date, status FROM hr_employees WHERE UPPER(emp_id)=?', [empId]);
    const boot = await bootstrapOpen(empId);
    if (!e && !boot) return { ok: false, needApply: true, error: '系統裡找不到這個工號，請按「申請帳號」送給人資核准。' };
    if (e && e.status === '離職') return { ok: false, error: '這個工號已經是離職狀態，請聯絡人資。' };
    if (await one('SELECT emp_id FROM hr_accounts WHERE UPPER(emp_id)=?', [empId])) return { ok: false, error: '這個工號已經設定過密碼，請直接登入。忘記密碼請找人資重設。' };
    if (!boot) {
      if (!e.join_date) return { ok: false, error: '人資資料裡還沒有你的到職日，沒辦法驗證，請聯絡人資補上。' };
      if (!/^\d{4}-\d{2}-\d{2}$/.test(jd) || jd !== String(e.join_date).slice(0, 10)) {
        hit('setup-ip:' + ip); hit('setup:' + empId);
        log('人資系統：第一次設定密碼，到職日不符 ' + empId + '（' + ip + '）');
        return { ok: false, error: '工號和到職日對不起來，請確認後再試（到職日以人資資料為準）。' };
      }
    } else if (!e) {
      const name = String(b.name || '').trim().slice(0, 60);
      if (!name) return { ok: false, needName: true, error: '第一次安裝：請填你的姓名。' };
      await sql('INSERT INTO hr_employees (emp_id,name,status,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?)', [empId, name, '在職', nowStr(), nowStr(), 'system']);
    }
    const id = e ? e.emp_id : empId;
    const bad = pwProblem(pin, id); if (bad) return { ok: false, error: bad };
    await sql('INSERT INTO hr_accounts (emp_id,pw_hash,enabled,failed,pw_changed_at,created_at,updated_at,updated_by) VALUES (?,?,1,0,?,?,?,?)', [id, hashPw(pin), nowStr(), nowStr(), nowStr(), id]);
    if (boot) await sql('INSERT IGNORE INTO hr_roles (emp_id,role,created_at,updated_by) VALUES (?,?,?,?)', [id, '系統管理員', nowStr(), 'system']);
    log('人資系統：' + id + ' 設定了密碼' + (boot ? '（第一位系統管理員）' : ''));
    return { ok: true, token: await newSession(id, ip) };
  }

  async function apply(b, ip) {
    if (tooMany('apply:' + ip, 3)) return { ok: false, error: '申請太多次了，請稍後再試，或直接聯絡人資。' };
    const f = k => String(b[k] || '').trim();
    const empId = f('empId').toUpperCase().slice(0, 40), name = f('name').slice(0, 60), pin = String(b.pin || '');
    if (!name) return { ok: false, error: '請填姓名。' };
    if (empId && !/^[A-Z0-9_-]{1,40}$/.test(empId)) return { ok: false, error: '工號只能有英文、數字。' };
    if (empId && await one('SELECT emp_id FROM hr_employees WHERE UPPER(emp_id)=?', [empId])) return { ok: false, needSetup: true, error: '系統裡已經有這個工號，請改按「第一次使用」用工號＋到職日設定密碼。' };
    if (!f('dept')) return { ok: false, error: '請填部門。' };
    const bad = pwProblem(pin, empId); if (bad) return { ok: false, error: bad };
    const jd = /^\d{4}-\d{2}-\d{2}$/.test(f('joinDate')) ? f('joinDate') : null;
    hit('apply:' + ip);
    await sql('INSERT INTO hr_account_requests (emp_id,name,dept,title,join_date,mobile,note,pw_hash,status,ip,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      [empId || null, name, f('dept').slice(0, 60), f('title').slice(0, 60) || null, jd, f('mobile').slice(0, 40) || null, f('note').slice(0, 500) || null, hashPw(pin), '待審', String(ip).slice(0, 60), nowStr(), nowStr()]);
    log('人資系統：收到帳號申請 ' + name + (empId ? '（' + empId + '）' : ''));
    return { ok: true };
  }

  async function logout(token) { if (token) { await sql('DELETE FROM hr_sessions WHERE token_hash=?', [sha(token)]); cache.delete(sha(token)); } return { ok: true }; }

  return { session, login, setup, apply, logout, hashPw, verifyPw, pwProblem, forget, newSession };
}

module.exports = { createAuth, hashPw, verifyPw, pwProblem };
