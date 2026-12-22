package local.dsh.client

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject

class MainActivity : ComponentActivity() {
    private val app get() = application as DshApplication
    private lateinit var root: FrameLayout
    private lateinit var manager: WebView
    private lateinit var returnButton: Button
    private var eventProxy: JavaScriptReplyProxy? = null
    private var managerReady = false
    private var issue: Pair<String, Any>? = null
    private var workspace: Workspace? = null
    private var openGeneration = 0
    private var resumed = false
    private var permissionInFlight = false
    private var filePickerInFlight = false
    private var fileCallback: ValueCallback<Array<Uri>>? = null

    private data class Workspace(val view: WebView, val hostId: String, val origin: String)

    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        permissionInFlight = false
        app.finishPermission(granted)
    }
    private val filePicker = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        filePickerInFlight = false
        val callback = fileCallback
        fileCallback = null
        callback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data)
            ?.filter { it.scheme == "content" }?.toTypedArray()?.takeIf { it.isNotEmpty() })
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        app.activity = this
        root = FrameLayout(this).apply { setBackgroundColor(Color.WHITE) }
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() or
                WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
            WindowInsetsCompat.CONSUMED
        }
        setContentView(root)
        ViewCompat.requestApplyInsets(root)
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            root.addView(TextView(this).apply {
                text = "请更新 Android System WebView 或 Chrome，再打开 DSH Client。"
                gravity = Gravity.CENTER
            }, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            return
        }
        setupManager()
        returnButton = Button(this).apply {
            text = "‹ 连接管理"
            isAllCaps = false
            visibility = View.GONE
            setOnClickListener { showManager() }
        }
        root.addView(returnButton, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT,
            Gravity.BOTTOM or Gravity.END).apply {
            val margin = (8 * resources.displayMetrics.density).toInt()
            marginEnd = margin
            bottomMargin = margin
        })
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val remote = workspace?.view
                if (remote == null) moveTaskToBack(true)
                else if (remote.canGoBack()) remote.goBack()
                else showManager()
            }
        })
        if (savedInstanceState == null) openNotification(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        openNotification(intent)
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        if (::manager.isInitialized) manager.onResume()
        workspace?.view?.onResume()
        requestNotificationPermission()
    }

    override fun onPause() {
        resumed = false
        if (::manager.isInitialized) manager.onPause()
        workspace?.view?.onPause()
        if (::manager.isInitialized) CookieManager.getInstance().flush()
        super.onPause()
    }

    override fun onDestroy() {
        if (app.activity === this) app.activity = null
        eventProxy = null
        closeWorkspace()
        if (::manager.isInitialized) {
            root.removeView(manager)
            manager.destroy()
        }
        super.onDestroy()
    }

    internal fun requestNotificationPermission() {
        if (resumed && !permissionInFlight && app.pendingTest != null) {
            permissionInFlight = true
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    private fun newWebView() = WebView(this).apply {
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
    }

    private fun setupManager() {
        manager = newWebView()
        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()
        manager.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                !request.isForMainFrame || request.url.toString() != MANAGER_URL

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
                val url = request.url
                if (httpOrigin(url.toString()) == MANAGER_ORIGIN && url.encodedPath in MANAGER_ASSETS &&
                    request.method == "GET" && (!request.isForMainFrame || url.toString() == MANAGER_URL)) {
                    loader.shouldInterceptRequest(url)?.let {
                        // Android MIME maps differ across WebView versions; module scripts need a JavaScript type.
                        if (url.path?.endsWith(".js") == true) it.mimeType = "application/javascript"
                        it.responseHeaders = mapOf("Content-Security-Policy" to MANAGER_CSP, "X-Content-Type-Options" to "nosniff")
                        return it
                    }
                }
                return blocked()
            }

            override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                eventProxy = null
                managerReady = false
            }

            override fun onPageFinished(view: WebView, url: String) {
                if (url != MANAGER_URL) return
                managerReady = true
                val buffered = issue
                issue = null
                buffered?.let { (name, message) -> emit(name, message) }
            }
        }
        WebViewCompat.addWebMessageListener(manager, "__dshManagerTransport", setOf(MANAGER_ORIGIN)) {
                view, message, source, isMainFrame, reply ->
            if (view !== manager || !isMainFrame || source.toString() != MANAGER_ORIGIN || view.url != MANAGER_URL) {
                return@addWebMessageListener
            }
            val data = runCatching { message.data }.getOrNull()?.takeIf { it.length <= 64 * 1024 }
                ?: return@addWebMessageListener
            val request = runCatching { JSONObject(data) }.getOrNull() ?: return@addWebMessageListener
            val id = (request.opt("id") as? Number)?.toLong()?.takeIf { it > 0 } ?: return@addWebMessageListener
            val method = request.string("method") ?: return@addWebMessageListener
            val args = request.optJSONObject("args") ?: return@addWebMessageListener
            eventProxy = reply
            invoke(method, args) { result ->
                val response = JSONObject().put("id", id)
                result.fold({ response.put("result", it) }, { response.put("error", it.message ?: "操作失败") })
                runCatching { reply.postMessage(response.toString()) }
            }
        }
        root.addView(manager, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        manager.loadUrl(MANAGER_URL)
    }

    internal fun emit(name: String, payload: Any) {
        if (!managerReady || eventProxy == null) {
            if (name.endsWith("-error") || name == "workspace-warning") issue = name to payload
            return
        }
        runCatching { eventProxy?.postMessage(JSONObject().put("event", name).put("payload", payload).toString()) }
    }

    private fun invoke(method: String, args: JSONObject, reply: (Result<Any>) -> Unit) {
        when (method) {
            "get_shell_settings" -> settings(reply)
            "save_shell_settings" -> {
                val input = args.optJSONObject("settings")
                val name = input?.string("clientName")
                if (input == null || name == null || DESKTOP_SETTINGS.any { input.opt(it) != false }) {
                    reply(failure("这些选项仅在桌面版可用"))
                    return
                }
                app.core.call("set_client_name", JSONObject().put("clientName", name)) { update ->
                    update.fold({ settings(reply) }, { reply(Result.failure(it)) })
                }
            }
            "open_host" -> {
                val hostId = args.string("hostId")
                val sessionId = args.opt("sessionId")
                if (hostId == null || (!args.isNull("sessionId") && sessionId !is String)) {
                    reply(failure("无效的 Host 或会话标识"))
                } else open(Target(hostId, sessionId as? String), reply)
            }
            in MANAGER_COMMANDS -> app.core.call(method, args, reply)
            else -> reply(failure("此操作不适用于 Android"))
        }
    }

    private fun settings(reply: (Result<Any>) -> Unit) {
        app.core.call("get_preferences") { result ->
            reply(result.mapCatching {
                val prefs = it as JSONObject
                JSONObject().put("clientId", prefs.getString("clientId")).put("clientName", prefs.getString("clientName"))
                    .put("desktop", false).put("updatesAvailable", false).put("version", BuildConfig.VERSION_NAME)
                    .apply { DESKTOP_SETTINGS.forEach { put(it, false) } }
            })
        }
    }

    private fun openNotification(intent: Intent) {
        if (!::manager.isInitialized) return
        val target = runCatching { app.clicked(intent) }.getOrNull() ?: return
        setIntent(Intent(this, MainActivity::class.java))
        open(target) { result ->
            result.exceptionOrNull()?.let {
                val message = it.message ?: "无法打开通知中的会话"
                if (workspace != null) Toast.makeText(this, message, Toast.LENGTH_LONG).show()
                emit("workspace-error", message)
            }
        }
    }

    private fun open(target: Target, reply: (Result<Any>) -> Unit) {
        if (!target.valid()) { reply(failure("无效的 Host 或会话标识")); return }
        val generation = ++openGeneration
        val old = workspace?.takeIf { it.hostId == target.hostId }
        val args = JSONObject().put("hostId", target.hostId).put("sessionId", target.sessionId ?: JSONObject.NULL)
            .put("currentUrl", old?.view?.url ?: JSONObject.NULL)
        app.core.call("resolve_workspace", args) { result ->
            if (isDestroyed || generation != openGeneration) { reply(Result.success(JSONObject.NULL)); return@call }
            result.fold({ value ->
                val resolved = value as? JSONObject
                val url = resolved?.string("url")
                val origin = url?.let(::httpOrigin)
                val clientId = resolved?.string("clientId")
                if (url == null || origin == null || origin == MANAGER_ORIGIN || clientId.isNullOrEmpty()) {
                    reply(failure("无效的工作区地址或客户端标识"))
                } else if (old?.origin == origin && target.sessionId != null) {
                    val quotedOrigin = JSONObject.quote(origin)
                    val session = JSONObject.quote(target.sessionId)
                    old.view.evaluateJavascript("""(() => window === window.top && location.origin === $quotedOrigin &&
                        typeof window.__DSH_BRIDGE_OPEN_SESSION__ === 'function' && window.__DSH_BRIDGE_OPEN_SESSION__($session) === true)()""") { opened ->
                        if (!isDestroyed && generation == openGeneration) {
                            if (opened != "true") old.view.loadUrl(url)
                            recordOpen(target.hostId)
                        }
                        reply(Result.success(JSONObject.NULL))
                    }
                } else {
                    showWorkspace(url, origin, clientId, target.hostId)
                    recordOpen(target.hostId)
                    reply(Result.success(JSONObject.NULL))
                }
            }, { reply(Result.failure(it)) })
        }
    }

    private fun recordOpen(hostId: String) {
        app.core.call("remember_opened_host", JSONObject().put("hostId", hostId)) { result ->
            result.exceptionOrNull()?.let { emit("workspace-warning", it.message ?: "无法保存上次打开记录") }
        }
    }

    private fun showWorkspace(url: String, origin: String, clientId: String, hostId: String) {
        closeWorkspace()
        val web = newWebView()
        val quotedOrigin = JSONObject.quote(origin)
        val identity = """if (window === window.top && location.origin === $quotedOrigin) {
          window.__DSH_SHELL__ = true;
          window.__DSH_CLIENT_MODE__ = 'client';
          if (window.__DSH_CLIENT_ID__ !== ${JSONObject.quote(clientId)}) {
            window.__DSH_CLIENT_ID__ = ${JSONObject.quote(clientId)};
            window.dispatchEvent(new Event('dsh-shell-identity'));
          }
        }"""
        val early = WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
        if (early) WebViewCompat.addDocumentStartJavaScript(web, identity, setOf(origin))
        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (!request.isForMainFrame) return false
                val requested = httpOrigin(request.url.toString())
                if (requested == origin) return false
                if (requested != null && requested != MANAGER_ORIGIN && request.hasGesture()) {
                    try { startActivity(Intent(Intent.ACTION_VIEW, request.url).addCategory(Intent.CATEGORY_BROWSABLE)) }
                    catch (_: ActivityNotFoundException) { Toast.makeText(this@MainActivity, "未找到浏览器", Toast.LENGTH_SHORT).show() }
                }
                return true
            }

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                if (request.isForMainFrame && httpOrigin(request.url.toString()) != origin) blocked() else null

            override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                if (httpOrigin(url) != origin) view.stopLoading()
            }

            override fun onPageCommitVisible(view: WebView, url: String) {
                if (!early && workspace?.view === view && httpOrigin(url) == origin) view.evaluateJavascript(identity, null)
            }

            override fun onPageFinished(view: WebView, url: String) {
                if (workspace?.view !== view || httpOrigin(url) != origin) return
                if (!early) view.evaluateJavascript(identity, null)
                CookieManager.getInstance().flush()
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                if (workspace?.view !== view || httpOrigin(view.url.orEmpty()) != origin || filePickerInFlight) return false
                filePickerInFlight = true
                fileCallback = callback
                try { filePicker.launch(params.createIntent()) }
                catch (_: ActivityNotFoundException) {
                    filePickerInFlight = false
                    fileCallback = null
                    callback.onReceiveValue(null)
                }
                return true
            }
        }
        workspace = Workspace(web, hostId, origin)
        root.addView(web, 1, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        manager.visibility = View.GONE
        returnButton.visibility = View.VISIBLE
        web.loadUrl(url)
    }

    private fun closeWorkspace() {
        fileCallback?.onReceiveValue(null)
        fileCallback = null
        workspace?.let {
            workspace = null
            root.removeView(it.view)
            it.view.destroy()
        }
    }

    private fun showManager() {
        ++openGeneration
        closeWorkspace()
        returnButton.visibility = View.GONE
        manager.visibility = View.VISIBLE
    }

    private fun blocked() = WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", emptyMap(),
        "Forbidden".byteInputStream())

    private fun failure(message: String) = Result.failure<Any>(IllegalArgumentException(message))

    private companion object {
        const val MANAGER_ORIGIN = "https://appassets.androidplatform.net"
        const val MANAGER_URL = "$MANAGER_ORIGIN/assets/index.html"
        const val MANAGER_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
            "connect-src 'none'; object-src 'none'; base-uri 'none'; frame-src 'none'; frame-ancestors 'none'; form-action 'self'"
        val MANAGER_ASSETS = setOf("index.html", "android-bridge.js", "app.js", "updater.js", "styles.css", "logo.svg")
            .map { "/assets/$it" }.toSet()
        val MANAGER_COMMANDS = setOf("get_client_identity", "list_hosts", "discover_hosts", "validate_and_save_host",
            "save_discovered_host", "rename_host", "forget_host", "connect_host", "disconnect_host", "set_client_name")
        val DESKTOP_SETTINGS = setOf("autoStart", "closeToTray", "autoCheckUpdates", "reopenLastHost")
    }
}
