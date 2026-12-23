package local.dsh.client

import java.net.InetAddress
import java.net.URI
import java.net.URLEncoder
import java.security.MessageDigest
import java.util.Base64

private fun httpUrl(value: String): URI? {
    val uri = runCatching { URI(value) }.getOrNull() ?: return null
    return uri.takeIf {
        it.scheme in setOf("http", "https") && it.host != null && it.rawUserInfo == null &&
            (it.port == -1 || it.port in 1..65535)
    }
}

private val numberLabel = Regex("[0-9]+|0x[0-9a-f]*")
private val encodedDot = Regex("(?i)%2e")

private fun canonicalHost(host: String): String? {
    val name = host.lowercase()
    if (name.startsWith('[')) {
        if ('%' in name) return null // A scoped address is not a portable WebView origin.
        val bytes = runCatching { InetAddress.getByName(name).address }.getOrNull() ?: return null
        val ipv6 = if (bytes.size == 16) bytes else ByteArray(10) + byteArrayOf(-1, -1) + bytes
        val parts = ipv6.asList().chunked(2).map { (hi, lo) -> (hi.toInt() and 255) * 256 + (lo.toInt() and 255) }
        val longest = parts.indices.map { start -> parts.drop(start).takeWhile { it == 0 }.size }
        val length = longest.max()
        val start = longest.indexOf(length)
        fun hex(slice: List<Int>) = slice.joinToString(":") { it.toString(16) }
        return if (length > 1) "[${hex(parts.take(start))}::${hex(parts.drop(start + length))}]" else "[${hex(parts)}]"
    }
    // WebView accepts legacy abbreviated/octal/hex IPv4. Reject them rather than let transports disagree.
    val bare = name.removeSuffix(".")
    if (!numberLabel.matches(bare.substringAfterLast('.'))) return name
    val octets = bare.split('.')
    return bare.takeIf { octets.size == 4 && octets.all { n ->
        n.toIntOrNull()?.let { it in 0..255 && it.toString() == n } == true
    } }
}

internal fun httpOrigin(value: String): String? {
    val uri = httpUrl(value) ?: return null
    val host = canonicalHost(uri.host) ?: return null
    val port = uri.port.takeUnless { it == if (uri.scheme == "https") 443 else 80 } ?: -1
    return "${uri.scheme}://$host" + if (port == -1) "" else ":$port"
}

internal fun normalizeEndpoint(value: String): String {
    val input = value.trim()
    val url = if ("://" in input) input else "http://$input"
    val uri = httpUrl(url)
    val origin = httpOrigin(url)
    require(uri != null && origin != null && uri.rawQuery == null && uri.rawFragment == null) {
        "请输入不带凭据、参数或片段的 HTTP(S) 地址"
    }
    val host = canonicalHost(uri.host)!!.removeSuffix(".")
    val address = if (host.startsWith('[')) InetAddress.getByName(host) else null
    val loopbackV4 = host.startsWith("127.") && host.all { it.isDigit() || it == '.' }
    require(host != "localhost" && !host.endsWith(".localhost") &&
        !loopbackV4 && host != "0.0.0.0" && address?.isLoopbackAddress != true && address?.isAnyLocalAddress != true) {
        "请使用 Host 的局域网或 Tailscale 地址，而非回环地址"
    }
    val path = ArrayDeque<String>()
    URI(uri.toASCIIString()).rawPath.split('/').drop(1).forEach { segment ->
        when (segment.replace(encodedDot, ".")) {
            "." -> Unit
            ".." -> path.removeLastOrNull()
            else -> path.addLast(segment)
        }
    }
    return (origin + "/" + path.joinToString("/")).trimEnd('/')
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
        ?.takeIf { value -> value.length in 1..4096 && value.all {
            it.code in 0x21..0x7e && it !in "\",;\\"
        } }
}

internal fun pairingCookieName(endpoint: String): String? {
    val origin = httpOrigin(endpoint) ?: return null
    val digest = MessageDigest.getInstance("SHA-256").digest(origin.removePrefix("http://").toByteArray())
    return "dsh-auth-" + Base64.getUrlEncoder().withoutPadding().encodeToString(digest)
}

internal fun workspaceUrl(endpoint: String, sessionId: String?): String =
    normalizeEndpoint(endpoint) + "/" + (sessionId?.let { "?dshOpenSession=${URLEncoder.encode(it, "UTF-8")}" } ?: "")
