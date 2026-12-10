'use strict';
/**
 * 鼎新成本結算前的資料健檢（唯讀）：庫存數、製令（領料／入庫／報工）、BOM、盤點
 *   結果：data\dingxin-cost-check.xlsx（每類問題一個分頁＋開帳盤點表）、data\dingxin-cost-check.txt（摘要）
 *   欄位意義依 2026-12-10 欄位探查（dingxin-cost-probe）判斷；標「推測」的欄位請用鼎新畫面抽幾筆對照。
 */
const path = require('path');
const fs = require('fs');
const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const TXT = path.join(DATA, 'dingxin-cost-check.txt');
const XLSX_FILE = path.join(DATA, 'dingxin-cost-check.xlsx');
const out = [];
const log = (...a) => { const s = a.join(' '); console.log(s); out.push(s); };
const finish = code => { try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(TXT, out.join('\r\n'), 'utf8'); } catch (e) { console.log('寫檔失敗：' + e.message); } process.exitCode = code; };
let sql, XLSX; try { sql = require('mssql'); XLSX = require('xlsx'); } catch (e) { log('這台主機缺少 mssql 或 xlsx 套件，請先更新。'); finish(1); return; }
const { readEnvFile } = require('../src/config');
const env = Object.assign(readEnvFile(path.join(ROOT, '.env')), process.env);

const T = s => (s == null ? '' : String(s).trim());
const N = v => Number(v) || 0;
const r2 = v => Math.round(N(v) * 100) / 100;
const r4 = v => Math.round(N(v) * 10000) / 10000;
const dstr = d => { d = T(d); return /^\d{8}$/.test(d) ? d.slice(0, 4) + '-' + d.slice(4, 6) + '-' + d.slice(6) : d; };
const ymd = dt => dt.toISOString().slice(0, 10).replace(/-/g, '');
const TODAY = ymd(new Date(Date.now() + 8 * 3600e3));
const daysAgo = n => ymd(new Date(Date.now() + 8 * 3600e3 - n * 864e5));
const WH = { '1111': '原料倉', '1112': '物料倉', '1113': '半成品倉', '1114': '成品倉', '1115': '商品存貨倉', '1121': '不良品倉', '1122': '待報廢倉', '1211': '寄庫倉', '1311': '暫出倉', '1312': '暫入倉', '1330': '暫入轉出倉', '2111': '耗材倉', '2112': '客供倉', '2113': '費用倉', '2114': '收入倉', '2121': '已報廢倉' };
const whName = c => (WH[T(c)] ? T(c) + ' ' + WH[T(c)] : T(c));
const DOC = { '1101': '費用領料', '1102': '費用退料', '1103': '盤點調整', '1104': '庫存調整', '1105': '報廢', '1106': '客供入庫', '1109': '庫存開帳', '1201': '調撥', '2301': '台電銷貨', '2302': '台變配件銷貨', '2303': '國內銷貨', '2304': '國外銷貨', '2305': '維修品返還', '2306': '備品出庫', '2401': '銷貨退回', '2402': '銷貨折讓', '3401': '國內進貨', '3402': '國外進貨', '3501': '進貨退出', '5401': '廠內領料', '5402': '試產領料', '5501': '委外領料', '5601': '廠內退料', '5701': '委外退料', '5801': '生產入庫', '5802': '試產入庫', '5901': '委外進貨', '5902': '試產進貨', '5A01': '委外退貨', 'D301': '廠內入庫(SFC)', 'D302': '委外入庫(SFC)' };
const docName = c => (DOC[T(c)] ? T(c) + ' ' + DOC[T(c)] : T(c));
const MO_ST = { '1': '未生產', '2': '已發料', '3': '生產中', 'Y': '已完工', 'y': '指定結案' };

(async () => {
  const pool = await new sql.ConnectionPool({ server: env.DINGXIN_HOST || '192.168.0.51', port: Number(env.DINGXIN_PORT) || 1433, user: env.DINGXIN_USER, password: env.DINGXIN_PASSWORD,
    database: env.DINGXIN_DB || 'JAKER', connectionTimeout: 15000, requestTimeout: 180000, options: { encrypt: false, trustServerCertificate: true, readOnlyIntent: true } }).connect();
  const q = async (label, text) => { try { return (await pool.request().query(text)).recordset; } catch (e) { log(`（${label} 讀取失敗：${e.message}）`); return []; } };
  log('== 鼎新成本健檢（只讀）' + new Date().toLocaleString('zh-TW'));

  // ---------- 讀資料（全部在記憶體比對；資料量都在 2 萬筆以內） ----------
  const items = await q('INVMB', `SELECT MB001, MB002, MB003, MB004, MB017, MB025, MB068 FROM INVMB WITH (NOLOCK)`);
  const stock = await q('INVMC', `SELECT MC001, MC002, MC007, MC008, MC012 FROM INVMC WITH (NOLOCK)`);
  const ledger = await q('INVLA', `SELECT LA001, LA004, LA005, LA006, LA007, LA009, LA011 FROM INVLA WITH (NOLOCK)`);
  const mos = await q('MOCTA', `SELECT TA001, TA002, TA003, TA006, TA007, TA009, TA010, TA011, TA013, TA015, TA017, TA018, TA020, TA021, TA026, TA027, TA034, TA035 FROM MOCTA WITH (NOLOCK)`);
  const moMats = await q('MOCTB', `SELECT TB001, TB002, TB003, TB004, TB005, TB007, TB009, TB012 FROM MOCTB WITH (NOLOCK)`);
  const issue = await q('MOCTE', `SELECT e.TE001, e.TE002, e.TE004, e.TE005, e.TE011, e.TE012, c.TC003, c.TC009 FROM MOCTE e WITH (NOLOCK) JOIN MOCTC c WITH (NOLOCK) ON c.TC001 = e.TE001 AND c.TC002 = e.TE002`);
  const recvIn = await q('MOCTG', `SELECT g.TG001, g.TG002, g.TG004, g.TG010, g.TG011, g.TG013, g.TG014, g.TG015, g.TG022, f.TF003 FROM MOCTG g WITH (NOLOCK) JOIN MOCTF f WITH (NOLOCK) ON f.TF001 = g.TG001 AND f.TF002 = g.TG002`);
  const outsIn = await q('MOCTI', `SELECT TI001, TI002, TI004, TI007, TI013, TI014, TI019, TI009 FROM MOCTI WITH (NOLOCK)`);
  const reports = await q('SFCTE', `SELECT e.TE001, e.TE002, e.TE006, e.TE007, e.TE008, e.TE009, e.TE011, e.TE012, e.TE014, d.TD003, d.TD004, d.TD005 FROM SFCTE e WITH (NOLOCK) JOIN SFCTD d WITH (NOLOCK) ON d.TD001 = e.TE001 AND d.TD002 = e.TE002`);
  const routes = await q('SFCTA', `SELECT TA001, TA002, TA003, TA004, TA005, TA006, TA007 FROM SFCTA WITH (NOLOCK)`);
  const bomH = await q('BOMMC', `SELECT MC001, MC004 FROM BOMMC WITH (NOLOCK)`);
  const bomD = await q('BOMMD', `SELECT MD001, MD003, MD006, MD007, MD008, MD011, MD012 FROM BOMMD WITH (NOLOCK)`);
  const cntH = await q('INVTE', `SELECT TE001, TE002, TE003 FROM INVTE WITH (NOLOCK)`);
  const cntD = await q('INVTD', `SELECT TD001, TD002, TD003, TD005, TD006, TD007, TD008, TD009 FROM INVTD WITH (NOLOCK)`);
  await pool.close();
  log(`讀到：品號 ${items.length}、庫存 ${stock.length}、異動明細 ${ledger.length}、製令 ${mos.length}（用料 ${moMats.length}）、領料 ${issue.length}、生產入庫 ${recvIn.length}、委外進貨 ${outsIn.length}、報工 ${reports.length}、BOM ${bomH.length} 張／${bomD.length} 行、盤點 ${cntD.length} 行`);

  const IT = {}; items.forEach(i => { IT[T(i.MB001)] = i; });
  const nm = c => (IT[c] ? T(IT[c].MB002) : '（品號主檔沒有）');
  const sp = c => (IT[c] ? T(IT[c].MB003) : '');
  const un = c => (IT[c] ? T(IT[c].MB004) : '');
  const moKey = (a, b) => T(a) + '-' + T(b);
  const sheets = []; const summary = [];
  const add = (name, owner, desc, rows, cols) => { sheets.push({ name, rows, cols, desc }); summary.push({ name, owner, desc, n: rows.length }); log(`  ${name}：${rows.length} 筆（${owner}）`); };

  // ---------- 1. 庫存 ----------
  const lastMove = {}; const ledSum = {};
  ledger.forEach(l => { const k = T(l.LA001) + '|' + T(l.LA009); ledSum[k] = (ledSum[k] || 0) + N(l.LA005) * N(l.LA011);
    if (!lastMove[k] || T(l.LA004) > lastMove[k].d) lastMove[k] = { d: T(l.LA004), doc: docName(l.LA006) + ' ' + T(l.LA007) }; });
  const neg = stock.filter(s => N(s.MC007) < 0 && !/^2113|^2114/.test(T(s.MC002)) && T(s.MC001) !== 'Z99').map(s => { const c = T(s.MC001), k = c + '|' + T(s.MC002);
    return { 品號: c, 品名: nm(c), 規格: sp(c), 單位: un(c), 庫別: whName(s.MC002), 帳面數量: r4(s.MC007), 帳面金額: r2(s.MC008), 最後異動日: dstr(lastMove[k]?.d), 最後異動單據: lastMove[k]?.doc || '' }; })
    .sort((a, b) => a.帳面數量 - b.帳面數量);
  add('負庫存', '倉庫／資材', '帳面數量小於 0：通常是出庫（領料、銷貨）先過帳、入庫（進貨、生產入庫、開帳）沒做或做錯庫別。月加權平均會算不出單價。', neg);
  const noCost = stock.filter(s => N(s.MC007) > 0 && !N(s.MC008) && !/^2113|^2114/.test(T(s.MC002)) && T(s.MC001) !== 'Z99').map(s => { const c = T(s.MC001), k = c + '|' + T(s.MC002);
    return { 品號: c, 品名: nm(c), 規格: sp(c), 單位: un(c), 庫別: whName(s.MC002), 帳面數量: r4(s.MC007), 帳面金額: r2(s.MC008), 最後異動日: dstr(lastMove[k]?.d), 最後異動單據: lastMove[k]?.doc || '' }; });
  add('有數量沒金額', '會計／資材', '有庫存數量但庫存金額是 0：開帳或入庫沒有單價，成本會被算成 0 元。', noCost);
  const mism = []; const seen = new Set();
  stock.forEach(s => { const k = T(s.MC001) + '|' + T(s.MC002); seen.add(k); const ls = r4(ledSum[k] || 0);
    if (Math.abs(ls - N(s.MC007)) > 0.0001) mism.push({ 品號: T(s.MC001), 品名: nm(T(s.MC001)), 庫別: whName(s.MC002), 庫存檔數量: r4(s.MC007), 異動明細加總: ls, 差異: r4(N(s.MC007) - ls) }); });
  Object.keys(ledSum).forEach(k => { if (!seen.has(k) && Math.abs(ledSum[k]) > 0.0001) { const [c, w] = k.split('|'); mism.push({ 品號: c, 品名: nm(c), 庫別: whName(w), 庫存檔數量: 0, 異動明細加總: r4(ledSum[k]), 差異: r4(-ledSum[k]) }); } });
  add('庫存檔與異動不符', '資訊／鼎新顧問', '庫存檔（INVMC）跟異動明細（INVLA）加總對不起來：可能要請鼎新跑「庫存重計」。', mism);
  const months = [...new Set(ledger.map(l => dstr(l.LA004).slice(0, 7)))].filter(Boolean).sort();
  const byDoc = {}; ledger.forEach(l => { const d = T(l.LA006), m = dstr(l.LA004).slice(0, 7); byDoc[d] = byDoc[d] || {}; byDoc[d][m] = (byDoc[d][m] || 0) + 1; });
  const docRows = Object.keys(byDoc).sort().map(d => { const r = { 單別: docName(d), 進出: '' , 合計: 0 }; const one = ledger.find(l => T(l.LA006) === d); r.進出 = N(one && one.LA005) > 0 ? '入' : '出';
    months.forEach(m => { r[m] = byDoc[d][m] || ''; r.合計 += byDoc[d][m] || 0; }); return r; });
  add('單據使用情形', '資材／會計', '各單別每月異動筆數。1109 庫存開帳單照理只在上線時用一次，之後每月還在用＝拿它補庫存；1102 費用退料單被拿來入庫也要確認。2027 開帳後，差異請改用 1103 盤點調整單或 1104 庫存調整單。', docRows);

  // ---------- 2. 製令 ----------
  const MO = {}; mos.forEach(m => { MO[moKey(m.TA001, m.TA002)] = m; });
  const matOf = {}; moMats.forEach(b => { (matOf[moKey(b.TB001, b.TB002)] = matOf[moKey(b.TB001, b.TB002)] || []).push(b); });
  const issued = {}; issue.forEach(e => { if (T(e.TC009) === 'V') return; const k = moKey(e.TE011, e.TE012); const s = /^56|^57/.test(T(e.TE001)) ? -1 : 1; issued[k] = (issued[k] || 0) + s * N(e.TE005); });
  const inQty = {}; const inLast = {};
  recvIn.forEach(g => { if (T(g.TG022) === 'V') return; const k = moKey(g.TG014, g.TG015); inQty[k] = (inQty[k] || 0) + N(g.TG013 || g.TG011); if (!inLast[k] || T(g.TF003) > inLast[k]) inLast[k] = T(g.TF003); });
  outsIn.forEach(i => { const k = moKey(i.TI013, i.TI014); inQty[k] = (inQty[k] || 0) + N(i.TI019 || i.TI007); });
  const repQty = {}; const lastOp = {}; routes.forEach(r => { const k = moKey(r.TA001, r.TA002); if (!lastOp[k] || T(r.TA003) > lastOp[k]) lastOp[k] = T(r.TA003); });
  reports.forEach(r => { if (T(r.TD005) === 'V') return; const k = moKey(r.TE006, r.TE007); if (lastOp[k] && T(r.TE008) !== lastOp[k]) return; repQty[k] = (repQty[k] || 0) + N(r.TE011); });
  const moBase = (k, m) => ({ 製令: k, 開單日: dstr(m.TA003), 狀態: (MO_ST[T(m.TA011)] || T(m.TA011)) + (T(m.TA013) === 'Y' ? '' : T(m.TA013) === 'V' ? '（作廢）' : '（未確認）'), 品號: T(m.TA006), 品名: T(m.TA034) || nm(T(m.TA006)), 工作中心: T(m.TA021), 預計產量: N(m.TA015), 鼎新已生產: N(m.TA017) });
  const live = mos.filter(m => T(m.TA013) === 'Y');
  const overUnder = [], inNoIssue = [], issueNoIn = [], shouldClose = [], stale = [], repDiff = [];
  live.forEach(m => { const k = moKey(m.TA001, m.TA002); const plan = N(m.TA015), made = N(m.TA017), iss = issued[k] || 0, inn = r4(inQty[k] || 0), mats = matOf[k] || [];
    const st = T(m.TA011), closed = st === 'Y' || st === 'y';
    if (st === 'Y' && plan && (made > plan * 1.05 || made < plan * 0.95)) overUnder.push(Object.assign(moBase(k, m), { 差異: r4(made - plan), 差異比例: r2((made - plan) / plan * 100) + '%' }));
    if (made > 0 && mats.length && iss === 0) inNoIssue.push(Object.assign(moBase(k, m), { 用料行數: mats.length, 已領料: 0 }));
    if (iss > 0 && made === 0 && !closed && T(m.TA003) < daysAgo(60)) issueNoIn.push(Object.assign(moBase(k, m), { 已領料數量合計: r4(iss), 說明: '領料超過 60 天還沒有任何入庫' }));
    if (iss > 0 && made === 0 && st === 'y') issueNoIn.push(Object.assign(moBase(k, m), { 已領料數量合計: r4(iss), 說明: '指定結案但沒有入庫：領的料會變成在製品或差異' }));
    if (!closed && plan && made >= plan) shouldClose.push(Object.assign(moBase(k, m), { 最後入庫日: dstr(inLast[k]), 說明: '已生產量達到預計，還沒結案' }));
    else if (!closed && T(m.TA010) && T(m.TA010) < daysAgo(60)) stale.push(Object.assign(moBase(k, m), { 預計完工: dstr(m.TA010), 已領料數量合計: r4(iss), 說明: '預計完工已過 60 天' }));
    if (lastOp[k] && (repQty[k] || 0) !== made && (made > 0 || repQty[k])) repDiff.push(Object.assign(moBase(k, m), { 最後製程: lastOp[k], 最後製程報工數量: r4(repQty[k] || 0), 入庫單數量: inn, 差異: r4(made - (repQty[k] || 0)) }));
  });
  add('製令完工量不符', '生管', '已完工製令，鼎新已生產量跟預計產量差 5% 以上：多做或少做都會讓單位成本失真；少做的應該用「指定結案」並說明。', overUnder);
  add('有入庫沒領料', '生管／倉庫', '製令有入庫（已生產量 > 0）、有用料，但一筆廠內領料都沒有：材料成本會是 0，領料可能領到別張製令或沒開領料單。', inNoIssue);
  add('有領料沒入庫', '生管／生產', '領了料卻一直沒入庫，或指定結案時沒有入庫：成本會卡在在製品。', issueNoIn);
  add('應結案製令', '生管', '已生產量已經達到預計產量，但還沒結案：月結前要結案，成本才會轉到成品。', shouldClose);
  mos.filter(m => T(m.TA013) === 'N' && T(m.TA003) < daysAgo(14)).forEach(m => stale.push(Object.assign(moBase(moKey(m.TA001, m.TA002), m), { 預計完工: dstr(m.TA010), 已領料數量合計: 0, 說明: '開單超過 14 天還沒確認' })));
  add('逾期未結製令', '生管', '預計完工日已過 60 天還開著，或開單 14 天還沒確認：確認是否還要做，不做的指定結案並退料或作廢。', stale);
  add('報工與入庫不符', '生產／生管', '有排製程的製令，最後一站報工數量跟已生產量不同（報工數量欄位為推測 TE011，請抽幾張對照）。', repDiff);

  // 領料 vs 製令需求
  const issueByLine = {}; issue.forEach(e => { if (T(e.TC009) === 'V') return; const k = moKey(e.TE011, e.TE012) + '|' + T(e.TE004); const s = /^56|^57/.test(T(e.TE001)) ? -1 : 1; issueByLine[k] = (issueByLine[k] || 0) + s * N(e.TE005); });
  const matDiff = [];
  live.filter(m => T(m.TA011) === 'Y' || T(m.TA011) === 'y').forEach(m => { const k = moKey(m.TA001, m.TA002), plan = N(m.TA015), made = N(m.TA017); if (!plan || !made) return;
    (matOf[k] || []).forEach(b => { const need = N(b.TB004) * made / plan, got = issueByLine[k + '|' + T(b.TB003)] ?? N(b.TB005);
      if (!need) return; const ratio = got / need; if (ratio > 1.1 || ratio < 0.9) matDiff.push({ 製令: k, 成品: T(m.TA006), 預計產量: plan, 已生產: made, 材料: T(b.TB003), 材料名稱: T(b.TB012) || nm(T(b.TB003)), 單位: T(b.TB007), 製令需領: N(b.TB004), 依生產量應領: r4(need), 實際領料: r4(got), 差異: r4(got - need), 差異比例: r2((ratio - 1) * 100) + '%' }); }); });
  add('領料與需求差異', '生管／倉庫', '已結案製令，實際領料跟「需領量 × 已生產 ÷ 預計」差 10% 以上：多領的要退料，少領的要補單，不然材料成本會錯。', matDiff);

  // ---------- 3. BOM ----------
  const hasBom = new Set(bomH.map(b => T(b.MC001)));
  const madeItems = {}; live.forEach(m => { if (T(m.TA003) >= daysAgo(400)) { const c = T(m.TA006); madeItems[c] = madeItems[c] || { n: 0, last: '' }; madeItems[c].n++; if (T(m.TA003) > madeItems[c].last) madeItems[c].last = T(m.TA003); } });
  const noBom = Object.keys(madeItems).filter(c => !hasBom.has(c)).map(c => ({ 品號: c, 品名: nm(c), 規格: sp(c), 一年內製令張數: madeItems[c].n, 最近開單: dstr(madeItems[c].last) })).sort((a, b) => b.一年內製令張數 - a.一年內製令張數);
  add('有生產沒BOM', '研發／生管', '一年內開過製令，但鼎新沒有 BOM：每次開製令只能手動帶料，標準成本也算不出來。', noBom);
  const bomBad = bomD.filter(d => !IT[T(d.MD003)]).map(d => ({ 主件: T(d.MD001), 主件名稱: nm(T(d.MD001)), 元件: T(d.MD003), 說明: '元件品號在品號主檔找不到' }));
  bomD.forEach(d => { if (!N(d.MD006)) bomBad.push({ 主件: T(d.MD001), 主件名稱: nm(T(d.MD001)), 元件: T(d.MD003), 說明: '組成用量是 0' }); });
  add('BOM元件異常', '研發', 'BOM 用到品號主檔沒有的料，或組成用量是 0。', bomBad);
  const bomOf = {}; bomD.filter(d => !T(d.MD012) || T(d.MD012) >= TODAY).forEach(d => { (bomOf[T(d.MD001)] = bomOf[T(d.MD001)] || {})[T(d.MD003)] = N(d.MD006) / (N(d.MD007) || 1) * (1 + N(d.MD008)); });
  const moVsBom = [];
  live.filter(m => T(m.TA003) >= daysAgo(120) && hasBom.has(T(m.TA006))).forEach(m => { const k = moKey(m.TA001, m.TA002), plan = N(m.TA015); if (!plan) return; const bom = bomOf[T(m.TA006)] || {}; const mats = matOf[k] || []; const inMo = new Set();
    mats.forEach(b => { const c = T(b.TB003); inMo.add(c); const per = N(b.TB004) / plan;
      if (!(c in bom)) moVsBom.push({ 製令: k, 成品: T(m.TA006), 材料: c, 材料名稱: T(b.TB012) || nm(c), 製令單位用量: r4(per), BOM單位用量: '', 說明: '製令有、BOM 沒有' });
      else if (bom[c] && Math.abs(per / bom[c] - 1) > 0.05) moVsBom.push({ 製令: k, 成品: T(m.TA006), 材料: c, 材料名稱: T(b.TB012) || nm(c), 製令單位用量: r4(per), BOM單位用量: r4(bom[c]), 說明: '用量差 5% 以上' }); });
    Object.keys(bom).forEach(c => { if (!inMo.has(c)) moVsBom.push({ 製令: k, 成品: T(m.TA006), 材料: c, 材料名稱: nm(c), 製令單位用量: 0, BOM單位用量: r4(bom[c]), 說明: 'BOM 有、製令沒有' }); }); });
  add('製令用料與BOM不同', '研發／生管', '近 120 天的製令，用料跟目前 BOM 不一樣（多料、少料或用量差 5% 以上）：看是 BOM 要改，還是製令開錯。', moVsBom);

  // ---------- 4. 品號主檔 ----------
  const madeSet = new Set(live.map(m => T(m.TA006)));
  const buySet = new Set(ledger.filter(l => /^340/.test(T(l.LA006))).map(l => T(l.LA001)));
  const attr = [];
  items.forEach(i => { const c = T(i.MB001), a = T(i.MB025), wh = T(i.MB017), d = c[0];
    if (madeSet.has(c) && a === 'P') attr.push({ 品號: c, 品名: T(i.MB002), 品號屬性: a, 主要庫別: whName(wh), 說明: '有開製令，屬性卻是 P（採購）' });
    if (buySet.has(c) && !madeSet.has(c) && a === 'M') attr.push({ 品號: c, 品名: T(i.MB002), 品號屬性: a, 主要庫別: whName(wh), 說明: '只有進貨沒有製令，屬性卻是 M（自製）' });
    const want = { '1': '1111', '2': '1112', '3': '1113', '4': '1114', '5': '1115', '6': '1112' }[d];
    if (want && wh && wh !== want && c !== 'Z99') attr.push({ 品號: c, 品名: T(i.MB002), 品號屬性: a, 主要庫別: whName(wh), 說明: '主要庫別跟品號第一碼規則（' + d + ' → ' + whName(want) + '）不同' }); });
  add('品號屬性與庫別', '資材', '品號屬性（M 自製／P 採購）或主要庫別跟實際用法不一致：成本計算會用錯方式。屬性碼為推測，請對照鼎新畫面。', attr);

  // ---------- 5. 盤點 ----------
  const cntRows = cntD.filter(d => T(d.TD002) >= daysAgo(120)).map(d => { const book = N(d.TD006), real = N(d.TD007), cost = N(d.TD008), c = T(d.TD003);
    return { 盤點批號: T(d.TD001), 盤點日: dstr(d.TD002), 品號: c, 品名: nm(c), 庫別: whName(d.TD005), 區域: T(d.TD009), 帳面數量: book, 實盤數量: real, 差異數量: r4(real - book), 單位成本: r4(cost), 差異金額: r2((real - book) * cost) }; })
    .filter(r => r.差異數量 !== 0).sort((a, b) => Math.abs(b.差異金額) - Math.abs(a.差異金額));
  add('盤點差異', '倉庫／會計', '近 120 天盤點底稿裡帳面跟實盤不同的品項（帳面 TD006、實盤 TD007、單位成本 TD008 為推測），依差異金額排序。', cntRows);

  // ---------- 6. 開帳盤點表 ----------
  const sheetCount = stock.filter(s => N(s.MC007) !== 0).map(s => { const c = T(s.MC001), q2 = N(s.MC007);
    return { 庫別: whName(s.MC002), 品號: c, 品名: nm(c), 規格: sp(c), 單位: un(c), 帳面數量: r4(q2), 帳面金額: r2(s.MC008), 帳面單價: q2 ? r4(N(s.MC008) / q2) : '', 實盤數量: '', 差異: '', 盤點人: '', 備註: '' }; })
    .sort((a, b) => a.庫別.localeCompare(b.庫別) || a.品號.localeCompare(b.品號));
  sheets.push({ name: '開帳盤點表', rows: sheetCount, desc: '2027 開帳用：每個庫別、有帳面數量的品號。實盤數量填好後，差異欄會自動算（含負庫存，負數要特別查）。', count: true });

  // ---------- 寫 Excel ----------
  const wb = XLSX.utils.book_new();
  const sumRows = [['鼎新成本健檢　' + new Date().toLocaleString('zh-TW')], ['只讀鼎新資料產生，不會改到鼎新。每週重跑一次，看問題數量有沒有下降。'], [], ['項目', '筆數', '建議處理', '說明']]
    .concat(summary.map(s => [s.name, s.n, s.owner, s.desc]));
  const ws0 = XLSX.utils.aoa_to_sheet(sumRows); ws0['!cols'] = [{ wch: 20 }, { wch: 8 }, { wch: 14 }, { wch: 110 }];
  XLSX.utils.book_append_sheet(wb, ws0, '摘要');
  sheets.forEach(s => {
    const rows = s.rows.length ? s.rows : [{ 結果: '沒有發現問題' }];
    const ws = XLSX.utils.json_to_sheet(rows, { origin: 'A3' });
    XLSX.utils.sheet_add_aoa(ws, [[s.desc]], { origin: 'A1' });
    const keys = Object.keys(rows[0]);
    ws['!cols'] = keys.map(k => ({ wch: Math.min(40, Math.max(8, k.length * 2 + 2, ...rows.slice(0, 200).map(r => String(r[k] ?? '').length + 2))) }));
    ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: 2, c: 0 }, e: { r: 2 + rows.length, c: keys.length - 1 } }) };
    if (s.count && s.rows.length) {   // 差異＝實盤－帳面（實盤有填才算）
      const ci = keys.indexOf('實盤數量'), bi = keys.indexOf('帳面數量'), di = keys.indexOf('差異');
      for (let i = 0; i < rows.length; i++) { const r = 3 + i + 1; const cr = XLSX.utils.encode_col(ci) + r, br = XLSX.utils.encode_col(bi) + r;
        ws[XLSX.utils.encode_col(di) + r] = { t: 'n', f: `IF(${cr}="","",${cr}-${br})` }; }
    }
    XLSX.utils.book_append_sheet(wb, ws, s.name.slice(0, 31));
  });
  fs.mkdirSync(DATA, { recursive: true }); XLSX.writeFile(wb, XLSX_FILE);
  log('\n結果 Excel：' + XLSX_FILE);
  finish(0);
})().catch(e => { log('發生錯誤：' + (e.message || e)); finish(1); });
