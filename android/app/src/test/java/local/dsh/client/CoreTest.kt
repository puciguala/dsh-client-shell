package local.dsh.client

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.assertThrows
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class CoreTest {
    @get:Rule val temp = TemporaryFolder()

    private val id = "501bd648-9aba-40a7-8184-d3f139230abf"
    private val tailnet = "http://100.64.0.2:3081"
    private val lan = "http://192.168.0.2:3081"
    private val host = HostProbe(id, "Server", 1, 3081)

    @Test fun legacyIdentityAndCommandsSurviveRestart() {
        val file = temp.newFile().apply { writeText("""
            {"clientId":"device-id","clientName":"old device","hosts":[{
              "hostId":"$id","hostName":"legacy","endpoint":"$tailnet","endpoints":[
                {"url":"$tailnet/","source":"tailscale","lastVerifiedAt":"1"},
                {"url":"http://127.0.0.1:3081","source":"manual"}],"protocolVersion":1,
              "tcpPort":3081,"source":"tailscale","online":true,"lastError":"stale","clientName":"old device"
            }]}
        """.trimIndent()) }
        val store = CoreStore(file)
        val events = mutableListOf<String>()
        val commands = CoreCommands({ _, _, _ -> host }, { HostScan(listOf(HostCandidate(host, lan, "lan", true)), null, false) },
            { null }, { name, _ -> events += name }) { store }
        val args = json("hostId" to id)
        assertEquals("device-id", (commands.call("get_client_identity", json()) as JSONObject).getString("clientId"))
        val before = (commands.call("list_hosts", json()) as JSONArray).getJSONObject(0)
        assertFalse(before.getBoolean("online"))
        assertTrue(before.isNull("lastError"))
        assertEquals(1, before.getJSONArray("endpoints").length())
        assertFalse((commands.call("get_preferences", json()) as JSONObject).getBoolean("reopenLastHost"))
        commands.call("rename_host", json("hostId" to id, "displayName" to " 本地名称 "))
        commands.call("remember_opened_host", args)
        assertEquals("host-used", events.single())
        assertEquals("dsh", (commands.call("discover_hosts", json()) as JSONObject).getString("tailscaleName"))
        commands.call("save_preferences", json("clientName" to "Updated", "closeToTray" to false,
            "autoCheckUpdates" to false, "reopenLastHost" to true))

        val saved = CoreStore(file).state
        assertEquals("device-id", saved.clientId)
        assertEquals("Updated", saved.clientName)
        assertTrue(saved.preferences.reopenLastHost)
        assertEquals(id, saved.lastHostId)
        assertEquals("本地名称", saved.hosts.single().displayName)
        assertEquals(listOf(lan, tailnet), saved.hosts.single().endpoints.map(SavedEndpoint::url))
        assertEquals("Server", saved.hosts.single().hostName)
        commands.call("forget_host", args)
        assertNull(CoreStore(file).state.lastHostId)
    }

    @Test fun invalidStateIsNotOverwritten() {
        val file = temp.newFile().apply { writeText("{broken") }
        assertThrows(IllegalStateException::class.java) { CoreStore(file) }
        assertEquals("{broken", file.readText())
    }

    @Test fun discoveryTargetIsSavedOnlyByExplicitRescanAndSurvivesRestart() {
        val path = temp.root.resolve("state.json")
        val names = mutableListOf<String>()
        fun commands(store: CoreStore) = CoreCommands({ _, _, _ -> null }, { name ->
            names += name
            HostScan(emptyList(), null, true)
        }, { null }, { _, _ -> }) { store }

        val first = commands(CoreStore(path))
        val explicit = first.call("discover_hosts", json("tailscaleName" to " Office.Example.TS.NET. ")) as JSONObject
        assertEquals("office.example.ts.net", explicit.getString("tailscaleName"))
        assertEquals("noHost", explicit.getString("tailscale"))
        assertThrows(IllegalArgumentException::class.java) { first.call("discover_hosts", json("tailscaleName" to "office:3081")) }
        val restarted = commands(CoreStore(path))
        val automatic = restarted.call("discover_hosts", json()) as JSONObject
        assertEquals("office.example.ts.net", automatic.getString("tailscaleName"))
        assertEquals("dsh", (restarted.call("discover_hosts", json("tailscaleName" to "")) as JSONObject).getString("tailscaleName"))
        assertEquals("dsh", CoreStore(path).state.tailscaleName)
        assertEquals(listOf("office.example.ts.net", "office.example.ts.net", "dsh"), names)
    }

    @Test fun unauthenticatedRoutesNeedConfirmationAndSessionsNeedMatchingIdentity() {
        val store = CoreStore(temp.root.resolve("state.json"))
        val checks = mutableListOf<Pair<String, String?>>()
        var authorized = false
        var cookieRequestedFor: String? = null
        val commands = CoreCommands({ endpoint, expected, cookie ->
            assertTrue(expected == null || expected == id)
            checks += endpoint to cookie
            if (authorized && endpoint == lan && cookie == "scoped=token") host else null
        }, { HostScan(listOf(HostCandidate(host, lan, "lan", false)), null, false) },
            { endpoint -> cookieRequestedFor = endpoint; "scoped=token".takeIf { endpoint == lan } }, { _, _ -> }) { store }
        assertThrows(IllegalStateException::class.java) { commands.call("validate_and_save_host", json("endpoint" to tailnet)) }
        val pending = commands.call("validate_and_save_host", json("endpoint" to tailnet, "expectedHostId" to id.uppercase())) as JSONObject
        assertEquals(id, pending.getString("hostId"))
        assertTrue(pending.getJSONArray("endpoints").getJSONObject(0).isNull("lastVerifiedAt"))
        val scan = commands.call("discover_hosts", json()) as JSONObject
        assertEquals(tailnet, scan.getJSONArray("hosts").getJSONObject(0).getString("endpoint"))
        assertEquals(lan, scan.getJSONArray("discovered").getJSONObject(0).getString("endpoint"))
        val target = json("hostId" to id, "currentUrl" to "$tailnet/sign-in")
        assertEquals("$tailnet/", (commands.call("resolve_workspace", target) as JSONObject).getString("url"))
        assertNull(cookieRequestedFor)
        commands.call("save_discovered_host", json("hostId" to id))
        target.put("sessionId", "one&hostId=b/你好")
        assertThrows(IllegalStateException::class.java) { commands.call("resolve_workspace", target) }
        checks.clear()
        authorized = true
        val workspace = commands.call("resolve_workspace", target) as JSONObject
        assertEquals("$lan/?dshOpenSession=one%26hostId%3Db%2F%E4%BD%A0%E5%A5%BD", workspace.getString("url"))
        assertEquals(listOf(tailnet to null, lan to null, lan to "scoped=token"), checks)
        assertThrows(IllegalArgumentException::class.java) { manualHost(lan, "wrong-host", host) }
    }

    @Test fun notificationNeedsWelcomeAndMatchingHostThenAcksReplays() {
        val receipts = EventReceipts()
        val acks = mutableListOf<String>()
        val emitted = mutableListOf<String>()
        val ack: (JSONObject) -> Unit = { acks += it.getString("eventId") }
        val emit: (String, JSONObject) -> Unit = { name, _ -> emitted += name }
        val event = json("type" to "round-finished", "hostId" to id, "eventId" to "round:finished").toString()
        val welcome = json("type" to "welcome", "hostId" to id, "protocolVersion" to 1)
        val session = BridgeSession(id, receipts)
        assertThrows(IllegalStateException::class.java) { session.receive(event, ack, emit) }
        assertThrows(IllegalStateException::class.java) { session.receive(welcome.put("hostId", "wrong-host").toString(), ack, emit) }
        welcome.put("hostId", id)
        session.receive(welcome.toString(), ack, emit)
        assertThrows(IllegalStateException::class.java) {
            session.receive(JSONObject(event).put("hostId", "wrong-host").toString(), ack, emit)
        }
        session.receive(event, ack, emit)
        val reconnect = BridgeSession(id, receipts)
        reconnect.receive(welcome.toString(), ack, emit)
        reconnect.receive(event, ack, emit)
        reconnect.receive(json("type" to "endpoints-updated", "hostId" to id).toString(), ack, emit)
        assertEquals(listOf("round:finished", "round:finished"), acks)
        assertEquals(listOf("notification", "bridge-event"), emitted)
    }
}
