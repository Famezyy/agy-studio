package com.agystudio.remote

import android.annotation.SuppressLint
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.util.Base64
import android.webkit.CookieManager
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URL
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

object NativeWsWatcher {
    private const val WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
    private const val MAX_FRAME_BYTES = 4 * 1024 * 1024
    private const val SO_TIMEOUT_MS = 135_000
    private const val COMPLETION_SETTLE_MS = 4_500L
    private const val COMPLETION_COOLDOWN_MS = 20_000L
    private val AUTH_ERROR_PATTERN = Regex("access|login|cloudflare|cf_jwt", RegexOption.IGNORE_CASE)

    sealed class ChallengeResult {
        data class Ok(val nonce: String) : ChallengeResult()
        data class AuthExpired(val reason: String) : ChallengeResult()
        data class TransientError(val code: Int, val reason: String) : ChallengeResult()
    }

    private val runningFlag = AtomicBoolean(false)
    private val random = SecureRandom()
    private val writeLock = Any()
    private val fgLock = Object()
    private val scheduler = Executors.newSingleThreadScheduledExecutor()
    private val companionExecutor = Executors.newFixedThreadPool(2) { r ->
        Thread(r, "AGY-CompanionRpc").apply { isDaemon = true }
    }

    @SuppressLint("StaticFieldLeak")
    @Volatile private var appCtx: Context? = null
    @Volatile private var appInForeground: Boolean = MainActivity.isInForeground
    @Volatile private var workerThread: Thread? = null
    @Volatile private var activeSocket: Socket? = null
    @Volatile private var seeded = false
    @Volatile private var lastSeq: Long = 0L
    @Volatile private var lastEpoch: String = ""
    @Volatile private var connHint: String = ""
    @Volatile private var authHalted: Boolean = false
    @Volatile private var authHaltReason: String = ""
    @Volatile private var authExpiredNotified: Boolean = false
    @Volatile private var networkCallbackRegistered: Boolean = false
    @Volatile private var lastBgNetworkHandle: Long = -1L
    @Volatile private var lastBgTransport: String = ""
    @Volatile private var networkChangedFlag: Boolean = false

    private val bgNetworkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            val handle = network.networkHandle
            val prevHandle = lastBgNetworkHandle
            lastBgNetworkHandle = handle
            val cm = appCtx?.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            val nextTransport = runCatching { transportLabel(cm?.getNetworkCapabilities(network)) }.getOrDefault("")
            if (nextTransport.isNotEmpty()) lastBgTransport = nextTransport
            if (!appInForeground && prevHandle != handle) notifyNetworkAvailable()
        }

        override fun onLost(network: Network) {
            if (lastBgNetworkHandle == network.networkHandle) {
                lastBgNetworkHandle = -1L
                lastBgTransport = "none"
            }
        }

        override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
            val handle = network.networkHandle
            val nextTransport = transportLabel(networkCapabilities)
            val prevHandle = lastBgNetworkHandle
            val prevTransport = lastBgTransport
            lastBgNetworkHandle = handle
            if (nextTransport.isNotEmpty()) lastBgTransport = nextTransport
            val hasInternet = nextTransport.isNotEmpty() && nextTransport != "none"
            val changed = prevHandle != handle || (nextTransport != prevTransport && prevTransport.isNotEmpty())
            if (!appInForeground && hasInternet && changed) notifyNetworkAvailable()
        }
    }

    private val alerts = NotificationState()
    private val pending = ConcurrentHashMap<String, ScheduledFuture<*>>()
    private val lastCompleted = ConcurrentHashMap<String, Long>()

    fun start(context: Context) {
        val ctx = context.applicationContext
        appCtx = ctx
        appInForeground = MainActivity.isInForeground
        authHalted = false
        authHaltReason = ""
        authExpiredNotified = false
        networkChangedFlag = false
        registerNetworkCallback(ctx)
        if (!runningFlag.compareAndSet(false, true)) {
            wakeLoop()
            return
        }
        val t = Thread({ runLoop() }, "AGY-NativeWsWatcher").apply { isDaemon = true }
        workerThread = t
        try {
            t.start()
        } catch (_: Throwable) {
            workerThread = null
            runningFlag.set(false)
        }
    }

    fun stop() {
        runningFlag.set(false)
        unregisterNetworkCallback()
        cancelAllPendingCompletions()
        closeActiveSocket()
        wakeLoop()
        workerThread?.interrupt()
        workerThread = null
        seeded = false
        lastSeq = 0L
        lastEpoch = ""
        authHalted = false
        authHaltReason = ""
        authExpiredNotified = false
        networkChangedFlag = false
        lastBgNetworkHandle = -1L
        lastBgTransport = ""
        alerts.reset()
        lastCompleted.clear()
    }

    fun setAppForeground(inForeground: Boolean) {
        appInForeground = inForeground
        if (inForeground) {
            // Pause native watcher socket immediately while WebView owns the foreground connection
            authExpiredNotified = false
            cancelAllPendingCompletions()
            closeActiveSocket()
            seeded = false
            lastSeq = 0L
            lastEpoch = ""
        } else {
            authHalted = false
            authHaltReason = ""
            wakeLoop()
        }
    }

    fun kickReconnect() {
        if (!runningFlag.get() || appInForeground) return
        authHalted = false
        authHaltReason = ""
        if (activeSocket == null) {
            wakeLoop()
            workerThread?.interrupt()
        }
    }

    fun notifyNetworkAvailable() {
        if (!runningFlag.get() || appInForeground || authHalted) return
        networkChangedFlag = true
        wakeLoop()
        if (activeSocket == null) workerThread?.interrupt()
    }

    internal fun transportLabel(caps: NetworkCapabilities?): String {
        if (caps == null) return ""
        if (!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) return "none"
        val base = when {
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            else -> "other"
        }
        return if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) "$base+vpn" else base
    }

    private fun registerNetworkCallback(ctx: Context) {
        if (networkCallbackRegistered) return
        val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        runCatching {
            val active = cm.activeNetwork
            if (active != null) {
                lastBgNetworkHandle = active.networkHandle
                lastBgTransport = transportLabel(cm.getNetworkCapabilities(active))
            }
            cm.registerDefaultNetworkCallback(bgNetworkCallback)
            networkCallbackRegistered = true
        }
    }

    private fun unregisterNetworkCallback() {
        if (!networkCallbackRegistered) return
        networkCallbackRegistered = false
        val ctx = appCtx ?: return
        val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        runCatching { cm.unregisterNetworkCallback(bgNetworkCallback) }
    }

    fun markRead(cid: String) {
        val (id, engine) = NotificationHelper.parseTarget(cid, "")
        if (id.isEmpty()) return
        if (engine != "codex") alerts.markRead(id)
        if (engine != "agy") alerts.markRead("codex:$id")
    }

    private fun wakeLoop() = synchronized(fgLock) { fgLock.notifyAll() }

    private fun cancelCompletion(key: String) {
        pending.remove(key)?.cancel(false)
    }

    private fun cancelAllPendingCompletions() = pending.keys.toList().forEach(::cancelCompletion)

    private fun closeActiveSocket() {
        val sock = activeSocket
        activeSocket = null
        runCatching { sock?.close() }
    }

    private fun runLoop() {
        var backoffMs = 2_000L
        try {
            while (runningFlag.get()) {
                if (appInForeground || authHalted) {
                    synchronized(fgLock) {
                        while (runningFlag.get() && (appInForeground || authHalted)) {
                            try { fgLock.wait(60_000L) } catch (_: InterruptedException) { break }
                        }
                    }
                    backoffMs = 2_000L
                    continue
                }

                val ctx = appCtx ?: break
                val deviceId = ServerPrefs.getDeviceId(ctx)
                val serverUrl = ServerPrefs.getServerUrl(ctx).trimEnd('/')
                if (deviceId.isEmpty() || serverUrl.isEmpty() || serverUrl.contains("example.invalid")) {
                    connHint = "待同步"
                    pushKeepAliveIfBackground(ctx)
                    sleepInterruptibly(8_000L)
                    continue
                }

                try {
                    networkChangedFlag = false
                    if (lastEpoch.isEmpty() || lastSeq <= 0L) seeded = false
                    connHint = "连接中"
                    pushKeepAliveIfBackground(ctx)
                    if (connectAndReadSession(ctx, serverUrl, deviceId)) backoffMs = 2_000L
                } catch (_: InterruptedException) {
                    if (!runningFlag.get()) break
                } catch (_: Exception) {
                    // Handled via backoff below
                } catch (_: Throwable) {
                    // Exit loop on JVM Error so finally clears runningFlag instead of permanently wedging watcher
                    break
                } finally {
                    closeActiveSocket()
                }

                if (!runningFlag.get() || appInForeground || authHalted) continue
                if (networkChangedFlag) {
                    networkChangedFlag = false
                    backoffMs = 2_000L
                    continue
                }
                connHint = "重连中"
                pushKeepAliveIfBackground(ctx)
                sleepInterruptibly(backoffMs)
                if (networkChangedFlag) {
                    networkChangedFlag = false
                    backoffMs = 2_000L
                } else {
                    backoffMs = (backoffMs * 2L).coerceAtMost(30_000L)
                }
            }
        } catch (_: Throwable) {
            // Ensure unexpected Throwable never leaks past finally cleanup
        } finally {
            closeActiveSocket()
            if (workerThread === Thread.currentThread()) {
                workerThread = null
                runningFlag.set(false)
            }
        }
    }

    private fun sleepInterruptibly(ms: Long) {
        synchronized(fgLock) {
            if (!runningFlag.get() || appInForeground || authHalted || networkChangedFlag) return
            try {
                fgLock.wait(ms)
            } catch (_: InterruptedException) {
            }
        }
    }

    private fun fetchChallengeNonce(serverUrl: String, cookie: String): ChallengeResult {
        val url = URL("$serverUrl/api/auth/challenge")
        val conn = (url.openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            instanceFollowRedirects = false
            connectTimeout = 8_000
            readTimeout = 10_000
            setRequestProperty("Accept", "application/json")
            if (BuildConfig.REMOTE_UA_TAG.isNotEmpty()) setRequestProperty("User-Agent", BuildConfig.REMOTE_UA_TAG)
            if (cookie.isNotBlank()) setRequestProperty("Cookie", cookie)
        }
        return try {
            val code = conn.responseCode
            val html = conn.contentType.orEmpty().contains("text/html", ignoreCase = true)
            val expired = ChallengeResult.AuthExpired("http_$code")
            when (code) {
                301, 302, 303, 307, 308, 401 -> expired
                403 -> {
                    if (html || conn.getHeaderField("Server").orEmpty().contains("cloudflare", true) ||
                        conn.getHeaderField("CF-RAY") != null) return expired
                    val error = runCatching {
                        val body = (conn.errorStream ?: conn.inputStream).bufferedReader().use { it.readText() }
                        JSONObject(body).optString("error").trim()
                    }.getOrDefault("")
                    if (error.isEmpty() || AUTH_ERROR_PATTERN.containsMatchIn(error)) expired
                    else ChallengeResult.TransientError(code, error)
                }
                HttpURLConnection.HTTP_OK -> {
                    if (html) return expired
                    val body = conn.inputStream.bufferedReader().use { it.readText() }
                    if (body.trimStart().startsWith("<")) return expired
                    val json = runCatching { JSONObject(body) }.getOrNull()
                    val nonce = json?.optString("nonce").orEmpty().trim()
                    if (json?.optBoolean("ok") == true && nonce.isNotEmpty()) ChallengeResult.Ok(nonce)
                    else ChallengeResult.TransientError(code, "invalid_challenge")
                }
                else -> ChallengeResult.TransientError(code, "http_$code")
            }
        } finally {
            conn.disconnect()
        }
    }

    private fun connectAndReadSession(ctx: Context, serverUrl: String, deviceId: String): Boolean {
        val parsed = URL(serverUrl)
        val isTls = parsed.protocol.equals("https", ignoreCase = true)
        val host = parsed.host
        val isLoopback = host.lowercase() in setOf("127.0.0.1", "localhost", "::1", "[::1]")
        if (!isTls && !isLoopback) return false
        val port = if (parsed.port > 0) parsed.port else if (isTls) 443 else 80
        val defaultPort = if (isTls) 443 else 80
        val hostHeader = if (port == defaultPort) host else "$host:$port"
        val canonicalOrigin = "${parsed.protocol.lowercase(Locale.US)}://$hostHeader"

        val cookie = runCatching { CookieManager.getInstance().getCookie(serverUrl).orEmpty() }.getOrDefault("")
        val nonce = when (val ch = fetchChallengeNonce(serverUrl, cookie)) {
            is ChallengeResult.Ok -> ch.nonce
            is ChallengeResult.AuthExpired -> {
                authHalted = true
                authHaltReason = "auth_expired"
                connHint = "需重登"
                pushKeepAliveIfBackground(ctx)
                if (!authExpiredNotified) {
                    authExpiredNotified = true
                    NotificationHelper.showNotification(ctx, "AGY Remote 登录态已过期",
                        "点击打开应用重新验证 Cloudflare Access", "agy_auth_expired", "approval")
                }
                return false
            }
            is ChallengeResult.TransientError -> return false
        }
        // Send tracked lastSeq/lastEpoch when available for incremental ring replay on reconnect
        val helloSeq = if (lastEpoch.isNotEmpty() && lastSeq > 0L) lastSeq else 0L
        val helloEpoch = if (helloSeq > 0L) lastEpoch else ""
        val signedText = "maga-remote/1:hello:$nonce:$deviceId:$helloSeq:$helloEpoch"
        val sig = NativeCrypto.signP1363Base64Url(signedText) ?: return false

        val raw = Socket()
        activeSocket = raw
        raw.connect(InetSocketAddress(host, port), 10_000)
        raw.soTimeout = SO_TIMEOUT_MS
        val socket = if (!isTls) raw else {
            val ssl = (SSLSocketFactory.getDefault() as SSLSocketFactory)
                .createSocket(raw, host, port, true) as SSLSocket
            ssl.soTimeout = SO_TIMEOUT_MS
            ssl.startHandshake()
            if (!HttpsURLConnection.getDefaultHostnameVerifier().verify(host, ssl.session)) return false
            ssl
        }

        if (!runningFlag.get() || appInForeground) {
            runCatching { socket.close() }
            return false
        }

        activeSocket = socket
        val input = BufferedInputStream(socket.getInputStream(), 16384)
        val output = socket.getOutputStream()

        val keyBytes = ByteArray(16).also { random.nextBytes(it) }
        val wsKey = Base64.encodeToString(keyBytes, Base64.NO_WRAP)
        val expectedAccept = Base64.encodeToString(
            MessageDigest.getInstance("SHA-1").digest((wsKey + WS_GUID).toByteArray(Charsets.US_ASCII)),
            Base64.NO_WRAP
        )

        val req = StringBuilder()
            .append("GET /ws HTTP/1.1\r\n")
            .append("Host: ").append(hostHeader).append("\r\n")
            .append("Upgrade: websocket\r\n")
            .append("Connection: Upgrade\r\n")
            .append("Sec-WebSocket-Key: ").append(wsKey).append("\r\n")
            .append("Sec-WebSocket-Version: 13\r\n")
            .append("Origin: ").append(canonicalOrigin).append("\r\n")
        if (BuildConfig.REMOTE_UA_TAG.isNotEmpty()) req.append("User-Agent: ").append(BuildConfig.REMOTE_UA_TAG).append("\r\n")
        if (cookie.isNotBlank()) req.append("Cookie: ").append(cookie).append("\r\n")
        req.append("\r\n")
        output.write(req.toString().toByteArray(Charsets.US_ASCII))
        output.flush()

        val statusLine = readAsciiLine(input) ?: return false
        if (!statusLine.contains(" 101 ")) return false
        var acceptHeader = ""
        while (true) {
            val line = readAsciiLine(input) ?: return false
            if (line.isEmpty()) break
            val colon = line.indexOf(':')
            if (colon > 0) {
                val name = line.substring(0, colon).trim()
                if (name.equals("Sec-WebSocket-Accept", ignoreCase = true)) acceptHeader = line.substring(colon + 1).trim()
            }
        }
        if (acceptHeader != expectedAccept) return false

        // Handshake sends tracked lastSeq/lastEpoch matching signedText for incremental replay
        val hello = JSONObject().apply {
            put("type", "hello")
            put("protocol", "maga-remote/1")
            put("deviceId", deviceId)
            put("nonce", nonce)
            put("signature", sig)
            put("lastSeq", helloSeq)
            put("lastEpoch", helloEpoch)
            put("watcher", true)
            if (CompanionSocketClient.isAvailable()) put("capabilities", JSONArray().put("companion_rpc"))
        }
        sendTextFrame(output, hello.toString())

        var gotWelcome = false
        val dataIn = DataInputStream(input)
        val fragBuf = ByteArrayOutputStream()
        var fragOpcode = -1

        while (runningFlag.get() && !appInForeground && !socket.isClosed) {
            val b0 = dataIn.read()
            if (b0 < 0) break
            val b1 = dataIn.read()
            if (b1 < 0) break

            val fin = (b0 and 0x80) != 0
            val opcode = b0 and 0x0F
            val masked = (b1 and 0x80) != 0
            var len = (b1 and 0x7F).toLong()
            if (len == 126L) len = dataIn.readUnsignedShort().toLong()
            else if (len == 127L) len = dataIn.readLong()
            if (len < 0L || len > MAX_FRAME_BYTES) break

            val maskKey = if (masked) ByteArray(4).also { dataIn.readFully(it) } else null
            val payload = ByteArray(len.toInt()).also { dataIn.readFully(it) }
            if (maskKey != null) for (i in payload.indices) {
                payload[i] = (payload[i].toInt() xor maskKey[i and 3].toInt()).toByte()
            }

            when (opcode) {
                0x8 -> break // Close
                0x9 -> sendFrame(output, 0xA, payload) // Server control Ping (20s normal / 60s watcher = 3x20s tick) -> Pong
                0xA -> { /* Pong */ }
                0x1, 0x0 -> {
                    if (opcode == 0x1) {
                        fragBuf.reset()
                        fragOpcode = 0x1
                    }
                    if (fragOpcode == 0x1) {
                        if (fragBuf.size() + payload.size > MAX_FRAME_BYTES) break
                        fragBuf.write(payload)
                        if (fin) {
                            val text = fragBuf.toString(Charsets.UTF_8.name())
                            fragBuf.reset()
                            fragOpcode = -1
                            if (handleServerMessage(ctx, output, text)) gotWelcome = true
                        }
                    }
                }
            }
        }
        return gotWelcome
    }

    private fun readAsciiLine(input: InputStream): String? {
        val sb = StringBuilder()
        while (true) {
            val ch = input.read()
            if (ch < 0) return if (sb.isEmpty()) null else sb.toString()
            if (ch == '\n'.code) {
                if (sb.isNotEmpty() && sb[sb.length - 1] == '\r') sb.setLength(sb.length - 1)
                return sb.toString()
            }
            if (sb.length < 4096) sb.append(ch.toChar())
        }
    }

    private fun sendTextFrame(output: OutputStream, text: String) {
        sendFrame(output, 0x1, text.toByteArray(Charsets.UTF_8))
    }

    private fun sendFrame(output: OutputStream, opcode: Int, payload: ByteArray) {
        synchronized(writeLock) {
            val len = payload.size
            val header = ByteArrayOutputStream(14)
            val frame = DataOutputStream(header)
            frame.writeByte(0x80 or (opcode and 0x0F))
            when {
                len < 126 -> frame.writeByte(0x80 or len)
                len <= 0xFFFF -> {
                    frame.writeByte(0x80 or 126)
                    frame.writeShort(len)
                }
                else -> {
                    frame.writeByte(0x80 or 127)
                    frame.writeLong(len.toLong())
                }
            }
            val mask = ByteArray(4).also { random.nextBytes(it) }
            frame.write(mask)
            header.writeTo(output)
            val masked = ByteArray(len)
            for (i in 0 until len) {
                masked[i] = (payload[i].toInt() xor mask[i and 3].toInt()).toByte()
            }
            if (masked.isNotEmpty()) output.write(masked)
            output.flush()
        }
    }

    // Returns true when an initial-sync frame ("welcome" or valid "deltas" replay) establishes the session.
    private fun handleServerMessage(ctx: Context, output: OutputStream, text: String): Boolean {
        val msg = runCatching { JSONObject(text) }.getOrNull() ?: return false
        when (msg.optString("type", "")) {
            "ping" -> {
                val pong = JSONObject().put("type", "pong").put("ts", msg.optLong("ts", System.currentTimeMillis()))
                runCatching { sendTextFrame(output, pong.toString()) }
                return false
            }
            "welcome" -> {
                connHint = ""
                authHaltReason = ""
                authExpiredNotified = false
                val overflowed =
                    msg.optBoolean("overflow", false) ||
                        msg.optBoolean("resyncRequired", false) ||
                        msg.optBoolean("replayOverflow", false)
                if (overflowed) {
                    lastEpoch = ""
                    lastSeq = 0L
                    seeded = false
                    closeActiveSocket()
                    return false
                }
                lastEpoch = msg.optString("epoch", "").trim()
                lastSeq = msg.optLong("seq", 0L).coerceAtLeast(0L)
                cancelAllPendingCompletions()
                alerts.reset()
                alerts.consume(msg.optJSONObject("notificationSummary"), "welcome", msg, seed = true)
                seeded = true
                pushKeepAliveIfBackground(ctx)
                return true
            }
            "delta" -> {
                val epoch = msg.optString("epoch", "").trim()
                if (epoch.isNotEmpty()) {
                    if (lastEpoch.isNotEmpty() && epoch != lastEpoch) {
                        lastSeq = 0L
                        lastEpoch = ""
                        seeded = false
                        closeActiveSocket()
                        return false
                    }
                    lastEpoch = epoch
                }
                val seq = msg.optLong("seq", -1L)
                if (seq in 0L..lastSeq) return false
                lastSeq = maxOf(lastSeq, seq)
                handleSingleDelta(ctx, msg)
                return false
            }
            "deltas" -> {
                val epoch = msg.optString("epoch", "").trim()
                if (msg.optBoolean("overflow", false) || msg.optBoolean("resyncRequired", false) ||
                    msg.optBoolean("replayOverflow", false) ||
                    (epoch.isNotEmpty() && lastEpoch.isNotEmpty() && epoch != lastEpoch)
                ) {
                    lastSeq = 0L
                    lastEpoch = ""
                    seeded = false
                    closeActiveSocket()
                    return false
                }
                val arr = msg.optJSONArray("items") ?: return false
                connHint = ""
                authHaltReason = ""
                authExpiredNotified = false
                if (epoch.isNotEmpty()) lastEpoch = epoch
                val cursor = lastSeq
                lastSeq = maxOf(lastSeq, msg.optLong("seq", -1L))
                for (i in 0 until arr.length()) {
                    val d = arr.optJSONObject(i) ?: continue
                    val itemSeq = d.optLong("seq", -1L)
                    if (itemSeq in 0L..cursor) continue
                    lastSeq = maxOf(lastSeq, itemSeq)
                    handleSingleDelta(ctx, d)
                }
                seeded = true
                pushKeepAliveIfBackground(ctx)
                return true
            }
            "companion.req" -> {
                val reqId = msg.optString("reqId", "").trim()
                val tool = msg.optString("tool", "").trim()
                val args = msg.optJSONObject("args") ?: JSONObject()
                if (reqId.isNotEmpty() && tool.isNotEmpty()) {
                    companionExecutor.execute {
                        val res = CompanionSocketClient.call(reqId, tool, args)
                        val reply = JSONObject().apply {
                            put("type", "companion.res")
                            put("reqId", reqId)
                            put("ok", res.optBoolean("ok", false))
                            if (res.optBoolean("ok", false)) {
                                put("result", res.optJSONObject("result") ?: JSONObject())
                            } else {
                                put("error_code", res.optString("error_code", "E_ROOTD"))
                                put("error", res.optString("error", "companion error"))
                            }
                        }
                        runCatching { sendTextFrame(output, reply.toString()) }
                    }
                }
                return false
            }
            "error" -> {
                val err = msg.optString("error", "")
                if (err == "watcher_not_bound" || err == "device_revoked" || err == "unknown_device") {
                    authHalted = true
                    authHaltReason = err
                    connHint = if (err == "watcher_not_bound") "待绑定" else "需配对"
                    pushKeepAliveIfBackground(ctx)
                    closeActiveSocket()
                }
                return false
            }
        }
        return false
    }

    private fun handleSingleDelta(ctx: Context, frame: JSONObject) {
        val kind = frame.optString("kind", "")
        val changes = alerts.consume(frame.optJSONObject("notificationSummary"), kind, frame.optJSONObject("data"), !seeded)
        changes.cancel.forEach(::cancelCompletion)
        if (seeded && !appInForeground && runningFlag.get() && ServerPrefs.isAlertsEnabled(ctx)) {
            changes.waiting.forEach { notify(ctx, it, true) }
            if (changes.waiting.isNotEmpty()) NotificationHelper.vibratePattern(ctx, longArrayOf(80, 60, 80))
            for (item in changes.finished) {
                val key = item.target()
                if (item.optString("kind") != "completed") {
                    cancelCompletion(key)
                    notify(ctx, item, false)
                } else {
                    pending.computeIfAbsent(key) {
                        scheduler.schedule({
                            pending.remove(key)
                            notify(ctx, item, false)
                        }, COMPLETION_SETTLE_MS, TimeUnit.MILLISECONDS)
                    }
                }
            }
        }
        pushKeepAliveIfBackground(ctx)
    }

    private fun notify(ctx: Context, item: JSONObject, waiting: Boolean) {
        if (appInForeground || !runningFlag.get() || !ServerPrefs.isAlertsEnabled(ctx)) return
        val key = item.target()
        if (!waiting) {
            val now = System.currentTimeMillis()
            if (now - (lastCompleted[key] ?: 0L) < COMPLETION_COOLDOWN_MS) return
            lastCompleted[key] = now
        }
        val engine = item.optString("engine", "agy")
        val cid = item.optString("cid")
        val prefix = if (engine == "codex") "Codex " else ""
        val title = when (item.optString("kind")) {
            "question", "plan" -> "❓ ${prefix}等待你的回复"
            "error" -> "⚠ ${prefix}执行出错"
            "cancelled" -> "⏹ ${prefix}任务已取消"
            "completed" -> "✓ ${prefix}任务已完成"
            else -> "⏳ ${prefix}等待桌面端审批"
        }
        val body = NotificationHelper.formatAlertBody(item.optString("title", cid.take(8)),
            item.optString("projectName"), ServerPrefs.isAlertIncludeProject(ctx), item.optString("detail"))
        val tag = when {
            !waiting -> "$engine-done-$cid"
            engine == "codex" -> "codex-wait-$cid-${item.optString("id").removePrefix("codex:")}"
            else -> "agy-wait-$cid"
        }
        NotificationHelper.showNotification(ctx, title, body, tag, if (waiting) "approval" else "completed", cid, engine)
        if (!waiting) NotificationHelper.vibratePattern(ctx, longArrayOf(35, 50, 35))
    }

    private fun pushKeepAliveIfBackground(ctx: Context) {
        if (!appInForeground && KeepAliveService.isRunning) KeepAliveService.updateState(ctx, alerts.snapshot(connHint))
    }

    private fun isRunningStatus(status: String): Boolean {
        return status.contains("RUN") || status.contains("BUSY") || status.contains("PEND")
    }

    private fun JSONObject.target() = (if (optString("engine") == "codex") "codex:" else "") + optString("cid")
    private fun JSONArray?.objects(): List<JSONObject> = if (this == null) emptyList() else (0 until length()).mapNotNull { optJSONObject(it) }
    private fun JSONArray?.strings(): List<String> = if (this == null) emptyList() else (0 until length()).map { optString(it) }

    internal data class Changes(val waiting: List<JSONObject>, val finished: List<JSONObject>, val cancel: Set<String>)

    internal class NotificationState {
        private var current = JSONObject()
        private var known = emptySet<Pair<String, String>>()
        private val read = mutableSetOf<String>()
        private val finishedByTarget = mutableMapOf<String, Pair<String, String>>()
        private val legacyRunning = mutableSetOf<String>()
        private val legacyWaiting = mutableMapOf<String, List<JSONObject>>()
        private val legacyUnread = mutableSetOf<String>()

        @Synchronized fun reset() {
            current = JSONObject()
            known = emptySet()
            read.clear()
            finishedByTarget.clear()
            legacyRunning.clear()
            legacyWaiting.clear()
            legacyUnread.clear()
        }

        @Synchronized fun markRead(key: String) {
            read.add(key)
            legacyUnread.remove(key)
        }

        @Synchronized fun snapshot(hint: String): JSONObject {
            val unread = current.optJSONArray("unreadIds")?.strings()?.filterNot(read::contains)
            val count = unread?.size ?: current.optInt("unreadCount")
            val running = current.optInt("runningCount")
            val text = current.optString("keepAliveText").takeIf { count == current.optInt("unreadCount") && it.isNotBlank() }
                ?: "进行中 $running · 未读 $count"
            val pending = current.optString("firstPendingId")
            val active = current.optString("firstRunningId")
            val first = unread?.firstOrNull() ?: current.optString("firstUnreadId").takeUnless(read::contains).orEmpty()
            val default = current.optString("firstDefaultId").takeUnless(read::contains).orEmpty()
                .ifBlank { first.ifBlank { active.ifBlank { pending } } }
            return JSONObject().put("runningCount", running).put("unreadCount", count)
                .put("waitingCount", current.optInt("waitingCount", current.optInt("waiting")))
                .put("firstDefaultId", default).put("firstRunningId", active.ifBlank { default })
                .put("firstPendingId", pending)
                .put("firstUnreadId", first.ifBlank { default }).put("connHint", hint)
                .put("statusText", if (hint.isEmpty()) text else "$text · $hint")
        }

        @Synchronized fun consume(summary: JSONObject?, kind: String, data: JSONObject?, seed: Boolean = false): Changes {
            val empty = Changes(emptyList(), emptyList(), emptySet())
            current = summary?.takeIf { it.has("runningCount") && it.has("pendingItems") }
                ?: legacy(kind, data ?: JSONObject(), summary) ?: return empty
            val items = current.optJSONArray("pendingItems").objects().filterNot { it.optBoolean("isSubagent") }
            val keys = mutableSetOf<Pair<String, String>>()
            val waiting = items.filter {
                val key = it.target() to it.optString("id").removePrefix("codex:")
                keys.add(key) && key !in known
            }
            known = keys
            val cancel = current.optJSONArray("cancelIds").strings().toMutableSet()
            items.mapTo(cancel) { it.target() }
            read.removeAll(cancel)
            cancel.forEach { finishedByTarget.remove(it) }
            val finished = current.optJSONArray("completedItems").objects().filter {
                val target = it.target()
                if (it.optBoolean("isSubagent") || target in cancel) return@filter false
                val event = it.optString("id") to it.optString("kind")
                finishedByTarget.put(target, event) != event
            }
            finished.forEach { read.remove(it.target()) }
            return if (seed) empty else Changes(waiting, finished, cancel)
        }

        // Old /1 gateways send frame-local latest actions and basic activity flags.
        private fun legacy(kind: String, data: JSONObject, summary: JSONObject?): JSONObject? {
            val done = JSONArray()
            val cancel = JSONArray()
            fun activity(key: String, active: Boolean, silent: Boolean, completed: Boolean = false) {
                if (active || silent) {
                    if (active) legacyRunning.add(key) else legacyRunning.remove(key)
                    legacyUnread.remove(key)
                    cancel.put(key)
                } else if ((legacyRunning.remove(key) || completed) && legacyWaiting[key].isNullOrEmpty()) {
                    legacyUnread.add(key)
                    done.put(JSONObject().put("engine", if (key.startsWith("codex:")) "codex" else "agy")
                        .put("cid", key.removePrefix("codex:")).put("kind", "completed").put("detail", "本轮处理已完成"))
                }
            }
            fun rows(list: JSONArray?, cx: Boolean) {
                for (row in list.objects()) {
                    val id = row.optString("id")
                    if (id.isBlank() || row.optString("parentConversationId").isNotBlank() || row.optBoolean("isSubagent")) continue
                    val key = if (cx) "codex:$id" else id
                    if (!cx) {
                        legacyWaiting[key] = row.optJSONArray("waitingSteps").objects().mapIndexed { i, w ->
                            JSONObject().put("engine", "agy").put("cid", id).put("title", row.optString("title", id))
                                .put("id", w.optString("waitingStepHash", w.optString("stepIndex", i.toString())))
                                .put("kind", if (w.optString("interactionCase") == "askQuestion") "question" else "approval")
                        }
                    }
                    if (row.optBoolean("unread")) legacyUnread.add(key)
                    if (row.optBoolean("readStateCleared")) legacyUnread.remove(key)
                    if (!row.has("status") && !row.has("turnActive") && !row.has("isRunning")) continue
                    val status = row.optString("status").uppercase()
                    activity(key, row.optBoolean("turnActive") || row.optBoolean("isRunning") || row.optBoolean("backgroundRunning") ||
                        isRunningStatus(status) || (cx && status == "ACTIVE"), row.optBoolean("queueContinuing") || row.optBoolean("silentHeartbeat"))
                }
            }
            fun inbox(list: JSONArray?) {
                legacyWaiting.keys.removeAll { it.startsWith("codex:") }
                val actions = list.objects().filter { it.optString("state", "pending") == "pending" }.map {
                    JSONObject().put("engine", "codex").put("cid", it.optString("threadId", it.optString("cid")))
                        .put("kind", it.optString("kind")).put("id", it.optString("requestId", it.optString("id")))
                }
                legacyWaiting.putAll(actions.groupBy { it.target() })
            }
            when (kind) {
                "welcome" -> {
                    rows(data.optJSONArray("conversations"), false)
                    rows(data.optJSONArray("codexThreads"), true)
                    inbox(data.optJSONArray("codexInbox"))
                }
                "summaries", "codex_summaries" -> {
                    val cx = kind == "codex_summaries"
                    rows(data.optJSONArray("changed") ?: data.optJSONArray("threads"), cx)
                    for (id in data.optJSONArray("removed").strings()) {
                        val key = if (cx) "codex:$id" else id
                        legacyWaiting.remove(key)
                        activity(key, false, true)
                    }
                }
                "codex_inbox" -> inbox(data.optJSONArray("items") ?: summary?.optJSONArray("latest"))
                "codex_turn" -> {
                    val phase = data.optString("phase")
                    activity("codex:" + data.optString("threadId"), phase == "started",
                        data.optBoolean("queueContinuing") || data.optBoolean("silentHeartbeat"), phase == "completed")
                }
                else -> return null
            }
            summary?.optJSONArray("latest").objects().groupBy { it.target() }.forEach { (key, items) ->
                if (data.length() == 0 || legacyWaiting[key].isNullOrEmpty()) legacyWaiting[key] = items
            }
            val actions = legacyWaiting.values.flatten()
            val unread = legacyUnread.filter { legacyWaiting[it].isNullOrEmpty() }
            return JSONObject().put("runningCount", legacyRunning.size).put("unreadCount", unread.size)
                .put("unreadIds", JSONArray(unread)).put("firstRunningId", legacyRunning.firstOrNull().orEmpty())
                .put("waitingCount", actions.size).put("firstPendingId", actions.firstOrNull()?.target().orEmpty())
                .put("pendingItems", JSONArray(actions)).put("completedItems", done).put("cancelIds", cancel)
        }
    }
}
