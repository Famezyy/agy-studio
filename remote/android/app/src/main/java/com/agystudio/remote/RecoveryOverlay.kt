package com.agystudio.remote

import android.app.Activity
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.view.Gravity
import android.webkit.CookieManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executor

internal class RecoveryOverlay(
    private val host: Activity,
    private val io: Executor,
    settings: () -> Unit,
    private val reload: (Boolean) -> Unit
) : LinearLayout(host) {
    private val density = resources.displayMetrics.density
    private fun dp(n: Int) = (density * n).toInt()
    private fun label(size: Float, bottom: Int) = TextView(host).apply {
        textSize = size
        gravity = Gravity.CENTER
        setPadding(0, 0, 0, dp(bottom))
    }
    private fun button(name: String, size: Float, height: Int, click: () -> Unit) = Button(host).apply {
        text = name
        textSize = size
        isAllCaps = false
        stateListAnimator = null
        layoutParams = LinearLayout.LayoutParams(-1, dp(height))
        setOnClickListener { click() }
    }
    private val spinner = ProgressBar(host)
    private val title = label(17f, 8).apply { typeface = Typeface.DEFAULT_BOLD }
    private val detail = label(13.5f, 8).apply { setLineSpacing(4 * density, 1f) }
    private val address = label(11.5f, 18).apply { maxLines = 1 }
    private val retry = button("立即重试", 14.5f, 46) { probe(manual = true) }.apply {
        typeface = Typeface.DEFAULT_BOLD
        (layoutParams as LinearLayout.LayoutParams).bottomMargin = dp(10)
    }
    private val change = button("切换服务器地址", 13.5f, 42, settings)
    private val card = LinearLayout(host).apply {
        orientation = VERTICAL
        gravity = Gravity.CENTER_HORIZONTAL
        setPadding(dp(22), dp(24), dp(22), dp(24))
        addView(spinner, LinearLayout.LayoutParams(dp(40), dp(40)).apply { bottomMargin = dp(14) })
        addView(title)
        addView(detail)
        addView(address)
        addView(retry)
        addView(change)
    }
    init {
        orientation = VERTICAL
        gravity = Gravity.CENTER
        setPadding(dp(22), dp(40), dp(22), dp(40))
        isClickable = true
        isFocusable = true
        visibility = GONE
        addView(card, (resources.displayMetrics.widthPixels - dp(44)).coerceIn(dp(260), dp(360)), -2)
    }

    fun theme(colors: AppTheme.SurfaceColors, dark: Boolean) {
        val fg = colors.fgColorInt()
        val secondary = runCatching { Color.parseColor(colors.textSecondary) }.getOrDefault(fg)
        val accent = colors.accentColorInt()
        val border = if (dark) Color.argb(38, 255, 255, 255) else Color.argb(28, 15, 14, 19)
        val fill = if (dark) Color.argb(24, 255, 255, 255) else Color.argb(14, 15, 14, 19)
        setBackgroundColor(colors.bgColorInt())
        card.background = roundedBox(colors.swatchSurfaceInt(), dp(24), border, dp(1))
        spinner.indeterminateTintList = ColorStateList.valueOf(accent)
        title.setTextColor(fg)
        detail.setTextColor(secondary)
        address.setTextColor(secondary)
        retry.background = roundedBox(accent, dp(14))
        retry.setTextColor(Color.WHITE)
        change.background = roundedBox(fill, dp(14), border, dp(1))
        change.setTextColor(fg)
    }

    var userAgent = ""
    private var reason = ""
    private var attempts = 0
    private var countdown = 0
    private var generation = 0
    private val tick = object : Runnable {
        override fun run() {
            if (host.isFinishing || host.isDestroyed || visibility != VISIBLE) return
            if (countdown == 0) return probe()
            val suffix = if (attempts > 0) "（已重试 $attempts 次）" else ""
            detail.text = "$reason\n$countdown 秒后自动检测恢复$suffix"
            countdown--
            postDelayed(this, 1000L)
        }
    }

    fun cancel(hide: Boolean = true, recovered: Boolean = false) {
        generation++
        removeCallbacks(tick)
        if (hide) visibility = GONE
        if (recovered) attempts = 0
    }

    fun showError(message: String, explanation: String) {
        cancel(hide = false)
        title.text = message
        reason = explanation
        address.text = ServerPrefs.getServerUrl(host)
        retry.isEnabled = true
        visibility = VISIBLE
        countdown = 3
        tick.run()
    }

    fun probe(manual: Boolean = false) {
        if (!retry.isEnabled || host.isFinishing || host.isDestroyed) return
        removeCallbacks(tick)
        val token = generation
        val base = ServerPrefs.getServerUrl(host).trimEnd('/')
        val cookie = runCatching { CookieManager.getInstance().getCookie(base) }.getOrNull()
        val ua = userAgent
        attempts++
        retry.isEnabled = false
        detail.text = "$reason\n正在检测服务状态（第 $attempts 次）…"
        io.execute {
            val (code, html) = runCatching {
                val conn = URL("$base/api/health").openConnection() as HttpURLConnection
                try {
                    conn.instanceFollowRedirects = false
                    conn.connectTimeout = 4000
                    conn.readTimeout = 4000
                    conn.useCaches = false
                    conn.setRequestProperty("Cache-Control", "no-store")
                    if (ua.isNotBlank()) conn.setRequestProperty("User-Agent", ua)
                    if (!cookie.isNullOrBlank()) conn.setRequestProperty("Cookie", cookie)
                    conn.responseCode to conn.contentType.orEmpty().contains("text/html", true)
                } finally {
                    conn.disconnect()
                }
            }.getOrDefault(0 to false)
            host.runOnUiThread {
                if (token != generation || host.isFinishing || host.isDestroyed) return@runOnUiThread
                retry.isEnabled = true
                when {
                    code in 200..299 && !html -> {
                        detail.text = "服务已恢复，正在进入…"
                        reload(true)
                    }
                    code in setOf(301, 302, 303, 307, 308) || (html && code in setOf(401, 403)) -> reload(false)
                    else -> showError(title.text.toString(), when {
                        code in gatewayErrors -> "网关暂时不可用 (HTTP $code)，通常几秒内自动恢复"
                        manual -> "服务尚未恢复，继续等待自动重连"
                        else -> reason
                    })
                }
            }
        }
    }

    companion object {
        val gatewayErrors = setOf(502, 503, 504, 520, 521, 522, 523, 524, 530)
    }
}
