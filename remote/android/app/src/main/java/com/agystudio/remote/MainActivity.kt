package com.agystudio.remote

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.view.Gravity
import android.view.View
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.ProgressBar
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.content.FileProvider
import androidx.core.content.IntentCompat
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.io.File
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity(), NativeBridge.HostActions {
    companion object {
        @Volatile
        var isInForeground: Boolean = false

        fun resolveUniqueDownloadFile(dir: File, fileName: String): File {
            val dot = fileName.lastIndexOf('.')
            val hasExt = dot > 0 && dot < fileName.length - 1
            val base = if (hasExt) fileName.substring(0, dot) else fileName
            val ext = if (hasExt) fileName.substring(dot) else ""
            var candidate = File(dir, fileName)
            var idx = 1
            while (candidate.exists()) {
                candidate = File(dir, "$base ($idx)$ext")
                idx += 1
            }
            return candidate
        }
    }

    private lateinit var rootContainer: FrameLayout
    private lateinit var webView: WebView
    private lateinit var progressBar: ProgressBar
    private lateinit var errorOverlay: RecoveryOverlay

    private var fileUploadCallback: ValueCallback<Array<Uri>>? = null
    private var pendingCameraPhotoUri: Uri? = null
    private var lastBackPressedMs: Long = 0L
    private var lastResumeDispatchMs: Long = 0L
    private var pageLoadedOnce: Boolean = false
    private var webReady: Boolean = false
    private var hasAutoCheckedUpdate: Boolean = false
    private var pendingLauncherIconSync: Boolean = false
    private var pendingSharedMediaJson: String? = null
    private var pendingFocusCascadeId: String? = null
    private var pendingFocusEngine: String? = null
    private var pendingLaunchUrl: String? = null
    private var lastInsetsJson: String? = null
    private var lastNetworkJson: String? = null
    private var lastNetworkOnline: Boolean = true
    private var lastNetworkTransport: String = ""
    private var networkCallbackRegistered: Boolean = false
    @Volatile
    private var currentMainFrameOrigin: String = ""
    @Volatile
    private var cachedUserAgent: String = ""
    private var authRedirectActive: Boolean = false
    private var mainFrameErrorShown: Boolean = false

    private val mainHandler = Handler(Looper.getMainLooper())
    private val ioExecutor = Executors.newSingleThreadExecutor()
    private val brightnessController by lazy {
        BrightnessController(this, rootContainer) {
            if (webReady && trustedPage()) webView.evaluateJavascript("window.dispatchEvent(new Event('agy:brightnesschange'));", null)
        }
    }
    private var pendingNetworkDispatch: Runnable? = null

    private val connectivityManager: ConnectivityManager?
        get() = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = scheduleNetworkStateSync()
        override fun onLost(network: Network) = scheduleNetworkStateSync()
        override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) = scheduleNetworkStateSync()
    }

    private val filePickerLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = fileUploadCallback
        val cameraUri = pendingCameraPhotoUri
        fileUploadCallback = null
        pendingCameraPhotoUri = null
        if (callback == null) return@registerForActivityResult
        val data = result.data
        val clip = data?.clipData
        val uris = if (result.resultCode != RESULT_OK) emptyList() else {
            val selected = clip?.let { (0 until it.itemCount).mapNotNull { i -> it.getItemAt(i).uri } }
            selected.orEmpty().ifEmpty { listOfNotNull(data?.data ?: cameraUri) }
        }
        callback.onReceiveValue(uris.takeIf { it.isNotEmpty() }?.toTypedArray())
    }

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { /* Result handled automatically when posting notifications */ }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        installSplashScreen()
        applyEdgeToEdgeChrome()
        super.onCreate(savedInstanceState)

        NotificationHelper.ensureChannels(this)
        KeepAliveService.onStoppedListener = {
            runOnUiThread {
                Toast.makeText(this, "已停止后台常驻监听", Toast.LENGTH_SHORT).show()
                if (webReady && trustedPage()) {
                    webView.evaluateJavascript(
                        "window.__agyNativeKeepAliveChanged && window.__agyNativeKeepAliveChanged(false);",
                        null
                    )
                }
            }
        }
        if (ServerPrefs.isKeepAliveEnabled(this)) {
            if (!KeepAliveService.start(this, "正在恢复后台连接…")) ServerPrefs.setKeepAliveEnabled(this, false)
        }
        buildContentView()
        configureWebView(webView)
        bindWindowInsets()
        bindBackGesture()
        registerNetworkMonitor()

        handleIncomingIntent(intent)
        pendingLauncherIconSync = true
        loadCurrentServer(clearCache = false)
    }

    private fun isNightMode(): Boolean =
        AppTheme.isNight(this, ServerPrefs.getThemeMode(this))

    private fun resolveEffectiveDarkForBrightness(): Boolean =
        if (ServerPrefs.hasExplicitTheme(this)) isNightMode()
        else ServerPrefs.getBrightnessLastDark(this, isNightMode())

    private fun currentSurfaceColors(): AppTheme.SurfaceColors =
        AppTheme.resolveColors(this, ServerPrefs.getThemeMode(this), ServerPrefs.getThemePalette(this))

    private fun applyEdgeToEdgeChrome() {
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT)
        )
        if (Build.VERSION.SDK_INT in Build.VERSION_CODES.P until Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            @Suppress("DEPRECATION")
            window.navigationBarDividerColor = Color.TRANSPARENT
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.VANILLA_ICE_CREAM) {
                @Suppress("DEPRECATION")
                window.isStatusBarContrastEnforced = false
            }
        }
        syncSystemBarIconAppearance()
    }

    private fun syncSystemBarIconAppearance() {
        val isDark = isNightMode()
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = !isDark
        controller.isAppearanceLightNavigationBars = !isDark
    }

    private fun applyThemeSurfaceColors() {
        val colors = currentSurfaceColors()
        val bgColor = colors.bgColorInt()
        rootContainer.setBackgroundColor(bgColor)
        webView.setBackgroundColor(bgColor)
        errorOverlay.theme(colors, isNightMode())
        progressBar.progressTintList = ColorStateList.valueOf(colors.accentColorInt())
    }

    private fun trustedPage() = isTrustedServerOrigin(extractOrigin(webView.url))

    private fun postScript(script: String) {
        if (!trustedPage()) return
        webView.post { if (trustedPage()) webView.evaluateJavascript(script, null) }
    }

    private fun pushTapFixToWeb() = postScript(AppTheme.webTapFixScript())

    private fun pushThemeToWeb() {
        val mode = ServerPrefs.getThemeMode(this)
        postScript(AppTheme.webThemeScript(AppTheme.isNight(this, mode), ServerPrefs.getThemePalette(this), mode))
    }

    private fun syncLauncherIconNow() {
        val mode = ServerPrefs.getThemeMode(this)
        LauncherIcon.sync(applicationContext, AppTheme.isNight(this, mode))
    }

    private fun applyAppTheme(mode: String, palette: String, pushToWeb: Boolean) {
        val normMode = AppTheme.normalizeMode(mode)
        val normPalette = AppTheme.normalizePalette(palette)
        ServerPrefs.setThemeMode(this, normMode)
        ServerPrefs.setThemePalette(this, normPalette)
        AppCompatDelegate.setDefaultNightMode(AppTheme.nightModeFor(normMode))
        syncSystemBarIconAppearance()
        applyThemeSurfaceColors()
        brightnessController.updateThemeDark(isNightMode())
        if (pushToWeb) pushThemeToWeb()
        pendingLauncherIconSync = true
    }

    private fun createConfiguredWebViewInstance() = WebView(this).apply {
        layoutParams = FrameLayout.LayoutParams(-1, -1)
        setBackgroundColor(currentSurfaceColors().bgColorInt())
        overScrollMode = View.OVER_SCROLL_NEVER
    }

    private fun buildContentView() {
        rootContainer = FrameLayout(this)
        webView = createConfiguredWebViewInstance()
        progressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            layoutParams = FrameLayout.LayoutParams(-1, (3 * resources.displayMetrics.density).toInt(), Gravity.TOP)
            max = 100
            visibility = View.GONE
        }
        errorOverlay = RecoveryOverlay(this, ioExecutor, ::openNativeSettingsDialog) { keep ->
            loadCurrentServer(clearCache = false, keepOverlayUntilLoaded = keep)
        }
        rootContainer.addView(webView)
        rootContainer.addView(progressBar)
        rootContainer.addView(errorOverlay, -1, -1)
        applyThemeSurfaceColors()
        setContentView(rootContainer)
    }

    private fun recreateWebViewAfterCrash() {
        val oldWebView = webView
        val oldIndex = rootContainer.indexOfChild(oldWebView).coerceAtLeast(0)
        rootContainer.removeView(oldWebView)
        runCatching { oldWebView.destroy() }
        pageLoadedOnce = false
        webReady = false
        webView = createConfiguredWebViewInstance()
        configureWebView(webView)
        rootContainer.addView(webView, oldIndex)
        ViewCompat.requestApplyInsets(rootContainer)
        Toast.makeText(this, "页面进程已自动恢复", Toast.LENGTH_SHORT).show()
        loadCurrentServer(clearCache = false)
    }

    private fun createCameraCaptureIntent(): Intent? {
        return try {
            val camDir = File(cacheDir, "camera").apply { mkdirs() }
            val photoFile = File(camDir, "agy_cam_${System.currentTimeMillis()}.jpg")
            val photoUri = FileProvider.getUriForFile(this, "${packageName}.fileprovider", photoFile)
            pendingCameraPhotoUri = photoUri
            Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                putExtra(MediaStore.EXTRA_OUTPUT, photoUri)
                addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        } catch (_: Exception) {
            pendingCameraPhotoUri = null
            null
        }
    }

    @SuppressLint("SetJavaScriptEnabled", "RestrictedApi")
    private fun configureWebView(targetWebView: WebView) {
        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(targetWebView, true)

        targetWebView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            @Suppress("DEPRECATION")
            databaseEnabled = true
            cacheMode = WebSettings.LOAD_DEFAULT
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = true
            setSupportMultipleWindows(false)
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            // Keep the Chrome base UA; private builds append their configured marker.
            userAgentString = listOf(userAgentString.replace("; wv)", ")").replace("Version/4.0 ", ""), BuildConfig.REMOTE_UA_TAG)
                .filter { it.isNotBlank() }.joinToString(" ")
            cachedUserAgent = userAgentString
            errorOverlay.userAgent = userAgentString
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.REQUESTED_WITH_HEADER_ALLOW_LIST)) {
            WebSettingsCompat.setRequestedWithHeaderOriginAllowList(targetWebView.settings, emptySet())
        }

        targetWebView.addJavascriptInterface(NativeBridge(this), "__agyNative")

        targetWebView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                if (newProgress in 1..99) {
                    progressBar.visibility = View.VISIBLE
                    progressBar.progress = newProgress
                } else {
                    progressBar.visibility = View.GONE
                }
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                fileUploadCallback?.onReceiveValue(null)
                pendingCameraPhotoUri = null
                fileUploadCallback = filePathCallback
                return try {
                    val acceptTypes = fileChooserParams?.acceptTypes?.filter { it.isNotBlank() }.orEmpty()
                    val camera = if (fileChooserParams?.isCaptureEnabled == true) createCameraCaptureIntent() else null
                    val images = acceptTypes.isNotEmpty() && acceptTypes.all { it.startsWith("image/", true) }
                    val picker = Intent(if (images) Intent.ACTION_GET_CONTENT else Intent.ACTION_OPEN_DOCUMENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = if (images) acceptTypes.singleOrNull() ?: "image/*" else "*/*"
                        if (images && acceptTypes.size > 1) putExtra(Intent.EXTRA_MIME_TYPES, acceptTypes.toTypedArray())
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    }
                    filePickerLauncher.launch(camera ?: picker)
                    true
                } catch (_: Exception) {
                    fileUploadCallback = null
                    pendingCameraPhotoUri = null
                    false
                }
            }
        }

        targetWebView.setDownloadListener { url, _, contentDisposition, mimeType, _ ->
            if (url.isNullOrBlank()) return@setDownloadListener
            val guessed = URLUtil.guessFileName(url, contentDisposition, mimeType)
            onDownloadFile(url, guessed, mimeType.orEmpty())
        }

        targetWebView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val req = request ?: return false
                val uri = req.url ?: return false
                val scheme = uri.scheme?.lowercase() ?: return false
                if (scheme != "http" && scheme != "https") {
                    // Block intent:// jumps back to Chrome during OAuth unless explicitly non-browser scheme
                    if (scheme == "intent" || scheme == "googlechrome" || scheme == "android-app") return true
                    openExternally(uri)
                    return true
                }
                val targetHost = uri.host?.lowercase()?.trim()
                val currentHost = view?.url?.let { runCatching { Uri.parse(it).host?.lowercase()?.trim() }.getOrNull() }
                val onNonServerAuthPage =
                    !currentHost.isNullOrEmpty() && !isServerHost(currentHost) && (authRedirectActive || isKnownAuthHost(currentHost))
                if (isAccessHost(targetHost) ||
                    (isServerHost(currentHost) && req.isRedirect && !isServerHost(targetHost)) ||
                    onNonServerAuthPage
                ) {
                    authRedirectActive = true
                }
                // Always keep exact server host, Cloudflare Access, and active IdP OAuth flows inside WebView;
                // user-tapped external links inside chat open in external browser/app.
                if (isServerOrAccessHost(targetHost) ||
                    (authRedirectActive && (req.isRedirect || !req.hasGesture() || isKnownAuthHost(targetHost) || onNonServerAuthPage))
                ) {
                    return false
                }
                openExternally(uri)
                return true
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                super.onPageStarted(view, url, favicon)
                mainFrameErrorShown = false
                val origin = extractOrigin(url)
                currentMainFrameOrigin = origin
                if (!isTrustedServerOrigin(origin)) {
                    webReady = false
                    val host = url?.let { runCatching { Uri.parse(it).host }.getOrNull() }
                    if (isAccessHost(host)) authRedirectActive = true
                }
            }

            override fun doUpdateVisitedHistory(view: WebView?, url: String?, isReload: Boolean) {
                super.doUpdateVisitedHistory(view, url, isReload)
                val origin = extractOrigin(url)
                currentMainFrameOrigin = origin
                if (!isTrustedServerOrigin(origin)) webReady = false
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                val origin = extractOrigin(url)
                currentMainFrameOrigin = origin
                if (isTrustedServerOrigin(origin) && !isAccessCallbackPath(url)) {
                    authRedirectActive = false
                } else {
                    webReady = false
                }
                pageLoadedOnce = true
                val titleText = view?.title.orEmpty()
                if (!mainFrameErrorShown && isTrustedServerOrigin(origin) && isGatewayErrorTitle(titleText)) {
                    mainFrameErrorShown = true
                    errorOverlay.showError("服务正在部署或重启中", "检测到网关暂时不可用，通常几秒内自动恢复")
                    return
                }
                if (!mainFrameErrorShown) errorOverlay.cancel(recovered = true)
                CookieManager.getInstance().flush()
                pushLastInsetsToWeb()
                if (!mainFrameErrorShown && isTrustedServerOrigin(origin)) {
                    pushTapFixToWeb()
                    if (ServerPrefs.hasExplicitTheme(this@MainActivity)) pushThemeToWeb()
                }
                if (!mainFrameErrorShown && webReady && isTrustedServerOrigin(origin)) flushPendingDispatches()
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                if (request?.isForMainFrame == true) {
                    mainFrameErrorShown = true
                    val desc = error?.description?.toString().orEmpty()
                    errorOverlay.showError("网络连接暂时中断", if (desc.isNotBlank()) "错误：$desc" else "等待网络恢复后自动重连")
                }
            }

            override fun onReceivedHttpError(
                view: WebView?,
                request: WebResourceRequest?,
                errorResponse: WebResourceResponse?
            ) {
                super.onReceivedHttpError(view, request, errorResponse)
                val code = errorResponse?.statusCode ?: return
                if (request?.isForMainFrame == true &&
                    code in RecoveryOverlay.gatewayErrors
                ) {
                    mainFrameErrorShown = true
                    errorOverlay.showError("服务正在部署或重启中", "网关暂时不可用 (HTTP $code)，通常几秒内自动恢复")
                }
            }

            override fun onRenderProcessGone(view: WebView?, detail: RenderProcessGoneDetail?): Boolean {
                if (view !== webView) return true
                runOnUiThread { recreateWebViewAfterCrash() }
                return true
            }
        }
    }

    private fun extractOrigin(rawUrl: String?): String {
        val raw = rawUrl?.trim().orEmpty()
        if (raw.isEmpty()) return ""
        return try {
            val uri = Uri.parse(raw)
            val scheme = uri.scheme?.lowercase()?.trim().orEmpty()
            val host = uri.host?.lowercase()?.trim().orEmpty()
            if ((scheme != "http" && scheme != "https") || host.isEmpty()) return ""
            val port = uri.port
            val omitPort = port <= 0 || (scheme == "http" && port == 80) || (scheme == "https" && port == 443)
            if (omitPort) "$scheme://$host" else "$scheme://$host:$port"
        } catch (_: Exception) {
            ""
        }
    }

    private fun expectedServerOrigin(): String = extractOrigin(ServerPrefs.getServerUrl(this))

    private fun isTrustedServerOrigin(origin: String? = currentMainFrameOrigin): Boolean {
        val expected = expectedServerOrigin()
        val candidate = origin?.trim().orEmpty()
        return expected.isNotEmpty() && candidate == expected
    }

    private fun isServerHost(host: String?): Boolean {
        val target = host?.lowercase()?.trim() ?: return false
        val serverHost = runCatching { Uri.parse(ServerPrefs.getServerUrl(this)).host?.lowercase()?.trim() }.getOrNull()
        return !serverHost.isNullOrEmpty() && target == serverHost
    }

    private fun isAccessHost(host: String?): Boolean {
        val target = host?.lowercase()?.trim() ?: return false
        return target == "cloudflareaccess.com" || target.endsWith(".cloudflareaccess.com")
    }

    private fun isAccessCallbackPath(rawUrl: String?): Boolean {
        val path = rawUrl?.let { runCatching { Uri.parse(it).path?.lowercase() }.getOrNull() }.orEmpty()
        return path.startsWith("/cdn-cgi/access/")
    }

    private fun isServerOrAccessHost(host: String?): Boolean = isServerHost(host) || isAccessHost(host)

    private fun isKnownAuthHost(host: String?): Boolean {
        val target = host?.lowercase()?.trim() ?: return false
        if (isAccessHost(target)) return true
        return target == "cloudflare.com" || target.endsWith(".cloudflare.com") ||
            target == "accounts.google.com" ||
            target == "google.com" || target.endsWith(".google.com") ||
            target.endsWith(".googleapis.com") ||
            target.endsWith(".googleusercontent.com") ||
            target.endsWith(".gstatic.com") ||
            target == "youtube.com" || target.endsWith(".youtube.com") ||
            target == "login.microsoftonline.com" ||
            target == "login.live.com" ||
            target == "github.com" || target.endsWith(".github.com") ||
            target.endsWith(".githubusercontent.com") ||
            target == "appleid.apple.com" ||
            target.endsWith(".okta.com") ||
            target.endsWith(".auth0.com")
    }

    private fun openExternally(uri: Uri) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
        } catch (_: Exception) {
        }
    }

    private fun registerNetworkMonitor() {
        val cm = connectivityManager ?: return
        try {
            cm.registerDefaultNetworkCallback(networkCallback)
            networkCallbackRegistered = true
        } catch (_: Exception) {
            networkCallbackRegistered = false
        }
        syncNetworkStateNow(pushToWeb = false)
    }

    private fun unregisterNetworkMonitor() {
        pendingNetworkDispatch?.let { mainHandler.removeCallbacks(it) }
        pendingNetworkDispatch = null
        if (!networkCallbackRegistered) return
        networkCallbackRegistered = false
        try {
            connectivityManager?.unregisterNetworkCallback(networkCallback)
        } catch (_: Exception) {
        }
    }

    private fun scheduleNetworkStateSync() {
        pendingNetworkDispatch?.let { mainHandler.removeCallbacks(it) }
        val task = Runnable { syncNetworkStateNow(pushToWeb = true) }
        pendingNetworkDispatch = task
        mainHandler.postDelayed(task, 250L)
    }

    private fun readCurrentNetworkState(): Pair<Boolean, String> {
        val cm = connectivityManager ?: return Pair(true, "unknown")
        val active = cm.activeNetwork ?: return Pair(false, "none")
        val caps = cm.getNetworkCapabilities(active) ?: return Pair(false, "none")
        val transport = NativeWsWatcher.transportLabel(caps)
        return (transport != "none") to transport
    }

    private fun syncNetworkStateNow(pushToWeb: Boolean) {
        val (online, transport) = readCurrentNetworkState()
        val changed = online != lastNetworkOnline || transport != lastNetworkTransport
        lastNetworkOnline = online
        lastNetworkTransport = transport
        val payload = JSONObject().apply {
            put("online", online)
            put("transport", transport)
        }.toString()
        lastNetworkJson = payload

        if (!isInForeground && online && changed) NativeWsWatcher.notifyNetworkAvailable()
        if (online && errorOverlay.visibility == View.VISIBLE) {
            errorOverlay.probe()
            return
        }
        if (pushToWeb && changed) pushLastNetworkToWeb()
    }

    private fun pushLastNetworkToWeb() {
        val json = lastNetworkJson ?: return
        if (!webReady || !isTrustedServerOrigin()) return
        postScript("window.__agyNativeNetworkChange && window.__agyNativeNetworkChange($json);")
    }

    private fun bindWindowInsets() {
        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { _, insets ->
            val sys = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            val density = resources.displayMetrics.density.coerceAtLeast(1f)

            val lp = webView.layoutParams as FrameLayout.LayoutParams
            val targetBottomMargin = if (ime.bottom > 0) ime.bottom else 0
            if (lp.bottomMargin != targetBottomMargin) {
                lp.bottomMargin = targetBottomMargin
                webView.layoutParams = lp
            }

            val topDp = (sys.top / density)
            val bottomDp = if (ime.bottom > 0) 0f else (sys.bottom / density)
            val leftDp = (sys.left / density)
            val rightDp = (sys.right / density)
            val imeDp = (ime.bottom / density)

            val payload = JSONObject().apply {
                put("top", topDp.toDouble())
                put("bottom", bottomDp.toDouble())
                put("left", leftDp.toDouble())
                put("right", rightDp.toDouble())
                put("imeBottom", imeDp.toDouble())
            }.toString()
            lastInsetsJson = payload
            pushLastInsetsToWeb()
            insets
        }
        ViewCompat.requestApplyInsets(rootContainer)
    }

    private fun pushLastInsetsToWeb() {
        val json = lastInsetsJson ?: return
        if (!pageLoadedOnce && !webReady) return
        webView.post {
            webView.evaluateJavascript(
                "window.__agyApplyNativeInsets && window.__agyApplyNativeInsets($json);",
                null
            )
        }
    }

    private fun bindBackGesture() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (errorOverlay.visibility == View.VISIBLE) {
                    handleExitConfirmation()
                    return
                }
                webView.evaluateJavascript(
                    "(function(){ if (typeof window.__agyNativeBack !== 'function') return '0'; return window.__agyNativeBack() ? '1' : '2'; })()"
                ) { raw ->
                    val token = raw?.trim()?.trim('"') ?: "0"
                    when (token) {
                        "1", "true" -> Unit // Handled by SPA overlay/modal/view navigation
                        "2" -> handleExitConfirmation() // At SPA root: avoid stale WebView history/OAuth back-traps
                        else -> {
                            if (webView.canGoBack()) {
                                webView.goBack()
                            } else {
                                handleExitConfirmation()
                            }
                        }
                    }
                }
            }
        })
    }

    private fun handleExitConfirmation() {
        val now = System.currentTimeMillis()
        if (now - lastBackPressedMs < 2000L) {
            finish()
        } else {
            lastBackPressedMs = now
            Toast.makeText(this, "再按一次退出 AGY Remote", Toast.LENGTH_SHORT).show()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
        val launchUrl = pendingLaunchUrl
        if (!launchUrl.isNullOrEmpty()) {
            pendingLaunchUrl = null
            webReady = false
            webView.loadUrl(launchUrl)
        } else if (webReady) {
            flushPendingDispatches()
        }
    }

    private fun handleIncomingIntent(intent: Intent?) {
        if (intent == null) return
        if (intent.action == Intent.ACTION_VIEW) {
            val viewUri = intent.data
            if (viewUri != null && (viewUri.scheme == "https" || viewUri.scheme == "http") && isServerHost(viewUri.host)) {
                val rawUrl = viewUri.toString()
                pendingLaunchUrl = if (isAccessCallbackPath(rawUrl)) {
                    ServerPrefs.getServerUrl(this)
                } else {
                    rawUrl
                }
            }
        }
        val rawCid = intent.getStringExtra(NotificationHelper.EXTRA_CASCADE_ID)?.trim().orEmpty()
        val rawEngine = intent.getStringExtra(NotificationHelper.EXTRA_ENGINE)?.trim().orEmpty()
        val (cleanCid, resolvedEngine) = NotificationHelper.parseTarget(rawCid, rawEngine)
        if (cleanCid.isNotEmpty() || resolvedEngine.isNotEmpty()) {
            pendingFocusCascadeId = cleanCid.ifBlank { null }
            pendingFocusEngine = resolvedEngine.ifBlank { null }
        }

        if (intent.type?.startsWith("image/") != true) return
        val sharedUris = when (intent.action) {
            Intent.ACTION_SEND -> listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
            Intent.ACTION_SEND_MULTIPLE -> IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
            else -> emptyList()
        }
        if (sharedUris.isNotEmpty()) {
            ioExecutor.execute {
                val json = ShareMediaHelper.encodeUrisToJson(applicationContext, sharedUris)
                if (json != null) {
                    runOnUiThread {
                        pendingSharedMediaJson = json
                        if (webReady) flushPendingDispatches()
                    }
                }
            }
        }
    }

    private fun flushPendingDispatches() {
        if (!webReady || !trustedPage()) return
        val cid = pendingFocusCascadeId
        val eng = pendingFocusEngine
        if (!cid.isNullOrEmpty() || !eng.isNullOrEmpty()) {
            pendingFocusCascadeId = null
            pendingFocusEngine = null
            val quotedCid = JSONObject.quote(cid.orEmpty())
            val quotedEngine = JSONObject.quote(eng.orEmpty())
            postScript("window.__agyFocusConversation && window.__agyFocusConversation($quotedCid, $quotedEngine);")
        }
        pendingSharedMediaJson?.let {
            pendingSharedMediaJson = null
            postScript("window.__agyReceiveSharedMedia && window.__agyReceiveSharedMedia($it);")
        }
    }

    private fun isGatewayErrorTitle(title: String): Boolean {
        val t = title.trim().lowercase()
        if (t.isEmpty()) return false
        return t.contains("502 bad gateway") ||
            t.contains("503 service") ||
            t.contains("504 gateway") ||
            t.contains("bad gateway")
    }

    private fun loadCurrentServer(clearCache: Boolean, keepOverlayUntilLoaded: Boolean = false) {
        errorOverlay.cancel(hide = !keepOverlayUntilLoaded)
        mainFrameErrorShown = false
        currentMainFrameOrigin = ""
        authRedirectActive = false
        webReady = false
        if (clearCache) webView.clearCache(true)
        val targetUrl = pendingLaunchUrl?.takeIf { it.isNotBlank() } ?: ServerPrefs.getServerUrl(this)
        pendingLaunchUrl = null
        webView.loadUrl(targetUrl)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        syncSystemBarIconAppearance()
        applyThemeSurfaceColors()
        if (ServerPrefs.hasExplicitTheme(this) && ServerPrefs.getThemeMode(this) == AppTheme.MODE_SYSTEM) {
            pushThemeToWeb()
            brightnessController.updateThemeDark(isNightMode())
        }
        pendingLauncherIconSync = true
        ViewCompat.requestApplyInsets(rootContainer)
    }

    override fun onResume() {
        super.onResume()
        isInForeground = true
        brightnessController.onResume(resolveEffectiveDarkForBrightness())
        webView.onResume()
        NativeWsWatcher.setAppForeground(true)
        syncSystemBarIconAppearance()
        CookieManager.getInstance().flush()
        syncNetworkStateNow(pushToWeb = true)
        AppUpdater.resumePendingInstall(this)
        val now = System.currentTimeMillis()
        if (webReady && trustedPage() && now - lastResumeDispatchMs > 600L) {
            lastResumeDispatchMs = now
            postScript("window.__agyNativeResume && window.__agyNativeResume();")
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        brightnessController.onWindowFocusChanged(hasFocus)
    }

    override fun onPause() {
        isInForeground = false
        brightnessController.onPause()
        webView.onPause()
        NativeWsWatcher.setAppForeground(false)
        super.onPause()
        CookieManager.getInstance().flush()
    }

    override fun onStop() {
        super.onStop()
        if (pendingLauncherIconSync) {
            pendingLauncherIconSync = false
            syncLauncherIconNow()
        }
    }

    override fun onDestroy() {
        brightnessController.onDestroy()
        errorOverlay.cancel()
        KeepAliveService.onStoppedListener = null
        AppUpdater.onActivityDestroyed(this)
        unregisterNetworkMonitor()
        ioExecutor.shutdownNow()
        runCatching { webView.removeJavascriptInterface("__agyNative") }
        webView.destroy()
        super.onDestroy()
    }

    private fun openNativeSettingsDialog() {
        SettingsDialog.show(
            context = this,
            onServerUrlUpdated = { _ -> loadCurrentServer(clearCache = false) },
            onForceReload = { clear -> loadCurrentServer(clearCache = clear) },
            onKeepAliveToggled = { enabled -> applyKeepAliveToggle(enabled) },
            onCheckForUpdate = { AppUpdater.checkForUpdate(this, false) },
            onThemeUpdated = { mode, palette -> applyAppTheme(mode, palette, pushToWeb = true) }
        )
    }

    private fun trustedUi(action: () -> Unit) {
        if (!isTrustedServerOrigin()) return
        runOnUiThread { if (!isFinishing && !isDestroyed && trustedPage()) action() }
    }

    override fun onOpenSettings() = trustedUi { openNativeSettingsDialog() }

    override fun onNotify(title: String, body: String, tag: String, category: String, cascadeId: String, engine: String) =
        trustedUi {
            if (!NotificationHelper.hasNotificationPermission(this)) requestPostNotificationPermission()
            else NotificationHelper.showNotification(this, title, body, tag, category, cascadeId, engine)
        }

    override fun onVibrate(timings: LongArray) {
        if (!isTrustedServerOrigin()) return
        NotificationHelper.vibratePattern(applicationContext, timings)
    }

    private fun requestPostNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !NotificationHelper.hasNotificationPermission(this)) notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    override fun onRequestNotificationPermission() = trustedUi { requestPostNotificationPermission() }
    override fun onReloadPage(clearCache: Boolean) = trustedUi { loadCurrentServer(clearCache) }
    override fun onSetAppTheme(mode: String, palette: String) = trustedUi { applyAppTheme(mode, palette, false) }

    override fun onGetAppTheme(): String {
        if (!isTrustedServerOrigin()) return ""
        return JSONObject()
            .put("mode", ServerPrefs.getThemeMode(this))
            .put("palette", ServerPrefs.getThemePalette(this))
            .put("explicit", ServerPrefs.hasExplicitTheme(this))
            .toString()
    }

    override fun onSetAppBrightness(mode: String, delta: Int, fixed: Int, darkOnly: Boolean, isDark: Boolean) {
        if (!isTrustedServerOrigin()) return
        runOnUiThread {
            if (!trustedPage()) return@runOnUiThread
            brightnessController.updateConfig(mode, delta, fixed, darkOnly, isDark)
        }
    }

    override fun onGetAppBrightness(): String {
        if (!isTrustedServerOrigin()) return ""
        return brightnessController.snapshotJson()
    }

    override fun onWebReady() {
        runOnUiThread {
            val liveOrigin = extractOrigin(webView.url)
            if (liveOrigin.isNotEmpty()) currentMainFrameOrigin = liveOrigin
            if (!isTrustedServerOrigin()) return@runOnUiThread
            webReady = true
            pushLastInsetsToWeb()
            pushLastNetworkToWeb()
            pushTapFixToWeb()
            if (ServerPrefs.hasExplicitTheme(this)) pushThemeToWeb()
            flushPendingDispatches()
            if (!hasAutoCheckedUpdate) {
                hasAutoCheckedUpdate = true
                mainHandler.postDelayed({
                    if (!isFinishing && !isDestroyed && trustedPage()) AppUpdater.checkForUpdate(this, silent = true)
                }, 3500L)
            }
        }
    }

    override fun getCurrentServerUrl(): String {
        if (!isTrustedServerOrigin()) return ""
        return ServerPrefs.getServerUrl(this)
    }

    override fun isKeepAliveEnabled(): Boolean {
        if (!isTrustedServerOrigin()) return false
        return ServerPrefs.isKeepAliveEnabled(this)
    }

    private fun applyKeepAliveToggle(enabled: Boolean): Boolean {
        if (!enabled) {
            ServerPrefs.setKeepAliveEnabled(this, false)
            KeepAliveService.stop(this)
            return false
        }
        if (!NotificationHelper.hasNotificationPermission(this)) {
            runOnUiThread { requestPostNotificationPermission() }
        }
        val started = KeepAliveService.start(this, KeepAliveService.lastStatusText)
        ServerPrefs.setKeepAliveEnabled(this, started)
        if (!started) {
            runOnUiThread {
                Toast.makeText(this, "系统当前限制启动后台服务，请稍后重试或关闭电池优化", Toast.LENGTH_LONG).show()
            }
        }
        return started
    }

    override fun onSetKeepAliveEnabled(enabled: Boolean): Boolean {
        if (!isTrustedServerOrigin()) return false
        return applyKeepAliveToggle(enabled)
    }

    override fun onUpdateKeepAliveStatus(statusText: String) {
        if (!isTrustedServerOrigin()) return
        KeepAliveService.updateStatus(this, statusText)
    }

    override fun onUpdateKeepAliveState(stateJson: String) {
        if (!isTrustedServerOrigin()) return
        KeepAliveService.updateState(this, stateJson)
    }

    override fun onGetWatcherPublicKeyJwk(): String {
        if (!isTrustedServerOrigin()) return ""
        return NativeCrypto.getOrCreatePublicKeyJwk().orEmpty()
    }

    override fun onSyncWatcherConfig(configJson: String) {
        if (!isTrustedServerOrigin()) return
        val raw = configJson.trim()
        if (raw.isEmpty()) return
        try {
            val obj = JSONObject(raw)
            if (obj.has("deviceId")) ServerPrefs.setDeviceId(this, obj.optString("deviceId", ""))
            if (obj.has("alertsEnabled")) ServerPrefs.setAlertsEnabled(this, obj.optBoolean("alertsEnabled", true))
            if (obj.has("alertIncludeProject")) ServerPrefs.setAlertIncludeProject(this, obj.optBoolean("alertIncludeProject", true))
            if (obj.optBoolean("bound", false) && KeepAliveService.isRunning) NativeWsWatcher.kickReconnect()
        } catch (_: Exception) {
        }
    }

    override fun onMarkConversationRead(cascadeId: String) {
        if (!isTrustedServerOrigin()) return
        NativeWsWatcher.markRead(cascadeId)
    }

    override fun onCheckForUpdate(silent: Boolean) = trustedUi { AppUpdater.checkForUpdate(this, silent) }
    override fun onOpenDownloads() = trustedUi { DownloadsDialog.show(this) }

    override fun onDownloadFile(url: String, fileName: String, mimeType: String): Boolean {
        if (!isTrustedServerOrigin()) return false
        val trimmedUrl = url.trim()
        val parsed = runCatching { Uri.parse(trimmedUrl) }.getOrNull() ?: return false
        val scheme = parsed.scheme?.lowercase() ?: return false
        if (scheme != "http" && scheme != "https") return false
        if (!isTrustedServerOrigin(extractOrigin(trimmedUrl))) return false

        val safeName = fileName
            .replace(Regex("[\\\\/:*?\"<>|\\r\\n\\u0000]+"), "_")
            .trim()
            .let { if (it.isEmpty() || it == "." || it == "..") "download.bin" else it }
            .take(120)
        val effectiveMime = mimeType.trim().ifEmpty { "application/octet-stream" }
        val cookies = CookieManager.getInstance().getCookie(trimmedUrl).orEmpty()
        val ua = cachedUserAgent.ifBlank {
            listOf("AGYRemote-Android/${BuildConfig.VERSION_NAME}", BuildConfig.REMOTE_UA_TAG)
                .filter { it.isNotBlank() }
                .joinToString(" ")
        }

        val activity = java.lang.ref.WeakReference(this)
        AppDownloads.enqueue(applicationContext, trimmedUrl, safeName, effectiveMime, ua, cookies) {
            val host = activity.get() ?: return@enqueue
            if (host.isFinishing || host.isDestroyed || !host.isTrustedServerOrigin(host.extractOrigin(trimmedUrl))) return@enqueue
            val base = ServerPrefs.getServerUrl(host).trim().removeSuffix("/")
            if (base.isNotEmpty()) {
                host.authRedirectActive = true
                host.webReady = false
                host.webView.loadUrl("$base/?reauth=${System.currentTimeMillis()}")
            }
        }
        return true
    }
}
