'use strict';
/**
 * 鼎新採購／進貨／委外進貨單價探查（唯讀）：給「成本資料庫依鼎新單價更新」用
 *   列出 PURTC/PURTD（採購單）、PURTG/PURTH（進貨單）、MOCTH/MOCTI（委外進貨）的欄位、近 3 個月筆數與抽樣，
 *   再挑幾筆進貨，找回對應的採購單身看單價是否一致。結果：data\dingxin-price-probe.txt（沒有密碼）
 */
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const FILE = path.join(DATA, 'dingxin-price-probe.txt');
const out = [];
const log = (...a) => { const s = a.join(' '); console.log(s); out.push(s); };
const finish = code => { try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(FILE, out.join('\r\n'), 'utf8'); } catch (e) { console.log('寫檔失敗：' + e.message); } process.exitCode = code; };
let sql; try { sql = require('mssql'); } catch (e) { log('這台主機還沒有安裝 mssql 套件，請先更新。'); finish(1); return; }
const { readEnvFile } = require('../src/config');
const env = Object.assign(readEnvFile(path.join(ROOT, '.env')), process.env);
const SKIP = ['COMPANY', 'USR_GROUP', 'FLAG', 'CREATE_AP', 'CREATE_PRID', 'MODI_AP', 'MODI_PRID', 'CREATE_TIME', 'MODI_TIME', 'CREATOR', 'MODIFIER', 'MODI_DATE', 'IMS_FLOWID', 'EF_ERPMA001', 'EF_ERPMA002', 'CFIELD01'];
const fmt = r => Object.entries(r).filter(([k, v]) => v !== null && String(v).trim() !== '' && !SKIP.includes(k) && !(typeof v === 'number' && v === 0))
  .map(([k, v]) => `${k}=${v instanceof Date ? v.toISOString().slice(0, 10) : String(v).trim().slice(0, 30)}`).join(' | ');
const ymd = dt => dt.toISOString().slice(0, 10).replace(/-/g, '');
const FROM = ymd(new Date(Date.now() + 8 * 3600e3 - 92 * 864e5));

(async () => {
  const pool = await new sql.ConnectionPool({ server: env.DINGXIN_HOST || '192.168.0.51', port: Number(env.DINGXIN_PORT) || 1433, user: env.DINGXIN_USER, password: env.DINGXIN_PASSWORD,
    database: env.DINGXIN_DB || 'JAKER', connectionTimeout: 15000, requestTimeout: 120000, options: { encrypt: false, trustServerCertificate: true, readOnlyIntent: true } }).connect();
  const q = async (label, text) => { try { return (await pool.request().query(text)).recordset; } catch (e) { log(`（${label} 讀取失敗：${e.message}）`); return null; } };
  log('== 鼎新採購／進貨單價探查（只讀）' + new Date().toLocaleString('zh-TW') + '｜近 3 個月＝' + FROM + ' 起');
  const T = { PURTC: 'TC003', PURTD: '', PURTG: 'TG003', PURTH: '', MOCTH: 'TH003', MOCTI: '' };
  for (const t of Object.keys(T)) {
    const cols = (await q(t + ' cols', `SELECT COLUMN_NAME AS C, DATA_TYPE AS D FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = '${t}' ORDER BY ORDINAL_POSITION`) || []).map(c => c.C + ':' + c.D);
    if (!cols.length) { log(`\n##### ${t}：沒有這個資料表`); continue; }
    const n = ((await q(t + ' n', `SELECT COUNT(*) AS N FROM ${t} WITH (NOLOCK)`)) || [{ N: '?' }])[0].N;
    const n3 = T[t] ? ((await q(t + ' n3', `SELECT COUNT(*) AS N FROM ${t} WITH (NOLOCK) WHERE ${T[t]} >= '${FROM}'`)) || [{ N: '?' }])[0].N : '';
    log(`\n##### ${t}（共 ${n} 筆${n3 !== '' ? '，近 3 個月 ' + n3 + ' 張' : ''}）欄位：${cols.filter(c => !SKIP.includes(c.split(':')[0])).join(' ')}`);
    (await q(t, `SELECT TOP 4 * FROM ${t} WITH (NOLOCK) ORDER BY CREATE_DATE DESC`) || []).forEach((r, i) => log(`--- ${i + 1}: ` + fmt(r)));
  }
  // 進貨單身 → 採購單身：猜 TH011/TH012/TH013＝採購單別／單號／序號，比對單價
  log('\n##### 近期進貨單身 vs 對應採購單身（看單價是否一致；欄位是猜的，請用鼎新畫面對照）');
  const rows = await q('join', `SELECT TOP 15 H.TH001, H.TH002, H.TH003, H.TH004, H.TH007, H.TH008, H.TH011, H.TH012, H.TH013, H.TH015, H.TH016, H.TH018, H.TH019, H.TH045, H.TH047, G.TG003, G.TG005, G.TG007, G.TG008,
      D.TD008 AS PO_QTY, D.TD009 AS PO_UNIT, D.TD010 AS PO_PRICE, D.TD011 AS PO_AMT, C.TC005 AS PO_CUR
    FROM PURTH H WITH (NOLOCK) JOIN PURTG G WITH (NOLOCK) ON G.TG001 = H.TH001 AND G.TG002 = H.TH002
    LEFT JOIN PURTD D WITH (NOLOCK) ON D.TD001 = H.TH011 AND D.TD002 = H.TH012 AND D.TD003 = H.TH013
    LEFT JOIN PURTC C WITH (NOLOCK) ON C.TC001 = D.TD001 AND C.TC002 = D.TD002
    WHERE G.TG003 >= '${FROM}' ORDER BY G.TG003 DESC`);
  (rows || []).forEach((r, i) => log(`--- ${i + 1}: ` + fmt(r)));
  await pool.close(); finish(0);
})().catch(e => { log('連線或查詢失敗：' + (e && e.message || e)); finish(1); });
