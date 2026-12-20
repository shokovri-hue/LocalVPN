package app.localvpn

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/**
 * Скачивает текст WireGuard-конфига (.conf) по ссылке http/https.
 * Ограничения: не больше 200 КБ и не больше 5 перенаправлений.
 */
object ConfigFetcher {
    private const val MAX_BYTES = 200_000
    private const val MAX_REDIRECTS = 5

    fun fetch(urlText: String): String {
        var current = urlText.trim()
        if (current.isEmpty()) throw IllegalArgumentException("Вставьте ссылку на конфиг")
        var redirects = MAX_REDIRECTS
        while (redirects >= 0) {
            val url = URL(current)
            val scheme = url.protocol.lowercase()
            if (scheme != "http" && scheme != "https") {
                throw IllegalArgumentException("Поддерживаются только ссылки http:// и https://")
            }
            val conn = url.openConnection() as HttpURLConnection
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 20_000
            conn.readTimeout = 20_000
            conn.setRequestProperty("User-Agent", "LocalVPN")
            try {
                val code = conn.responseCode
                if (code in 300..399) {
                    val loc = conn.getHeaderField("Location")
                        ?: throw IllegalStateException("Сервер вернул неверное перенаправление")
                    redirects--
                    current = URL(url, loc).toString()
                    continue
                }
                if (code != 200) throw IllegalStateException("Сервер ответил ошибкой $code")
                val bytes = conn.inputStream.use { input ->
                    val out = ByteArrayOutputStream()
                    val chunk = ByteArray(8192)
                    var total = 0
                    while (true) {
                        val n = input.read(chunk)
                        if (n < 0) break
                        total += n
                        if (total > MAX_BYTES) throw IllegalStateException("Файл по ссылке слишком большой")
                        out.write(chunk, 0, n)
                    }
                    out.toByteArray()
                }
                return String(bytes, Charsets.UTF_8)
            } finally {
                conn.disconnect()
            }
        }
        throw IllegalStateException("Слишком много перенаправлений")
    }

    fun humanError(e: Exception): String = when (e) {
        is IllegalArgumentException, is IllegalStateException -> e.message ?: "Не удалось скачать конфиг"
        is java.net.UnknownHostException -> "Сервер по ссылке не найден. Проверьте адрес и интернет"
        is java.net.SocketTimeoutException -> "Сервер не ответил вовремя"
        is javax.net.ssl.SSLException -> "Не удалось установить защищённое соединение (HTTPS). Проверьте ссылку"
        is IOException -> "Не удалось скачать по ссылке: нет соединения"
        else -> "Не удалось скачать конфиг: ${e.message ?: e.javaClass.simpleName}"
    }
}
