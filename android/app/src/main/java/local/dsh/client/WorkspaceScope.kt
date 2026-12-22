package local.dsh.client

import java.net.URI

private fun httpUrl(value: String): URI? {
    val uri = runCatching { URI(value) }.getOrNull() ?: return null
    return uri.takeIf {
        it.scheme in setOf("http", "https") && it.host != null && it.rawUserInfo == null &&
            (it.port == -1 || it.port in 1..65535)
    }
}

internal fun httpOrigin(value: String): String? {
    val uri = httpUrl(value) ?: return null
    val port = uri.port.takeUnless { it == if (uri.scheme == "https") 443 else 80 } ?: -1
    return URI(uri.scheme, null, uri.host.lowercase(), port, null, null, null).toASCIIString()
}

internal fun pairingUrl(endpoint: String): String? {
    val uri = httpUrl(endpoint) ?: return null
    if (uri.rawQuery != null || uri.rawFragment != null) return null
    return "${endpoint.trimEnd('/')}/_dsh-bridge/ws"
}

private val cookieName = Regex("dsh-auth-[A-Za-z0-9_-]{43}")

internal fun pairingValue(header: String?, name: String): String? {
    if (!cookieName.matches(name)) return null
    return header?.splitToSequence(';')?.map { it.trim() }
        ?.firstOrNull { it.startsWith("$name=") }?.substringAfter('=')
        ?.takeIf { value -> value.length in 1..4096 && value.all { it.code in 0x21..0x7e } }
}
