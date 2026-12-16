'use strict';
/**
 * 鼎新 BOM／製程／途程探查（唯讀）：給「BOM 成本 → 製造費用（各工序）」用
 *   列出途程（BOMMF）、製程資料（CMSMW）、相關設定檔的欄位與抽樣，統計廠內／委外、製程代號，
 *   再挑幾個有途程的成品，把 BOM 和途程一起列出來看。結果：data\dingxin-route-probe.txt（沒有密碼）
 */
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const FILE = path.join(DATA, 'dingxin-route-probe.txt');
const out = [];
const log = (...a) => { const s = a.join(' '); console.log(s); out.push(s); };
const finish = code => { try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(FILE, out.join('\r\n'), 'utf8'); console.log('\n結果已存到：' + FILE); } catch (e) { console.log('寫檔失敗：' + e.message); } process.exitCode = code || 0; };
let sql; try { sql = require('mssql'); } catch (e) { log('這台主機還沒有安裝 mssql 套件，請先更新。'); finish(1); return; }
const { readEnvFile } = require('../src/config');
const env = Object.assign(readEnvFile(path.join(ROOT, '.env')), process.env);
const SKIP = ['COMPANY', 'USR_GROUP', 'FLAG', 'CREATE_AP', 'CREATE_PRID', 'MODI_AP', 'MODI_PRID', 'CREATE_TIME', 'MODI_TIME', 'CREATOR', 'MODIFIER', 'MODI_DATE', 'IMS_FLOWID', 'EF_ERPMA001', 'EF_ERPMA002', 'CFIELD01'];
const fmt = r => Object.entries(r).filter(([k, v]) => v !== null && String(v).trim() !== '' && !SKIP.includes(k) && !(typeof v === 'number' && v === 0))
  .map(([k, v]) => `${k}=${v instanceof Date ? v.toISOString().slice(0, 10) : String(v).trim().slice(0, 40)}`).join(' | ');

(async () => {
  const pool = await new sql.ConnectionPool({ server: env.DINGXIN_HOST || '192.168.0.51', port: Number(env.DINGXIN_PORT) || 1433, user: env.DINGXIN_USER, password: env.DINGXIN_PASSWORD,
    database: env.DINGXIN_DB || 'JAKER', connectionTimeout: 15000, requestTimeout: 120000, options: { encrypt: false, trustServerCertificate: true, readOnlyIntent: true } }).connect();
  const q = async (label, text) => { try { return (await pool.request().query(text)).recordset; } catch (e) { log(`（${label} 讀取失敗：${e.message}）`); return null; } };
  log('== 鼎新 BOM／製程／途程探查（只讀）' + new Date().toLocaleString('zh-TW'));

  // 1) 相關資料表：欄位、筆數、抽樣
  const T = ['BOMMF', 'BOMMG', 'BOMME', 'CMSMW', 'CMSMX', 'CMSMD', 'CMSMV', 'CMSMK', 'CMSMH', 'CMSME', 'MOCMA', 'SFCTA', 'MOCTH', 'MOCTI'];
  for (const t of T) {
    const n = ((await q(t + ' n', `SELECT COUNT(*) AS N FROM ${t} WITH (NOLOCK)`)) || [{ N: '?' }])[0].N;
    const cols = (await q(t + ' cols', `SELECT COLUMN_NAME AS C, DATA_TYPE AS D FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = '${t}' ORDER BY ORDINAL_POSITION`) || []).map(c => c.C + ':' + c.D);
    if (!cols.length) { log(`\n##### ${t}：沒有這個資料表`); continue; }
    log(`\n##### ${t}（${n} 筆）欄位：${cols.filter(c => !SKIP.includes(c.split(':')[0])).join(' ')}`);
    const order = cols.some(c => c.startsWith('CREATE_DATE:')) ? 'ORDER BY CREATE_DATE DESC' : '';
    (await q(t, `SELECT TOP ${t === 'CMSMW' ? 60 : 6} * FROM ${t} WITH (NOLOCK) ${order}`) || []).forEach((r, i) => log(`--- ${i + 1}: ` + fmt(r)));
  }

  // 2) 途程統計：每個欄位有幾筆有值、常見值（看哪個是工時、單價、委外廠商）
  log('\n##### BOMMF 各欄位：有值的筆數與常見值');
  const mfCols = (await q('mf cols', `SELECT COLUMN_NAME AS C, DATA_TYPE AS D FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'BOMMF' AND COLUMN_NAME LIKE 'MF%' ORDER BY ORDINAL_POSITION`)) || [];
  for (const c of mfCols) {
    const num = /int|numeric|decimal|float|money/.test(c.D);
    const r = (await q('mf ' + c.C, num
      ? `SELECT SUM(CASE WHEN ${c.C} <> 0 THEN 1 ELSE 0 END) AS NZ, MIN(${c.C}) AS MN, MAX(${c.C}) AS MX, AVG(CAST(${c.C} AS float)) AS AV FROM BOMMF WITH (NOLOCK)`
      : `SELECT SUM(CASE WHEN LTRIM(RTRIM(ISNULL(${c.C},''))) <> '' THEN 1 ELSE 0 END) AS NZ FROM BOMMF WITH (NOLOCK)`)) || [{}];
    const top = (await q('mf top ' + c.C, `SELECT TOP 8 ${c.C} AS V, COUNT(*) AS N FROM BOMMF WITH (NOLOCK) GROUP BY ${c.C} ORDER BY COUNT(*) DESC`)) || [];
    log(`${c.C}(${c.D}) 有值 ${r[0].NZ ?? '?'}` + (num ? ` 最小 ${r[0].MN} 最大 ${r[0].MX} 平均 ${Number(r[0].AV || 0).toFixed(3)}` : '') + '｜常見：' + top.map(x => `${String(x.V ?? '').trim() || '（空）'}×${x.N}`).join('、'));
  }

  // 3) 製程代號 × 性質（廠內／委外）× 單位，配上製程名稱
  log('\n##### 途程裡的製程代號（MF004）、性質（MF005）、線別／廠商（MF006 MF007）');
  (await q('mf group', `SELECT f.MF004, f.MF005, COUNT(*) AS N, COUNT(DISTINCT f.MF001) AS ITEMS, MAX(f.MF007) AS EX_NAME, MAX(f.MF008) AS EX_NOTE, MAX(w.MW002) AS PROC_NAME
      FROM BOMMF f WITH (NOLOCK) LEFT JOIN CMSMW w WITH (NOLOCK) ON w.MW001 = f.MF004 GROUP BY f.MF004, f.MF005 ORDER BY COUNT(*) DESC`) || []).forEach(r => log(fmt(r)));

  // 4) 有途程的品號：依開頭分類
  log('\n##### 有途程的品號（依第一碼）');
  (await q('mf items', `SELECT LEFT(MF001,1) AS K, COUNT(DISTINCT MF001) AS ITEMS, COUNT(*) AS STEPS FROM BOMMF WITH (NOLOCK) GROUP BY LEFT(MF001,1) ORDER BY K`) || []).forEach(r => log(fmt(r)));

  // 5) 挑 6 個有途程、也有 BOM 的成品：BOM 與途程一起列
  log('\n##### 抽樣：成品的 BOM（BOMMD）與途程（BOMMF）');
  const picks = (await q('picks', `SELECT TOP 6 f.MF001 FROM BOMMF f WITH (NOLOCK) WHERE f.MF001 LIKE '4%' AND EXISTS (SELECT 1 FROM BOMMD d WITH (NOLOCK) WHERE d.MD001 = f.MF001)
      GROUP BY f.MF001 HAVING COUNT(*) >= 2 ORDER BY NEWID()`)) || [];
  for (const p of picks) {
    const code = String(p.MF001).trim();
    const nm = ((await q('nm', `SELECT MB002, MB003, MB025 FROM INVMB WITH (NOLOCK) WHERE MB001 = '${code.replace(/'/g, "''")}'`)) || [{}])[0] || {};
    log(`\n=== ${code} ${String(nm.MB002 || '').trim()} ${String(nm.MB003 || '').trim()}（品號屬性 ${String(nm.MB025 || '').trim()}）`);
    log('  BOM：');
    (await q('bom', `SELECT d.MD002, d.MD003, i.MB002 AS NAME, i.MB025 AS ATTR, d.MD006, d.MD007, d.MD008 FROM BOMMD d WITH (NOLOCK) LEFT JOIN INVMB i WITH (NOLOCK) ON i.MB001 = d.MD003 WHERE d.MD001 = '${code.replace(/'/g, "''")}' ORDER BY d.MD002`) || []).forEach(r => log('    ' + fmt(r)));
    log('  途程：');
    (await q('route', `SELECT f.*, w.MW002 AS PROC_NAME FROM BOMMF f WITH (NOLOCK) LEFT JOIN CMSMW w WITH (NOLOCK) ON w.MW001 = f.MF004 WHERE f.MF001 = '${code.replace(/'/g, "''")}' ORDER BY f.MF002, f.MF003`) || []).forEach(r => log('    ' + fmt(r)));
  }

  // 6) 委外進貨單價（近一年，依品號＋廠商）：之後可當「生產外包」各工序的參考金額
  log('\n##### 委外進貨（MOCTI）近一年單價抽樣');
  const d = new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
  (await q('mocti', `SELECT TOP 30 i.TI004, i.TI005, h.TH005, h.TH006, i.TI007, i.TI019, i.TI020, i.TI021, i.TI022, i.TI023, h.TH003 FROM MOCTI i WITH (NOLOCK)
      JOIN MOCTH h WITH (NOLOCK) ON h.TH001 = i.TI001 AND h.TH002 = i.TI002 WHERE h.TH003 >= '${d}' ORDER BY h.TH003 DESC`) || []).forEach(r => log(fmt(r)));

  await pool.close();
  log('\n== 完成');
  finish(0);
})().catch(e => { log('執行失敗：' + (e && e.message || e)); finish(1); });
