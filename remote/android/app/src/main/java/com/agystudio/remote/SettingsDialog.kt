package com.agystudio.remote

import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.provider.Settings
import android.text.InputType
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.core.graphics.ColorUtils
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.materialswitch.MaterialSwitch

object SettingsDialog {
    fun show(
        context: Context,
        onServerUrlUpdated: (String) -> Unit,
        onForceReload: (Boolean) -> Unit,
        onKeepAliveToggled: (Boolean) -> Unit,
        onCheckForUpdate: () -> Unit,
        onThemeUpdated: (mode: String, palette: String) -> Unit = { _, _ -> }
    ) {
        val density = context.resources.displayMetrics.density
        fun dp(v: Int): Int = (v * density).toInt()

        val container = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(10), dp(20), dp(10))
        }

        var dialogRef: AlertDialog? = null
        fun label(value: String, size: Float = 12.5f) = TextView(context).apply {
            text = value
            textSize = size
        }
        fun action(value: String, click: () -> Unit) = Button(context, null, android.R.attr.borderlessButtonStyle).apply {
            text = value
            textSize = 13f
            isAllCaps = false
            setOnClickListener { click() }
        }
        fun column() = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
        fun cell(index: Int) = LinearLayout.LayoutParams(0, -2, 1f).apply {
            if (index > 0) marginStart = dp(6)
        }
        fun caption(value: String) = label(value).apply {
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }

        val currentUrl = ServerPrefs.getServerUrl(context)
        val urlInput = EditText(context).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            setText(currentUrl)
            setSelection(text.length)
            hint = BuildConfig.DEFAULT_SERVER_URL
            isSingleLine = true
        }

        val keepAliveSwitch = MaterialSwitch(context).apply {
            text = "后台常驻监听推送（通知栏显示保活状态，锁屏/切后台也能收审批提醒）"
            textSize = 13f
            isChecked = ServerPrefs.isKeepAliveEnabled(context)
            setPadding(0, dp(12), 0, dp(8))
        }

        // Appearance: Color Mode (System / Light / Dark) + 6 Synced Theme Palettes
        var selectedMode = ServerPrefs.getThemeMode(context)
        var selectedPalette = ServerPrefs.getThemePalette(context)
        val initialMode = selectedMode
        val initialPalette = selectedPalette

        val modeOptions = listOf(AppTheme.MODE_SYSTEM to "跟随系统", AppTheme.MODE_LIGHT to "浅色", AppTheme.MODE_DARK to "深色")
        val picker = column()
        fun renderPicker() {
            val night = AppTheme.isNight(context, selectedMode)
            val colors = AppTheme.resolvePalette(selectedPalette).colors(night)
            val accent = colors.accentColorInt()
            val border = if (night) Color.argb(38, 255, 255, 255) else Color.argb(36, 18, 18, 18)
            val dotBorder = if (night) Color.argb(72, 255, 255, 255) else Color.argb(56, 18, 18, 18)
            val idle = if (night) Color.argb(18, 255, 255, 255) else Color.argb(12, 18, 18, 18)
            val muted = if (night) Color.argb(180, 240, 240, 240) else Color.argb(170, 30, 30, 30)
            fun style(view: View, title: TextView, selected: Boolean, choose: () -> Unit) {
                val fill = if (selected) ColorUtils.setAlphaComponent(accent, if (night) 44 else 26) else idle
                view.background = roundedBox(fill, dp(10), if (selected) accent else border, dp(1))
                title.setTextColor(if (selected) colors.fgColorInt() else muted)
                title.setTypeface(null, if (selected) Typeface.BOLD else Typeface.NORMAL)
                view.setOnClickListener {
                    choose()
                    renderPicker()
                }
            }

            picker.removeAllViews()
            val modes = LinearLayout(context)
            modeOptions.forEachIndexed { index, (id, name) ->
                val option = label(name).apply {
                    gravity = Gravity.CENTER
                    setPadding(dp(8), dp(9), dp(8), dp(9))
                }
                style(option, option, selectedMode == id) { selectedMode = id }
                modes.addView(option, cell(index))
            }
            picker.addView(modes)
            picker.addView(label("配色主题（浅色 / 深色自动适配）").apply {
                alpha = 0.78f
                setPadding(0, dp(10), 0, dp(6))
            })
            AppTheme.PALETTES.chunked(2).forEachIndexed { index, pair ->
                val row = LinearLayout(context)
                pair.forEachIndexed { col, spec ->
                    val selected = selectedPalette == spec.id
                    val sc = spec.colors(night)
                    val line = LinearLayout(context).apply { gravity = Gravity.CENTER_VERTICAL }
                    listOf(sc.bgColorInt(), sc.swatchSurfaceInt(), sc.accentColorInt()).forEachIndexed { i, color ->
                        val dot = View(context).apply {
                            background = roundedBox(color, 0, dotBorder, dp(1)).apply { shape = GradientDrawable.OVAL }
                        }
                        line.addView(dot, LinearLayout.LayoutParams(dp(12), dp(12)).apply {
                            if (i > 0) marginStart = -dp(3)
                        })
                    }
                    line.addView(label("✓").apply {
                        gravity = Gravity.END
                        setTypeface(null, Typeface.BOLD)
                        setTextColor(accent)
                        visibility = if (selected) View.VISIBLE else View.INVISIBLE
                    }, cell(0))
                    val title = caption(spec.name).apply { setPadding(0, dp(5), 0, 0) }
                    val card = column().apply {
                        setPadding(dp(10), dp(8), dp(10), dp(8))
                        addView(line)
                        addView(title)
                        addView(caption(spec.tagline).apply {
                            textSize = 10.5f
                            alpha = 0.65f
                        })
                    }
                    style(card, title, selected) { selectedPalette = spec.id }
                    row.addView(card, cell(col))
                }
                picker.addView(row, LinearLayout.LayoutParams(-1, -2).apply { if (index > 0) topMargin = dp(6) })
            }
        }
        renderPicker()

        container.addView(action("下载管理") {
            dialogRef?.dismiss()
            DownloadsDialog.show(context)
        }.apply {
            textSize = 14f
            setTextColor(AppTheme.resolveColors(context, initialMode, initialPalette).accentColorInt())
        })
        container.addView(label("远程控制地址（默认 ${BuildConfig.DEFAULT_SERVER_URL}）", 13f).apply {
            setPadding(0, 0, 0, dp(8))
        })
        container.addView(urlInput)
        container.addView(keepAliveSwitch)
        container.addView(label("界面外观", 13f).apply {
            setTypeface(null, Typeface.BOLD)
            setPadding(0, dp(8), 0, dp(6))
        })
        container.addView(picker)
        container.addView(action("检查 App 更新 (v${BuildConfig.VERSION_NAME})") {
            dialogRef?.dismiss()
            onCheckForUpdate()
        })
        container.addView(action("电池优化设置（防系统杀后台）") {
            runCatching { context.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) }
                .recoverCatching {
                    context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}")))
                }.onFailure {
                    Toast.makeText(context, "请在系统设置 → 电池中将 AGY Remote 设为不受限制", Toast.LENGTH_SHORT).show()
                }
        })
        container.addView(label("版本 v${BuildConfig.VERSION_NAME} · 三指轻触页面也可随时唤起此面板", 11.5f).apply {
            alpha = 0.65f
            setPadding(0, dp(8), 0, 0)
        })

        dialogRef = MaterialAlertDialogBuilder(context)
            .setTitle("AGY Remote 原生设置")
            .setView(ScrollView(context).apply { addView(container) })
            .setPositiveButton("保存并应用") { _, _ ->
                val saved = ServerPrefs.setServerUrl(context, urlInput.text.toString())
                if (saved == null) {
                    Toast.makeText(context, "服务器地址格式无效，请以 https:// 或 http:// 开头", Toast.LENGTH_SHORT).show()
                    return@setPositiveButton
                }
                onKeepAliveToggled(keepAliveSwitch.isChecked)
                if (selectedMode != initialMode || selectedPalette != initialPalette) {
                    onThemeUpdated(selectedMode, selectedPalette)
                }
                if (saved != currentUrl) {
                    onServerUrlUpdated(saved)
                }
            }
            .setNeutralButton("清理缓存并刷新") { _, _ ->
                onForceReload(true)
            }
            .setNegativeButton("系统通知设置") { _, _ ->
                try {
                    val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                        putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                    }
                    context.startActivity(intent)
                } catch (_: Exception) {
                    Toast.makeText(context, "请在系统设置中管理应用通知权限", Toast.LENGTH_SHORT).show()
                }
            }
            .show()
    }
}
