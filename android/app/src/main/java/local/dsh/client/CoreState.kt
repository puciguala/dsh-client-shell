package local.dsh.client

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.file.Files
import java.nio.file.NoSuchFileException
import java.nio.file.StandardCopyOption
import java.util.UUID

internal fun JSONObject.string(name: String): String? = opt(name) as? String

internal fun json(vararg entries: Pair<String, Any?>) = JSONObject().apply {
    entries.forEach { (key, value) -> put(key, value ?: JSONObject.NULL) }
}

internal fun JSONObject.optionalString(name: String): String? = if (isNull(name)) null else requiredString(name)
internal fun JSONObject.requiredString(name: String): String = string(name) ?: invalidArgs()
internal fun JSONObject.requiredBoolean(name: String): Boolean = opt(name) as? Boolean ?: invalidArgs()
private fun invalidArgs(): Nothing = error("核心请求参数无效")

internal fun now() = (System.currentTimeMillis() / 1000).toString()

internal data class SavedEndpoint(val url: String, val source: String, val lastVerifiedAt: String?) {
    fun toJson() = json("url" to url, "source" to source, "lastVerifiedAt" to lastVerifiedAt)

    val priority get() = when (source) {
        "lan" -> 0
        "manual" -> 1
        "tailscale" -> 2
        else -> 3
    }
}

internal data class SavedHost(
    val hostId: String,
    val hostName: String,
    val endpoints: List<SavedEndpoint>,
    val protocolVersion: Int,
    val tcpPort: Int,
    val displayName: String? = null,
    val clientName: String = "",
    val lastSeen: String? = null,
    val lastUsedAt: String? = null,
    val online: Boolean = false,
    val lastError: String? = null,
) {
    fun toJson() = json(
        "hostId" to hostId, "hostName" to hostName, "displayName" to displayName,
        "endpoint" to endpoints.firstOrNull()?.url.orEmpty(), "source" to endpoints.firstOrNull()?.source.orEmpty(),
        "endpoints" to JSONArray(endpoints.map(SavedEndpoint::toJson)), "protocolVersion" to protocolVersion,
        "tcpPort" to tcpPort, "online" to online, "lastSeen" to lastSeen, "lastUsedAt" to lastUsedAt,
        "lastError" to lastError, "clientName" to clientName,
    )

    fun merge(incoming: SavedHost): SavedHost {
        val byUrl = endpoints.associateByTo(linkedMapOf(), SavedEndpoint::url)
        for (endpoint in incoming.endpoints) {
            val old = byUrl[endpoint.url]
            byUrl[endpoint.url] = if (old == null) endpoint else SavedEndpoint(endpoint.url,
                if (endpoint.priority < old.priority) endpoint.source else old.source,
                endpoint.lastVerifiedAt ?: old.lastVerifiedAt)
        }
        val verified = incoming.endpoints.any { it.lastVerifiedAt != null }
        return copy(
            hostName = if (verified) incoming.hostName else hostName,
            endpoints = byUrl.values.sortedBy(SavedEndpoint::priority),
            displayName = incoming.displayName ?: displayName, lastSeen = incoming.lastSeen,
        )
    }

    companion object {
        fun fromDiscovery(candidate: HostCandidate): SavedHost {
            val host = candidate.host
            return SavedHost(host.hostId, host.hostName,
                listOf(SavedEndpoint(normalizeEndpoint(candidate.endpoint), candidate.source, if (candidate.verified) now() else null)),
                host.protocolVersion, host.tcpPort, lastSeen = now())
        }

        fun fromJson(obj: JSONObject): SavedHost {
            val endpoints = if (obj.isNull("endpoints")) {
                // Older state may only have the primary route; it still needs Host verification.
                listOfNotNull(obj.optionalString("endpoint")?.let { SavedEndpoint(it, obj.optionalString("source") ?: "manual", null) })
            } else {
                val list = obj.getJSONArray("endpoints")
                (0 until list.length()).map { n ->
                    val item = list.getJSONObject(n)
                    SavedEndpoint(item.requiredString("url"), item.requiredString("source"), item.optionalString("lastVerifiedAt"))
                }
            }.mapNotNull { item ->
                runCatching { item.copy(url = normalizeEndpoint(item.url)) }.getOrNull()
            }.distinctBy(SavedEndpoint::url).sortedBy(SavedEndpoint::priority)
            return SavedHost(obj.requiredString("hostId"), obj.requiredString("hostName"), endpoints,
                obj.opt("protocolVersion") as? Int ?: invalidArgs(), obj.opt("tcpPort") as? Int ?: invalidArgs(),
                obj.optionalString("displayName"), obj.requiredString("clientName"),
                obj.optionalString("lastSeen"), obj.optionalString("lastUsedAt"))
        }
    }
}

internal data class ClientPreferences(
    val closeToTray: Boolean = false,
    val autoCheckUpdates: Boolean = false,
    val reopenLastHost: Boolean = false,
) {
    fun toJson() = json("closeToTray" to closeToTray, "autoCheckUpdates" to autoCheckUpdates, "reopenLastHost" to reopenLastHost)

    companion object {
        fun fromJson(data: JSONObject, optional: Boolean = false) = ClientPreferences(
            if (optional && !data.has("closeToTray")) false else data.requiredBoolean("closeToTray"),
            if (optional && !data.has("autoCheckUpdates")) false else data.requiredBoolean("autoCheckUpdates"),
            if (optional && !data.has("reopenLastHost")) false else data.requiredBoolean("reopenLastHost"),
        )
    }
}

internal data class SavedState(
    val clientId: String,
    val clientName: String,
    val hosts: List<SavedHost> = emptyList(),
    val preferences: ClientPreferences = ClientPreferences(),
    val lastHostId: String? = null,
    val tailscaleName: String = DEFAULT_TAILSCALE_NAME,
) {
    fun host(id: String) = hosts.firstOrNull { it.hostId == id }

    fun withHost(host: SavedHost) = copy(hosts = if (this.host(host.hostId) == null) hosts + host else
        hosts.map { if (it.hostId == host.hostId) host else it })

    fun withMergedHost(host: SavedHost) = withHost(this.host(host.hostId)?.merge(host) ?: host)

    fun hostsJson() = JSONArray(hosts.map(SavedHost::toJson))
    fun identityJson() = json("clientId" to clientId, "clientName" to clientName)
    fun preferencesJson() = preferences.toJson().put("clientId", clientId).put("clientName", clientName)
        .put("lastHostId", lastHostId ?: JSONObject.NULL)
    fun toJson() = identityJson().put("hosts", hostsJson()).put("preferences", preferences.toJson())
        .put("lastHostId", lastHostId ?: JSONObject.NULL).put("tailscaleName", tailscaleName)
}

internal class CoreStore(private val path: File) {
    @Volatile var state = load()
        private set

    @Synchronized fun update(change: (SavedState) -> SavedState): SavedState {
        val next = change(state)
        if (next != state) {
            write(next)
            state = next
        }
        return state
    }

    @Synchronized fun updateStatus(hostId: String, online: Boolean, error: String?): JSONObject? {
        val host = state.host(hostId) ?: return null
        if (host.online == online && host.lastError == error) return null
        state = state.withHost(host.copy(online = online, lastError = error))
        return json("hostId" to hostId, "online" to online, "lastError" to error)
    }

    private fun load(): SavedState {
        val text = try {
            Files.newBufferedReader(path.toPath()).use { it.readText() }
        } catch (_: NoSuchFileException) {
            val id = UUID.randomUUID().toString()
            return SavedState(id, clientName("", id)).also(::write)
        }
        return try {
            val obj = JSONObject(text)
            val id = obj.requiredString("clientId")
            val name = obj.requiredString("clientName")
            val hosts = obj.getJSONArray("hosts")
            val preferences = if (obj.isNull("preferences")) ClientPreferences() else
                ClientPreferences.fromJson(obj.getJSONObject("preferences"), optional = true)
            require(id.isNotBlank())
            SavedState(id, if (name.isBlank() || name == "未命名设备 · Tauri") clientName("", id) else name,
                (0 until hosts.length()).map { SavedHost.fromJson(hosts.getJSONObject(it)) },
                preferences, obj.optionalString("lastHostId"), normalizeTailscaleName(obj.optionalString("tailscaleName").orEmpty()))
        } catch (failure: Exception) {
            throw IllegalStateException("无法读取连接管理数据", failure)
        }
    }

    private fun write(next: SavedState) {
        Files.createDirectories(path.parentFile!!.toPath())
        val temp = File.createTempFile("state-", ".tmp", path.parentFile)
        try {
            temp.outputStream().use { stream ->
                stream.write(next.toJson().toString(2).toByteArray())
                stream.fd.sync()
            }
            Files.move(temp.toPath(), path.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        } finally {
            temp.delete()
        }
    }
}

internal fun clientName(input: String, id: String): String {
    val name = input.trim()
    if (name.isEmpty()) return "Android 的 DSH Client ${id.takeLast(6)}"
    return name.substring(0, name.offsetByCodePoints(0, name.codePointCount(0, name.length).coerceAtMost(128)))
}

internal fun displayName(input: String?): String? = input?.trim()?.takeIf(String::isNotEmpty)?.also { name ->
    require(name.none(Char::isISOControl) && name.codePointCount(0, name.length) <= 128) { "显示名称不能含有控制字符或超过 128 字" }
}
