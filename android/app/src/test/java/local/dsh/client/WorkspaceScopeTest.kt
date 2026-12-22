package local.dsh.client

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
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
    }
}
