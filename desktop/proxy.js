const net = require('net');
const http = require('http');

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

module.exports = { start, stop, isRunning, getStats };
