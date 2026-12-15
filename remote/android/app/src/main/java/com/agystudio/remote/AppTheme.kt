package com.agystudio.remote

import android.content.Context
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import androidx.appcompat.app.AppCompatDelegate
import org.json.JSONObject

internal fun roundedBox(fill: Int, radius: Int, border: Int? = null, stroke: Int = 1) = GradientDrawable().apply {
    setColor(fill)
    cornerRadius = radius.toFloat()
    if (border != null) setStroke(stroke.coerceAtLeast(1), border)
}

/**
 * Multi-theme appearance engine synced with AGY Remote Web & AGY Studio PWA.
 * Drives both the native Android shell (surfaces, status/nav bar icons, dialogs)
 * and the injected WebView palette tokens without altering layout or behavior.
 */
object AppTheme {
    const val MODE_SYSTEM = "system"
    const val MODE_LIGHT = "light"
    const val MODE_DARK = "dark"

    const val PALETTE_MONOCHROME = "monochrome"
    const val PALETTE_CLAUDE_WARM = "claude-warm"
    const val PALETTE_SLATE_COBALT = "slate-cobalt"
    const val PALETTE_MOSS_STUDIO = "moss-studio"
    const val PALETTE_NEBULA_IRIS = "nebula-iris"
    const val PALETTE_GRAPHITE_AMBER = "graphite-amber"
    const val PALETTE_DEFAULT_PWA = "default"

    // Each palette uses the same row order as these token groups.
    data class SurfaceColors(
        val bgPrimary: String, val bgSidebar: String, val bgComposer: String, val bgTray: String, val bgElevated: String,
        val bgHover: String, val bgActive: String, val bgMutedBtn: String, val bgCode: String, val bgUserBubble: String,
        val textPrimary: String, val textStrong: String, val textSecondary: String, val textTertiary: String,
        val borderSubtle: String, val borderDefault: String, val borderStrong: String,
        val accent: String, val accentHover: String, val accentFg: String, val accentSoft: String,
        val rcHover: String, val rcUserBubbleBorder: String, val rcAssistantShadow: String,
        val shadowComposer: String, val shadowPopover: String, val rcShadow: String,
    ) {
        fun bgColorInt(): Int = Color.parseColor(bgPrimary)
        fun fgColorInt(): Int = Color.parseColor(textStrong)
        fun accentColorInt(): Int = Color.parseColor(accent)
        fun swatchSurfaceInt(): Int = Color.parseColor(bgElevated)
    }

    data class PaletteSpec(
        val id: String,
        val name: String,
        val tagline: String,
        val light: SurfaceColors,
        val dark: SurfaceColors,
    ) {
        fun colors(night: Boolean): SurfaceColors = if (night) dark else light
    }

    private val PWA_CLASSIC_SPEC = PaletteSpec(
        PALETTE_DEFAULT_PWA, "默认经典", "AGY Studio 原生暖橙",
        light = SurfaceColors(
            "#ffffff", "#f9f9f7", "#ffffff", "#f1f1ed", "#f4f4f1",
            "#eaeae6", "#e0e0da", "#d4d4ce", "#f6f6f3", "#fae9e1",
            "#1f1e1d", "#1f1e1d", "#6e6d68", "rgba(31,30,29,0.45)",
            "rgba(31,30,29,0.09)", "rgba(31,30,29,0.14)", "rgba(31,30,29,0.22)",
            "#d97757", "#c26344", "#ffffff", "rgba(217,119,87,0.14)",
            "rgba(31,30,29,0.055)", "rgba(217,119,87,0.28)", "0 1px 2px rgba(0,0,0,0.035)",
            "0 8px 28px rgba(0,0,0,0.08)", "0 12px 36px rgba(0,0,0,0.12)", "0 10px 28px rgba(0,0,0,0.08)",
        ),
        dark = SurfaceColors(
            "#0c0c0e", "#0c0c0e", "#16171b", "#16171b", "#1e2026",
            "#252830", "#2f333d", "#424652", "#13141a", "#23252d",
            "#f2f2f5", "#faf9f5", "#8b8d97", "rgba(243,243,245,0.42)",
            "rgba(255,255,255,0.08)", "rgba(255,255,255,0.11)", "rgba(255,255,255,0.18)",
            "#e18463", "#ec987a", "#181614", "rgba(225,132,99,0.15)",
            "rgba(255,255,255,0.06)", "rgba(255,255,255,0.085)", "none",
            "0 8px 28px rgba(0,0,0,0.48)", "0 12px 36px rgba(0,0,0,0.6)", "0 16px 40px rgba(0,0,0,0.56)",
        ),
    )

    val PALETTES: List<PaletteSpec> = listOf(
        PaletteSpec(
            PALETTE_MONOCHROME, "极简素墨", "默认纯灰黑白",
            light = SurfaceColors(
                "#ffffff", "#f7f7f5", "#ffffff", "#f4f4f2", "#f2f2ef",
                "#eaeae7", "#e0e0dc", "#d4d4d0", "#f5f5f3", "#f0f1f3",
                "rgba(18,18,18,0.88)", "#111111", "rgba(18,18,18,0.58)", "rgba(18,18,18,0.4)",
                "rgba(18,18,18,0.08)", "rgba(18,18,18,0.13)", "rgba(18,18,18,0.2)",
                "#141414", "#2b2b2b", "#ffffff", "rgba(18,18,18,0.07)",
                "rgba(18,18,18,0.055)", "rgba(18,18,18,0.13)", "0 1px 2px rgba(0,0,0,0.035)",
                "0 8px 28px rgba(0,0,0,0.07)", "0 12px 36px rgba(0,0,0,0.12)", "0 10px 28px rgba(0,0,0,0.07)",
            ),
            dark = SurfaceColors(
                "#121212", "#181817", "#1f1f1f", "#191918", "#242423",
                "#292929", "#323231", "#444443", "#171716", "#262625",
                "rgba(255,255,255,0.86)", "#f5f5f4", "rgba(255,255,255,0.56)", "rgba(255,255,255,0.36)",
                "rgba(255,255,255,0.08)", "rgba(255,255,255,0.11)", "rgba(255,255,255,0.18)",
                "#f5f5f4", "#e2e2df", "#121212", "rgba(255,255,255,0.11)",
                "rgba(255,255,255,0.06)", "rgba(255,255,255,0.11)", "none",
                "0 8px 28px rgba(0,0,0,0.42)", "0 12px 36px rgba(0,0,0,0.56)", "0 16px 40px rgba(0,0,0,0.56)",
            ),
        ),
        PaletteSpec(
            PALETTE_CLAUDE_WARM, "暖纸赤陶", "羊皮纸与赤陶墨",
            light = SurfaceColors(
                "#faf9f5", "#f2efe9", "#ffffff", "#efece5", "#eae6dd",
                "#e5e0d5", "#dad3c6", "#cfc8ba", "#f3f0e9", "#efece4",
                "rgba(38,34,28,0.9)", "#1f1b16", "rgba(54,48,40,0.62)", "rgba(54,48,40,0.44)",
                "rgba(48,39,28,0.09)", "rgba(48,39,28,0.15)", "rgba(48,39,28,0.24)",
                "#ae512c", "#964423", "#ffffff", "rgba(174,81,44,0.1)",
                "rgba(48,39,28,0.06)", "rgba(174,81,44,0.24)", "0 1px 2px rgba(48,36,22,0.04)",
                "0 8px 28px rgba(48,36,22,0.07)", "0 12px 36px rgba(48,36,22,0.13)", "0 10px 28px rgba(48,36,22,0.08)",
            ),
            dark = SurfaceColors(
                "#181614", "#1f1c19", "#25221e", "#1e1b18", "#2b2722",
                "#322d27", "#3c362f", "#4e473f", "#1b1815", "#2c2722",
                "rgba(245,239,230,0.88)", "#faf5ed", "rgba(235,226,214,0.6)", "rgba(235,226,214,0.4)",
                "rgba(245,235,220,0.08)", "rgba(245,235,220,0.13)", "rgba(245,235,220,0.21)",
                "#e0825a", "#ea9672", "#181614", "rgba(224,130,90,0.14)",
                "rgba(245,235,220,0.065)", "rgba(245,235,220,0.11)", "none",
                "0 8px 28px rgba(0,0,0,0.46)", "0 12px 36px rgba(0,0,0,0.6)", "0 16px 40px rgba(0,0,0,0.58)",
            ),
        ),
        PaletteSpec(
            PALETTE_SLATE_COBALT, "北欧青蓝", "精密冷灰与钴蓝",
            light = SurfaceColors(
                "#f8fafc", "#f1f5f9", "#ffffff", "#eff3f8", "#e8eef5",
                "#e2e8f0", "#d5dee9", "#cbd5e1", "#f1f5f9", "#eaf0f8",
                "rgba(15,23,42,0.88)", "#0f172a", "rgba(30,41,59,0.62)", "rgba(51,65,85,0.46)",
                "rgba(15,23,42,0.08)", "rgba(15,23,42,0.13)", "rgba(15,23,42,0.22)",
                "#2558d4", "#1d47b0", "#ffffff", "rgba(37,88,212,0.1)",
                "rgba(15,23,42,0.055)", "rgba(37,88,212,0.22)", "0 1px 2px rgba(15,23,42,0.04)",
                "0 8px 28px rgba(15,23,42,0.07)", "0 12px 36px rgba(15,23,42,0.13)", "0 10px 28px rgba(15,23,42,0.08)",
            ),
            dark = SurfaceColors(
                "#0e131b", "#131924", "#18202d", "#141b26", "#1d2736",
                "#232e40", "#2b384d", "#3e4d64", "#111722", "#1d2738",
                "rgba(226,234,246,0.89)", "#f1f5fb", "rgba(186,202,224,0.62)", "rgba(164,182,206,0.42)",
                "rgba(196,214,240,0.08)", "rgba(196,214,240,0.13)", "rgba(196,214,240,0.22)",
                "#6ea1ff", "#88b3ff", "#0b1018", "rgba(110,161,255,0.14)",
                "rgba(196,214,240,0.065)", "rgba(196,214,240,0.11)", "none",
                "0 8px 28px rgba(0,0,0,0.48)", "0 12px 36px rgba(0,0,0,0.64)", "0 16px 40px rgba(0,0,0,0.62)",
            ),
        ),
        PaletteSpec(
            PALETTE_MOSS_STUDIO, "松烟苔绿", "沉静松烟护眼绿",
            light = SurfaceColors(
                "#f7f9f7", "#eff3ef", "#ffffff", "#ecf1ec", "#e5ece6",
                "#dce6dd", "#cedbce", "#c2cfc3", "#eff3ef", "#e7efe8",
                "rgba(22,34,27,0.89)", "#132018", "rgba(34,52,41,0.62)", "rgba(34,52,41,0.45)",
                "rgba(22,42,30,0.08)", "rgba(22,42,30,0.14)", "rgba(22,42,30,0.22)",
                "#256b4e", "#1d563e", "#ffffff", "rgba(37,107,78,0.1)",
                "rgba(22,42,30,0.055)", "rgba(37,107,78,0.22)", "0 1px 2px rgba(18,36,25,0.04)",
                "0 8px 28px rgba(18,36,25,0.07)", "0 12px 36px rgba(18,36,25,0.13)", "0 10px 28px rgba(18,36,25,0.08)",
            ),
            dark = SurfaceColors(
                "#111714", "#161e1a", "#1c2621", "#17201c", "#222e28",
                "#28362f", "#314139", "#43564c", "#141b17", "#212e27",
                "rgba(229,239,232,0.89)", "#f1f7f3", "rgba(194,212,200,0.61)", "rgba(174,194,181,0.41)",
                "rgba(205,228,214,0.08)", "rgba(205,228,214,0.13)", "rgba(205,228,214,0.21)",
                "#63c296", "#7ad0a8", "#0e1511", "rgba(99,194,150,0.14)",
                "rgba(205,228,214,0.065)", "rgba(205,228,214,0.11)", "none",
                "0 8px 28px rgba(0,0,0,0.48)", "0 12px 36px rgba(0,0,0,0.62)", "0 16px 40px rgba(0,0,0,0.6)",
            ),
        ),
        PaletteSpec(
            PALETTE_NEBULA_IRIS, "星岚鸢尾", "淡雾黑曜与星紫",
            light = SurfaceColors(
                "#faf9fc", "#f3f1f8", "#ffffff", "#f0eef6", "#eae6f3",
                "#e3def0", "#d7d0e8", "#cbc4dc", "#f3f1f8", "#eeebf6",
                "rgba(26,22,38,0.89)", "#181326", "rgba(42,36,62,0.62)", "rgba(42,36,62,0.45)",
                "rgba(34,24,62,0.08)", "rgba(34,24,62,0.14)", "rgba(34,24,62,0.22)",
                "#6046c7", "#4f37ae", "#ffffff", "rgba(96,70,199,0.1)",
                "rgba(34,24,62,0.055)", "rgba(96,70,199,0.22)", "0 1px 2px rgba(28,20,56,0.04)",
                "0 8px 28px rgba(28,20,56,0.08)", "0 12px 36px rgba(28,20,56,0.14)", "0 10px 28px rgba(28,20,56,0.08)",
            ),
            dark = SurfaceColors(
                "#121118", "#181620", "#1e1c28", "#191722", "#252232",
                "#2c293b", "#363248", "#49445e", "#15131d", "#262335",
                "rgba(236,233,246,0.89)", "#f5f3fc", "rgba(202,196,224,0.62)", "rgba(182,174,206,0.42)",
                "rgba(218,210,248,0.08)", "rgba(218,210,248,0.13)", "rgba(218,210,248,0.22)",
                "#a592ff", "#b8a9ff", "#12101a", "rgba(165,146,255,0.15)",
                "rgba(218,210,248,0.065)", "rgba(218,210,248,0.11)", "none",
                "0 8px 28px rgba(0,0,0,0.48)", "0 12px 36px rgba(0,0,0,0.64)", "0 16px 40px rgba(0,0,0,0.62)",
            ),
        ),
        PaletteSpec(
            PALETTE_GRAPHITE_AMBER, "石墨琥珀", "工业石墨与黄铜",
            light = SurfaceColors(
                "#fafafa", "#f3f3f1", "#ffffff", "#f0efea", "#ebeae4",
                "#e3e2db", "#d8d6cd", "#cccac0", "#f4f3ee", "#efece4",
                "rgba(24,24,22,0.89)", "#141412", "rgba(38,37,33,0.6)", "rgba(38,37,33,0.43)",
                "rgba(24,24,20,0.08)", "rgba(24,24,20,0.14)", "rgba(24,24,20,0.22)",
                "#9a5b08", "#7e4a06", "#ffffff", "rgba(154,91,8,0.1)",
                "rgba(24,24,20,0.055)", "rgba(154,91,8,0.22)", "0 1px 2px rgba(24,22,16,0.04)",
                "0 8px 28px rgba(24,22,16,0.07)", "0 12px 36px rgba(24,22,16,0.13)", "0 10px 28px rgba(24,22,16,0.08)",
            ),
            dark = SurfaceColors(
                "#131312", "#191917", "#20201d", "#1a1a18", "#272623",
                "#2e2d29", "#383631", "#4b4942", "#161614", "#292722",
                "rgba(242,240,234,0.88)", "#f7f5ee", "rgba(218,214,202,0.59)", "rgba(198,193,180,0.39)",
                "rgba(242,238,224,0.08)", "rgba(242,238,224,0.12)", "rgba(242,238,224,0.2)",
                "#e2a84b", "#ecb966", "#141310", "rgba(226,168,75,0.15)",
                "rgba(242,238,224,0.065)", "rgba(242,238,224,0.11)", "none",
                "0 8px 28px rgba(0,0,0,0.46)", "0 12px 36px rgba(0,0,0,0.6)", "0 16px 40px rgba(0,0,0,0.58)",
            ),
        ),
    )

    private val PALETTE_MAP: Map<String, PaletteSpec> =
        (listOf(PWA_CLASSIC_SPEC) + PALETTES).associateBy { it.id }

    fun normalizeMode(raw: String?): String = when (raw?.trim()?.lowercase()) {
        MODE_LIGHT -> MODE_LIGHT
        MODE_DARK -> MODE_DARK
        else -> MODE_SYSTEM
    }

    fun normalizePalette(raw: String?): String {
        val clean = raw?.trim()?.lowercase().orEmpty()
        return if (PALETTE_MAP.containsKey(clean)) clean else PALETTE_MONOCHROME
    }

    fun resolvePalette(paletteId: String?): PaletteSpec =
        PALETTE_MAP[normalizePalette(paletteId)] ?: PALETTES.first()

    fun resolveColors(context: Context, mode: String, paletteId: String): SurfaceColors =
        resolvePalette(paletteId).colors(isNight(context, mode))

    fun nightModeFor(mode: String): Int = when (normalizeMode(mode)) {
        MODE_LIGHT -> AppCompatDelegate.MODE_NIGHT_NO
        MODE_DARK -> AppCompatDelegate.MODE_NIGHT_YES
        else -> AppCompatDelegate.MODE_NIGHT_FOLLOW_SYSTEM
    }

    fun isNight(context: Context, mode: String): Boolean = when (normalizeMode(mode)) {
        MODE_LIGHT -> false
        MODE_DARK -> true
        else -> (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
            Configuration.UI_MODE_NIGHT_YES
    }

    private fun buildCssVarMap(c: SurfaceColors, night: Boolean): Map<String, String> = linkedMapOf(
        // AGY Remote web tokens
        "--bg-primary" to c.bgPrimary,
        "--bg-sidebar" to c.bgSidebar,
        "--bg-composer" to c.bgComposer,
        "--bg-composer-tray" to c.bgTray,
        "--bg-elevated" to c.bgElevated,
        "--bg-hover" to c.bgHover,
        "--bg-active" to c.bgActive,
        "--bg-muted-btn" to c.bgMutedBtn,
        "--bg-code" to c.bgCode,
        "--bg-user-bubble" to c.bgUserBubble,
        "--text-primary" to c.textPrimary,
        "--text-strong" to c.textStrong,
        "--text-secondary" to c.textSecondary,
        "--text-tertiary" to c.textTertiary,
        "--border-subtle" to c.borderSubtle,
        "--border-default" to c.borderDefault,
        "--border-strong" to c.borderStrong,
        "--accent" to c.accent,
        "--accent-hover" to c.accentHover,
        "--accent-fg" to c.accentFg,
        "--accent-soft" to c.accentSoft,
        "--shadow-composer" to c.shadowComposer,
        "--shadow-popover" to c.shadowPopover,
        // AGY Studio PWA tokens
        "--rc-bg" to c.bgPrimary,
        "--rc-chat-bg" to c.bgPrimary,
        "--rc-sidebar-bg" to c.bgSidebar,
        "--rc-surface" to c.bgComposer,
        "--rc-subtle" to if (night) c.bgElevated else c.bgTray,
        "--rc-hover" to c.rcHover,
        "--rc-user-bubble" to c.bgUserBubble,
        "--rc-user-bubble-border" to c.rcUserBubbleBorder,
        "--rc-user-meta" to c.textSecondary,
        "--rc-assistant-bubble" to if (night) "transparent" else c.bgComposer,
        "--rc-assistant-bubble-border" to if (night) "transparent" else c.borderSubtle,
        "--rc-assistant-shadow" to c.rcAssistantShadow,
        "--rc-border" to c.borderSubtle,
        "--rc-fg" to c.textPrimary,
        "--rc-muted" to c.textSecondary,
        "--rc-accent" to c.accent,
        "--rc-accent-soft" to c.accentSoft,
        "--rc-accent-fg" to c.accentFg,
        "--rc-code-bg" to c.bgCode,
        "--rc-shadow" to c.rcShadow,
    )

    private const val WEB_OVERRIDE_RULE =
        ".rc-btn.is-primary,.rc-inbox-topbar-badge{color:var(--rc-accent-fg,#ffffff)!important}"

    private val TAP_FIX_RULES = listOf(
        "button,a,[role=\"button\"],.rc-mobile-nav-btn{-webkit-tap-highlight-color:transparent!important}",
        ".rc-mobile-nav-btn{outline:none!important;touch-action:manipulation;user-select:none}",
        ".rc-mobile-nav-btn:focus-visible{outline:2px solid var(--rc-accent,currentColor)!important;outline-offset:-2px!important}",
        ".rc-mobile-nav-btn:active:not([aria-pressed=\"true\"]){background:var(--rc-hover,transparent)!important}",
    )

    fun webTapFixScript(): String = buildString {
        append("(function(){if(window.__agyTapFixApplied)return;var rules=[")
        append(TAP_FIX_RULES.joinToString(",") { JSONObject.quote(it) })
        append("];var inserted=false;try{for(var i=0;i<document.styleSheets.length;i++){var ss=document.styleSheets[i];try{for(var r=0;r<rules.length;r++){ss.insertRule(rules[r],ss.cssRules.length);}inserted=true;break;}catch(e){}}}catch(e){}")
        append("if(!inserted){var apply=function(){var els=document.querySelectorAll('button,a,[role=\"button\"],.rc-mobile-nav-btn');for(var j=0;j<els.length;j++){els[j].style.webkitTapHighlightColor='transparent';}};apply();if(!window.__agyTapFixObs){window.__agyTapFixObs=new MutationObserver(apply);window.__agyTapFixObs.observe(document.documentElement,{childList:true,subtree:true});}}")
        append("window.__agyTapFixApplied=true;})();")
    }

    fun webThemeScript(
        night: Boolean,
        paletteId: String = PALETTE_MONOCHROME,
        mode: String = MODE_SYSTEM,
    ): String {
        val normPalette = normalizePalette(paletteId)
        val normMode = normalizeMode(mode)
        val colors = resolvePalette(normPalette).colors(night)
        val vars = buildCssVarMap(colors, night)
        val scheme = JSONObject.quote(if (night) "dark" else "light")
        val pwaMode = JSONObject.quote(if (normMode == MODE_SYSTEM) "auto" else normMode)
        val quotedPalette = JSONObject.quote(normPalette)
        val quotedMode = JSONObject.quote(normMode)
        val quotedBg = JSONObject.quote(colors.bgPrimary)

        return buildString {
            append("(function(){var r=document.documentElement;var s=r.style;")
            append("if(typeof window.__agyNativeThemeSync==='function'){try{window.__agyNativeThemeSync(")
                .append(pwaMode).append(',').append(quotedPalette).append(");return;}catch(e){}}")
            append("if(typeof window.__agyRemoteNativeThemeSync==='function'){try{window.__agyRemoteNativeThemeSync(")
                .append(quotedMode).append(',').append(quotedPalette).append(");return;}catch(e){}}")
            for ((name, value) in vars) {
                append("s.setProperty(")
                    .append(JSONObject.quote(name))
                    .append(',')
                    .append(JSONObject.quote(value))
                    .append(");")
            }
            append("s.setProperty(\"color-scheme\",").append(scheme).append(");")
            append("try{var m=document.querySelector('meta[name=\"color-scheme\"]');if(m)m.content=").append(scheme).append(";}catch(e){}")
            append("try{var t=document.getElementById('rc-theme-color-live')||document.querySelector('meta[name=\"theme-color\"]');if(t)t.content=").append(quotedBg).append(";}catch(e){}")
            append("var css=").append(JSONObject.quote(WEB_OVERRIDE_RULE)).append(";")
            append("var done=false;")
            append("try{for(var i=0;i<document.styleSheets.length;i++){try{document.styleSheets[i].insertRule(css,document.styleSheets[i].cssRules.length);done=true;break;}catch(e){}}}catch(e){}")
            append("if(!done){var fix=function(){var n=document.querySelectorAll(\".rc-btn.is-primary,.rc-inbox-topbar-badge\");for(var j=0;j<n.length;j++){n[j].style.setProperty(\"color\",\"var(--rc-accent-fg,#ffffff)\",\"important\");}};fix();if(!window.__agyNativeThemeObserver){window.__agyNativeThemeObserver=new MutationObserver(fix);window.__agyNativeThemeObserver.observe(r,{childList:true,subtree:true});}}")
            append("})();")
        }
    }
}
