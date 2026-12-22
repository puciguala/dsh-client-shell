package local.dsh.client

import android.Manifest
import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.net.Uri
import android.os.Build
import android.provider.Settings
import org.json.JSONObject
import java.io.File
import java.util.UUID

internal data class Target(val hostId: String, val sessionId: String?) {
    fun valid() = hostId.isNotBlank() && hostId.length <= 128 &&
        (sessionId == null || (sessionId.isNotEmpty() && sessionId.toByteArray().size <= 128))
}

class DshApplication : Application() {
    internal lateinit var core: Core
        private set
    internal var activity: MainActivity? = null
    private lateinit var notifications: NotificationManager
    // An immutable PendingIntent retains this private token across process death; the launcher is public.
    private val clickToken by lazy {
        val prefs = getSharedPreferences("notification-click", MODE_PRIVATE)
        prefs.getString("token", null) ?: UUID.randomUUID().toString().also {
            prefs.edit().putString("token", it).apply()
        }
    }
    internal var pendingTest: JSONObject? = null
        private set

    override fun onCreate() {
        super.onCreate()
        notifications = getSystemService(NotificationManager::class.java)
        notifications.createNotificationChannel(
            NotificationChannel(SILENT, "DSH 静音通知", NotificationManager.IMPORTANCE_LOW).apply {
                setSound(null, null)
                enableVibration(false)
            }
        )
        notifications.createNotificationChannel(
            NotificationChannel(AUDIBLE, "DSH 有声通知", NotificationManager.IMPORTANCE_DEFAULT).apply {
                setSound(Settings.System.DEFAULT_NOTIFICATION_URI, AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION).build())
            }
        )
        // This is Tauri's Android app_data_dir, not filesDir; reuse state and WebView's default cookie profile.
        core = Core(File(dataDir, "state.json"), ::event)
    }

    private fun event(name: String, payload: Any) {
        if (name != "notification") {
            activity?.emit(name, payload)
            return
        }
        val info = payload as? JSONObject ?: return
        val message = info.optJSONObject("event") ?: return
        if (!notifications.areNotificationsEnabled()) {
            if (message.string("type") == "needs-attention" && message.opt("test") == true) {
                if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    pendingTest = info
                    activity?.requestNotificationPermission()
                } else report("系统未允许 DSH Client 发送通知")
            }
            return
        }
        showNotification(info)
    }

    internal fun finishPermission(granted: Boolean) {
        val test = pendingTest ?: return
        pendingTest = null
        if (granted && notifications.areNotificationsEnabled()) showNotification(test)
        else report("系统未允许 DSH Client 发送通知")
    }

    private fun showNotification(info: JSONObject) {
        val host = info.optJSONObject("host") ?: return
        val message = info.optJSONObject("event") ?: return
        val hostId = host.string("hostId") ?: return
        val title = "${host.string("displayName") ?: host.string("hostName") ?: "DSH"} · ${message.string("sessionTitle") ?: "DSH"}"
        val fallback = if (message.string("type") == "round-finished") "这一轮已结束。" else "这个会话需要处理。"
        val body = message.string("summary") ?: fallback
        val channel = if (message.opt("sound") == false) SILENT else AUDIBLE
        val tag = UUID.randomUUID().toString()
        if (notifications.getNotificationChannel(channel)?.importance == NotificationManager.IMPORTANCE_NONE) {
            report("系统通知设置已停用此 DSH 通知类别")
            return
        }
        val notification = Notification.Builder(this, channel)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title.take(512))
            .setContentText(body.take(4096))
            .setStyle(Notification.BigTextStyle().bigText(body.take(4096)))
            .setAutoCancel(true)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
        val target = Target(hostId, message.string("sessionId"))
        if (target.sessionId != null && target.valid()) {
            val intent = Intent(this, MainActivity::class.java).apply {
                action = OPEN_SESSION
                data = Uri.parse("dsh-notification://local.dsh.client/$tag")
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
                putExtra("token", clickToken)
                putExtra("hostId", target.hostId)
                putExtra("sessionId", target.sessionId)
            }
            notification.setContentIntent(PendingIntent.getActivity(this, 0, intent,
                PendingIntent.FLAG_ONE_SHOT or PendingIntent.FLAG_IMMUTABLE))
        }
        try { notifications.notify(tag, 0, notification.build()) }
        catch (_: SecurityException) { report("系统未允许 DSH Client 发送通知") }
    }

    internal fun clicked(intent: Intent): Target? {
        if (intent.action != OPEN_SESSION || intent.getStringExtra("token") != clickToken) return null
        val host = intent.getStringExtra("hostId") ?: return null
        val session = intent.getStringExtra("sessionId") ?: return null
        return Target(host, session).takeIf(Target::valid)
    }

    private fun report(message: String) { activity?.emit("notification-error", message) }

    private companion object {
        const val OPEN_SESSION = "local.dsh.client.OPEN_SESSION"
        // Keep the existing Android channel IDs so an in-place upgrade honors system settings.
        const val SILENT = "dsh-silent"
        const val AUDIBLE = "default"
    }
}
