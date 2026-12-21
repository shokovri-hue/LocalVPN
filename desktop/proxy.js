const net = require('net');
const http = require('http');
const tls = require('tls');

let socksSrv = null;
let httpSrv = null;
let stats = { rx: 0, tx: 0, since: 0 };
let running = false;

function parseAddr(s, defHost, defPort) {
  const v = String(s || '').trim();
  const i = v.lastIndexOf(':');
  if (i <= 0) return { host: defHost, port: defPort };
  const port = parseInt(v.slice(i + 1), 10);
  return { host: v.slice(0, i) || defHost, port: Number.isFinite(port) ? port : defPort };
}

function ipv6ToString(buf) {
  const parts = [];
  for (let i = 0; i < 16; i += 2) parts.push(buf.readUInt16BE(i).toString(16));
  return parts.join(':');
}

function connectUp(client, host, port, rest) {
  const up = net.connect({ host, port }, () => {
    try { client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); } catch (e) {}
    up.on('data', d => { stats.rx += d.length; });
    client.on('data', d => { stats.tx += d.length; });
    up.pipe(client);
    client.pipe(up);
    if (rest && rest.length) up.write(rest);
  });
  up.on('error', () => { try { client.destroy(); } catch (e) {} });
  up.on('close', () => { try { client.destroy(); } catch (e) {} });
  client.on('error', () => { try { up.destroy(); } catch (e) {} });
  client.on('close', () => { try { up.destroy(); } catch (e) {} });
}

function handleSocks(socket, opts) {
  const needAuth = !!opts.user;
  let stage = 0;
  let buf = Buffer.alloc(0);

  const fail = code => {
    try { socket.end(Buffer.from([5, code || 1, 0, 1, 0, 0, 0, 0, 0, 0])); } catch (e) {}
  };

  const onData = chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (true) {
      if (stage === 0) {
        if (buf.length < 2) return;
        const n = buf[1];
        if (buf.length < 2 + n) return;
        const methods = Array.from(buf.slice(2, 2 + n));
        const method = needAuth ? 0x02 : 0x00;
        if (!methods.includes(method)) { try { socket.end(Buffer.from([5, 0xff])); } catch (e) {} return; }
        socket.write(Buffer.from([5, method]));
        buf = buf.slice(2 + n);
        stage = needAuth ? 1 : 2;
        continue;
      }
      if (stage === 1) {
        if (buf.length < 2) return;
        const ulen = buf[1];
        if (buf.length < 2 + ulen + 1) return;
        const plen = buf[2 + ulen];
        if (buf.length < 3 + ulen + plen) return;
        const user = buf.slice(2, 2 + ulen).toString();
        const pass = buf.slice(3 + ulen, 3 + ulen + plen).toString();
        if (user !== opts.user || pass !== opts.pass) { try { socket.end(Buffer.from([1, 1])); } catch (e) {} return; }
        socket.write(Buffer.from([1, 0]));
        buf = buf.slice(3 + ulen + plen);
        stage = 2;
        continue;
      }
      if (stage === 2) {
        if (buf.length < 4) return;
        const atyp = buf[3];
        let addr = '';
        let need = 0;
        if (atyp === 1) {
          need = 4 + 4 + 2;
          if (buf.length < need) return;
          addr = Array.from(buf.slice(4, 8)).join('.');
        } else if (atyp === 3) {
          if (buf.length < 5) return;
          const l = buf[4];
          need = 4 + 1 + l + 2;
          if (buf.length < need) return;
          addr = buf.slice(5, 5 + l).toString();
        } else if (atyp === 4) {
          need = 4 + 16 + 2;
          if (buf.length < need) return;
          addr = ipv6ToString(buf.slice(4, 20));
        } else {
          fail(8);
          return;
        }
        const port = buf.readUInt16BE(need - 2);
        const rest = buf.slice(need);
        socket.removeListener('data', onData);
        connectUp(socket, addr, port, rest);
        return;
      }
    }
  };
  socket.on('data', onData);
  socket.on('error', () => {});
}

function checkAuth(req, opts) {
  if (!opts.user) return true;
  const h = req.headers['proxy-authorization'] || '';
  const m = /^Basic\s+(.+)$/i.exec(h);
  if (!m) return false;
  const raw = Buffer.from(m[1], 'base64').toString();
  return raw === `${opts.user}:${opts.pass}`;
}

function handleConnect(req, socket, head, opts) {
  if (!checkAuth(req, opts)) {
    try { socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="LocalProxy"\r\n\r\n'); } catch (e) {}
    return;
  }
  const i = req.url.lastIndexOf(':');
  const host = i > 0 ? req.url.slice(0, i) : req.url;
  const port = i > 0 ? parseInt(req.url.slice(i + 1), 10) || 443 : 443;
  const up = net.connect({ host, port }, () => {
    try { socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); } catch (e) {}
    up.on('data', d => { stats.rx += d.length; });
    socket.on('data', d => { stats.tx += d.length; });
    up.pipe(socket);
    socket.pipe(up);
  });
  if (head && head.length) up.write(head);
  up.on('error', () => { try { socket.destroy(); } catch (e) {} });
  up.on('close', () => { try { socket.destroy(); } catch (e) {} });
  socket.on('error', () => { try { up.destroy(); } catch (e) {} });
}

function handleRequest(req, res, opts) {
  if (!checkAuth(req, opts)) {
    res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="LocalProxy"' });
    res.end('Proxy authentication required');
    return;
  }
  let target;
  try { target = new URL(req.url); } catch (e) { res.writeHead(400); res.end('Bad request'); return; }
  if (target.protocol !== 'http:') { res.writeHead(400); res.end('Only http and CONNECT'); return; }
  const headers = Object.assign({}, req.headers);
  delete headers['proxy-connection'];
  delete headers['proxy-authorization'];
  headers.host = target.host;
  const up = http.request({
    host: target.hostname,
    port: target.port || 80,
    path: target.pathname + target.search,
    method: req.method,
    headers,
  }, upRes => {
    res.writeHead(upRes.statusCode || 502, upRes.headers);
    upRes.on('data', d => { stats.rx += d.length; });
    upRes.pipe(res);
  });
  req.on('data', d => { stats.tx += d.length; });
  req.pipe(up);
  up.on('error', () => { try { res.writeHead(502); res.end('Bad gateway'); } catch (e) {} });
}

// ===== Прокси-туннель: свой локальный прокси, который выходит через выбранный сервер =====
// Настройки Windows понимают только HTTP- и SOCKS-прокси без входа, а нам нужны ещё
// SOCKS5 с паролем, SOCKS4 и HTTPS. Поэтому системный прокси ставится на 127.0.0.1:<свой порт>,
// а он уже подключается к серверу пользователя выбранным способом.
let tunSrv = null;
let tunUp = null;
let tunSockets = new Set();
let tunStats = { rx: 0, tx: 0, since: 0 };

function socks5Error(code) {
  const map = {
    1: 'Прокси-сервер ответил общей ошибкой',
    2: 'Прокси-сервер запрещает такие подключения',
    3: 'Прокси-сервер не может выйти в сеть',
    4: 'Прокси-сервер не нашёл адрес сайта',
    5: 'Прокси-сервер отклонил подключение',
    6: 'Истекло время ожидания ответа прокси-сервера',
    7: 'Прокси-сервер не поддерживает такие подключения',
    8: 'Прокси-сервер не понял адрес',
  };
  return map[code] || 'Прокси-сервер отклонил подключение';
}

function socketReader(sock) {
  let buf = Buffer.alloc(0);
  const q = [];
  let closed = false;
  let failure = null;
  const onData = d => { buf = Buffer.concat([buf, d]); settle(); };
  const onErr = e => { failure = failure || e; settle(); };
  const onClose = () => { closed = true; settle(); };
  function settle() {
    while (q.length) {
      const w = q[0];
      let out = null;
      if (w.n != null) {
        if (buf.length >= w.n) { out = buf.slice(0, w.n); buf = buf.slice(w.n); }
      } else {
        const i = buf.indexOf(w.marker);
        if (i >= 0) { out = buf.slice(0, i + w.marker.length); buf = buf.slice(i + w.marker.length); }
      }
      if (!out) break;
      q.shift(); w.resolve(out);
    }
    if (q.length && (failure || closed)) {
      const err = failure || new Error('Прокси-сервер закрыл соединение');
      q.splice(0).forEach(w => w.reject(err));
    }
  }
  sock.on('data', onData);
  sock.on('error', onErr);
  sock.on('close', onClose);
  return {
    bytes: n => new Promise((resolve, reject) => { q.push({ n, resolve, reject }); settle(); }),
    until: marker => new Promise((resolve, reject) => { q.push({ marker, resolve, reject }); settle(); }),
    detach: () => {
      sock.removeListener('data', onData);
      sock.removeListener('error', onErr);
      sock.removeListener('close', onClose);
      const rest = buf;
      buf = Buffer.alloc(0);
      sock.resume();
      return rest;
    },
  };
}

function ipv6Bytes(addr) {
  let s = addr.replace(/^\[|\]$/g, '').toLowerCase();
  if (s.includes('.')) {
    const p = s.slice(s.lastIndexOf(':') + 1).split('.').map(Number);
    if (p.length !== 4) return null;
    s = s.slice(0, s.lastIndexOf(':') + 1) + ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16);
  }
  const halves = s.split('::');
  const left = (halves[0] || '').split(':').filter(x => x.length);
  const right = halves.length > 1 ? (halves[1] || '').split(':').filter(x => x.length) : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  const groups = [...left, ...Array(halves.length > 1 ? missing : 0).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[i])) return null;
    out.writeUInt16BE(parseInt(groups[i], 16), i * 2);
  }
  return out;
}

function socksAddr(host) {
  const clean = host.replace(/^\[|\]$/g, '');
  if (net.isIPv4(clean)) return Buffer.from([1, ...clean.split('.').map(Number)]);
  if (net.isIPv6(clean)) {
    const b = ipv6Bytes(clean);
    if (b) return Buffer.concat([Buffer.from([4]), b]);
  }
  const h = Buffer.from(host, 'utf8');
  return Buffer.concat([Buffer.from([3, h.length]), h]);
}

function dialTimeout(sock) {
  sock.setTimeout(15000);
  sock.once('timeout', () => { try { sock.destroy(new Error('Прокси-сервер не отвечает')); } catch (e) {} });
}

function finishDial(sock, r, done) {
  try { sock.setTimeout(0); } catch (e) {}
  const rest = r.detach();
  done(null, sock, rest);
}

function dialSocks5(up, host, port, done) {
  const sock = net.connect({ host: up.host, port: up.port });
  dialTimeout(sock);
  const r = socketReader(sock);
  sock.once('error', err => done(err));
  (async () => {
    const hasAuth = !!up.user;
    const methods = hasAuth ? [0x00, 0x02] : [0x00];
    sock.write(Buffer.from([5, methods.length, ...methods]));
    const m = await r.bytes(2);
    if (m[0] !== 5) throw new Error('Этот сервер не работает как SOCKS5 — проверьте тип прокси');
    if (m[1] === 0x02) {
      if (!hasAuth) throw new Error('Прокси-сервер требует логин и пароль');
      const u = Buffer.from(String(up.user), 'utf8');
      const p = Buffer.from(String(up.pass || ''), 'utf8');
      sock.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
      const a = await r.bytes(2);
      if (a[1] !== 0) throw new Error('Прокси-сервер не принял логин и пароль');
    } else if (m[1] !== 0x00) {
      throw new Error('Прокси-сервер не принял способ входа');
    }
    sock.write(Buffer.concat([Buffer.from([5, 1, 0]), socksAddr(host), Buffer.from([port >> 8, port & 255])]));
    const h = await r.bytes(4);
    if (h[0] !== 5) throw new Error('Этот сервер не работает как SOCKS5 — проверьте тип прокси');
    if (h[1] !== 0) throw new Error(socks5Error(h[1]));
    if (h[3] === 1) await r.bytes(6);
    else if (h[3] === 4) await r.bytes(18);
    else if (h[3] === 3) { const l = await r.bytes(1); await r.bytes(l[0] + 2); }
    finishDial(sock, r, done);
  })().catch(err => { try { sock.destroy(); } catch (e) {} done(err); });
}

function dialSocks4(up, host, port, done) {
  const clean = host.replace(/^\[|\]$/g, '');
  if (net.isIPv6(clean)) { done(new Error('SOCKS4 не умеет работать с IPv6-адресами — выберите SOCKS5')); return; }
  const sock = net.connect({ host: up.host, port: up.port });
  dialTimeout(sock);
  const r = socketReader(sock);
  sock.once('error', err => done(err));
  (async () => {
    const pb = Buffer.from([port >> 8, port & 255]);
    const uid = Buffer.from(String(up.user || ''), 'utf8');
    const pkt = net.isIPv4(clean)
      ? Buffer.concat([Buffer.from([4, 1]), pb, Buffer.from(clean.split('.').map(Number)), uid, Buffer.from([0])])
      : Buffer.concat([Buffer.from([4, 1]), pb, Buffer.from([0, 0, 0, 1]), uid, Buffer.from([0]), Buffer.from(host, 'utf8'), Buffer.from([0])]);
    sock.write(pkt);
    const ans = await r.bytes(8);
    if (ans[0] !== 0 && ans[0] !== 4) throw new Error('Этот сервер не работает как SOCKS4 — проверьте тип прокси');
    if (ans[1] !== 0x5a) {
      const codes = { 0x5b: 'Прокси-сервер отклонил подключение', 0x5c: 'Прокси-сервер не смог связаться с сайтом', 0x5d: 'Неверный логин для прокси-сервера' };
      throw new Error(codes[ans[1]] || 'Прокси-сервер SOCKS4 отклонил подключение');
    }
    finishDial(sock, r, done);
  })().catch(err => { try { sock.destroy(); } catch (e) {} done(err); });
}

function dialHttp(up, host, port, secure, done) {
  const raw = net.connect({ host: up.host, port: up.port });
  dialTimeout(raw);
  raw.once('error', err => done(err));
  raw.once('connect', () => {
    let sock = raw;
    let tlsOk = !secure;
    (async () => {
      if (secure) {
        sock = tls.connect({ socket: raw, host: up.host, servername: net.isIP(up.host) ? undefined : up.host });
        await new Promise((res, rej) => { sock.once('secureConnect', res); sock.once('error', rej); });
        tlsOk = true;
      }
      const r = socketReader(sock);
      const clean = host.replace(/^\[|\]$/g, '');
      const target = (net.isIPv6(clean) ? `[${clean}]` : host) + ':' + port;
      let head = `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Connection: keep-alive\r\n`;
      if (up.user) head += 'Proxy-Authorization: Basic ' + Buffer.from(`${up.user}:${up.pass || ''}`, 'utf8').toString('base64') + '\r\n';
      head += '\r\n';
      sock.write(head);
      const text = (await r.until(Buffer.from('\r\n\r\n'))).toString('latin1');
      const m = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(text);
      if (!m) throw new Error('Этот сервер не работает как ' + (secure ? 'HTTPS' : 'HTTP') + '-прокси — проверьте тип прокси');
      const code = +m[1];
      if (code === 407) throw new Error('Прокси-сервер требует логин и пароль (неверные или не указаны)');
      if (code < 200 || code >= 300) throw new Error('Прокси-сервер не открыл соединение (ответ ' + code + ')');
      finishDial(sock, r, done);
    })().catch(err => {
      const msg = String((err && err.message) || err);
      try { sock.destroy(); } catch (e) {}
      try { raw.destroy(); } catch (e) {}
      done(tlsOk ? err : new Error('Не удалось установить защищённую связь с HTTPS-прокси: ' + msg));
    });
  });
}

// --- SSH: одно постоянное соединение с SSH-сервером, каждое подключение — отдельный канал ---
let sshPool = null;

function sshClose() {
  const p = sshPool;
  sshPool = null;
  if (!p) return;
  const ws = p.waiters; p.waiters = [];
  ws.forEach(fn => { try { fn(new Error('SSH-соединение закрыто')); } catch (e) {} });
  try { p.client.end(); } catch (e) {}
}

function sshConnect(up, cb) {
  const key = [up.host, up.port, up.user, up.pass, up.secret].join('\u0000');
  const p = sshPool;
  if (p && p.key === key) {
    if (p.ready) { cb(null, p.client); return; }
    p.waiters.push(cb);
    return;
  }
  sshClose();
  let Client;
  try { Client = require('ssh2').Client; } catch (e) { cb(new Error('Компонент SSH не установлен')); return; }
  const c = new Client();
  const st = sshPool = { key, client: c, ready: false, settled: false, waiters: [cb] };
  const settle = err => {
    if (st.settled) return;
    st.settled = true;
    const ws = st.waiters; st.waiters = [];
    if (err) { if (sshPool === st) sshPool = null; try { c.end(); } catch (e) {} }
    ws.forEach(fn => { try { fn(err || null, err ? null : c); } catch (e) {} });
  };
  c.on('ready', () => { st.ready = true; settle(null); });
  c.on('error', err => {
    if (!st.settled) settle(new Error('SSH: ' + String((err && err.message) || err)));
    if (sshPool === st) sshPool = null;
  });
  c.on('close', () => { if (sshPool === st) sshPool = null; });
  c.on('keyboard-interactive', (name, instructions, lang, prompts, reply) => {
    try { reply((prompts || []).map(() => up.pass || '')); } catch (e) {}
  });
  const opts = {
    host: up.host, port: up.port || 22, username: up.user || 'root',
    tryKeyboard: true, readyTimeout: 15000, keepaliveInterval: 15000, keepaliveCountMax: 3,
  };
  if (up.secret) opts.privateKey = up.secret;
  else opts.password = up.pass || '';
  try { c.connect(opts); } catch (e) { settle(e); }
}

function dialSsh(up, host, port, done) {
  if (!up.user) { done(new Error('Укажите пользователя SSH-сервера')); return; }
  if (!up.pass && !up.secret) { done(new Error('Укажите пароль или ключ SSH-сервера')); return; }
  sshConnect(up, (err, client) => {
    if (err) { done(err); return; }
    let finished = false;
    const timer = setTimeout(() => { if (!finished) { finished = true; done(new Error('SSH-сервер не ответил вовремя')); } }, 15000);
    try {
      client.forwardOut('127.0.0.1', 0, host, port, (err2, stream) => {
        if (finished) { if (stream) { try { stream.destroy(); } catch (e) {} } return; }
        finished = true; clearTimeout(timer);
        if (err2) { done(new Error('SSH-сервер не пустил к ' + host + ':' + port + ': ' + String((err2 && err2.message) || err2))); return; }
        done(null, stream, null);
      });
    } catch (e) {
      if (!finished) { finished = true; clearTimeout(timer); done(e); }
    }
  });
}

function dialUpstream(up, host, port, cb) {
  let once = false;
  const done = (err, sock, rest) => {
    if (once) { if (sock) { try { sock.destroy(); } catch (e) {} } return; }
    once = true; cb(err, sock, rest);
  };
  const type = String((up && up.type) || 'SOCKS5').toUpperCase();
  try {
    if (type === 'SSH') dialSsh(up, host, port, done);
    else if (type === 'HTTPS') dialHttp(up, host, port, true, done);
    else if (type === 'HTTP') dialHttp(up, host, port, false, done);
    else if (type === 'SOCKS4') dialSocks4(up, host, port, done);
    else dialSocks5(up, host, port, done);
  } catch (err) { done(err); }
}

function pipeTunnel(client, up, toUp, fromUp) {
  if (fromUp && fromUp.length) { try { client.write(fromUp); } catch (e) {} }
  if (toUp && toUp.length) { try { up.write(toUp); } catch (e) {} }
  up.on('data', d => { tunStats.rx += d.length; });
  client.on('data', d => { tunStats.tx += d.length; });
  up.pipe(client);
  client.pipe(up);
  const kill = () => { try { client.destroy(); } catch (e) {} try { up.destroy(); } catch (e) {} };
  up.on('error', kill); up.on('close', kill);
  client.on('error', kill); client.on('close', kill);
}

function tunnelFail(client, text) {
  try { client.end('HTTP/1.1 ' + text + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch (e) {}
}

// Локальный прокси для системных настроек: понимает CONNECT и обычные HTTP-запросы
// и пересылает их через прокси-сервер пользователя.
function tunnelConn(client, up) {
  if (!up) { tunnelFail(client, '503 Service Unavailable'); return; }
  let head = Buffer.alloc(0);
  let started = false;
  const timer = setTimeout(() => { if (!started) { try { client.destroy(); } catch (e) {} } }, 15000);
  if (timer.unref) timer.unref();
  const onData = chunk => {
    if (started) return;
    head = Buffer.concat([head, chunk]);
    if (head.length > 65536) { clearTimeout(timer); try { client.destroy(); } catch (e) {} return; }
    const i = head.indexOf('\r\n\r\n');
    if (i < 0) return;
    clearTimeout(timer);
    started = true;
    client.removeListener('data', onData);
    const text = head.slice(0, i).toString('latin1');
    const body = head.slice(i + 4);
    const lines = text.split('\r\n');
    const m = /^([A-Z]+)\s+(\S+)\s+HTTP\/\d(?:\.\d)?$/.exec(lines[0] || '');
    if (!m) { tunnelFail(client, '400 Bad Request'); return; }
    const method = m[1];
    const target = m[2];

    if (method === 'CONNECT') {
      const ci = target.lastIndexOf(':');
      const host = (ci > 0 ? target.slice(0, ci) : target).replace(/^\[|\]$/g, '');
      const port = ci > 0 ? parseInt(target.slice(ci + 1), 10) || 443 : 443;
      dialUpstream(up, host, port, (err, sock, rest) => {
        if (err) { tunnelFail(client, '502 Bad Gateway'); return; }
        try { client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); } catch (e) {}
        pipeTunnel(client, sock, body, rest);
      });
      return;
    }

    let url;
    try { url = new URL(target); } catch (e) { tunnelFail(client, '400 Bad Request'); return; }
    if (url.protocol !== 'http:') { tunnelFail(client, '400 Bad Request'); return; }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const port = parseInt(url.port, 10) || 80;
    const path = url.pathname + url.search;
    const hdrs = lines.slice(1).filter(l => !/^(proxy-connection|proxy-authorization)\s*:/i.test(l));
    const reqHead = `${method} ${path} HTTP/1.1\r\n` + hdrs.join('\r\n') + '\r\n\r\n';
    dialUpstream(up, host, port, (err, sock, rest) => {
      if (err) { tunnelFail(client, '502 Bad Gateway'); return; }
      try { sock.write(reqHead, 'latin1'); } catch (e) {}
      pipeTunnel(client, sock, body, rest);
    });
  };
  client.on('data', onData);
  client.on('error', () => { try { client.destroy(); } catch (e) {} });
}

function startTunnel(up) {
  return new Promise((resolve, reject) => {
    stopTunnel();
    tunUp = up;
    tunStats = { rx: 0, tx: 0, since: Date.now() };
    const srv = net.createServer(sock => {
      tunSockets.add(sock);
      sock.on('close', () => tunSockets.delete(sock));
      try { sock.setNoDelay(true); } catch (e) {}
      tunnelConn(sock, tunUp);
    });
    srv.once('error', err => { tunUp = null; reject(err); });
    srv.listen(0, '127.0.0.1', () => { tunSrv = srv; resolve(srv.address().port); });
  });
}

function stopTunnel() {
  tunUp = null;
  if (tunSrv) { try { tunSrv.close(); } catch (e) {} }
  tunSrv = null;
  for (const s of tunSockets) { try { s.destroy(); } catch (e) {} }
  tunSockets.clear();
  sshClose();
  return true;
}

function isTunnelRunning() { return !!tunSrv; }
function getTunnelStats() {
  return { name: 'proxy-tunnel', rx: tunStats.rx, tx: tunStats.tx, handshake: tunStats.since, now: Date.now() };
}

function start(options) {
  return new Promise((resolve, reject) => {
    stop();
    const opts = options || {};
    const s = parseAddr(opts.socks, '127.0.0.1', 1080);
    const h = parseAddr(opts.http, '127.0.0.1', 8080);
    stats = { rx: 0, tx: 0, since: Date.now() };
    let pending = 2;
    const done = err => {
      if (err) { stop(); reject(err); return; }
      if (--pending === 0) { running = true; resolve(true); }
    };
    try {
      socksSrv = net.createServer(sock => handleSocks(sock, opts));
      socksSrv.on('error', done);
      httpSrv = http.createServer((req, res) => handleRequest(req, res, opts));
      httpSrv.on('connect', (req, socket, head) => handleConnect(req, socket, head, opts));
      httpSrv.on('error', done);
      socksSrv.listen(s.port, s.host, () => done());
      httpSrv.listen(h.port, h.host, () => done());
    } catch (err) { stop(); reject(err); }
  });
}

function stop() {
  running = false;
  for (const srv of [socksSrv, httpSrv]) {
    if (!srv) continue;
    try { srv.close(); } catch (e) {}
  }
  socksSrv = null;
  httpSrv = null;
  return true;
}

function isRunning() { return running; }
function getStats() {
  return { name: 'localproxy', rx: stats.rx, tx: stats.tx, handshake: stats.since, now: Date.now() };
}

module.exports = {
  start, stop, isRunning, getStats,
  startTunnel, stopTunnel, isTunnelRunning, getTunnelStats, dialUpstream,
};
