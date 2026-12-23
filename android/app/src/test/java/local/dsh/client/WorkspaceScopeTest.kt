package local.dsh.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class WorkspaceScopeTest {
    @Test fun originAndCookieScope() {
        assertEquals("https://[::1]", httpOrigin("https://[::1]:443/login"))
        assertEquals("http://dsh:3081", httpOrigin("http://DSH:3081/login?next=/"))
        assertNotEquals(httpOrigin("http://dsh:3081"), httpOrigin("https://dsh:3081"))
        assertNull(httpOrigin("https://appassets.androidplatform.net@other.example/"))
        assertNull(pairingUrl("https://dsh/workspace?next=other.example"))
        assertEquals("http://dsh:3081/workspace/_dsh-bridge/ws", pairingUrl("http://dsh:3081/workspace/"))
        val name = "dsh-auth-${"x".repeat(43)}"
        assertEquals("good", pairingValue("unrelated=do-not-send; ${name}2=other; $name=good", name))
        assertNull(pairingValue("session=do-not-send", "session"))
        assertNull(pairingValue("$name=bad\r\nheader", name))
        assertNull(pairingValue("$name=\"a\"", name))
        assertEquals("dsh-auth-cDaG4rxayY0KoNtvQeQJr22HzbJOq0TqWsN5YYB4bEA",
            pairingCookieName("http://192.168.31.238:3081/"))
        assertNotEquals(pairingCookieName("http://dsh:3081/"), pairingCookieName("https://dsh:3081/"))
    }

    @Test fun endpointDoesNotAliasLoopbackOrCredentials() {
        for (bad in listOf("127.1:3081", "0x7f000001", "0177.0.0.1", "127.0.0.1.", "dsh.localhost.",
            "[::ffff:127.0.0.1]:3081", "[0:0:0:0:0:0:0:1]", "https://user@dsh", "https://dsh:65536", "https://dsh/?q=1")) {
            assertThrows(bad, IllegalArgumentException::class.java) { normalizeEndpoint(bad) }
        }
        assertEquals("https://dsh/workspace", normalizeEndpoint("https://DSH:443/a/%2E%2e/workspace/"))
        assertEquals("http://[2001:db8::1]:3081", normalizeEndpoint("http://[2001:0DB8:0:0:0:0:0:1]:3081/"))
    }
}
