// Помощник LocalVPN на Windows: один раз спрашивает права администратора,
// затем включает/выключает службы WireGuard/AmneziaWG без окон UAC.
const net = require('net');
const { spawn } = require('child_process');

const TASK = 'LocalVPNHelper';
const PIPE = '\\\\.\\pipe\\localvpn-helper';
const WG_PATHS = [
  'C:\\Program Files\\WireGuard\\wireguard.exe',
  'C:\\Program Files (x86)\\WireGuard\\wireguard.exe',
];
const AWG_PATHS = [
  'C:\\Program Files\\AmneziaWG\\amneziawg.exe',
  'C:\\Program Files (x86)\\AmneziaWG\\amneziawg.exe',
];

const xmlEscape = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

module.exports = function createElevator(app, ctx) {
  const { path, fs, os, execFile, ps, runExe, sleep } = ctx;

  let server = null;
  let seq = 0;
  let idleTimer = null;
  let ensurePromise = null;

  const userDir = () => app.getPath('userData');
  const tunnelsDir = () => path.join(userDir(), 'tunnels');
  const tokenFile = () => path.join(userDir(), 'helper.token');

  function token() {
    try {
      const old = fs.readFileSync(tokenFile(), 'utf8').trim();
      if (/^[0-9a-f]{32,}$/i.test(old)) return old;
    } catch (e) {}
    const t = require('crypto').randomBytes(24).toString('hex');
    try {
      fs.mkdirSync(userDir(), { recursive: true });
      fs.writeFileSync(tokenFile(), t, { encoding: 'utf8' });
    } catch (e) {}
    return t;
  }

  const safeName = name => /^[A-Za-z0-9_=+.-]{1,32}$/.test(String(name || ''));
  function allowedExe(exe) {
    const v = String(exe || '');
    return (WG_PATHS.includes(v) || AWG_PATHS.includes(v)) && fs.existsSync(v);
  }
  function insideTunnels(file) {
    try {
      const dir = path.resolve(tunnelsDir()) + path.sep;
      const abs = path.resolve(String(file || ''));
      if (!abs.startsWith(dir)) return false;
      const base = path.basename(abs);
      return /^[A-Za-z0-9_=+.-]{1,32}\.conf$/.test(base) && fs.existsSync(abs);
    } catch (e) { return false; }
  }
  function allowedXrayExe(exe) {
    try {
      const v = path.resolve(String(exe || ''));
      const allowed = [];
      if (process.resourcesPath) allowed.push(path.resolve(path.join(process.resourcesPath, 'bin', 'xray.exe')));
      allowed.push(path.resolve(path.join(__dirname, 'bin', 'xray.exe')));
      return allowed.includes(v) && fs.existsSync(v);
    } catch (e) { return false; }
  }
  function insideXrayDir(file) {
    try {
      const dir = path.resolve(path.join(userDir(), 'xray')) + path.sep;
      const abs = path.resolve(String(file || ''));
      return abs.startsWith(dir);
    } catch (e) { return false; }
  }

  function run(cmd, args, ms) {
    return new Promise(resolve => {
      execFile(cmd, args, { windowsHide: true, timeout: ms || 15000 }, (err, out, serr) => {
        resolve({ err: !!err, out: String(out || ''), serr: String(serr || '') });
      });
    });
  }

  async function act(action, p) {
    try {
      if (action === 'ping') return { ok: true, admin: true };
      if (action === 'tunnel-on') {
        if (!allowedExe(p.eng)) throw new Error('Недопустимый файл WireGuard/AmneziaWG');
        if (!insideTunnels(p.file)) throw new Error('Недопустимый файл настроек туннеля');
        await runExe(p.eng, ['/installtunnelservice', p.file], 40000);
        return { ok: true };
      }
      if (action === 'tunnel-off') {
        if (!allowedExe(p.exe) || !safeName(p.name)) throw new Error('Недопустимый запрос');
        await runExe(p.exe, ['/uninstalltunnelservice', p.name], 40000);
        return { ok: true };
      }
      if (action === 'xray-on') {
        if (!allowedXrayExe(p.exe)) throw new Error('Недопустимый файл Xray');
        if (!insideXrayDir(p.file) || !insideXrayDir(p.pidFile) || !insideXrayDir(p.logFile)) throw new Error('Недопустимый файл настроек Xray');
        let logFd = null;
        try { logFd = fs.openSync(p.logFile, 'a'); } catch (e) {}
        const child = spawn(p.exe, ['run', '-c', p.file], {
          detached: true, windowsHide: true,
          stdio: ['ignore', logFd !== null ? logFd : 'ignore', logFd !== null ? logFd : 'ignore'],
        });
        if (!child || !child.pid) throw new Error('Не удалось запустить Xray');
        child.unref();
        if (logFd !== null) { try { fs.closeSync(logFd); } catch (e) {} }
        fs.writeFileSync(p.pidFile, JSON.stringify({ pid: child.pid, name: String(p.name || 'INCY') }), 'utf8');
        return { ok: true };
      }
      if (action === 'xray-off') {
        if (!insideXrayDir(p.pidFile)) throw new Error('Недопустимый файл Xray');
        let pid = 0;
        try { pid = parseInt(JSON.parse(fs.readFileSync(p.pidFile, 'utf8')).pid, 10); } catch (e) {}
        if (pid > 0) await run('taskkill.exe', ['/PID', String(pid), '/T', '/F'], 10000);
        try { fs.unlinkSync(p.pidFile); } catch (e) {}
        return { ok: true };
      }
      return { ok: false, error: 'Неизвестное действие' };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  function touchIdle() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      try { if (server) server.close(); } catch (e) {}
      try { app.quit(); } catch (e) {}
    }, 120000);
    if (idleTimer.unref) idleTimer.unref();
  }

  function accept(conn) {
    touchIdle();
    conn.setEncoding('utf8');
    let buf = '';
    conn.on('data', chunk => {
      touchIdle();
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const parts = line.split('\t');
        if (parts.length < 4) continue;
        const [sq, tok, action] = parts;
        let payload = {};
        try { payload = JSON.parse(Buffer.from(parts[3], 'base64').toString('utf8') || '{}'); } catch (e) {}
        const reply = obj => { try { conn.write(JSON.stringify(Object.assign({ seq: sq }, obj)) + '\n'); } catch (e) {} };
        if (tok !== token()) { reply({ ok: false, error: 'Нет доступа к помощнику' }); continue; }
        act(action, payload).then(reply);
      }
    });
    conn.on('error', () => {});
  }

  function startHelperServer() {
    return new Promise((resolve, reject) => {
      if (server) { resolve(); return; }
      const s = net.createServer(accept);
      s.once('error', reject);
      s.listen(PIPE, () => {
        s.removeListener('error', reject);
        s.on('error', () => {});
        server = s;
        touchIdle();
        resolve();
      });
    });
  }

  function send(action, payload, timeoutMs) {
    return new Promise(resolve => {
      const sq = String(++seq);
      const line = [sq, token(), action, Buffer.from(JSON.stringify(payload || {})).toString('base64')].join('\t') + '\n';
      let done = false;
      const finish = r => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
      const timer = setTimeout(() => finish({ ok: false, timeout: true, error: 'Помощник не ответил вовремя' }), timeoutMs || 45000);
      let conn;
      try {
        conn = net.connect(PIPE, () => { try { conn.write(line); } catch (e) {} });
      } catch (e) {
        finish({ ok: false, connect: true, error: String((e && e.message) || e) });
        return;
      }
      conn.setEncoding('utf8');
      let buf = '';
      conn.on('data', d => {
        buf += d;
        const i = buf.indexOf('\n');
        if (i < 0) return;
        try {
          const r = JSON.parse(buf.slice(0, i));
          if (String(r.seq) === sq) { try { conn.end(); } catch (e) {} finish(r); }
        } catch (e) {}
      });
      conn.on('error', err => finish({ ok: false, connect: true, error: String((err && err.message) || err) }));
      conn.on('close', () => finish({ ok: false, connect: true, error: 'Помощник закрыл соединение' }));
    });
  }

  async function waitUp(ms) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const r = await send('ping', {}, 1200);
      if (r && r.ok) return true;
      if (r && r.timeout) return false;
      await sleep(250);
    }
    return false;
  }

  async function currentUser() {
    const r = await run('whoami.exe', [], 5000);
    const s = r.out.trim();
    if (s) return s;
    const u = os.userInfo().username;
    return u.includes('\\') ? u : `${os.hostname()}\\${u}`;
  }

  async function writeTaskXml() {
    const full = await currentUser();
    const exe = xmlEscape(process.execPath);
    const user = xmlEscape(full);
    const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>LocalVPN helper</Description></RegistrationInfo>
  <Principals>
    <Principal id="Author">
      <UserId>${user}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>false</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${exe}</Command>
      <Arguments>--helper</Arguments>
    </Exec>
  </Actions>
</Task>`;
    const p = path.join(os.tmpdir(), `localvpn-helper-${process.pid}.xml`);
    fs.writeFileSync(p, Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(xml, 'utf16le')]));
    return p;
  }

  // Создать задачу планировщика отпущенную с правами администратора (один раз).
  // Сначала пробуем XML (без проблем с датой/локалью), потом запасной вариант.
  async function setupTask() {
    let xmlPath = '';
    try {
      xmlPath = await writeTaskXml();
      let r = await run('schtasks.exe', ['/Create', '/TN', TASK, '/XML', xmlPath, '/F'], 15000);
      if (r.err) {
        const tr = `"${process.execPath}" --helper`;
        r = await run('schtasks.exe', ['/Create', '/TN', TASK, '/TR', tr, '/SC', 'ONCE', '/SD', '01/01/2000', '/ST', '00:00', '/RL', 'HIGHEST', '/IT', '/F'], 15000);
      }
      return !r.err;
    } catch (e) {
      return false;
    } finally {
      if (xmlPath) { try { fs.unlinkSync(xmlPath); } catch (e) {} }
    }
  }

  async function createTaskElevated() {
    let xmlPath = '';
    try {
      xmlPath = await writeTaskXml();
      const q = ['/Create', '/TN', TASK, '/XML', xmlPath, '/F'].map(a => `'${a.replace(/'/g, "''")}'`).join(',');
      const script = `$p = Start-Process -FilePath 'schtasks.exe' -ArgumentList @(${q}) -Verb RunAs -WindowStyle Hidden -Wait -PassThru; if($p){ exit $p.ExitCode } else { exit 0 }`;
      const res = await ps(script, 120000);
      return !res.err;
    } catch (e) {
      return false;
    } finally {
      if (xmlPath) { try { fs.unlinkSync(xmlPath); } catch (e) {} }
    }
  }

  async function ensure() {
    if (process.platform !== 'win32') return false;
    const pingOk = async () => { const r = await send('ping', {}, 1200); return !!(r && r.ok); };
    if (await pingOk()) return true;
    if (!ensurePromise) {
      ensurePromise = (async () => {
        try {
          if (await pingOk()) return true;
          let r = await run('schtasks.exe', ['/Run', '/TN', TASK], 8000);
          if (!r.err && await waitUp(5000)) return true;
          if (!(await createTaskElevated())) return false;
          r = await run('schtasks.exe', ['/Run', '/TN', TASK], 8000);
          return waitUp(8000);
        } finally { ensurePromise = null; }
      })();
    }
    try { return await ensurePromise; } catch (e) { return false; }
  }

  // Выполнить действие через помощника. true — сделано; false — помощника нет/не ответил
  // (вызывающий сам попросит UAC). Если помощник вернул ошибку действия — бросаем её наверх.
  async function runViaHelper(action, payload) {
    if (!(await ensure())) return false;
    const r = await send(action, payload, 60000);
    if (r && r.ok) return true;
    if (r && !r.timeout && !r.connect && r.error) throw new Error(r.error);
    return false;
  }

  async function setup() {
    if (process.platform !== 'win32') return;
    await setupTask();
    await run('schtasks.exe', ['/Delete', '/TN', 'LocalVPNHelperSetup', '/F'], 6000);
  }

  async function cleanup() {
    await run('schtasks.exe', ['/End', '/TN', TASK], 6000);
    await run('schtasks.exe', ['/Delete', '/TN', TASK, '/F'], 6000);
  }

  // Запуск самой программы в роли помощника (из задачи планировщика)
  if (process.argv.includes('--helper')) {
    app.on('window-all-closed', () => {});
    app.whenReady().then(async () => {
      try {
        token();
        await startHelperServer();
      } catch (e) {
        try { app.quit(); } catch (err) {}
        return;
      }
      const keep = setInterval(() => {}, 1 << 30);
      app.on('before-quit', () => {
        clearInterval(keep);
        clearTimeout(idleTimer);
        try { if (server) server.close(); } catch (e) {}
      });
    });
    return { mode: 'helper' };
  }
  if (process.argv.includes('--helper-setup')) {
    app.whenReady().then(async () => { await setup(); app.quit(); });
    return { mode: 'setup' };
  }
  if (process.argv.includes('--uninstall-cleanup')) {
    app.whenReady().then(async () => { await cleanup(); app.quit(); });
    return { mode: 'cleanup' };
  }

  return { mode: '', runViaHelper, ensure, send };
};
