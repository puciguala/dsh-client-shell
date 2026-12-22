package local.dsh.client

import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.CookieManager
import org.json.JSONObject
import java.io.File
import kotlin.concurrent.thread

internal object NativeCore {
    init { System.loadLibrary("dsh_shell_core") }
    external fun start(storePath: String): Long
    external fun send(handle: Long, line: String)
    external fun receive(handle: Long): String?
    external fun stop(handle: Long)
}

internal fun JSONObject.string(name: String): String? = opt(name) as? String

// One core per process keeps notifications alive when a workspace or Activity is closed.
internal class Core(path: File, private val event: (String, Any) -> Unit) {
    private val main = Handler(Looper.getMainLooper())
    private var handle = 0L
    private var failure: String? = null
    private var nextId = 0L
    private val waiting = mutableListOf<JSONObject>()
    private val pending = mutableMapOf<Long, (Result<Any>) -> Unit>()

    init {
        thread(name = "DSH Core") {
            var opened = 0L
            try {
                opened = NativeCore.start(path.absolutePath)
                check(opened != 0L) { "无法启动连接核心" }
                val connection = opened
                main.post {
                    handle = connection
                    val queued = waiting.toList()
                    waiting.clear()
                    queued.forEach(::send)
                }
                while (true) {
                    val line = NativeCore.receive(opened) ?: break
                    val message = JSONObject(line)
                    main.post { receive(message) }
                }
                main.post { close("连接核心已停止") }
            } catch (error: Exception) {
                main.post { close(error.message ?: "无法启动连接核心") }
            } catch (error: LinkageError) {
                Log.e("DSH Core", "Could not load native core", error)
                main.post { close("无法加载连接核心") }
            } finally {
                if (opened != 0L) NativeCore.stop(opened)
            }
        }
    }

    fun call(method: String, args: JSONObject = JSONObject(), reply: (Result<Any>) -> Unit) {
        failure?.let { reply(Result.failure(IllegalStateException(it))); return }
        val id = ++nextId
        val request = JSONObject().put("id", id).put("method", method).put("args", args)
        pending[id] = reply
        if (handle == 0L) waiting.add(request) else send(request)
    }

    private fun send(message: JSONObject) {
        try {
            NativeCore.send(handle, message.toString())
        } catch (error: Exception) {
            pending.remove(message.optLong("id"))?.invoke(Result.failure(error))
        }
    }

    private fun receive(message: JSONObject) {
        val requestId = message.string("requestId")
        val name = message.string("event")
        when {
            requestId != null -> {
                val args = message.optJSONObject("args")
                val result = if (message.string("method") == "pairing_cookie" && args != null) {
                    val endpoint = args.string("endpoint")
                    val cookie = args.string("cookieName")
                    val url = endpoint?.let(::pairingUrl)
                    if (url != null && cookie != null) runCatching {
                        pairingValue(CookieManager.getInstance().getCookie(url), cookie)
                    }.getOrNull() else null
                } else null
                send(JSONObject().put("requestId", requestId).put("result", result ?: JSONObject.NULL))
            }
            name != null -> event(name, message.opt("payload") ?: JSONObject.NULL)
            message.has("id") -> pending.remove(message.optLong("id"))?.invoke(
                message.string("error")?.let { Result.failure(IllegalStateException(it)) }
                    ?: Result.success(message.opt("result") ?: JSONObject.NULL)
            )
        }
    }

    private fun close(reason: String) {
        failure = reason
        handle = 0L
        waiting.clear()
        val replies = pending.values.toList()
        pending.clear()
        replies.forEach { it(Result.failure(IllegalStateException(reason))) }
    }
}
