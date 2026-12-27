package dev.relay.pocket

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/** Everything this app puts in the notification shade. */
object Notices {
    const val STATUS_ID = 1
    private const val APPROVAL_ID = 2
    private const val UPDATE_ID = 3
    private const val STOPPED_ID = 4
    private const val URGENT = "relay_urgent"
    private const val UPDATES = "relay_updates"
    private const val STATUS = "relay_status"

    private val Context.manager get() = getSystemService(NotificationManager::class.java)

    fun allowed(context: Context) =
        (Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) && context.manager.areNotificationsEnabled()

    fun createChannels(context: Context) = context.manager.createNotificationChannels(listOf(
        NotificationChannel(URGENT, "Permission requests", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "Claude is waiting for you to approve or deny something"
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 180, 120, 180)
        },
        NotificationChannel(UPDATES, "Queue updates", NotificationManager.IMPORTANCE_DEFAULT).apply { description = "A step or a queue finished or failed" },
        NotificationChannel(STATUS, "Watchdog status", NotificationManager.IMPORTANCE_LOW).apply {
            description = "Shown while the watchdog is on"
            setShowBadge(false)
        },
    ))

    private fun open(context: Context) = PendingIntent.getActivity(context, 0, Intent(context, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)

    private fun builder(context: Context, channel: String) = NotificationCompat.Builder(context, channel)
        .setSmallIcon(R.drawable.ic_stat_relay).setColor(0xFF45D6E6.toInt()).setContentIntent(open(context))

    fun status(context: Context, title: String, text: String): Notification = builder(context, STATUS)
        .setContentTitle(title).setContentText(text).setOngoing(true).setSilent(true).setShowWhen(false)
        .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE).build()

    fun updateStatus(context: Context, title: String, text: String) = context.manager.notify(STATUS_ID, status(context, title, text))

    /** `outcome` replaces the buttons while an answer is under way; `trouble` explains why they are still there. */
    fun approval(context: Context, host: HostProfile, request: Approval, outcome: String? = null, trouble: String? = null) {
        val builder = builder(context, URGENT)
            .setContentTitle("Approve ${request.tool}?")
            .setContentText(outcome ?: trouble ?: request.command)
            .setStyle(NotificationCompat.BigTextStyle().bigText(listOfNotNull(outcome ?: trouble, request.command.ifEmpty { "Open Relay to see the request" }, request.step).joinToString("\n")))
            .setSubText(host.name)
            .setGroup(request.id) // on its own, so that Android does not bundle it with updates and hide the buttons
            .setCategory(NotificationCompat.CATEGORY_CALL).setPriority(NotificationCompat.PRIORITY_HIGH)
            .setOnlyAlertOnce(true)
        if (outcome == null) {
            builder.addAction(answer(context, host, request, false))
            builder.addAction(answer(context, host, request, true))
        }
        context.manager.notify(request.id, APPROVAL_ID, builder.build())
    }

    private fun answer(context: Context, host: HostProfile, request: Approval, allow: Boolean): NotificationCompat.Action {
        val intent = ApprovalReceiver.intent(context, host, request, allow).setData(Uri.parse("relay-answer:${request.id}/$allow")) // makes each PendingIntent its own
        val pending = PendingIntent.getBroadcast(context, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        return NotificationCompat.Action.Builder(0, if (allow) "Approve" else "Deny", pending)
            // Approving runs a command on the computer, so a locked phone asks for the fingerprint first (Android 12+). Denying is always safe.
            .setAuthenticationRequired(allow).build()
    }

    fun clearApproval(context: Context, id: String) = context.manager.cancel(id, APPROVAL_ID)

    /** Requests that are on screen, also those of a watchdog that has been restarted since. */
    fun shownApprovals(context: Context): Set<String> = context.manager.activeNotifications.filter { it.id == APPROVAL_ID }.mapNotNull { it.tag }.toSet()

    fun event(context: Context, host: HostProfile, event: RelayEvent) {
        val title = when (event.type) {
            "step-done" -> "Finished: ${event.title}"
            "step-failed" -> "Failed: ${event.title}"
            "queue-done" -> "Queue complete: ${event.title}"
            else -> "Queue ended with failures: ${event.title}"
        }
        context.manager.notify("${host.id}/${event.id}", UPDATE_ID, builder(context, UPDATES).setContentTitle(title)
            .setContentText(event.body.ifEmpty { host.name }).setSubText(host.name).setGroup(UPDATES).setAutoCancel(true).build())
    }

    fun stopped(context: Context, text: String) = context.manager.notify(STOPPED_ID, builder(context, UPDATES).setContentTitle("Relay Watchdog stopped").setContentText(text).setAutoCancel(true).build())
}
