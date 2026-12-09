'use strict';
/**
 * 鼎新成本結算前的資料健檢：第一步「欄位探查」（唯讀）
 *   列出有資料的資料表與筆數、單別設定（CMSMQ）、庫別（CMSMC），以及庫存、異動明細、領料、入庫、BOM、報工相關資料表的抽樣，
 *   用來確認欄位意義，之後再寫正式的健檢報表。結果：data\dingxin-cost-probe.txt（沒有密碼）
 */
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const FILE = path.join(DATA, 'dingxin-cost-probe.txt');
const out = [];
const log = (...a) => { const s = a.join(' '); console.log(s); out.push(s); };
const finish = code => { try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(FILE, out.join('\r\n'), 'utf8'); console.log('\n結果已存到：' + FILE); } catch (e) { console.log('寫檔失敗：' + e.message); } process.exitCode = code; };
let sql; try { sql = require('mssql'); } catch (e) { log('這台主機還沒有安裝 mssql 套件，請先更新。'); finish(1); return; }
const { readEnvFile } = require('../src/config');
const env = Object.assign(readEnvFile(path.join(ROOT, '.env')), process.env);
const SKIP = ['COMPANY', 'USR_GROUP', 'FLAG', 'CREATE_AP', 'CREATE_PRID', 'MODI_AP', 'MODI_PRID', 'CREATE_TIME', 'MODI_TIME', 'CREATOR', 'MODIFIER', 'MODI_DATE'];
const fmt = r => Object.entries(r).filter(([k, v]) => v !== null && String(v).trim() !== '' && !SKIP.includes(k) && !(typeof v === 'number' && v === 0))
  .map(([k, v]) => `${k}=${v instanceof Date ? v.toISOString().slice(0, 10) : String(v).trim().slice(0, 40)}`).join(' | ');

// 想看的資料表：庫存、異動、領退料、生產入庫、庫存異動單、盤點、BOM、報工（移轉）、成本
const WANT = ['INVMB', 'INVMC', 'INVML', 'INVLA', 'INVLB', 'INVLF', 'MOCTA', 'MOCTB', 'MOCTC', 'MOCTD', 'MOCTE', 'MOCTF', 'MOCTG', 'MOCTH', 'MOCTI',
  'INVTA', 'INVTB', 'INVTC', 'INVTD', 'INVTE', 'INVTF', 'INVTG', 'INVTH', 'BOMMC', 'BOMMD', 'BOMMF', 'BOMMG', 'SFCTB', 'SFCTC', 'SFCTD', 'SFCTE', 'SFCTF',
  'CSTMA', 'CSTMB', 'CSTMC', 'CSTMD', 'CSTME', 'CSTTA', 'CSTTB', 'CSTLA', 'CSTLB', 'PURTG', 'PURTH', 'MOCTJ', 'MOCTK'];

(async () => {
  const pool = await new sql.ConnectionPool({ server: env.DINGXIN_HOST || '192.168.0.51', port: Number(env.DINGXIN_PORT) || 1433, user: env.DINGXIN_USER, password: env.DINGXIN_PASSWORD,
    database: env.DINGXIN_DB || 'JAKER', connectionTimeout: 15000, requestTimeout: 120000, options: { encrypt: false, trustServerCertificate: true, readOnlyIntent: true } }).connect();
  const q = async (label, text) => { try { return (await pool.request().query(text)).recordset; } catch (e) { log(`（${label} 讀取失敗：${e.message}）`); return null; } };
  log('== 鼎新成本健檢：欄位探查（只讀）' + new Date().toLocaleString('zh-TW'));

  log('\n##### 有資料的資料表（筆數由多到少，前 150 個）');
  const tabs = await q('tables', `SELECT t.name AS T, SUM(p.rows) AS N FROM sys.tables t JOIN sys.partitions p ON p.object_id = t.object_id AND p.index_id IN (0,1) GROUP BY t.name HAVING SUM(p.rows) > 0 ORDER BY SUM(p.rows) DESC`) || [];
  log(tabs.slice(0, 150).map(r => `${r.T}:${r.N}`).join('  '));
  const have = new Set(tabs.map(r => r.T));

  log('\n##### 欄位說明（extended properties，如果鼎新有建）');
  const ep = await q('ep', `SELECT TOP 20 OBJECT_NAME(major_id) AS T, name, CAST(value AS nvarchar(200)) AS V FROM sys.extended_properties WHERE class = 1`) || [];
  log(ep.length ? ep.map(r => `${r.T}.${r.name}=${r.V}`).join('\n') : '（沒有）');

  log('\n##### CMSMQ 單別設定（全部）');
  (await q('CMSMQ', `SELECT * FROM CMSMQ WITH (NOLOCK) ORDER BY MQ001`) || []).forEach(r => log(fmt(r)));
  log('\n##### CMSMC 庫別（全部）');
  (await q('CMSMC', `SELECT * FROM CMSMC WITH (NOLOCK) ORDER BY MC001`) || []).forEach(r => log(fmt(r)));

  for (const t of WANT) {
    if (!have.has(t)) { log(`\n##### ${t}：沒有資料`); continue; }
    const cols = (await q(t + ' cols', `SELECT COLUMN_NAME AS C, DATA_TYPE AS D FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = '${t}' ORDER BY ORDINAL_POSITION`) || []).map(c => c.C + ':' + c.D);
    const n = (tabs.find(r => r.T === t) || {}).N;
    log(`\n##### ${t}（${n} 筆）欄位：${cols.filter(c => !SKIP.includes(c.split(':')[0])).join(' ')}`);
    const order = cols.some(c => c.startsWith('CREATE_DATE:')) ? 'ORDER BY CREATE_DATE DESC' : '';
    (await q(t, `SELECT TOP 4 * FROM ${t} WITH (NOLOCK) ${order}`) || []).forEach((r, i) => log(`--- ${i + 1}: ` + fmt(r)));
  }

  // 幾個統計，幫忙判斷欄位意義
  if (have.has('INVLA')) {
    log('\n##### INVLA 統計：LA005（1 入／-1 出？）× LA006（單別）筆數、數量');
    (await q('INVLA stat', `SELECT TOP 80 LA005, LA006, COUNT(*) AS N, SUM(LA011) AS Q, MIN(LA004) AS D1, MAX(LA004) AS D2 FROM INVLA WITH (NOLOCK) GROUP BY LA005, LA006 ORDER BY COUNT(*) DESC`) || []).forEach(r => log(fmt(r)));
    log('\n##### INVLA 與 INVMC 對帳（抽 5 個有庫存的品號：異動加總 vs 目前庫存）');
    (await q('INVLA vs INVMC', `SELECT TOP 5 c.MC001, c.MC002, c.MC007, (SELECT SUM(LA005 * LA011) FROM INVLA l WITH (NOLOCK) WHERE l.LA001 = c.MC001 AND l.LA009 = c.MC002) AS LA_SUM FROM INVMC c WITH (NOLOCK) WHERE c.MC007 <> 0 ORDER BY NEWID()`) || []).forEach(r => log(fmt(r)));
  }
  log('\n##### INVMC 統計：負庫存筆數、庫存為 0 的筆數、庫別數');
  (await q('INVMC stat', `SELECT SUM(CASE WHEN MC007 < 0 THEN 1 ELSE 0 END) AS NEG, SUM(CASE WHEN MC007 = 0 THEN 1 ELSE 0 END) AS ZERO, SUM(CASE WHEN MC007 > 0 THEN 1 ELSE 0 END) AS POS, COUNT(DISTINCT MC002) AS WHS FROM INVMC WITH (NOLOCK)`) || []).forEach(r => log(fmt(r)));
  log('\n##### MOCTA：狀態 × 年份');
  (await q('MOCTA stat', `SELECT LEFT(TA003, 4) AS Y, TA011, TA013, COUNT(*) AS N, SUM(TA015) AS PLAN_Q, SUM(TA017) AS DONE_Q FROM MOCTA WITH (NOLOCK) GROUP BY LEFT(TA003, 4), TA011, TA013 ORDER BY 1, 2, 3`) || []).forEach(r => log(fmt(r)));

  await pool.close(); finish(0);
})().catch(e => { log('發生錯誤：' + (e.message || e)); finish(1); });
