// Xray-ядро для Windows: загрузка подписки INCY, сборка TUN-конфига и проверка запущенного процесса.
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const MAX_SUB_BYTES = 8 * 1024 * 1024;

function binPath(app, name) {
  const candidates = [];
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'bin', name));
  candidates.push(path.join(__dirname, 'bin', name));
  for (const p of candidates) { try { if (fs.existsSync(p)) return p; } catch (e) {} }
  return candidates[0] || name;
}
function exePath(app) { return binPath(app, 'xray.exe'); }
function xrayDir(app) {
  const d = path.join(app.getPath('userData'), 'xray');
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function configFile(app) { return path.join(xrayDir(app), 'config.json'); }
function pidFile(app) { return path.join(xrayDir(app), 'xray.pid'); }
function logFile(app) { return path.join(xrayDir(app), 'xray.log'); }

function fetchSubscription(urlText, cb) {
  let current = String(urlText || '').trim();
  if (!current) return cb(null, 'Вставьте ссылку на подписку INCY');
  let redirects = 10;
  let finished = false;
  const fail = msg => { if (!finished) { finished = true; cb(null, msg); } };
  const ok = text => { if (!finished) { finished = true; cb(text, null); } };
  const step = () => {
    let u;
    try { u = new URL(current); } catch (e) { return fail('Неверная ссылка подписки'); }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return fail('Поддерживаются только ссылки http:// и https://');
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, {
      method: 'GET',
      headers: {
        'User-Agent': 'INCY/4.0.8/android',
        'Accept': '*/*',
        'x-client': 'INCY',
        'x-app-version': '4.0.8',
        'x-device-os': 'android',
        'x-ver-os': '14',
        'x-device-model': 'LocalVPN',
        'x-device-locale': 'ru-RU',
        'x-hwid': 'localvpn-desktop',
      },
      timeout: 40000,
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects-- <= 0) return fail('Слишком много перенаправлений');
        current = new URL(res.headers.location, u).toString();
        return step();
      }
      if (res.statusCode !== 200) { res.resume(); return fail('Сервер подписки ответил ошибкой ' + res.statusCode); }
      const chunks = [];
      let total = 0;
      res.on('data', c => {
        total += c.length;
        if (total > MAX_SUB_BYTES) { req.destroy(); return fail('Подписка по ссылке слишком большая'); }
        chunks.push(c);
      });
      res.on('end', () => ok(Buffer.concat(chunks).toString('utf8')));
      res.on('error', e => fail('Не удалось скачать подписку: ' + (e.message || e)));
    });
    req.on('timeout', () => { req.destroy(); fail('Сервер подписки не ответил вовремя'); });
    req.on('error', e => fail('Не удалось скачать подписку: ' + (e.message || e)));
    req.end();
  };
  step();
}

function normalizeOutbounds(list) {
  return (Array.isArray(list) ? list : []).map(o => {
    if (!o || typeof o !== 'object') return o;
    if (String(o.protocol || '').toLowerCase() === 'vless' && o.settings && Array.isArray(o.settings.vnext) && o.settings.vnext.length) {
      const v = o.settings.vnext[0] || {};
      const u = Array.isArray(v.users) && v.users[0] || {};
      const ns = Object.assign({}, o.settings);
      delete ns.vnext;
      ns.address = v.address;
      ns.port = v.port;
      if (u.id !== undefined) ns.id = u.id;
      if (u.flow !== undefined) ns.flow = u.flow;
      if (u.encryption !== undefined) ns.encryption = u.encryption;
      return Object.assign({}, o, { settings: ns });
    }
    return o;
  });
}

function buildConfig(configObj) {
  const raw = typeof configObj === 'string' ? JSON.parse(configObj) : configObj;
  const outbounds = normalizeOutbounds(raw && raw.outbounds).filter(o => o && o.protocol);
  if (!outbounds.length) throw new Error('В конфиге INCY нет серверов');
  return {
    log: { loglevel: 'warning' },
    inbounds: [{
      tag: 'tun',
      protocol: 'tun',
      port: 0,
      settings: {
        name: 'LocalVPN',
        desc: 'Wintun',
        mtu: 1500,
        dns: ['1.1.1.1', '1.0.0.1'],
        autoSystemRoutingTable: ['0.0.0.0/0', '::/0'],
        autoOutboundsInterface: 'auto',
        autoSystemWfpBlockLeak: ['dns', 'misconfigtun'],
      },
    }],
    outbounds,
  };
}

function readPid(app) {
  try {
    const j = JSON.parse(fs.readFileSync(pidFile(app), 'utf8'));
    const pid = parseInt(j.pid, 10);
    if (pid > 0) return { pid, name: String(j.name || 'INCY') };
  } catch (e) {}
  return null;
}
function isRunningName(app) {
  const p = readPid(app);
  if (!p) return '';
  try { process.kill(p.pid, 0); return p.name; } catch (e) { return ''; }
}
function writePid(app, pid, name) {
  try { fs.writeFileSync(pidFile(app), JSON.stringify({ pid, name }), 'utf8'); } catch (e) {}
}
function clearPid(app) {
  try { fs.unlinkSync(pidFile(app)); } catch (e) {}
}

module.exports = { exePath, binPath, configFile, pidFile, logFile, fetchSubscription, buildConfig, normalizeOutbounds, isRunningName, readPid, writePid, clearPid };
