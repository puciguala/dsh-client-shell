package local.dsh.client

import org.java_websocket.WebSocket
import org.java_websocket.enums.Role
import org.java_websocket.exceptions.LimitExceededException
import org.java_websocket.handshake.ClientHandshake
import org.java_websocket.server.WebSocketServer
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeNotNull
import org.junit.Test
import java.io.IOException
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.SocketException
import java.nio.ByteBuffer
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit.SECONDS
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

class ShareNetworkTest {
    private val hostId = UUID.randomUUID()
    private fun host() = JSONObject().put("hostId", hostId.toString()).put("hostName", "fixture")
        .put("protocolVersion", 1).put("tcpPort", 3081).put("lanAddresses", listOf("192.168.0.7"))

    @Test fun udpReplyIsBoundedAndTiedToTheScan() {
        val nonce = UUID.randomUUID()
        val reply = host().put("type", "discovered").put("nonce", nonce.toString())
        fun parse(expected: UUID = nonce, padding: String = ""): HostProbe? {
            val bytes = (reply.toString() + padding).toByteArray()
            return parseUdpReply(bytes, bytes.size, expected)
        }
        assertEquals(hostId.toString(), parse()?.hostId)
        assertNull(parse(UUID.randomUUID()))
        assertNull(parse(padding = " ".repeat(8192)))
        reply.put("tcpPort", 9999)
        assertNull(parse())
        reply.put("tcpPort", 3081).put("protocolVersion", 2)
        assertNull(parse())
    }

    @Test fun magicDnsOnlyAcceptsTailnetIPv4() {
        listOf("100.64.0.0", "100.127.255.255").forEach {
            assertTrue(isTailnetIPv4(InetAddress.getByName(it)))
        }
        listOf("100.63.255.255", "100.128.0.0", "192.168.1.2", "fd7a:115c:a1e0::1").forEach {
            assertFalse(isTailnetIPv4(InetAddress.getByName(it)))
        }
    }

    @Test fun discoveryTargetOnlyAcceptsKnownMagicDnsNamesAndTailnetIp() {
        assertEquals("dsh", normalizeTailscaleName(" "))
        assertEquals("office-mac", normalizeTailscaleName("Office-Mac"))
        assertEquals("office.example.ts.net", normalizeTailscaleName(" Office.Example.TS.NET. "))
        assertEquals("100.64.0.2", normalizeTailscaleName("100.64.0.2"))
        listOf("office.ts.net", "office.example.com", "https://office", "office/path", "office:3081", "-office",
            "a".repeat(64), "192.168.0.2", "100.128.0.2", "100.064.0.2", "office..ts.net").forEach {
            assertThrows(IllegalArgumentException::class.java) { normalizeTailscaleName(it) }
        }
    }

    @Test fun tailnetResolutionDoesNotCountAsHostDiscovery() {
        val candidate = HostCandidate(HostProbe(hostId.toString(), "fixture", 1, 3081), "http://100.64.0.2:3081", "tailscale", false)
        assertEquals("targetUnavailable", HostScan(emptyList(), null, false).tailscale)
        assertEquals("noHost", HostScan(emptyList(), null, true).tailscale)
        assertEquals("pending", HostScan(emptyList(), candidate, true).tailscale)
        assertEquals("verified", HostScan(emptyList(), candidate.copy(verified = true), true).tailscale)
    }

    @Test fun httpProbeKeepsExactScopedCookieAndDoesNotFollowRedirects() {
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val base = "http://127.0.0.1:${server.localPort}"
        val cookie = "${pairingCookieName(base)}=fixture.token"
        val received = AtomicReference<List<String>?>()
        val redirected = AtomicInteger()
        val fixture = thread(isDaemon = true) {
            try {
                while (true) server.accept().use { socket ->
                    val input = socket.getInputStream().bufferedReader()
                    val path = input.readLine().split(' ')[1]
                    val cookies = generateSequence(input::readLine).takeWhile(String::isNotEmpty)
                        .filter { it.startsWith("Cookie:", ignoreCase = true) }.map { it.substringAfter(':').trim() }.toList()
                    var headers = ""
                    val (status, body) = when (path) {
                        "/_dsh-bridge/discover" -> {
                            received.set(cookies)
                            if (cookies.isEmpty()) "401 Unauthorized" to "" else "200 OK" to host().toString()
                        }
                        "/redirect/_dsh-bridge/discover" -> {
                            headers = "Location: $base/forbidden\r\n"
                            "302 Found" to ""
                        }
                        else -> {
                            redirected.incrementAndGet()
                            "204 No Content" to ""
                        }
                    }
                    socket.getOutputStream().write(("HTTP/1.1 $status\r\n${headers}Content-Length: ${body.toByteArray().size}\r\nConnection: close\r\n\r\n$body").toByteArray())
                }
            } catch (error: SocketException) {
                if (!server.isClosed) throw error
            }
        }
        try {
            assertNull(probeDiscovery(base, null))
            assertEquals(hostId.toString(), probeDiscovery(base, cookie)?.hostId)
            assertEquals(listOf(cookie), received.get())
            assertThrows(IllegalArgumentException::class.java) { probeDiscovery(base, "$cookie; extra=1") }
            assertThrows(IllegalArgumentException::class.java) {
                probeDiscovery(base, "${pairingCookieName("http://127.0.0.1")}=fixture.token")
            }
            assertThrows(IOException::class.java) { probeDiscovery("$base/redirect", cookie) }
            assertEquals(0, redirected.get())
        } finally {
            server.close()
            fixture.join(4000)
        }
    }

    @Test fun websocketRejectsAnOversizedFrameBeforeItsBodyArrives() {
        val draft = BridgeDraft().copyInstance().apply { setParseMode(Role.CLIENT) }
        val header = ByteBuffer.allocate(10).put(0x81.toByte()).put(127).putLong(draft.maxFrameSize + 1L)
        header.flip()
        assertThrows(LimitExceededException::class.java) { draft.translateFrame(header) }
    }

    @Test fun websocketSendsScopedHandshakeReceivesTextAndCancels() {
        // The production endpoint validator rejects loopback, so bind to a local interface.
        val address = NetworkInterface.getNetworkInterfaces().toList().asSequence()
            .flatMap { it.inetAddresses.toList().asSequence() }.filterIsInstance<Inet4Address>()
            .firstOrNull { !it.isLoopbackAddress }
        assumeNotNull(address)
        val ready = CountDownLatch(1)
        val disconnected = CountDownLatch(1)
        val request = LinkedBlockingQueue<ClientHandshake>()
        val sent = LinkedBlockingQueue<String>()
        val server = object : WebSocketServer(InetSocketAddress(address, 0)) {
            override fun onStart() { ready.countDown() }
            override fun onError(socket: WebSocket?, error: Exception) = Unit
            override fun onOpen(socket: WebSocket, handshake: ClientHandshake) {
                request.add(handshake)
                socket.send("fixture text")
            }
            override fun onMessage(socket: WebSocket, message: String) { sent.add(message) }
            override fun onClose(socket: WebSocket, code: Int, reason: String, remote: Boolean) { disconnected.countDown() }
        }
        server.start()
        try {
            assertTrue(ready.await(5, SECONDS))
            val base = "http://${address!!.hostAddress}:${server.port}"
            val cookie = "${pairingCookieName(base)}=fixture.token"
            val opened = CountDownLatch(1)
            val received = LinkedBlockingQueue<String>()
            val closed = AtomicInteger()
            val socket = ShareNetwork().webSocket(base, "client? &", cookie, opened::countDown,
                { received.add(it) }, { closed.incrementAndGet() })
            socket.use {
                assertTrue(opened.await(5, SECONDS))
                val headers = checkNotNull(request.poll(5, SECONDS))
                assertEquals(base, headers.getFieldValue("Origin"))
                assertEquals(cookie, headers.getFieldValue("Cookie"))
                assertEquals("/_dsh-bridge/ws?clientId=client%3F+%26", headers.resourceDescriptor)
                assertEquals("fixture text", received.poll(5, SECONDS))
                assertTrue(it.send("fixture reply"))
                assertEquals("fixture reply", sent.poll(5, SECONDS))
            }
            assertTrue(disconnected.await(5, SECONDS))
            socket.close()
            assertEquals(1, closed.get())
        } finally {
            server.stop(1000)
        }
    }
}
