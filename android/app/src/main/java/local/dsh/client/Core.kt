package local.dsh.client

import android.os.Handler
import android.os.Looper
import android.webkit.CookieManager
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.io.File
import java.net.URI
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.FutureTask
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit.SECONDS

// One core per process keeps notifications alive when a workspace or Activity is closed.
internal class Core(path: File, private val event: (String, Any) -> Unit) {
    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newFixedThreadPool(4)
    private val notifications = ScheduledThreadPoolExecutor(1).apply { removeOnCancelPolicy = true }
    private val network = ShareNetwork()
    private val loading = worker.submit<CoreStore> { CoreStore(path.absoluteFile) }
    private val store: CoreStore get() = try { loading.get() } catch (failure: ExecutionException) {
        throw IllegalStateException(failure.cause?.message ?: "无法启动连接核心", failure.cause)
    }
    private val links = mutableMapOf<String, Link>() // notification executor only
    private val receipts = EventReceipts()
    private val catalog = CoreCommands(network::verify, network::discover, ::pairingCookie, ::emit) { store }

    fun call(method: String, args: JSONObject = JSONObject(), reply: (Result<Any>) -> Unit) {
        worker.execute {
            val result = runCatching {
                when (method) {
                    "connect_host" -> {
                        val id = args.requiredString("hostId")
                        notificationCall {
                            check(store.state.host(id) != null) { "Host 不存在" }
                            if (id !in links) {
                                val link = Link(id)
                                links[id] = link
                                link.start()
                            }
                        }
                        JSONObject.NULL
                    }
                    "disconnect_host", "forget_host" -> {
                        val id = args.requiredString("hostId")
                        notificationCall {
                            val result = if (method == "forget_host") catalog.call(method, args) else JSONObject.NULL
                            links.remove(id)?.stop()
                            status(id, false, null)
                            result
                        }
                    }
                    "set_client_name", "save_preferences" -> {
                        val result = catalog.call(method, args)
                        notifications.execute {
                            val update = json("type" to "setClientName", "clientName" to store.state.clientName)
                            links.values.toList().forEach { it.attempt?.updateName(update) }
                        }
                        result
                    }
                    else -> catalog.call(method, args)
                }
            }
            main.post { reply(result) }
        }
    }

    private fun <T> notificationCall(block: () -> T): T = try {
        notifications.submit(Callable(block)).get()
    } catch (failure: ExecutionException) {
        throw failure.cause ?: failure
    }

    private fun emit(name: String, payload: JSONObject) { main.post { event(name, payload) } }

    private fun status(id: String, online: Boolean, error: String?) {
        store.updateStatus(id, online, error)?.let { emit("host-status", it) }
    }

    private fun pairingCookie(endpoint: String): String? {
        val url = pairingUrl(endpoint) ?: return null
        val name = pairingCookieName(endpoint) ?: return null
        val read = FutureTask { pairingValue(CookieManager.getInstance().getCookie(url), name) }
        if (!main.post(read)) return null
        return runCatching { read.get(2, SECONDS)?.let { "$name=$it" } }.getOrNull().also { read.cancel(false) }
    }

    private inner class Link(val hostId: String) {
        @Volatile var active = true
            private set
        var attempt: Attempt? = null
        private var retry: ScheduledFuture<*>? = null
        private var backoff = 1L

        fun start() {
            if (links[hostId] !== this) return
            val host = store.state.host(hostId)
            if (host == null) {
                links.remove(hostId)
                stop()
                return
            }
            tryEndpoint(host.endpoints, 0, null)
        }

        fun tryEndpoint(endpoints: List<SavedEndpoint>, index: Int, failure: String?) {
            if (links[hostId] !== this || store.state.host(hostId) == null) return
            val endpoint = endpoints.getOrNull(index) ?: return reconnect(failure)
            val next = Attempt(this, endpoints, index)
            attempt = next
            worker.execute {
                val result = runCatching {
                    val cookie = pairingCookie(endpoint.url)
                    if (endpoint.lastVerifiedAt == null) {
                        check(cookie != null) { "请先在 DSH 页面完成配对" }
                        check(runCatching { network.verify(endpoint.url, hostId, cookie)?.hostId }.getOrNull() == hostId) {
                            "此地址未通过 Host 身份或配对校验"
                        }
                    }
                    cookie
                }
                notifications.execute {
                    if (attempt === next) result.fold(next::connect, { next.finish(it.message ?: "通知连接失败") })
                }
            }
        }

        fun connected() { backoff = 1 }

        fun reconnect(failure: String?) {
            status(hostId, false, failure)
            retry = notifications.schedule(::start, backoff, SECONDS)
            backoff = (backoff * 2).coerceAtMost(30)
        }

        fun stop() {
            active = false
            retry?.cancel(false)
            attempt?.close()
            attempt = null
        }
    }

    private inner class Attempt(private val link: Link, private val endpoints: List<SavedEndpoint>, private val index: Int) {
        private val session = BridgeSession(link.hostId, receipts)
        private var socket: HostSocket? = null
        private var timeout: ScheduledFuture<*>? = null
        private var heartbeat: ScheduledFuture<*>? = null
        private var initialName: String? = null

        fun connect(cookie: String?) {
            if (store.state.host(link.hostId) == null) return finish(null)
            try {
                socket = network.webSocket(endpoints[index].url, store.state.clientId, cookie,
                    onOpen = { notifications.execute { opened() } },
                    // Backpressure the socket reader rather than buffering untrusted frames in the executor.
                    onMessage = { text -> notifications.submit { received(text) }.get() },
                    onClosed = { error -> notifications.execute { finish(error) } })
                timeout = notifications.schedule({ finish("通知连接超时") }, 4, SECONDS)
            } catch (failure: Exception) {
                finish(failure.message ?: "通知连接失败")
            }
        }

        private fun opened() {
            if (link.attempt !== this || store.state.host(link.hostId) == null) return
            val state = store.state
            initialName = state.clientName
            if (!send(json("type" to "hello", "protocolVersion" to PROTOCOL_VERSION, "expectedHostId" to link.hostId,
                    "clientId" to state.clientId, "clientName" to state.clientName,
                    "platform" to "android", "appVersion" to BuildConfig.VERSION_NAME))) {
                finish("通知连接已断开")
                return
            }
            timeout?.cancel(false)
            timeout = notifications.schedule({ finish("Host 未确认通知连接") }, 4, SECONDS)
        }

        private fun received(text: String) {
            if (link.attempt !== this || initialName == null) return
            val host = store.state.host(link.hostId) ?: return finish(null)
            val ready = session.ready
            var ackFailed = false
            val result = runCatching {
                session.receive(text, { if (!send(it)) ackFailed = true }) { name, payload ->
                    val data = if (name == "notification") json("host" to host.toJson(), "event" to payload) else payload
                    // A forget or disconnect also invalidates deliveries already posted to the main thread.
                    main.post { if (link.active && store.state.host(link.hostId) != null) event(name, data) }
                }
            }
            if (result.isFailure || ackFailed) {
                finish(result.exceptionOrNull()?.message ?: "通知连接已断开")
            } else if (!ready && session.ready) {
                timeout?.cancel(false)
                link.connected()
                status(link.hostId, true, null)
                val current = store.state.clientName
                if (initialName != current) updateName(json("type" to "setClientName", "clientName" to current))
                if (link.attempt !== this) return
                heartbeat = notifications.scheduleAtFixedRate({
                    if (!send(json("type" to "heartbeat"))) finish("通知连接已断开")
                }, 0, 5, SECONDS)
            }
        }

        private fun send(value: JSONObject) = runCatching { socket?.send(value.toString()) == true }.getOrDefault(false)

        fun updateName(value: JSONObject) {
            if (session.ready && !send(value)) finish("通知连接已断开")
        }

        fun finish(error: String?) {
            if (link.attempt !== this) return
            link.attempt = null
            close()
            if (store.state.host(link.hostId) == null) return
            if (session.ready && error == null) link.reconnect(null)
            else {
                if (session.ready) status(link.hostId, false, error)
                link.tryEndpoint(endpoints, index + 1, error ?: "Host 未确认通知连接")
            }
        }

        fun close() {
            timeout?.cancel(false)
            heartbeat?.cancel(false)
            runCatching { socket?.close() }
        }
    }
}

internal class CoreCommands(
    private val verify: (String, String?, String?) -> HostProbe?,
    private val scanNetwork: (String) -> HostScan,
    private val pairingCookie: (String) -> String?,
    private val emit: (String, JSONObject) -> Unit,
    private val openStore: () -> CoreStore,
) {
    private val core get() = openStore()
    private val store get() = core.state
    @Volatile private var discovered = emptyList<SavedHost>()

    fun call(method: String, args: JSONObject): Any = when (method) {
        "get_client_identity" -> store.identityJson()
        "list_hosts" -> store.hostsJson()
        "get_preferences" -> store.preferencesJson()
        "discover_hosts" -> discover(args)
        "validate_and_save_host" -> saveManual(args)
        "save_discovered_host" -> {
            val id = args.requiredString("hostId")
            val host = discovered.firstOrNull { it.hostId == id } ?: error("未发现这个 Host，请刷新后重试")
            core.update { state -> state.withMergedHost(host.copy(displayName = displayName(args.optionalString("displayName")), clientName = state.clientName)) }
                .hostsJson().also { discovered = discovered.filterNot { it.hostId == id } }
        }
        "rename_host" -> {
            val id = args.requiredString("hostId")
            val name = displayName(args.requiredString("displayName"))
            core.update { state -> state.withHost((state.host(id) ?: error("Host 不存在")).copy(displayName = name)) }.hostsJson()
        }
        "forget_host" -> {
            val id = args.requiredString("hostId")
            core.update { state -> state.copy(hosts = state.hosts.filterNot { it.hostId == id },
                lastHostId = state.lastHostId?.takeUnless { it == id }) }.hostsJson()
        }
        "set_client_name" -> {
            val name = args.requiredString("clientName")
            core.update { it.copy(clientName = clientName(name, it.clientId)) }
            JSONObject.NULL
        }
        "save_preferences" -> {
            val name = args.requiredString("clientName")
            val preferences = ClientPreferences.fromJson(args)
            core.update { it.copy(clientName = clientName(name, it.clientId), preferences = preferences) }.preferencesJson()
        }
        "remember_opened_host" -> {
            val id = args.requiredString("hostId")
            var usedAt: String? = null
            core.update { state ->
                val host = state.host(id) ?: return@update state
                val at = now()
                if (state.lastHostId == id && host.lastUsedAt == at) return@update state
                usedAt = at
                state.withHost(host.copy(lastUsedAt = at)).copy(lastHostId = id)
            }
            usedAt?.let { emit("host-used", json("hostId" to id, "lastUsedAt" to it)) }
            JSONObject.NULL
        }
        "resolve_workspace" -> resolve(args)
        else -> error("未知的核心方法")
    }

    private fun saveManual(args: JSONObject): JSONObject {
        val endpoint = normalizeEndpoint(args.requiredString("endpoint"))
        val expected = expectedHostId(args.optionalString("expectedHostId"))
        val name = displayName(args.optionalString("displayName"))
        val probe = verify(endpoint, expected, null)
        val host = manualHost(endpoint, expected, probe).copy(displayName = name)
        return core.update { state -> state.withMergedHost(host.copy(clientName = state.clientName)) }.host(host.hostId)!!.toJson()
    }

    private fun discover(args: JSONObject): JSONObject {
        val tailscaleName = args.optionalString("tailscaleName")?.let { input ->
            val name = normalizeTailscaleName(input)
            core.update { it.copy(tailscaleName = name) }.tailscaleName
        } ?: store.tailscaleName
        val scan = scanNetwork(tailscaleName)
        val found = linkedMapOf<String, SavedHost>()
        val confirmed = mutableSetOf<Pair<String, String>>()
        for (candidate in scan.candidates.sortedByDescending(HostCandidate::verified)) {
            val host = SavedHost.fromDiscovery(candidate)
            found[host.hostId] = found[host.hostId]?.merge(host) ?: host
            if (candidate.verified) candidate.host.lanAddresses.forEach { ip ->
                confirmed += host.hostId to "http://$ip:${host.tcpPort}"
            }
        }
        val suggestions = mutableListOf<SavedHost>()
        val saved = core.update { state ->
            var next = state
            for (host in found.values) {
                val known = state.host(host.hostId)
                if (known == null) {
                    suggestions.add(host)
                    continue
                }
                val (accepted, suggested) = host.endpoints.partition { endpoint ->
                    endpoint.lastVerifiedAt != null || known.endpoints.any { it.url == endpoint.url } ||
                        (host.hostId to endpoint.url) in confirmed
                }
                if (accepted.isNotEmpty()) next = next.withMergedHost(host.copy(endpoints = accepted))
                if (suggested.isNotEmpty()) suggestions.add(host.copy(endpoints = suggested))
            }
            next
        }
        discovered = suggestions
        return json("hosts" to saved.hostsJson(), "discovered" to JSONArray(suggestions.map(SavedHost::toJson)),
            "tailscale" to scan.tailscale, "tailscaleName" to tailscaleName)
    }

    private fun resolve(args: JSONObject): JSONObject {
        val state = store
        val host = state.host(args.requiredString("hostId")) ?: error("该 Host 不在已保存列表中")
        val session = args.optionalString("sessionId")
        require(session == null || (session.isNotEmpty() && session.toByteArray().size <= 128)) { "无效的 Host 或会话标识" }
        val current = args.optionalString("currentUrl")?.let(::httpOrigin)
        val endpoints = host.endpoints.sortedBy { current != httpOrigin(it.url) }
        for (endpoint in endpoints) {
            val result = runCatching { verify(endpoint.url, host.hostId, null) }
            if (result.isFailure) continue
            val probe = result.getOrNull()
            if (probe == null && session != null) {
                val cookie = pairingCookie(endpoint.url) ?: continue
                val verified = runCatching { verify(endpoint.url, host.hostId, cookie)?.hostId }.getOrNull()
                if (verified != host.hostId) continue
            } else if (probe != null && probe.hostId != host.hostId) continue
            return json("url" to workspaceUrl(endpoint.url, session), "clientId" to state.clientId,
                "hostName" to (host.displayName ?: host.hostName))
        }
        error(if (session == null) "没有可用地址。请确认 Host 在线，并在连接管理中刷新发现。"
            else "没有已配对的可用地址。请在连接管理中打开该 Host，完成配对后重试。")
    }
}

internal fun expectedHostId(input: String?): String? {
    val value = input?.trim()?.takeIf(String::isNotEmpty) ?: return null
    val id = value.removePrefix("urn:uuid:").removeSurrounding("{", "}")
    val canonical = if (id.length == 32) "${id.take(8)}-${id.substring(8, 12)}-${id.substring(12, 16)}-${id.substring(16, 20)}-${id.substring(20)}" else id
    val uuid = runCatching { UUID.fromString(canonical) }.getOrNull()
    require(uuid != null && uuid.toString().equals(canonical, ignoreCase = true)) { "Host ID 必须是 UUID" }
    return uuid.toString()
}

internal fun manualHost(endpoint: String, expected: String?, probe: HostProbe?): SavedHost {
    if (probe != null) {
        require(expected == null || probe.hostId == expected) { "该地址属于另一个 Host" }
        return SavedHost.fromDiscovery(HostCandidate(probe, endpoint, "manual", true))
    }
    check(expected != null) { "此地址要求配对。请填入主机「桥接管理」里的 Host ID，再打开 DSH 完成配对。" }
    val uri = URI(endpoint)
    val port = if (uri.port > 0) uri.port else if (uri.scheme == "https") 443 else 80
    return SavedHost.fromDiscovery(HostCandidate(HostProbe(expected, uri.host, PROTOCOL_VERSION, port), endpoint, "manual", false))
}

internal class EventReceipts {
    private val seen = object : LinkedHashMap<Pair<String, String>, Boolean>() {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<Pair<String, String>, Boolean>) = size > 2048
    }
    fun first(hostId: String, eventId: String) = seen.put(hostId to eventId, true) == null
}

internal class BridgeSession(private val hostId: String, private val receipts: EventReceipts) {
    var ready = false
        private set

    fun receive(text: String, send: (JSONObject) -> Unit, emit: (String, JSONObject) -> Unit) {
        // Bound JSONTokener recursion even when the transport's byte cap is not exceeded.
        val message = if (text.count { it == '[' || it == '{' } > 128) null else runCatching {
            val parser = JSONTokener(text)
            (parser.nextValue() as? JSONObject)?.takeIf { parser.nextClean() == 0.toChar() }
        }.getOrNull()
        if (!ready) {
            check(message?.string("type") == "welcome" && message.string("hostId") == hostId &&
                message.opt("protocolVersion") == PROTOCOL_VERSION) { "Host 未通过通知连接身份校验" }
            ready = true
            return
        }
        if (message == null) return
        check(!message.has("hostId") || message.string("hostId") == hostId) { "通知的 Host ID 与连接不匹配" }
        val id = message.string("eventId")?.takeIf { it.isNotEmpty() && it.length <= 4096 }
        if (message.has("eventId") && id == null) return
        if (id != null) {
            send(json("type" to "ack", "eventId" to id))
            if (!receipts.first(hostId, id)) return
        }
        when (message.string("type")) {
            "endpoints-updated" -> emit("bridge-event", message)
            "round-finished", "needs-attention" -> emit("notification", message)
        }
    }
}
