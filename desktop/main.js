const { app, BrowserWindow, ipcMain, clipboard, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const https = require('https');
const { execFile } = require('child_process');
const proxy = require('./proxy');
const helperLib = require('./elevator');
const xray = require('./xray');

// --- Помощник: включение VPN без окна UAC (права администратора запрашиваются один раз) ---
let helper = null;
function initHelper() {
  if (!helper) {
    try { helper = helperLib(app, { path, fs, os, execFile, ps, runExe, setSystemProxy, sleep }); } catch (e) { helper = null; }
  }
  return helper;
}

const WG_PATHS = [
  'C:\\Program Files\\WireGuard\\wireguard.exe',
  'C:\\Program Files (x86)\\WireGuard\\wireguard.exe',
];
const AWG_PATHS = [
  'C:\\Program Files\\AmneziaWG\\amneziawg.exe',
  'C:\\Program Files (x86)\\AmneziaWG\\amneziawg.exe',
];

let win = null;
let runningCache = { at: 0, list: [] };

function wgExe() {
  for (const p of WG_PATHS) {
    try { if (fs.existsSync(p)) return p; } catch (e) {}
  }
  return '';
}
function awgExe() {
  for (const p of AWG_PATHS) {
    try { if (fs.existsSync(p)) return p; } catch (e) {}
  }
  return '';
}
// AmneziaWG лучше: та же защита, но с маскировкой от блокировок.
function engine() {
  const a = awgExe();
  if (a) return { kind: 'amneziawg', exe: a };
  const w = wgExe();
  if (w) return { kind: 'wireguard', exe: w };
  return { kind: 'none', exe: '' };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

function ps(script, timeoutMs) {
  return new Promise(resolve => {
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout: timeoutMs || 20000 }, (err, out, serr) => resolve({ err, out: String(out || ''), serr: String(serr || '') }));
  });
}

// Запуск wireguard.exe / amneziawg.exe (в том числе из процесса-помощника с правами администратора)
function runExe(exe, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(exe, args, { windowsHide: true, timeout: timeoutMs || 30000 }, (err, out, serr) => {
      if (err) { reject(new Error(String(serr || out || (err && err.message) || 'Команда не выполнена').trim())); return; }
      resolve({ out: String(out || ''), serr: String(serr || '') });
    });
  });
}

async function readRunning() {
  const script = "$s=@(); Get-Service | Where-Object { ($_.Name -like 'WireGuardTunnel$*' -or $_.Name -like 'AmneziaWGTunnel$*') -and $_.Status -eq 'Running' } | ForEach-Object { $s += $_.Name.Substring(16) }; if($s.Count -eq 0){ '[]' } else { $s | ConvertTo-Json -Compress }";
  const { err, out } = await ps(script);
  let list = [];
  if (!err) {
    try {
      const v = JSON.parse(out.trim() || '[]');
      list = Array.isArray(v) ? v : [v];
    } catch (e) { list = []; }
  }
  try {
    const xn = xray.isRunningName(app);
    if (xn && !list.includes(xn)) list.push(xn);
  } catch (e) {}
  return list;
}

function refreshRunning() {
  return readRunning().then(list => {
    runningCache = { at: Date.now(), list };
    return list;
  });
}

function sendTunnelState(list, error) {
  if (win && !win.isDestroyed()) win.webContents.send('tunnel-state', list, error || null);
}

// Обычный WireGuard не понимает ключи AmneziaWG и маршрутизацию по приложениям.
function sanitizeConfig(text, keepAwg) {
  const drop = /^(Jc|Jmin|Jmax|S[1-4]|H[1-4]|I[1-5])\s*=/i;
  const dropApp = /^(IncludedApplications|ExcludedApplications)\s*=/i;
  const dropComment = /^#\s*(Только для приложения|Name\s*=)/i;
  return String(text || '')
    .split(/\r?\n/)
    .filter(line => {
      const t = line.trim();
      if (dropApp.test(t) || dropComment.test(t)) return false;
      if (!keepAwg && drop.test(t)) return false;
      return true;
    })
    .join('\n');
}

function elevate(exe, args) {
  if (!exe) return Promise.reject(new Error('Не найден ни WireGuard, ни AmneziaWG для Windows'));
  const quoted = args.map(a => `'${String(a).replace(/'/g, "''")}'`).join(',');
  const script = `$p = Start-Process -FilePath '${exe.replace(/'/g, "''")}' -ArgumentList ${quoted} -Verb RunAs -Wait -PassThru; if($p){ exit $p.ExitCode } else { exit 0 }`;
  return ps(script, 120000).then(({ err, serr }) => {
    if (err) throw new Error(serr || 'Не удалось выполнить действие (возможно, отменено в окне администратора)');
  });
}

function serviceExists(prefix, name) {
  const full = prefix + '$' + name;
  const script = `if(Get-Service -Name '${full.replace(/'/g, "''")}' -ErrorAction SilentlyContinue){ '1' } else { '0' }`;
  return ps(script).then(({ out }) => out.trim() === '1');
}

async function stopXray(app) {
  const p = xray.readPid(app);
  if (!p) { xray.clearPid(app); return; }
  const h = initHelper();
  const viaHelper = async (action, payload) => {
    if (!h || !h.runViaHelper) return false;
    return await h.runViaHelper(action, payload);
  };
  try {
    if (!(await viaHelper('xray-off', { pidFile: xray.pidFile(app) }))) {
      await ps(`Stop-Process -Id ${p.pid} -Force -ErrorAction SilentlyContinue`, 10000);
    }
  } catch (e) {
    try { process.kill(p.pid); } catch (err) {}
  }
  xray.clearPid(app);
  await sleep(500);
}

async function startXray(app, name, configText) {
  const exe = xray.exePath(app);
  if (!fs.existsSync(exe)) throw new Error('Не найден xray.exe в установке LocalVPN');
  if (xray.isRunningName(app)) await stopXray(app);
  const cfg = xray.buildConfig(configText);
  const file = xray.configFile(app);
  const pidFile = xray.pidFile(app);
  const logFile = xray.logFile(app);
  fs.writeFileSync(file, JSON.stringify(cfg), 'utf8');
  try { fs.writeFileSync(logFile, '', 'utf8'); } catch (e) {}
  const h = initHelper();
  const viaHelper = async (action, payload) => {
    if (!h || !h.runViaHelper) return false;
    return await h.runViaHelper(action, payload);
  };
  if (!(await viaHelper('xray-on', { exe, file, pidFile, logFile, name }))) {
    const script = `$p = Start-Process -FilePath '${exe.replace(/'/g, "''")}' -ArgumentList 'run','-c','${file.replace(/'/g, "''")}' -Verb RunAs -WindowStyle Hidden -PassThru; $p.Id`;
    const { err, out } = await ps(script, 120000);
    const pid = parseInt(String(out || '').trim(), 10) || 0;
    if (err || !pid) throw new Error('Не удалось запустить Xray (возможно, отменено окно администратора)');
    xray.writePid(app, pid, name);
  }
  await sleep(1500);
  if (!xray.isRunningName(app)) {
    let tail = '';
    try { tail = fs.readFileSync(logFile, 'utf8').split(/\r?\n/).slice(-3).join(' '); } catch (e) {}
    throw new Error('Xray не запустился' + (tail ? ': ' + tail : '. Проверьте права администратора'));
  }
}

function safeName(name) {
  return String(name || 'tunnel').replace(/[^A-Za-z0-9_=+.-]/g, '_').slice(0, 32) || 'tunnel';
}

function tunnelsDir() {
  const dir = path.join(app.getPath('userData'), 'tunnels');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// --- Резервная копия (папка на диске) ---
const BACKUP_FILE = 'localvpn-backup.json';
let backupCfg = { folder: '', savedAt: 0 };
function cfgPath() { return path.join(app.getPath('userData'), 'desktop.json'); }
function loadCfg() {
  try {
    const j = JSON.parse(fs.readFileSync(cfgPath(), 'utf8'));
    if (j && j.backupFolder) backupCfg.folder = j.backupFolder;
    if (j && j.backupSavedAt) backupCfg.savedAt = j.backupSavedAt;
  } catch (e) {}
}
function saveCfg() {
  try { fs.writeFileSync(cfgPath(), JSON.stringify({ backupFolder: backupCfg.folder, backupSavedAt: backupCfg.savedAt }), 'utf8'); } catch (e) {}
}

// --- Системный прокси Windows (WinINET) ---
function setSystemProxy(enable, server) {
  // Системный прокси живёт в разделе текущего пользователя Windows — права администратора не нужны,
  // поэтому окно UAC здесь не появляется.
  const safe = String(server || '').replace(/[^A-Za-z0-9.:\-\[\]=]/g, '');
  const lines = [
    "$k='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'",
    `Set-ItemProperty -Path $k -Name ProxyEnable -Value ${enable ? 1 : 0}`,
  ];
  if (enable && safe) lines.push(`Set-ItemProperty -Path $k -Name ProxyServer -Value '${safe}'`);
  lines.push("try{ $sig='[DllImport(\"wininet.dll\")] public static extern bool InternetSetOption(IntPtr h,int o,IntPtr b,int l);'; $t=Add-Type -MemberDefinition $sig -Name W -Namespace X -PassThru; $t::InternetSetOption([IntPtr]::Zero,39,[IntPtr]::Zero,0); $t::InternetSetOption([IntPtr]::Zero,37,[IntPtr]::Zero,0) }catch{}");
  return ps(lines.join('; ')).then(({ err, serr }) => {
    if (err) throw new Error(serr || 'Не удалось изменить настройки прокси Windows');
  });
}

function lanIp() {
  try {
    const nets = os.networkInterfaces();
    for (const key of Object.keys(nets)) {
      for (const ni of nets[key] || []) {
        if (ni.family === 'IPv4' && !ni.internal && !ni.address.startsWith('169.254.')) return ni.address;
      }
    }
  } catch (e) {}
  return '';
}

function registerWarp(pubKey, done) {
  if (!pubKey) return done(null, 'Нет ключа');
  const body = JSON.stringify({
    fcm_token: '', install_id: '', key: pubKey, locale: 'en_US', model: 'PC',
    tos: new Date().toISOString(), serial_number: '', os_version: '16.0.0',
    key_type: 'curve25519', tunnel_type: 'wireguard',
  });
  const req = https.request({
    host: 'api.cloudflareclient.com',
    path: '/v0a5641/reg',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'User-Agent': '1.1.1.1/6.38.9-5641 (Android 16.0.0)',
      'CF-Client-Version': 'a-6.38.9-5641',
      'Content-Length': Buffer.byteLength(body),
    },
    timeout: 15000,
  }, res => {
    let data = '';
    res.on('data', c => data += c);
    res.on('end', () => {
      try {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          const j = JSON.parse(data);
          const peer = j.config && j.config.peers && j.config.peers[0];
          const addr = j.config && j.config.interface && j.config.interface.addresses;
          done({ address4: addr && addr.v4, peerPublicKey: peer && peer.public_key }, null);
        } else {
          done(null, 'Cloudflare ответил ' + res.statusCode);
        }
      } catch (e) { done(null, 'Не удалось разобрать ответ Cloudflare'); }
    });
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', () => done(null, 'Нет связи с Cloudflare'));
  req.write(body);
  req.end();
}

// Загрузка текста по ссылке (конфиг .conf). Только http/https, не более 200 КБ.
function fetchText(url, redirects, cb) {
  let u;
  try { u = new URL(url); } catch (e) { cb(null, 'Ссылка выглядит некорректно'); return; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') { cb(null, 'Поддерживаются только ссылки http:// и https://'); return; }
  const lib = u.protocol === 'https:' ? https : require('http');
  const req = lib.get(u, { headers: { 'User-Agent': 'LocalVPN' }, timeout: 20000 }, res => {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
      res.resume();
      let next;
      try { next = new URL(res.headers.location, u).toString(); } catch (e) { cb(null, 'Сервер вернул неверный адрес перенаправления'); return; }
      fetchText(next, redirects - 1, cb);
      return;
    }
    if (res.statusCode !== 200) { res.resume(); cb(null, 'Сервер ответил ошибкой ' + res.statusCode); return; }
    let data = '';
    let tooBig = false;
    res.setEncoding('utf8');
    res.on('data', chunk => { data += chunk; if (data.length > 200000) { tooBig = true; req.destroy(); } });
    res.on('end', () => {
      if (tooBig) { cb(null, 'Файл по ссылке слишком большой'); return; }
      cb(data, null);
    });
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', e => cb(null, 'Не удалось скачать по ссылке: ' + ((e && e.code === 'ENOTFOUND') ? 'сервер не найден' : 'нет соединения')));
}

function createWindow() {
  win = new BrowserWindow({
    width: 640,
    height: 900,
    minWidth: 520,
    minHeight: 640,
    backgroundColor: '#0f1216',
    autoHideMenuBar: true,
    title: 'LocalVPN',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.setMenuBarVisibility(false);
  if (process.env.LOCALVPN_DEBUG) {
    win.webContents.on('console-message', (e, level, message, line, sourceId) => {
      console.log('[renderer]', level, message, line, sourceId);
    });
    win.webContents.on('render-process-gone', (e, details) => console.log('[gone]', JSON.stringify(details)));
  }
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  const index = path.join(__dirname, 'ui', 'index.html');
  if (!fs.existsSync(index)) {
    win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<h3 style="font-family:sans-serif;padding:24px">Интерфейс не собран.<br>Запустите: python tools/build_web.py, затем npm run sync</h3>'));
  } else {
    win.loadFile(index);
  }
}

// Запускаем помощника (или режим настройки/очистки из установщика) до создания окна
helper = initHelper();
const helperMode = !!(helper && helper.mode);
if (!helperMode) {
  app.whenReady().then(async () => {
    loadCfg();
    createWindow();
    await refreshRunning();
    setInterval(() => { refreshRunning(); }, 5000);
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });

  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  let tunnelQuitHandled = false;
  let xrayQuitHandled = false;
  app.on('before-quit', ev => {
    try { proxy.stop(); } catch (e) {}
    try {
      if (xray.isRunningName(app) && !xrayQuitHandled) {
        xrayQuitHandled = true;
        ev.preventDefault();
        stopXray(app).catch(() => {}).then(() => app.quit());
        return;
      }
    } catch (e) {}
    try {
      if (!proxy.isTunnelRunning() || tunnelQuitHandled) return;
      tunnelQuitHandled = true;
      ev.preventDefault();
      proxy.stopTunnel();
      setSystemProxy(false).catch(() => {}).then(() => app.quit());
    } catch (e) { try { proxy.stopTunnel(); } catch (err) {} }
  });
}

ipcMain.on('get-running-sync', e => { e.returnValue = JSON.stringify(runningCache.list); });
ipcMain.on('lan-ip', e => { e.returnValue = lanIp(); });
ipcMain.on('version', e => { e.returnValue = app.getVersion(); });
ipcMain.on('device-info', e => {
  e.returnValue = JSON.stringify({
    manufacturer: 'PC', model: os.hostname(),
    os: process.platform + ' ' + os.release(), sdk: 0,
    app: app.getVersion(), engine: engine().kind,
  });
});
ipcMain.on('copy', (e, text) => { try { clipboard.writeText(String(text || '')); } catch (err) {} });

ipcMain.on('set-tunnel', async (e, { name, on, config }) => {
  try {
    const safe = safeName(name);
    const eng = engine();
    if (eng.kind === 'none') throw new Error('Не найден WireGuard или AmneziaWG для Windows');
    const h = initHelper();
    const viaHelper = async (action, payload) => {
      if (!h || !h.runViaHelper) return false;
      return await h.runViaHelper(action, payload);
    };
    if (on) {
      const file = path.join(tunnelsDir(), safe + '.conf');
      fs.writeFileSync(file, sanitizeConfig(config, eng.kind === 'amneziawg'), 'utf8');
      // Сначала — через помощника (без окна UAC), иначе — обычный запрос прав администратора
      if (!(await viaHelper('tunnel-on', { eng: eng.exe, file }))) {
        await elevate(eng.exe, ['/installtunnelservice', file]);
      }
    } else {
      let exe = eng.exe;
      if (await serviceExists('AmneziaWGTunnel', safe) && awgExe()) exe = awgExe();
      else if (await serviceExists('WireGuardTunnel', safe) && wgExe()) exe = wgExe();
      if (!(await viaHelper('tunnel-off', { exe, name: safe }))) {
        await elevate(exe, ['/uninstalltunnelservice', safe]);
      }
    }
    await sleep(900);
    const list = await refreshRunning();
    sendTunnelState(list, null);
  } catch (err) {
    const list = await refreshRunning();
    sendTunnelState(list, String((err && err.message) || err));
  }
});

ipcMain.on('set-xray-tunnel', async (e, { name, on, config } = {}) => {
  const tn = String(name || 'INCY');
  try {
    if (on) {
      const cur = await refreshRunning();
      const other = cur.find(x => x !== tn);
      if (other) throw new Error('Сначала выключите другой VPN-туннель: одновременно может работать только один VPN');
      if (proxy.isTunnelRunning()) throw new Error('Сначала выключите прокси-туннель: VPN и прокси не работают одновременно');
      await startXray(app, tn, config);
    } else {
      await stopXray(app);
    }
    const list = await refreshRunning();
    sendTunnelState(list, null);
  } catch (err) {
    const list = await refreshRunning();
    sendTunnelState(list, String((err && err.message) || err));
  }
});

ipcMain.on('fetch-subscription', (e, url) => {
  xray.fetchSubscription(String(url || ''), (text, error) => {
    if (win && !win.isDestroyed()) win.webContents.send('subscription-result', text, error || null);
  });
});

ipcMain.on('engine-sync', e => {
  const eng = engine();
  e.returnValue = JSON.stringify({ kind: eng.kind, obfuscation: eng.kind === 'amneziawg' });
});

ipcMain.on('set-proxy', async (e, { on, options }) => {
  const send = (up, error) => { if (win && !win.isDestroyed()) win.webContents.send('proxy-state', up, error || null); };
  try {
    if (on) {
      let opts = {};
      try { opts = JSON.parse(options || '{}'); } catch (err) {}
      await proxy.start(opts);
      send(true, null);
    } else {
      proxy.stop();
      send(false, null);
    }
  } catch (err) {
    send(false, 'Не удалось запустить прокси: ' + String((err && err.message) || err));
  }
});

ipcMain.on('is-proxy-running-sync', e => { e.returnValue = proxy.isRunning(); });
ipcMain.on('proxy-stats', e => { e.returnValue = JSON.stringify(proxy.getStats()); });

ipcMain.on('set-proxy-tunnel', async (e, { on, cfg } = {}) => {
  const done = (id, error) => { if (win && !win.isDestroyed()) win.webContents.send('proxy-tunnel-state', id, error || null); };
  try {
    if (!on) { await setSystemProxy(false); proxy.stopTunnel(); done(null, null); return; }
    let p = {};
    try { p = JSON.parse(cfg || '{}'); } catch (err) {}
    if (!p.host || !p.port) { done(null, 'Не указан адрес прокси'); return; }
    const type = String(p.type || 'SOCKS5').toUpperCase();
    if (!['SOCKS5', 'SOCKS4', 'HTTP', 'HTTPS', 'SSH'].includes(type)) { done(null, p.type === 'MTProto' ? 'Прокси для Телеграма включается в самом Telegram — нажмите переключатель ещё раз после обновления' : 'Неизвестный тип прокси'); return; }
    const port = parseInt(p.port, 10);
    if (!(port > 0 && port < 65536)) { done(null, 'Порт — число от 1 до 65535'); return; }
    const local = await proxy.startTunnel({ type, host: String(p.host), port, user: String(p.user || ''), pass: String(p.pass || ''), secret: String(p.secret || '') });
    try {
      await setSystemProxy(true, `127.0.0.1:${local}`);
    } catch (err) {
      proxy.stopTunnel();
      throw err;
    }
    done(p.id, null);
  } catch (err) {
    proxy.stopTunnel();
    done(null, String((err && err.message) || err));
  }
});
ipcMain.on('proxy-tunnel-stats', e => {
  e.returnValue = proxy.isTunnelRunning() ? JSON.stringify(proxy.getTunnelStats()) : '{}';
});

// --- Резервная копия ---
ipcMain.on('backup-status', e => {
  e.returnValue = JSON.stringify({
    folder: backupCfg.folder ? path.basename(backupCfg.folder) : '',
    savedAt: backupCfg.savedAt,
    error: '',
  });
});
ipcMain.on('backup-choose', async (e, restore) => {
  const send = (ch, ...args) => { if (win && !win.isDestroyed()) win.webContents.send(ch, ...args); };
  try {
    if (restore) {
      const r = await dialog.showOpenDialog(win, {
        title: 'Выберите файл резервной копии',
        filters: [{ name: 'Резервная копия LocalVPN', extensions: ['json'] }],
        properties: ['openFile'],
      });
      if (r.canceled || !r.filePaths[0]) { send('backup-restore', null, null); return; }
      send('backup-restore', fs.readFileSync(r.filePaths[0], 'utf8'), null);
    } else {
      const r = await dialog.showOpenDialog(win, {
        title: 'Выберите папку для резервной копии',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (r.canceled || !r.filePaths[0]) { send('backup-folder', null, null); return; }
      backupCfg.folder = r.filePaths[0];
      saveCfg();
      send('backup-folder', path.basename(backupCfg.folder), null);
    }
  } catch (err) {
    send(restore ? 'backup-restore' : 'backup-folder', null, String((err && err.message) || err));
  }
});
ipcMain.on('backup-write', (e, json) => {
  try {
    if (!backupCfg.folder) return;
    fs.mkdirSync(backupCfg.folder, { recursive: true });
    fs.writeFileSync(path.join(backupCfg.folder, BACKUP_FILE), String(json || ''), 'utf8');
    backupCfg.savedAt = Date.now();
    saveCfg();
  } catch (err) {}
});
ipcMain.on('backup-disable', () => { backupCfg.folder = ''; backupCfg.savedAt = 0; saveCfg(); });

// --- Проверка обновлений (берём только Windows .exe из релизов) ---
let updPage = 'https://github.com/shokovri-hue/LocalVPN/releases';
function checkDesktopUpdate() {
  const send = st => { if (win && !win.isDestroyed()) win.webContents.send('update-state', st); };
  https.get({
    host: 'api.github.com',
    path: '/repos/shokovri-hue/LocalVPN/releases/latest',
    headers: { 'User-Agent': 'LocalVPN', Accept: 'application/vnd.github+json' },
    timeout: 15000,
  }, res => {
    let d = '';
    res.on('data', c => d += c);
    res.on('end', () => {
      try {
        const j = JSON.parse(d);
        const exe = (j.assets || []).find(a => /\.exe$/i.test(a.name || ''));
        if (!exe) { send({ state: 'none', checked: true }); return; }
        updPage = exe.browser_download_url;
        const tag = String(j.tag_name || '').replace(/^v/, '');
        if (tag && tag !== app.getVersion()) send({ state: 'available', version: tag, size: exe.size || 0 });
        else send({ state: 'none', checked: true });
      } catch (e) { send({ state: 'error', error: 'Не удалось проверить обновления' }); }
    });
  }).on('error', () => send({ state: 'error', error: 'Нет связи с GitHub' }));
}
ipcMain.on('check-update', () => checkDesktopUpdate());
ipcMain.on('open-update', () => { try { shell.openExternal(updPage); } catch (e) {} });
ipcMain.on('open-link', (e, url) => {
  const ok = res => { if (win && !win.isDestroyed()) win.webContents.send('open-link-result', !!res); };
  // Ссылка на MTProto-прокси Telegram (tg:// у установленного Telegram, либо https://t.me/proxy в браузере)
  const u = String(url || '').trim();
  if (!/^(tg:\/\/proxy\?|https:\/\/(t\.me|telegram\.me)\/proxy\?)/i.test(u)) { ok(false); return; }
  Promise.resolve().then(() => shell.openExternal(u)).then(() => ok(true)).catch(() => ok(false));
});

ipcMain.on('warp-register', (e, pubKey) => {
  registerWarp(pubKey, (data, error) => {
    if (win && !win.isDestroyed()) win.webContents.send('warp-result', data, error || null);
  });
});

ipcMain.on('fetch-url', (e, url) => {
  fetchText(String(url || ''), 5, (text, error) => {
    if (win && !win.isDestroyed()) win.webContents.send('fetch-result', text, error || null);
  });
});

// fetch-subscription выше уже обрабатывает подписку INCY (см. ipcMain.on('fetch-subscription')).

