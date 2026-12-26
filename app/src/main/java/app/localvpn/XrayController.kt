package app.localvpn

import android.content.Context
import android.content.Intent
import android.net.VpnService
import android.os.ParcelFileDescriptor
import android.provider.Settings
import go.Seq
import libv2ray.CoreCallbackHandler
import libv2ray.CoreController
import libv2ray.Libv2ray
import org.amnezia.awg.hevtunnel.TProxyService
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

/**
 * VPN-туннель для серверов из подписки INCY (Xray: VLESS/Reality и др.).
 * Xray-core поднимает локальный SOCKS5 на 127.0.0.1:10808, а hev-socks5-tunnel
 * отправляет в него трафик телефона через Android VpnService.
 */
class XrayVpnService : VpnService() {

    @Volatile private var fd: ParcelFileDescriptor? = null
    @Volatile private var engine: Thread? = null
    private var core: CoreController? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int = START_NOT_STICKY

    override fun onRevoke() {
        stopTunnel()
        XrayController.notifyChanged(applicationContext, "Туннель INCY выключен: VPN включило другое приложение")
        stopSelf()
    }

    override fun onDestroy() {
        stopTunnel()
        if (instance === this) instance = null
        super.onDestroy()
    }

    fun startTunnel(cfgJson: String, name: String) {
        stopTunnel()
        try {
            val config = cleanConfig(cfgJson)
            val configText = config.toString()

            initCore()

            val callback = object : CoreCallbackHandler {
                override fun startup(): Long = 0
                override fun shutdown(): Long = 0
                override fun onEmitStatus(code: Long, message: String?): Long = 0
            }
            val controller = CoreController(callback)
            core = controller
            controller.startLoop(configText, 0)
            for (i in 0 until 60) {
                if (controller.isRunning) break
                Thread.sleep(100)
            }
            if (!controller.isRunning) {
                throw IllegalStateException("Xray-ядро не запустилось. Проверьте подписку INCY")
            }

            val builder = Builder()
                .setSession("LocalVPN: $name")
                .setMtu(MTU)
                .addAddress(TUN_V4, 32)
                .addAddress(TUN_V6, 128)
                .addRoute("0.0.0.0", 0)
                .addRoute("::", 0)
                .addDnsServer(MAP_DNS)
            try { builder.addDisallowedApplication(packageName) } catch (e: Exception) { }
            val pfd = builder.establish() ?: throw IllegalStateException("Нет разрешения на VPN. Включите туннель ещё раз и нажмите «ОК»")
            fd = pfd

            val conf = File(cacheDir, "xray-tunnel.yml")
            conf.writeText(yaml())
            engine = Thread({ TProxyService.TProxyStartService(conf.absolutePath, pfd.fd) }, "xray-tunnel").apply {
                isDaemon = true
                start()
            }
            runningName = name
        } catch (e: Throwable) {
            stopTunnel()
            throw e
        }
    }

    /** Оставляет только то, что нужно Xray-core: SOCKS-вход и outbounds. */
    private fun cleanConfig(cfgJson: String): JSONObject {
        val src = JSONObject(cfgJson)
        val sourceOutbounds = src.optJSONArray("outbounds")
            ?: throw IllegalStateException("В конфиге INCY нет серверов (outbounds)")
        if (sourceOutbounds.length() == 0) throw IllegalStateException("В конфиге INCY нет серверов")
        val outbounds = normalizeOutbounds(sourceOutbounds)
        val clean = JSONObject()
        clean.put("log", JSONObject().put("loglevel", "warning"))
        clean.put("inbounds", JSONArray().put(JSONObject()
            .put("tag", "socks")
            .put("listen", "127.0.0.1")
            .put("port", SOCKS_PORT)
            .put("protocol", "socks")
            .put("settings", JSONObject().put("auth", "noauth").put("udp", true))))
        clean.put("outbounds", outbounds)
        return clean
    }

    /** Старые подписки INCY отдают VLESS с settings.vnext — новый Xray требует плоский settings. */
    private fun normalizeOutbounds(list: JSONArray): JSONArray {
        val out = JSONArray()
        for (i in 0 until list.length()) {
            val o = list.optJSONObject(i) ?: continue
            if (o.optString("protocol").lowercase() == "vless") {
                val st = o.optJSONObject("settings")
                val vnext = st?.optJSONArray("vnext")
                if (st != null && vnext != null && vnext.length() > 0) {
                    val v = vnext.optJSONObject(0) ?: JSONObject()
                    val users = v.optJSONArray("users")
                    val u = if (users != null && users.length() > 0) users.optJSONObject(0) ?: JSONObject() else JSONObject()
                    val ns = JSONObject()
                    for (k in st.keys()) if (k != "vnext") ns.put(k, st.get(k))
                    ns.put("address", v.opt("address"))
                    ns.put("port", v.opt("port"))
                    for (k in u.keys()) ns.put(k, u.get(k))
                    o.put("settings", ns)
                }
            }
            out.put(o)
        }
        return out
    }

    private fun initCore() {
        if (coreInited) return
        try {
            Seq.setContext(applicationContext)
            val dir = File(filesDir, "xray").apply { mkdirs() }
            val hwid = try {
                Settings.Secure.getString(contentResolver, Settings.Secure.ANDROID_ID) ?: ""
            } catch (e: Exception) { "" }
            Libv2ray.initCoreEnv(dir.absolutePath, hwid)
            coreInited = true
        } catch (e: Throwable) {
            throw IllegalStateException("Xray-ядро не загрузилось на этом телефоне")
        }
    }

    fun stopTunnel() {
        if (engine != null) {
            try { TProxyService.TProxyStopService() } catch (e: Throwable) { }
            try { engine?.join(2000) } catch (e: InterruptedException) { }
            engine = null
        }
        try { core?.stopLoop() } catch (e: Throwable) { }
        core = null
        try { fd?.close() } catch (e: Exception) { }
        fd = null
        runningName = null
    }

    private fun yaml(): String {
        fun q(v: String) = "'" + v.replace("'", "''") + "'"
        return buildString {
            appendLine("tunnel:")
            appendLine("  mtu: $MTU")
            appendLine("  ipv4: ${q(TUN_V4)}")
            appendLine("  ipv6: ${q(TUN_V6)}")
            appendLine("socks5:")
            appendLine("  address: '127.0.0.1'")
            appendLine("  port: $SOCKS_PORT")
            appendLine("  udp: 'udp'")
            appendLine("mapdns:")
            appendLine("  address: ${q(MAP_DNS)}")
            appendLine("  port: 53")
            appendLine("  network: '240.0.0.0'")
            appendLine("  netmask: '240.0.0.0'")
            appendLine("  cache-size: 10000")
            appendLine("misc:")
            appendLine("  task-stack-size: 24576")
            appendLine("  connect-timeout: 10000")
            appendLine("  log-level: warn")
        }
    }

    companion object {
        private const val MTU = 1500
        private const val TUN_V4 = "198.18.0.1"
        private const val TUN_V6 = "fc00::1"
        private const val MAP_DNS = "198.18.0.2"
        private const val SOCKS_PORT = 10808

        @Volatile private var coreInited = false
        @Volatile var instance: XrayVpnService? = null
        @Volatile var runningName: String? = null
    }
}

object XrayController {
    private val worker = Executors.newSingleThreadExecutor()
    @Volatile private var listener: ((List<String>, String?) -> Unit)? = null

    fun setListener(l: ((List<String>, String?) -> Unit)?) { listener = l }
    fun notifyChanged(context: Context, error: String?) {
        val app = context.applicationContext
        listener?.invoke(VpnController.running(app) + running(app), error)
    }

    private fun service(app: Context): XrayVpnService {
        XrayVpnService.instance?.let { return it }
        app.startService(Intent(app, XrayVpnService::class.java))
        repeat(50) {
            XrayVpnService.instance?.let { return it }
            Thread.sleep(100)
        }
        throw IllegalStateException("Android не запустил VPN-службу для INCY. Попробуйте ещё раз")
    }

    fun running(context: Context): List<String> = listOfNotNull(XrayVpnService.runningName)

    fun isRunning(context: Context): Boolean = XrayVpnService.runningName != null

    /** config — JSON одного Xray-конфига из подписки INCY. */
    fun apply(
        context: Context,
        name: String,
        on: Boolean,
        config: String,
        done: (running: List<String>, error: String?) -> Unit,
    ) {
        val app = context.applicationContext
        worker.execute {
            var error: String? = null
            try {
                if (on) {
                    if (VpnController.running(app).isNotEmpty())
                        throw IllegalStateException("Сначала выключите VPN-туннель WireGuard: одновременно может работать только один VPN")
                    if (ProxyTunnels.running() != null || ProxyController.isRunning())
                        throw IllegalStateException("Сначала выключите прокси: VPN и прокси не работают одновременно")
                    if (config.isBlank()) throw IllegalStateException("Пустой конфиг INCY")
                    service(app).startTunnel(config, name)
                } else {
                    XrayVpnService.instance?.let { it.stopTunnel(); it.stopSelf() }
                }
            } catch (e: Throwable) {
                error = if (e is org.json.JSONException) "Ошибка в конфиге INCY" else VpnController.humanError(e)
                XrayVpnService.instance?.let { it.stopTunnel(); it.stopSelf() }
            }
            val list = VpnController.running(app) + running(app)
            done(list, error)
            notifyChanged(app, error)
        }
    }
}
