package app.localvpn

import com.jcraft.jsch.ChannelDirectTCPIP
import com.jcraft.jsch.JSch
import com.jcraft.jsch.Session
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.Base64
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import javax.net.ssl.SSLException
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

/**
 * Ретранслятор для прокси-туннеля. Движок hev-socks5-tunnel умеет обращаться только к SOCKS5,
 * поэтому для HTTP-, HTTPS- и SOCKS4-прокси приложение поднимает на 127.0.0.1 маленький SOCKS5,
 * а он уже сам подключается к серверу пользователя нужным способом.
 */
object ProxyRelay {
    class Upstream(val type: String, val host: String, val port: Int, val user: String, val pass: String, val secret: String = "")

    private val IPV4 = Regex("^\\d{1,3}(\\.\\d{1,3}){3}$")

    @Volatile private var server: ServerSocket? = null
    @Volatile private var pool: ExecutorService? = null
    private val clients = java.util.Collections.newSetFromMap(java.util.concurrent.ConcurrentHashMap<Socket, Boolean>())

    /** Запускает ретранслятор и возвращает его локальный порт. */
    fun start(up: Upstream): Int {
        stop()
        val srv = ServerSocket()
        srv.reuseAddress = true
        srv.bind(InetSocketAddress("127.0.0.1", 0), 50)
        server = srv
        val exec = Executors.newCachedThreadPool()
        pool = exec
        Thread({
            while (!srv.isClosed) {
                val c = try { srv.accept() } catch (e: Throwable) { break }
                clients.add(c)
                try {
                    exec.execute {
                        try { handle(c, up, exec) } catch (e: Throwable) {} finally { clients.remove(c); closeQuietly(c) }
                    }
                } catch (e: Throwable) { clients.remove(c); closeQuietly(c) }
            }
        }, "proxy-relay").apply { isDaemon = true; start() }
        return srv.localPort
    }

    fun stop() {
        try { server?.close() } catch (e: Throwable) {}
        server = null
        for (c in clients.toList()) closeQuietly(c)
        clients.clear()
        try { pool?.shutdownNow() } catch (e: Throwable) {}
        pool = null
        sshClose()
    }

    /** Принимает соединение от движка (SOCKS5) и пускает его через прокси пользователя. */
    private fun handle(client: Socket, up: Upstream, exec: ExecutorService) {
        try {
            client.tcpNoDelay = true
            client.soTimeout = 15000
            val input = client.getInputStream()
            val out = client.getOutputStream()

            val hello = ByteArray(2)
            if (!readFull(input, hello, 2) || hello[0].toInt() != 5) return
            val nm = hello[1].toInt() and 0xff
            if (!readFull(input, ByteArray(nm), nm)) return
            out.write(byteArrayOf(5, 0))
            out.flush()

            val req = ByteArray(4)
            if (!readFull(input, req, 4) || req[0].toInt() != 5) return
            if ((req[1].toInt() and 0xff) != 1) { reply(out, 7); return } // пропускаем только TCP
            val host = when (req[3].toInt() and 0xff) {
                1 -> {
                    val b = ByteArray(4); if (!readFull(input, b, 4)) return
                    val h = InetAddress.getByAddress(b).hostAddress ?: return
                    h
                }
                3 -> {
                    val len = input.read(); if (len < 0) return
                    val b = ByteArray(len); if (!readFull(input, b, len)) return
                    String(b, Charsets.UTF_8)
                }
                4 -> {
                    val b = ByteArray(16); if (!readFull(input, b, 16)) return
                    val h = InetAddress.getByAddress(b).hostAddress ?: return
                    h
                }
                else -> { reply(out, 8); return }
            }
            val pb = ByteArray(2)
            if (!readFull(input, pb, 2)) return
            val port = ((pb[0].toInt() and 0xff) shl 8) or (pb[1].toInt() and 0xff)

            val remote = try { dial(up, host, port) } catch (e: Throwable) { reply(out, 5); return }
            reply(out, 0)
            client.soTimeout = 0

            exec.execute {
                try { pipe(input, remote.output) } catch (e: Throwable) {}
                finally { remote.close(); closeQuietly(client) }
            }
            try { pipe(remote.input, out) } catch (e: Throwable) {}
            finally { remote.close(); closeQuietly(client) }
        } catch (e: Throwable) {
            closeQuietly(client)
        }
    }

    /** Открытый канал до сайта: сокет (HTTP/HTTPS/SOCKS4) или канал SSH. */
    private class Pipe(val input: InputStream, val output: OutputStream, private val closeFn: () -> Unit) {
        fun close() = try { closeFn() } catch (e: Throwable) {}
    }

    /** Подключается к прокси-серверу пользователя и просит открыть соединение с host:port. */
    private fun dial(up: Upstream, host: String, port: Int): Pipe {
        if (up.type.uppercase() == "SSH") return dialSsh(up, host, port)
        val raw = Socket()
        raw.tcpNoDelay = true
        raw.connect(InetSocketAddress(up.host, up.port), 10000)
        raw.soTimeout = 10000
        val sock = try {
            when (up.type.uppercase()) {
                "HTTP" -> {
                    httpConnect(raw, up, host, port)
                    raw
                }
                "HTTPS" -> {
                    val f = SSLSocketFactory.getDefault() as SSLSocketFactory
                    val tls = f.createSocket(raw, up.host, up.port, true) as SSLSocket
                    if (!IPV4.matches(up.host) && !up.host.contains(':')) {
                        val p = tls.sslParameters
                        p.endpointIdentificationAlgorithm = "HTTPS"
                        tls.sslParameters = p
                    }
                    tls.soTimeout = 10000
                    try { tls.startHandshake() } catch (e: SSLException) {
                        throw IOException("Не удалось установить защищённую связь с HTTPS-прокси: сервер не поддерживает HTTPS или его сертификат не подходит", e)
                    }
                    httpConnect(tls, up, host, port)
                    tls
                }
                "SOCKS4" -> {
                    socks4(raw, up, host, port)
                    raw
                }
                else -> throw IOException("Неизвестный тип прокси")
            }
        } catch (e: Throwable) {
            closeQuietly(raw)
            throw e
        }
        sock.soTimeout = 0
        return Pipe(sock.getInputStream(), sock.getOutputStream()) { closeQuietly(sock) }
    }

    // ===== SSH: одно соединение с SSH-сервером, каждый запрос — отдельный канал до сайта =====
    @Volatile private var sshSession: Session? = null
    private var sshKey = ""

    private fun sshClose() {
        val s = sshSession
        sshSession = null
        sshKey = ""
        try { s?.disconnect() } catch (e: Throwable) {}
    }

    @Synchronized
    private fun sshGet(up: Upstream): Session {
        val key = listOf(up.host, up.port.toString(), up.user, up.pass, up.secret).joinToString("\u0000")
        val cur = sshSession
        if (cur != null && cur.isConnected && sshKey == key) return cur
        sshClose()
        if (up.user.isEmpty()) throw IOException("Укажите пользователя SSH-сервера")
        if (up.pass.isEmpty() && up.secret.isEmpty()) throw IOException("Укажите пароль или ключ SSH-сервера")
        val jsch = JSch()
        if (up.secret.isNotEmpty()) {
            try {
                val b = up.secret.trim().toByteArray(Charsets.UTF_8)
                jsch.addIdentity("localvpn", b, null, up.pass.toByteArray(Charsets.UTF_8))
            } catch (e: Throwable) {
                throw IOException("Не удалось прочитать ключ SSH: проверьте, что вставлен весь ключ, от строки -----BEGIN до строки -----END", e)
            }
        }
        val s = jsch.getSession(up.user, up.host, up.port)
        if (up.secret.isEmpty()) s.setPassword(up.pass)
        val cfg = java.util.Properties()
        cfg["StrictHostKeyChecking"] = "no"
        cfg["PreferredAuthentications"] = if (up.secret.isNotEmpty()) "publickey,password,keyboard-interactive" else "password,keyboard-interactive"
        s.setConfig(cfg)
        s.timeout = 15000
        try {
            s.connect(15000)
        } catch (e: Throwable) {
            val m = (e.message ?: "").lowercase()
            when {
                m.contains("auth fail") || m.contains("auth cancel") || m.contains("userauth") ->
                    throw IOException("SSH-сервер не принял имя пользователя или пароль (ключ)", e)
                m.contains("timeout") || m.contains("timed out") ->
                    throw IOException("SSH-сервер ${up.host} не отвечает. Проверьте адрес, порт и интернет", e)
                else -> throw IOException("Не удалось подключиться к SSH-серверу ${up.host}: ${e.message ?: "ошибка"}", e)
            }
        }
        s.setServerAliveInterval(15000)
        sshSession = s
        sshKey = key
        return s
    }

    private fun dialSsh(up: Upstream, host: String, port: Int): Pipe {
        val session = sshGet(up)
        val ch = try { session.openChannel("direct-tcpip") as ChannelDirectTCPIP } catch (e: Throwable) {
            throw IOException("SSH-сервер не разрешил соединение к $host:$port", e)
        }
        ch.timeout = 15000
        ch.setHost(host)
        ch.setPort(port)
        ch.setOrgIPAddress("127.0.0.1")
        ch.setOrgPort(0)
        try {
            ch.connect(15000)
        } catch (e: Throwable) {
            closeQuietly(ch)
            throw IOException("SSH-сервер не пустил к $host:$port: ${e.message ?: "ошибка"}", e)
        }
        return Pipe(ch.inputStream, ch.outputStream) { closeQuietly(ch) }
    }

    private fun closeQuietly(ch: com.jcraft.jsch.Channel?) {
        try { ch?.disconnect() } catch (e: Throwable) {}
    }

    private fun httpConnect(sock: Socket, up: Upstream, host: String, port: Int) {
        val target = (if (host.contains(':')) "[$host]" else host) + ":" + port
        val sb = StringBuilder()
        sb.append("CONNECT ").append(target).append(" HTTP/1.1\r\n")
        sb.append("Host: ").append(target).append("\r\n")
        sb.append("Proxy-Connection: keep-alive\r\n")
        if (up.user.isNotEmpty()) {
            val auth = Base64.getEncoder().encodeToString("${up.user}:${up.pass}".toByteArray(Charsets.UTF_8))
            sb.append("Proxy-Authorization: Basic ").append(auth).append("\r\n")
        }
        sb.append("\r\n")
        val out = sock.getOutputStream()
        out.write(sb.toString().toByteArray(Charsets.ISO_8859_1))
        out.flush()
        val head = readHeaders(sock.getInputStream())
        val first = head.lineSequence().firstOrNull() ?: ""
        val m = Regex("^HTTP/\\d(?:\\.\\d)?\\s+(\\d{3})").find(first)
            ?: throw IOException("Этот сервер не работает как HTTP-прокси — проверьте тип прокси")
        val code = m.groupValues[1].toInt()
        if (code == 407) throw IOException("Прокси-сервер требует логин и пароль (неверные или не указаны)")
        if (code !in 200..299) throw IOException("Прокси-сервер не открыл соединение (ответ $code)")
    }

    private fun socks4(sock: Socket, up: Upstream, host: String, port: Int) {
        if (host.contains(':')) throw IOException("SOCKS4 не умеет работать с IPv6-адресами — выберите SOCKS5")
        val pkt = ByteArrayOutputStream()
        pkt.write(4)
        pkt.write(1)
        pkt.write((port shr 8) and 0xff)
        pkt.write(port and 0xff)
        val uid = up.user.toByteArray(Charsets.UTF_8)
        if (IPV4.matches(host)) {
            for (part in host.split('.')) pkt.write(part.toInt() and 0xff)
            pkt.write(uid)
            pkt.write(0)
        } else {
            // SOCKS4a: имя сайта передаётся прокси-серверу, он сам его находит
            pkt.write(byteArrayOf(0, 0, 0, 1))
            pkt.write(uid)
            pkt.write(0)
            pkt.write(host.toByteArray(Charsets.UTF_8))
            pkt.write(0)
        }
        val out = sock.getOutputStream()
        out.write(pkt.toByteArray())
        out.flush()
        val ans = ByteArray(8)
        if (!readFull(sock.getInputStream(), ans, 8)) throw IOException("Прокси-сервер SOCKS4 закрыл соединение")
        if (ans[0].toInt() != 0 && ans[0].toInt() != 4) throw IOException("Этот сервер не работает как SOCKS4 — проверьте тип прокси")
        if ((ans[1].toInt() and 0xff) != 0x5a) {
            throw IOException(when (ans[1].toInt() and 0xff) {
                0x5b -> "Прокси-сервер отклонил подключение"
                0x5c -> "Прокси-сервер не смог связаться с сайтом"
                0x5d -> "Неверный логин для прокси-сервера"
                else -> "Прокси-сервер SOCKS4 отклонил подключение"
            })
        }
    }

    private fun reply(out: OutputStream, code: Int) {
        try {
            out.write(byteArrayOf(5, code.toByte(), 0, 1, 0, 0, 0, 0, 0, 0))
            out.flush()
        } catch (e: Throwable) {}
    }

    private fun readFull(inp: InputStream, buf: ByteArray, n: Int): Boolean {
        var got = 0
        while (got < n) {
            val r = try { inp.read(buf, got, n - got) } catch (e: Throwable) { return false }
            if (r < 0) return false
            got += r
        }
        return true
    }

    private fun readHeaders(inp: InputStream): String {
        val b = ByteArrayOutputStream()
        var state = 0
        while (b.size() < 16384) {
            val c = try { inp.read() } catch (e: Throwable) { break }
            if (c < 0) break
            b.write(c)
            state = when {
                c == '\r'.code && (state == 0 || state == 2) -> state + 1
                c == '\n'.code && (state == 1 || state == 3) -> state + 1
                else -> if (c == '\r'.code) 1 else 0
            }
            if (state == 4) break
        }
        return String(b.toByteArray(), Charsets.ISO_8859_1)
    }

    private fun pipe(inp: InputStream, out: OutputStream) {
        val buf = ByteArray(16 * 1024)
        while (true) {
            val n = inp.read(buf)
            if (n < 0) break
            out.write(buf, 0, n)
            out.flush()
        }
    }

    private fun closeQuietly(s: Socket?) {
        try { s?.close() } catch (e: Throwable) {}
    }
}
