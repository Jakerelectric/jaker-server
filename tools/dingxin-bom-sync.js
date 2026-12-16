'use strict';
/**
 * 鼎新 BOM 同步試算（唯讀，不寫入任何資料）
 *   對象：系統「BOM 成本」裡已經有的成品（data\bomsync-input.json，由系統在執行前寫好）
 *   1) 從鼎新把每個成品的 BOM 多層展開：有自己 BOM 的半成品一路往下拆到採購料，用量逐層相乘（底數、損耗率）
 *   2) 每一層（成品本身＋每個半成品）的途程 → 工序：廠內＝生產、委外＝生產外包；委外單價抓近兩年最後一次委外進貨
 *   3) 跟系統現在的 BOM 比對材料，列出系統裡「生產／生產外包」那幾行（轉成工序金額的參考）
 *   結果：data\dingxin-bom-sync.xlsx、data\dingxin-bom-sync.txt
 */
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const FILE = path.join(DATA, 'dingxin-bom-sync.txt');
const XFILE = path.join(DATA, 'dingxin-bom-sync.xlsx');
const out = [];
const log = (...a) => { const s = a.join(' '); console.log(s); out.push(s); };
const finish = code => { try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(FILE, out.join('\r\n'), 'utf8'); } catch (e) {} process.exitCode = code || 0; };
let sql, XLSX; try { sql = require('mssql'); XLSX = require('xlsx'); } catch (e) { log('這台主機缺少 mssql 或 xlsx 套件，請先更新。'); finish(1); return; }
const { readEnvFile } = require('../src/config');
const env = Object.assign(readEnvFile(path.join(ROOT, '.env')), process.env);
const t = v => String(v == null ? '' : v).trim();
const n = v => Number(v) || 0;
const r6 = v => Math.round(v * 1e6) / 1e6;
const K = s => t(s).toUpperCase();
const today = (() => { const d = new Date(Date.now() + 8 * 36e5); return d.toISOString().slice(0, 10).replace(/-/g, ''); })();

(async () => {
  let inp; try { inp = JSON.parse(fs.readFileSync(path.join(DATA, 'bomsync-input.json'), 'utf8')); } catch (e) { log('找不到系統 BOM 資料（bomsync-input.json），請從網頁上的按鈕執行。'); finish(1); return; }
  const parents = inp.parents || [];
  log(`== 鼎新 BOM 同步試算（只讀）${new Date().toLocaleString('zh-TW')}｜系統 BOM 成本裡有 ${parents.length} 個成品`);
  const pool = await new sql.ConnectionPool({ server: env.DINGXIN_HOST || '192.168.0.51', port: Number(env.DINGXIN_PORT) || 1433, user: env.DINGXIN_USER, password: env.DINGXIN_PASSWORD,
    database: env.DINGXIN_DB || 'JAKER', connectionTimeout: 15000, requestTimeout: 120000, options: { encrypt: false, trustServerCertificate: true, readOnlyIntent: true } }).connect();
  const inList = codes => codes.map(c => `N'${t(c).replace(/'/g, "''")}'`).join(',');
  async function byCodes(codes, fn) { const all = []; const u = [...new Set(codes.map(t).filter(Boolean))]; for (let i = 0; i < u.length; i += 400) all.push(...(await fn(inList(u.slice(i, i + 400))))); return all; }

  // 1) BOM：從成品一層一層往下抓（只取目前有效：生效日 ≤ 今天、失效日空白或 > 今天）
  const BOM = {}; let todo = parents.slice(); const seen = new Set();
  while (todo.length) {
    const batch = todo.filter(c => !seen.has(K(c))); batch.forEach(c => seen.add(K(c))); if (!batch.length) break;
    const rows = await byCodes(batch, L => pool.request().query(`SELECT MD001, MD002, MD003, MD006, MD007, MD008, MD011, MD012 FROM BOMMD WITH (NOLOCK) WHERE MD001 IN (${L})`).then(r => r.recordset));
    const next = [];
    rows.forEach(r => { const s = t(r.MD011), e = t(r.MD012); if (s && s > today) return; if (e && e <= today) return;
      (BOM[K(r.MD001)] ||= []).push({ seq: t(r.MD002), code: t(r.MD003), qty: n(r.MD006), base: n(r.MD007) || 1, loss: n(r.MD008) }); next.push(t(r.MD003)); });
    todo = next;
  }
  const allCodes = [...new Set([...parents, ...Object.values(BOM).flat().map(c => c.code)])];
  // 2) 品號資料、途程、委外單價
  const CI0 = {}; (inp.costItems || []).forEach(c => CI0[K(c.code)] = c);
  const feeCodes = [...new Set([...(inp.feeCodes || []), ...(inp.costItems || []).filter(c => c.cat === '生產' || c.cat === '生產外包').map(c => c.code)].map(t).filter(Boolean))];
  const IT = {}; (await byCodes([...new Set([...allCodes, ...feeCodes])], L => pool.request().query(`SELECT MB001, MB002, MB003, MB004, MB025 FROM INVMB WITH (NOLOCK) WHERE MB001 IN (${L})`).then(r => r.recordset)))
    .forEach(r => IT[K(r.MB001)] = { name: t(r.MB002), spec: t(r.MB003), unit: t(r.MB004), attr: t(r.MB025) });
  // BOMMC（BOM 主件資料）：找版次欄位用 —— 全部欄位都抓，寫進 JSON 與文字報告
  const MC = {}; let mcCols = [];
  try { (await byCodes(parents, L => pool.request().query(`SELECT * FROM BOMMC WITH (NOLOCK) WHERE MC001 IN (${L})`).then(r => r.recordset))).forEach(r => {
    if (!mcCols.length) mcCols = Object.keys(r); const o = {}; Object.keys(r).forEach(k => { const v = r[k]; o[k] = v instanceof Date ? v.toISOString().slice(0, 10) : (typeof v === 'string' ? v.trim() : v); }); MC[K(r.MC001)] = o; }); }
  catch (e) { log('BOMMC 讀取失敗：' + (e && e.message || e)); }
  const RT = {}; (await byCodes(allCodes, L => pool.request().query(`SELECT f.MF001, f.MF002, f.MF003, f.MF004, f.MF005, f.MF006, f.MF007, f.MF008, f.CREATE_DATE, w.MW002 AS PN
      FROM BOMMF f WITH (NOLOCK) LEFT JOIN CMSMW w WITH (NOLOCK) ON w.MW001 = f.MF004 WHERE f.MF001 IN (${L})`).then(r => r.recordset)))
    .forEach(r => { const k = K(r.MF001); const rc = t(r.MF002); ((RT[k] ||= {})[rc] ||= []).push({ seq: t(r.MF003), proc: t(r.MF004), pn: t(r.PN), kind: t(r.MF005) === '2' ? '委外' : '廠內', line: t(r.MF006), lineName: t(r.MF007), note: t(r.MF008), at: t(r.CREATE_DATE) }); });
  const since = new Date(Date.now() - 730 * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
  const OUTP = {}; (await byCodes(allCodes, L => pool.request().query(`SELECT i.TI004, i.TI024, h.TH003, h.TH005, v.MA002 AS VN FROM MOCTI i WITH (NOLOCK)
      JOIN MOCTH h WITH (NOLOCK) ON h.TH001 = i.TI001 AND h.TH002 = i.TI002 LEFT JOIN PURMA v WITH (NOLOCK) ON v.MA001 = h.TH005
      WHERE i.TI004 IN (${L}) AND h.TH003 >= '${since}' AND i.TI024 > 0`).then(r => r.recordset).catch(() => pool.request().query(`SELECT i.TI004, i.TI024, h.TH003, h.TH005 FROM MOCTI i WITH (NOLOCK)
      JOIN MOCTH h WITH (NOLOCK) ON h.TH001 = i.TI001 AND h.TH002 = i.TI002 WHERE i.TI004 IN (${L}) AND h.TH003 >= '${since}' AND i.TI024 > 0`).then(r => r.recordset))))
    .forEach(r => { const k = K(r.TI004); const o = OUTP[k]; if (!o || t(r.TH003) > o.date) OUTP[k] = { price: n(r.TI024), date: t(r.TH003), vendor: t(r.TH005), vname: t(r.VN) }; });
  // 途程有好幾套時：用最新建立的那一套
  const route = code => { const R = RT[K(code)]; if (!R) return { steps: [], code: '', alt: '' }; const ks = Object.keys(R);
    const pick = ks.sort((a, b) => (R[b].map(x => x.at).sort().pop() || '').localeCompare(R[a].map(x => x.at).sort().pop() || '') || a.localeCompare(b))[0];
    return { steps: R[pick].slice().sort((a, b) => a.seq.localeCompare(b.seq)), code: pick, alt: ks.filter(k => k !== pick).join('、') }; };

  // 3) 展開
  const res = {};
  for (const p of parents) {
    const mats = {}, steps = [], warn = [];
    const walk = (code, mult, level, trail, stack) => {
      const it = IT[K(code)] || {}; const kids = BOM[K(code)] || [];
      const rt = route(code);
      if (rt.alt) warn.push(`${code} 有多套途程（用 ${rt.code}，另有 ${rt.alt}）`);
      const op = OUTP[K(code)];
      let usedOut = false;
      rt.steps.forEach(s => { const isOut = s.kind === '委外';
        const price = isOut && op && !usedOut ? op.price : null; if (price != null) usedOut = true;
        steps.push({ level, item: code, itemName: it.name || '', route: rt.code, ...s, mult: r6(mult), price, amt: price != null ? r6(price * mult) : null, priceDate: price != null ? op.date : '', vendor: price != null ? (op.vname || op.vendor) : '' }); });
      if (op && !usedOut && it.attr === 'S') steps.push({ level, item: code, itemName: it.name || '', route: '', seq: '', proc: '', pn: '委外加工（途程沒有設定）', kind: '委外', line: op.vendor, lineName: op.vname, note: '', mult: r6(mult), price: op.price, amt: r6(op.price * mult), priceDate: op.date, vendor: op.vname || op.vendor });
      kids.forEach(c => {
        const q = mult * c.qty / (c.base || 1) * (1 + (c.loss || 0) / 100);
        const cit = IT[K(c.code)] || {}; const hasBom = !!BOM[K(c.code)];
        if (stack.includes(K(c.code))) { warn.push(`BOM 迴圈：${[...stack, K(c.code)].join(' → ')}`); return; }
        if (hasBom && cit.attr !== 'P') walk(c.code, q, level + 1, trail.concat(c.code), stack.concat(K(c.code)));
        else { const k = K(c.code); const m = mats[k] ||= { code: c.code, name: cit.name || '', spec: cit.spec || '', unit: cit.unit || '', attr: cit.attr || '', qty: 0, via: new Set() };
          m.qty = r6(m.qty + q); m.via.add(trail.length ? trail.join(' > ') : '（成品直接用）'); }
      });
    };
    const has = !!BOM[K(p)];
    if (has) walk(p, 1, 0, [], [K(p)]);
    res[p] = { has, mats, steps, warn };
  }

  // 4) 系統現有 BOM：材料（依品號加總 使用量 × 子件基數）、生產／生產外包那幾行
  const CI = {}; (inp.costItems || []).forEach(c => CI[K(c.code)] = c);
  const ours = {}; (inp.bom || []).forEach(l => { const o = ours[l.parent] ||= { mats: {}, fees: [] }; const c = CI[K(l.code)] || {}; const q = n(l.useQty) * (l.base === '' || l.base == null ? 1 : n(l.base));
    if (c.cat === '生產' || c.cat === '生產外包') o.fees.push({ code: l.code, name: c.name || '', cat: c.cat, qty: r6(q), price: n(c.price), amt: r6(q * n(c.price)), currency: c.currency || 'TWD' });
    else { const m = o.mats[K(l.code)] ||= { code: l.code, name: c.name || '', qty: 0, cat: c.cat || '' }; m.qty = r6(m.qty + q); } });
  const nameOf = p => ((inp.heads || []).find(h => h.parent === p) || {}).name || (IT[K(p)] || {}).name || '';

  const S1 = [['成品品號', '名稱', '鼎新有 BOM', '鼎新材料項數', '系統材料項數', '相同', '用量不同', '只在鼎新', '只在系統', '工序數', '其中委外', '委外已找到單價', '系統生產／外包行數', '系統生產／外包金額', '注意']];
  const S2 = [['成品品號', '成品名稱', '材料品號', '品名', '規格', '鼎新品號屬性', '鼎新展開用量', '系統用量', '差異', '狀態', '經過的半成品']];
  const S3 = [['成品品號', '成品名稱', '階層', '半成品／成品品號', '品名', '途程', '加工順序', '製程代號', '製程名稱', '廠內／委外', '線別／廠商', '說明', '每個成品的用量', '鼎新委外單價', '委外金額（單價×用量）', '單價日期', '委外廠商']];
  const S4 = [['成品品號', '成品名稱', '系統品號', '名稱', '類別', '使用量', '單價', '金額', '幣別']];
  let tot = { has: 0, same: 0, diff: 0, onlyDx: 0, onlyUs: 0, steps: 0 };
  for (const p of parents) {
    const R = res[p], O = ours[p] || { mats: {}, fees: [] }; const nm = nameOf(p);
    const keys = new Set([...Object.keys(R.mats), ...Object.keys(O.mats)]); let same = 0, diff = 0, od = 0, ou = 0;
    [...keys].sort().forEach(k => { const a = R.mats[k], b = O.mats[k];
      let st; if (a && b) { if (Math.abs(a.qty - b.qty) < 1e-6) { st = '相同'; same++; } else { st = '用量不同'; diff++; } } else if (a) { st = R.has ? '只在鼎新' : ''; od++; } else { st = R.has ? '只在系統' : '鼎新沒有 BOM'; ou++; }
      S2.push([p, nm, (a || b).code, (a && a.name) || (b && b.name) || '', (a && a.spec) || '', (a && a.attr) || '', a ? a.qty : '', b ? b.qty : '', a && b ? r6(a.qty - b.qty) : '', st, a ? [...a.via].join('；') : '']); });
    R.steps.forEach(s => S3.push([p, nm, s.level, s.item, s.itemName, s.route, s.seq, s.proc, s.pn, s.kind, s.lineName || s.line, s.note, s.mult, s.price ?? '', s.amt ?? '', s.priceDate, s.vendor]));
    O.fees.forEach(f => S4.push([p, nm, f.code, f.name, f.cat, f.qty, f.price, f.amt, f.currency]));
    const outN = R.steps.filter(s => s.kind === '委外').length, outP = R.steps.filter(s => s.kind === '委外' && s.price != null).length;
    S1.push([p, nm, R.has ? '有' : '沒有', Object.keys(R.mats).length, Object.keys(O.mats).length, same, diff, R.has ? od : '', R.has ? ou : '', R.steps.length, outN, outP, O.fees.length, r6(O.fees.reduce((s, f) => s + f.amt, 0)), [...new Set(R.warn)].join('；')]);
    if (R.has) tot.has++; tot.same += same; tot.diff += diff; tot.onlyDx += R.has ? od : 0; tot.onlyUs += R.has ? ou : 0; tot.steps += R.steps.length;
  }
  log(`鼎新有 BOM：${tot.has} / ${parents.length} 個成品`);
  log(`材料比對：相同 ${tot.same}、用量不同 ${tot.diff}、只在鼎新 ${tot.onlyDx}、只在系統 ${tot.onlyUs}`);
  log(`展開後工序：${tot.steps} 筆`);
  if (mcCols.length) { log('BOMMC 欄位（找版次用）：' + mcCols.join(', '));
    const dist = {}; Object.values(MC).forEach(o => { const v = String(o.MC009 == null ? '' : o.MC009).trim() || '（空白）'; dist[v] = (dist[v] || 0) + 1; });
    log('MC009（版次）分布：' + Object.entries(dist).sort((a, b) => b[1] - a[1]).map(([k, n]) => k + ' ×' + n).join('、'));
    Object.values(MC).filter(o => String(o.MC009 || '').trim() && String(o.MC009).trim() !== '0000').slice(0, 5).forEach(o => log('  非 0000：' + o.MC001 + ' 版次 ' + o.MC009 + '（修改 ' + o.MODI_DATE + '）'));
    Object.values(MC).slice(0, 3).forEach(o => log('  範例 ' + o.MC001 + '：' + mcCols.filter(k => o[k] !== '' && o[k] != null && !/^(COMPANY|CREATOR|USR_GROUP|FLAG|MODIFIER)$/i.test(k)).map(k => k + '=' + String(o[k]).slice(0, 20)).join('；'))); }
  const wb = XLSX.utils.book_new();
  const note = [['鼎新 BOM 同步試算（只讀，沒有改任何資料）'], ['產生時間', new Date().toLocaleString('zh-TW')], ['範圍', '系統「BOM 成本」裡已有的成品，共 ' + parents.length + ' 個'], [],
    ['展開方式', '從鼎新 BOM（只取目前有效的）往下展開：有自己 BOM 的半成品一路拆到採購料；用量＝上層用量 × 組成用量 ÷ 底數 ×（1＋損耗率%）'],
    ['工序', '成品和每個半成品的途程都列出來；廠內＝生產、委外＝生產外包。鼎新途程沒有工時與單價，委外單價取近兩年最後一次委外進貨單價（掛在該半成品第一道委外工序）'],
    ['途程有好幾套', '用最新建立的那一套，在「摘要」的注意欄列出'],
    ['系統生產／外包', '系統 BOM 裡屬於「生產、生產外包」的行，可當廠內工序金額的初始值參考'], [],
    ['合計', `鼎新有 BOM ${tot.has} 個；材料 相同 ${tot.same}、用量不同 ${tot.diff}、只在鼎新 ${tot.onlyDx}、只在系統 ${tot.onlyUs}；工序 ${tot.steps} 筆`]];
  const add = (rows, name, w) => { const ws = XLSX.utils.aoa_to_sheet(rows); ws['!cols'] = w.map(x => ({ wch: x })); if (rows.length > 1) ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: rows.length - 1, c: rows[0].length - 1 } }) }; XLSX.utils.book_append_sheet(wb, ws, name); };
  const ws0 = XLSX.utils.aoa_to_sheet(note); ws0['!cols'] = [{ wch: 16 }, { wch: 120 }]; XLSX.utils.book_append_sheet(wb, ws0, '說明');
  add(S1, '摘要', [18, 24, 8, 10, 10, 6, 8, 8, 8, 8, 8, 12, 14, 14, 60]);
  add(S2, '材料比對', [18, 20, 20, 22, 22, 8, 12, 12, 10, 10, 50]);
  add(S3, '工序清單', [18, 20, 6, 20, 22, 6, 8, 8, 14, 8, 14, 24, 12, 12, 14, 10, 16]);
  add(S4, '系統生產外包行', [18, 20, 20, 24, 10, 10, 10, 12, 6]);
  XLSX.writeFile(wb, XFILE);
  // 給「套用鼎新 BOM」用：每個成品展開後的材料與工序（JSON）
  const J = { at: new Date().toISOString(), parents: {}, attr: {}, mcCols };
  const VERF = process.env.DINGXIN_BOM_VER_FIELD || 'MC009';   // 鼎新 BOM 主件的版次（例：0000、0001）
  feeCodes.forEach(c => { const x = IT[K(c)]; J.attr[c] = x ? { attr: x.attr, name: x.name, spec: x.spec, unit: x.unit } : { attr: '', missing: true }; });
  for (const p of parents) { const R = res[p]; const mc = MC[K(p)] || null; J.parents[p] = { has: R.has, mc, ver: VERF && mc && mc[VERF] != null ? String(mc[VERF]).trim() : '', mats: Object.values(R.mats).map(m => ({ code: m.code, name: m.name, spec: m.spec, unit: m.unit, attr: m.attr, qty: m.qty, via: [...m.via].join('；') })),
    steps: R.steps.map(s => ({ level: s.level, item: s.item, itemName: s.itemName, route: s.route, seq: s.seq, proc: s.proc, pn: s.pn, kind: s.kind, line: s.lineName || s.line, note: s.note, mult: s.mult, price: s.price, priceDate: s.priceDate, vendor: s.vendor })) }; }
  fs.writeFileSync(path.join(DATA, 'dingxin-bom-sync.json'), JSON.stringify(J), 'utf8');
  await pool.close();
  log('Excel：' + XFILE);
  finish(0);
})().catch(e => { log('執行失敗：' + (e && e.message || e)); finish(1); });
