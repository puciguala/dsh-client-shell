package local.dsh.client

import org.java_websocket.WebSocketImpl
import org.java_websocket.client.WebSocketClient
import org.java_websocket.drafts.Draft_6455
import org.java_websocket.enums.Opcode
import org.java_websocket.exceptions.IncompleteHandshakeException
import org.java_websocket.exceptions.InvalidHandshakeException
import org.java_websocket.exceptions.LimitExceededException
import org.java_websocket.framing.CloseFrame
import org.java_websocket.framing.Framedata
import org.java_websocket.handshake.Handshakedata
import org.java_websocket.handshake.ServerHandshake
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.io.IOException
import java.net.CookieHandler
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.URI
import java.net.URLEncoder
import java.nio.ByteBuffer
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit.MILLISECONDS
import java.util.concurrent.TimeUnit.NANOSECONDS
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLSocketFactory

internal const val PROTOCOL_VERSION = 1
internal const val DEFAULT_TAILSCALE_NAME = "dsh"
private const val DISCOVERY_PORT = 3082
private const val HTTP_PORT = 3081
private const val MAX_REPLY = 8192
private const val UDP_WINDOW_MS = 1500L
private const val PROBE_TIMEOUT_MS = 2000
private const val WS_TIMEOUT_MS = 4000L
private const val MAX_WS_BYTES = 256 * 1024
private const val MAX_WS_HANDSHAKE = 16 * 1024

internal data class HostProbe(
    val hostId: String,
    val hostName: String,
    val protocolVersion: Int,
    val tcpPort: Int,
    val lanAddresses: List<String> = emptyList(),
)

internal data class HostCandidate(val host: HostProbe, val endpoint: String, val source: String, val verified: Boolean)
internal class HostScan(lan: List<HostCandidate>, tail: HostCandidate?, tailnetResolved: Boolean) {
    val candidates = lan + listOfNotNull(tail)
    val tailscale = when {
        !tailnetResolved -> "targetUnavailable"
        tail == null -> "noHost"
        tail.verified -> "verified"
        else -> "pending"
    }
}

internal interface HostSocket : AutoCloseable {
    fun send(text: String): Boolean
}

private val broadcastAddress = InetAddress.getByAddress(byteArrayOf(-1, -1, -1, -1)) as Inet4Address
private val probeWorkers = Executors.newFixedThreadPool(12) { Thread(it, "DSH discovery").apply { isDaemon = true } }
private val dnsWorker = Executors.newSingleThreadExecutor { Thread(it, "DSH MagicDNS").apply { isDaemon = true } }
private val socketTimers = ScheduledThreadPoolExecutor(1) { Thread(it, "DSH socket timer").apply { isDaemon = true } }
    .apply { removeOnCancelPolicy = true }

internal class ShareNetwork {
    fun verify(endpoint: String, expectedHostId: String? = null, cookie: String? = null): HostProbe? =
        probeDiscovery(normalizeEndpoint(endpoint), cookie)?.also {
            require(expectedHostId == null || it.hostId == expectedHostId) { "该地址属于另一个 Host" }
        }

    fun discover(tailscaleName: String): HostScan {
        // ponytail: one known device; multiple unknown hosts require an authorized directory.
        val dnsStartedAt = System.nanoTime()
        val dns = dnsWorker.submit(Callable {
            val name = if (tailscaleName.endsWith(".ts.net")) "$tailscaleName." else tailscaleName
            InetAddress.getAllByName(name).filterIsInstance<Inet4Address>().firstOrNull(::isTailnetIPv4)
        })
        val lan = udpDiscover(listOfNotNull(broadcastAddress, ownLanIPv4()))
        val dnsRemaining = PROBE_TIMEOUT_MS - elapsedMillis(dnsStartedAt)
        val tail = try {
            runCatching { dns.get(dnsRemaining.coerceAtLeast(0), MILLISECONDS) }.getOrNull()
        } finally {
            dns.cancel(true)
        }
        val tailProbe = tail?.let { ip -> probeWorkers.submit(Callable { discoverTail(ip) }) }
        val local = probeWorkers.invokeAll(lan.map { (ip, announced) -> Callable {
            val base = baseUrl(ip)
            runCatching {
                val host = verify(base, announced.hostId)
                HostCandidate(host ?: announced, base, "lan", host != null)
            }.getOrNull()
        } }).mapNotNull { it.get() }
        return HostScan(local, tailProbe?.get(), tail != null)
    }

    private fun discoverTail(address: Inet4Address): HostCandidate? = runCatching {
        val base = baseUrl(address)
        val host = verify(base)
        if (host != null) HostCandidate(host, base, "tailscale", true)
        // A generic HTTP 401 doesn't identify a DSH Host; require a matching unicast reply.
        else udpDiscover(listOf(address))[address]?.let { HostCandidate(it, base, "tailscale", false) }
    }.getOrNull()

    fun webSocket(
        endpoint: String,
        clientId: String,
        cookie: String?,
        onOpen: () -> Unit,
        onMessage: (String) -> Unit,
        onClosed: (String?) -> Unit,
    ): HostSocket {
        val base = normalizeEndpoint(endpoint)
        val origin = checkNotNull(httpOrigin(base))
        val originUri = URI(origin)
        val secure = originUri.scheme == "https"
        val port = originUri.port.takeIf { it != -1 } ?: if (secure) 443 else 80
        val scheme = if (secure) "wss" else "ws"
        val query = "clientId=${URLEncoder.encode(clientId, "UTF-8")}"
        val uri = URI("$scheme:${base.substringAfter(':')}/_dsh-bridge/ws?$query")
        val headers = mutableMapOf("Origin" to origin, "Host" to originUri.rawAuthority)
        if (cookie != null) headers["Cookie"] = validateCookie(base, cookie)
        val opened = onOpen
        val receive = onMessage
        val transport = Socket(Proxy.NO_PROXY)
        val closed = AtomicBoolean()
        val handshaking = AtomicBoolean(true)
        fun finish(error: String?) {
            if (!closed.compareAndSet(false, true)) return
            runCatching { transport.close() }
            onClosed(error)
        }
        val timeout = socketTimers.schedule({
            if (handshaking.compareAndSet(true, false)) finish("通知连接超时")
        }, WS_TIMEOUT_MS, MILLISECONDS)
        val client = object : WebSocketClient(uri, BridgeDraft(), headers) {
            @Suppress("DEPRECATION") // Keep ownership of the raw socket so close also cancels TLS/upgrade.
            override fun run() {
                try {
                    if (closed.get()) return
                    val host = originUri.host.removeSurrounding("[", "]")
                    transport.connect(InetSocketAddress(host, port), WS_TIMEOUT_MS.toInt())
                    setSocket(if (secure) (SSLSocketFactory.getDefault() as SSLSocketFactory)
                        .createSocket(transport, host, port, true) else transport)
                    if (!closed.get()) super.run() // Default SSLParameters verify the HTTPS hostname.
                } catch (_: Exception) {
                    onError(IOException("通知连接失败"))
                }
            }

            override fun onOpen(handshake: ServerHandshake) {
                if (handshaking.compareAndSet(true, false)) {
                    timeout.cancel(false)
                    if (!closed.get()) opened()
                }
            }

            override fun onMessage(message: String) { if (!closed.get()) receive(message) }

            override fun onClose(code: Int, reason: String, remote: Boolean) {
                timeout.cancel(false)
                finish(when (code) {
                    CloseFrame.NORMAL, CloseFrame.NOCODE -> null
                    CloseFrame.TOOBIG -> "通知消息过长"
                    else -> "通知连接已关闭 ($code)"
                })
            }

            override fun onError(error: Exception) {
                timeout.cancel(false)
                finish(if (error is LimitExceededException) "通知消息过长" else "通知连接失败")
            }
        }
        client.isDaemon = true
        client.connect()
        return object : HostSocket {
            override fun send(text: String): Boolean = !closed.get() && client.isOpen && runCatching {
                client.send(text)
            }.isSuccess

            override fun close() {
                timeout.cancel(false)
                finish(null)
            }
        }
    }
}

private fun elapsedMillis(startedAt: Long) = NANOSECONDS.toMillis(System.nanoTime() - startedAt)
private fun baseUrl(address: Inet4Address) = "http://${address.hostAddress}:$HTTP_PORT"

private val dnsLabel = Regex("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")

internal fun normalizeTailscaleName(input: String): String {
    val name = input.trim().lowercase().ifEmpty { return DEFAULT_TAILSCALE_NAME }
    require(name.length <= 254) { "Tailscale 设备名过长" }
    val fqdn = name.removeSuffix(".")
    val labels = fqdn.split('.')
    val ipv4 = if (labels.size == 4 && name == fqdn) labels.mapNotNull { label ->
        label.toIntOrNull()?.takeIf { it in 0..255 && it.toString() == label }?.toByte()
    } else emptyList()
    val valid = when {
        ipv4.size == 4 -> isTailnetIPv4(InetAddress.getByAddress(ipv4.toByteArray()))
        name == fqdn && labels.size == 1 -> dnsLabel.matches(name) && name.any { it in 'a'..'z' }
        else -> fqdn.length <= 253 && labels.size == 4 && fqdn.endsWith(".ts.net") && labels.all(dnsLabel::matches)
    }
    require(valid) { "请输入 Tailscale 设备名、完整的 MagicDNS 名称或 Tailscale IPv4 地址（不含端口）" }
    return fqdn
}

internal fun isTailnetIPv4(address: InetAddress): Boolean = address is Inet4Address &&
    address.address[0].toInt() == 100 && (address.address[1].toInt() and 0xc0) == 0x40

private fun ownLanIPv4(): Inet4Address? = runCatching {
    DatagramSocket().use {
        it.broadcast = true
        // Select the system broadcast route without sending a packet.
        it.connect(broadcastAddress, DISCOVERY_PORT)
        (it.localAddress as? Inet4Address)?.takeIf { address -> address.isSiteLocalAddress }
    }
}.getOrNull()

private fun udpDiscover(destinations: List<Inet4Address>): Map<Inet4Address, HostProbe> {
    val replies = linkedMapOf<Inet4Address, HostProbe>()
    try {
        DatagramSocket(InetSocketAddress("0.0.0.0", 0)).use { socket ->
            val nonce = UUID.randomUUID()
            val payload = JSONObject().put("type", "discover").put("protocolVersion", PROTOCOL_VERSION)
                .put("nonce", nonce.toString()).toString().toByteArray()
            var broadcastSent = false
            val sent = destinations.filter { ip -> runCatching {
                if (ip == broadcastAddress) socket.broadcast = true
                socket.send(DatagramPacket(payload, payload.size, ip, DISCOVERY_PORT))
                if (ip == broadcastAddress) broadcastSent = true
            }.isSuccess }.toSet()
            if (sent.isEmpty()) return replies
            val packet = DatagramPacket(ByteArray(MAX_REPLY + 1), MAX_REPLY + 1)
            val startedAt = System.nanoTime()
            // ponytail: at most 64 sources per refresh; paginate discovery if larger LANs need it.
            while (replies.size < 64) {
                val remaining = UDP_WINDOW_MS - elapsedMillis(startedAt)
                if (remaining <= 0) break
                socket.soTimeout = remaining.toInt()
                packet.length = packet.data.size
                socket.receive(packet)
                val ip = packet.address as? Inet4Address ?: continue
                if (packet.port != DISCOVERY_PORT || ip.isLoopbackAddress || ip.isAnyLocalAddress || ip.isMulticastAddress ||
                    (!broadcastSent && ip !in sent) || ip in replies) continue
                parseUdpReply(packet.data, packet.length, nonce)?.let { replies[ip] = it }
            }
        }
    } catch (_: IOException) {
        // Timeout completes the window; a socket failure still permits partial or tailnet results.
    }
    return replies
}

internal fun parseUdpReply(bytes: ByteArray, length: Int, nonce: UUID): HostProbe? = runCatching {
    val reply = discoveryJson(bytes, length)
    val replyNonce = reply.opt("nonce") as? String
    if (reply.opt("type") != "discovered" || !nonce.toString().equals(replyNonce, ignoreCase = true)) return null
    val host = parseHost(reply)
    val uuid = UUID.fromString(host.hostId)
    host.takeIf { it.tcpPort == HTTP_PORT && uuid.toString().equals(it.hostId, ignoreCase = true) }
}.getOrNull()

internal fun probeDiscovery(base: String, cookie: String?): HostProbe? {
    // WebView's CookieManager is separate: refuse an ambient JVM cookie jar rather than mix cookies.
    check(CookieHandler.getDefault() == null) { "通知连接不能使用全局 Cookie" }
    val connection = URI("$base/_dsh-bridge/discover").toURL().openConnection(Proxy.NO_PROXY) as HttpURLConnection
    try {
        connection.instanceFollowRedirects = false
        connection.useCaches = false
        connection.connectTimeout = PROBE_TIMEOUT_MS
        connection.readTimeout = PROBE_TIMEOUT_MS
        if (cookie != null) connection.setRequestProperty("Cookie", validateCookie(base, cookie))
        val startedAt = System.nanoTime()
        val status = connection.responseCode
        if (status == 401) return null
        if (status !in 200..299) throw IOException("HTTP $status")
        val bytes = ByteArray(MAX_REPLY + 1)
        val length = connection.inputStream.use { input ->
            var count = 0
            while (count < bytes.size) {
                if (elapsedMillis(startedAt) >= PROBE_TIMEOUT_MS) throw SocketTimeoutException("发现请求超时")
                val read = input.read(bytes, count, bytes.size - count)
                if (read < 0) break
                count += read
            }
            count
        }
        return parseHost(discoveryJson(bytes, length))
    } finally {
        connection.disconnect()
    }
}

private fun validateCookie(base: String, cookie: String): String {
    val name = checkNotNull(pairingCookieName(base))
    val value = pairingValue(cookie, name)
    require(value != null && cookie == "$name=$value") { "无效的配对 Cookie" }
    return cookie
}

private fun discoveryJson(bytes: ByteArray, length: Int): JSONObject {
    if (length !in 1..minOf(MAX_REPLY, bytes.size)) throw IOException("无效的发现响应长度")
    val value = Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes, 0, length)).toString()
    // Discovery has one object and at most one array. Bound Android JSONTokener's recursive descent.
    if (value.count { it == '{' || it == '[' } > 128) throw IOException("发现响应嵌套过深")
    val parser = JSONTokener(value)
    val json = parser.nextValue() as? JSONObject ?: throw IOException("发现响应不是 JSON 对象")
    if (parser.nextClean() != '\u0000') throw IOException("无效的发现响应")
    return json
}

private fun parseHost(json: JSONObject): HostProbe {
    val id = json.opt("hostId") as? String
    val name = json.opt("hostName") as? String
    val version = json.opt("protocolVersion") as? Int
    val port = json.opt("tcpPort") as? Int
    if (id.isNullOrEmpty() || name == null || version != PROTOCOL_VERSION || port == null || port !in 1..65535) {
        throw IOException("无效的 Host 发现响应")
    }
    val addresses = json.opt("lanAddresses")?.let { value ->
        val list = value as? JSONArray ?: throw IOException("无效的 LAN 地址")
        (0 until list.length()).map { index ->
            val address = list.opt(index) as? String ?: throw IOException("无效的 LAN 地址")
            val parts = address.split('.')
            if (parts.size != 4 || parts.any { it.toIntOrNull()?.let { n -> n !in 0..255 || n.toString() != it } != false }) {
                throw IOException("无效的 LAN 地址")
            }
            address
        }
    }.orEmpty()
    return HostProbe(id, name, version, port, addresses)
}

internal class BridgeDraft : Draft_6455(emptyList(), MAX_WS_BYTES) {
    private var fragmentBytes = 0
    private var fragments = 0

    override fun copyInstance() = BridgeDraft()

    override fun translateHandshake(buf: ByteBuffer): Handshakedata {
        val bounded = buf.duplicate()
        val atLimit = bounded.remaining() >= MAX_WS_HANDSHAKE
        if (atLimit) bounded.limit(bounded.position() + MAX_WS_HANDSHAKE)
        try {
            return super.translateHandshake(bounded).also { buf.position(bounded.position()) }
        } catch (error: IncompleteHandshakeException) {
            if (atLimit) throw InvalidHandshakeException("WebSocket handshake too large")
            throw error
        }
    }

    override fun processFrame(socket: WebSocketImpl, frame: Framedata) {
        if (frame.opcode == Opcode.CONTINUOUS || (!frame.isFin && (frame.opcode == Opcode.TEXT || frame.opcode == Opcode.BINARY))) {
            fragmentBytes += frame.payloadData.remaining()
            // Bound intermediate fragments too, including streams of empty non-final frames.
            if (++fragments > 256 || fragmentBytes > MAX_WS_BYTES) throw LimitExceededException(MAX_WS_BYTES)
            if (frame.isFin) {
                fragmentBytes = 0
                fragments = 0
            }
        }
        super.processFrame(socket, frame)
    }
}
