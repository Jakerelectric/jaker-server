'use strict';
/**
 * 從上傳的檔案抽出文字，給「知識查詢」搜尋用（規章、SOP、公告附件）。
 * 支援：Word（.docx）、PDF（有文字層的；掃描圖檔抽不到字）、Excel、純文字／Markdown。
 * 舊版 Word（.doc）抽不到，請另存成 .docx 再上傳。
 */
const path = require('path');

const MAX = 2 * 1024 * 1024;   // 最多存 2 MB 文字

async function extractText(buf, mime, name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  mime = String(mime || '').toLowerCase();
  let t = '';
  if (ext === '.docx' || mime.includes('wordprocessingml')) {
    const mammoth = require('mammoth');
    t = (await mammoth.extractRawText({ buffer: buf })).value;
  } else if (ext === '.pdf' || mime === 'application/pdf') {
    const pdf = require('pdf-parse/lib/pdf-parse.js');   // 直接用 lib，避免套件入口的除錯模式
    const r = await pdf(buf); t = r.text;
    // 掃描檔或整頁是圖片的 PDF：每頁只有頁首、浮水印、下載戳記這類零星文字 → 當成抽不到字（清單會標「只能搜名稱」）
    const body = t.split('\n').filter(l => !/^\s*\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}(:\d{2})?/.test(l)).join('').replace(/\s/g, '');
    if (body.length < Math.max(1, r.numpages || 1) * 40) return '';
    // PDF 每行會被版面切斷：句子沒結束、下一行也不是新條文或項目，就接回同一行，關鍵字才不會被切開
    const head = l => /^(第\s*[一二三四五六七八九十百零〇\d]+\s*[條章節]|[一二三四五六七八九十]+、|\d+[.、]|[（(]|[•\-#])/.test(l);
    const lines = t.split('\n'), out = [];
    for (const l of lines) {
      const prev = out.length ? out[out.length - 1] : null;
      if (prev && l.trim() && prev.trim() && !/[。：；！？:;!?]$/.test(prev.trim()) && !head(l.trim()) && !/^第\s*[一二三四五六七八九十百零〇\d]+\s*[條章節]/.test(prev.trim())) out[out.length - 1] = prev + l;
      else out.push(l);
    }
    t = out.join('\n');
  } else if (['.xlsx', '.xls'].includes(ext) || mime.includes('spreadsheet') || mime.includes('excel')) {
    const XLSX = require('xlsx');
    const wb = XLSX.read(buf, { type: 'buffer' });
    t = wb.SheetNames.map(n => '【' + n + '】\n' + XLSX.utils.sheet_to_csv(wb.Sheets[n], { FS: '  ', blankrows: false })).join('\n');
  } else if (['.txt', '.md', '.csv'].includes(ext) || mime.startsWith('text/')) {
    t = buf.toString('utf8');
  } else return null;   // 圖片等：沒有文字
  t = String(t || '').replace(/\r/g, '').replace(/[ \t　]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return t.slice(0, MAX);
}

/**
 * 在文字裡找關鍵字，回傳最多 n 段摘錄（每段前後各帶一點上下文），並標出所在的「第Ｘ條」或章節標題。
 * terms：已切好的關鍵字（全部都要出現才算符合，這裡只負責取段落）。
 */
function snippets(text, terms, n = 3) {
  if (!text) return [];
  const paras = text.split(/\n+/).map(s => s.trim()).filter(Boolean);
  const out = []; let section = '';
  const isHead = s => /^(第\s*[一二三四五六七八九十百零〇\d]+\s*[條章節])/.test(s) || /^#{1,3}\s/.test(s) || (/^[一二三四五六七八九十]+、/.test(s) && s.length <= 16 && !/[。；：，]/.test(s));   // 「一、總則」這種短標題才算，長的是條文內容
  for (let i = 0; i < paras.length && out.length < 60; i++) {
    const p = paras[i];
    if (isHead(p)) { section = p.replace(/^#+\s*/, '').slice(0, 40); if (p.length < 30) continue; }   // 標題本身不當摘錄
    const low = p.toLowerCase();
    if (!terms.some(t => low.includes(t))) continue;
    const hit = terms.filter(t => low.includes(t)).length;
    let s = p;
    if (s.length > 220) { const at = Math.max(0, low.indexOf(terms.find(t => low.includes(t))) - 60); s = (at ? '…' : '') + s.slice(at, at + 200) + '…'; }
    out.push({ section, text: s, hit });
  }
  return out.map((o, i) => Object.assign(o, { i })).sort((a, b) => b.hit - a.hit || a.i - b.i).slice(0, n).map(({ section, text }) => ({ section, text }));   // 同時含越多關鍵字的段落越前面
}

/** 同義詞：查其中一個字，其他說法也算符合（公司文件用詞不一定跟查的人一樣） */
const SYN = [
  ['休假', '請假', '特休', '特別休假', '年假', '假別', '補休'],
  ['加班', '延長工時', '延長工作時間'],
  ['薪水', '薪資', '工資', '月薪', '日薪'],
  ['請款', '付款', '報帳', '匯款'],
  ['請購', '採購', '需求單'],
  ['獎金', '年終', '分紅'],
  ['打卡', '出勤', '遲到', '早退', '曠職'],
  ['訪客', '來賓', '外賓'],
  ['外出', '離開廠區'],
  ['出差', '差旅'],
  ['規章', '辦法', '規則', '守則', '規定'],
];
function expand(term) {
  const g = SYN.find(x => x.includes(term));
  return g ? g : [term];
}

/** 把查詢字串切成關鍵字：空白分開；中文長句不再細切（之後接問答時由 AI 處理） */
function terms(q) {
  return Array.from(new Set(String(q || '').toLowerCase().split(/[\s,，、;；]+/).map(s => s.trim()).filter(s => s.length >= 1))).slice(0, 8);
}

module.exports = { extractText, snippets, terms, expand };
