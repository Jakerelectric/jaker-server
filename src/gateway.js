'use strict';
/**
 * 總機（佔住原本的 8080）：只負責把 /pm、/erp、/hr 轉給各自的服務，本身不碰資料。
 *   .env：GATEWAY_PORT=8080
 *         GATEWAY_ROUTES=pm=8081,erp=8082,hr=8083
 *   之後某個系統搬到另一台電腦，只要把那一項改成「位址:連接埠」，例如 hr=192.168.1.202:8080，再重新啟動 JakerGateway。
 * 某個系統停了（更新中或當掉），只有那個系統顯示「暫時無法使用」，其他照常。
 * 這支程式很少改；改了要重新啟動「JakerGateway」排程工作才會生效。
 */
const http = require('http');
const path = require('path');
const fs = require('fs');
const { readEnvFile } = require('./config');

const ROOT = path.resolve(__dirname, '..');
const env = Object.assign(readEnvFile(path.join(ROOT, '.env')), process.env);
const PORT = Number(env.GATEWAY_PORT || 8080);
const HOST = env.GATEWAY_HOST || '0.0.0.0';
const ROUTES = {};
String(env.GATEWAY_ROUTES || 'pm=8081').split(/[,\s]+/).forEach(x => {
  const m = /^([a-z]+)=(?:([A-Za-z0-9.-]+):)?(\d+)$/.exec(x.trim());
  if (m) ROUTES[m[1]] = { host: m[2] || '127.0.0.1', port: Number(m[3]) };
});
const NAMES = { pm: '專案系統', erp: '進銷存系統', hr: '人資系統' };
const FIRST = Object.keys(ROUTES)[0] || 'pm';

const logDir = path.join(ROOT, 'data', 'logs');
try { fs.mkdirSync(logDir, { recursive: true }); } catch (e) {}
const log = (...a) => {
  const line = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 19).replace('T', ' ') + ' ' + a.map(x => x instanceof Error ? x.stack || x.message : String(x)).join(' ');
  console.log(line);
  try { fs.appendFileSync(path.join(logDir, 'gateway.log'), line + '\n'); } catch (e) {}
};

const page = (code, title, msg) => '<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + title + '</title>' +
  '<body style="font-family:system-ui,\'Microsoft JhengHei\',sans-serif;padding:32px;line-height:1.8;color:#1f2933"><h2 style="color:#1f4e79">' + title + '</h2><p>' + msg + '</p>' +
  '<p style="color:#616e7c;font-size:14px">其他系統不受影響。過一兩分鐘重新整理看看；一直不行請通知系統管理員。</p></body></html>';

function check(t) {
  return new Promise(ok => {
    const r = http.get({ host: t.host, port: t.port, path: '/healthz', timeout: 3000 }, res => { let b = ''; res.on('data', d => b += d); res.on('end', () => { try { ok(JSON.parse(b)); } catch (e) { ok({ ok: false }); } }); });
    r.on('timeout', () => { r.destroy(); ok({ ok: false, error: 'timeout' }); });
    r.on('error', e => ok({ ok: false, error: e.code || e.message }));
  });
}

const server = http.createServer(async (req, res) => {
  const seg = (/^\/([a-z]+)(?=\/|$|\?)/.exec(req.url) || [])[1];
  if (req.url === '/' || req.url === '') { res.writeHead(302, { Location: '/' + FIRST + '/' }); return res.end(); }
  if (req.url === '/healthz') {
    const out = { ok: true, gateway: true, apps: {} };
    for (const [k, t] of Object.entries(ROUTES)) { const h = await check(t); out.apps[k] = { at: t.host + ':' + t.port, ok: !!h.ok, version: h.version || '' }; }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end(JSON.stringify(out));
  }
  const to = seg && ROUTES[seg];
  if (!to) { res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(page(404, '找不到這個頁面', '網址不對，請確認是 /pm/、/erp/ 或 /hr/ 開頭。')); }
  const headers = Object.assign({}, req.headers);
  const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  headers['x-forwarded-for'] = headers['x-forwarded-for'] ? headers['x-forwarded-for'] + ', ' + ip : ip;
  const up = http.request({ host: to.host, port: to.port, method: req.method, path: req.url, headers }, r => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  up.setTimeout(0);
  up.on('error', e => {
    if (res.headersSent) return res.destroy();
    res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '30' });
    res.end(page(503, (NAMES[seg] || seg) + '暫時無法使用', (NAMES[seg] || seg) + '可能正在更新或重新啟動。'));
  });
  req.pipe(up);
  req.on('aborted', () => up.destroy());
});
server.requestTimeout = 0;
server.headersTimeout = 65000;
server.keepAliveTimeout = 61000;
server.on('clientError', (e, sock) => { try { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch (x) {} });
server.listen(PORT, HOST, () => log('總機已啟動：' + PORT + ' → ' + Object.entries(ROUTES).map(([k, t]) => '/' + k + '/ → ' + t.host + ':' + t.port).join('、')));
process.on('uncaughtException', e => log('總機錯誤', e));
