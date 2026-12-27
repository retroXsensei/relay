package dev.relay.pocket

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import java.io.IOException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Watches the selected computer while the app is closed. An open event stream says that something happened, and the
 * summary says what; a poll that slows down while nothing happens covers what the stream does not announce.
 */
class RelayMonitorService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private var watching: Job? = null
    /** Rung by the stream, or when the network is back. */
    private val look = Channel<Unit>(Channel.CONFLATED)
    private val reconnect = Channel<Unit>(Channel.CONFLATED)
    private val awake by lazy { getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "relay:watchdog").apply { setReferenceCounted(false) } }
    @Volatile private var streaming = false
    private var shown: Pair<String, String>? = null

    private val network = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            reconnect.trySend(Unit)
            look.trySend(Unit)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            val notice = Notices.status(this, "Relay Watchdog", "Connecting…")
            ServiceCompat.startForeground(this, Notices.STATUS_ID, notice, if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0)
        } catch (e: IllegalStateException) { // Android refuses some restarts from the background; opening the app starts it again
            Log.w("Relay", "Watchdog could not start", e)
            stopSelf()
            return START_NOT_STICKY
        }
        shown = null
        if (watching == null) {
            getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(network)
            watching = scope.launch {
                hosts.state.map { it.active?.copy(lastConnectedAt = 0) }.distinctUntilChanged().collectLatest { host -> if (host == null) stop() else watch(host) }
            }
        } else look.trySend(Unit)
        return START_STICKY
    }

    private suspend fun watch(host: HostProfile) = coroutineScope {
        val api = RelayApi(host)
        val asked = mutableSetOf<String>()
        streaming = false
        Notices.shownApprovals(this@RelayMonitorService).forEach { Notices.clearApproval(this@RelayMonitorService, it) } // of another host, or of an earlier life
        launch { stream(api) }
        var quiet = 0
        var failures = 0
        while (true) {
            var wait: Long
            try {
                val summary = api.summary()
                failures = 0
                quiet = if (summary.runner.active || summary.approvals.isNotEmpty()) 0 else quiet + 1
                announce(host, summary, asked)
                show("Relay Watchdog · Connected to ${host.name}", summary.runner.describe())
                wait = pollSeconds(summary, quiet - 1, streaming)
            } catch (e: IOException) {
                if ((e as? RelayException)?.status == 401) {
                    Notices.stopped(this@RelayMonitorService, "${host.name} signed this phone out. Open Relay to pair again.")
                    stop()
                    return@coroutineScope
                }
                show("Relay Watchdog · Reconnecting to ${host.name}", explain(e))
                wait = retrySeconds(++failures)
            }
            if (awake.isHeld) awake.release()
            withTimeoutOrNull(wait * 1000) { look.receive() }
        }
    }

    private suspend fun stream(api: RelayApi) {
        var failures = 0
        while (true) {
            try {
                api.listen(onOpen = { failures = 0; streaming = true; look.trySend(Unit) }) {
                    awake.acquire(15_000) // the packet woke the phone for a moment; stay up until the summary is in
                    look.trySend(Unit)
                }
            } catch (_: IOException) {
                // the summary loop reports trouble; this one only has to come back
            }
            streaming = false
            look.trySend(Unit) // without the stream the last wait, chosen with it, is far too long
            withTimeoutOrNull(retrySeconds(++failures) * 1000) { reconnect.receive() }
        }
    }

    private fun announce(host: HostProfile, summary: Summary, asked: MutableSet<String>) {
        val open = summary.approvals.map { it.id }.toSet()
        summary.approvals.filter { asked.add(it.id) }.forEach { Notices.approval(this, host, it) }
        (asked - open).forEach { Notices.clearApproval(this, it) }
        asked.retainAll(open)

        val last = hosts.lastNews(host.id)
        newsIn(summary.events, last).forEach { Notices.event(this, host, it) }
        val newest = summary.events.maxOfOrNull { it.ts } ?: 0
        if (last == null || newest > last) hosts.setLastNews(host.id, newest)
    }

    private fun show(title: String, text: String) {
        if (shown == title to text) return
        shown = title to text
        Notices.updateStatus(this, title, text)
    }

    /** Also turns the switch off, so the app does not bring the watchdog back by itself. */
    private fun stop() {
        hosts.setWatchdog(false)
        stopSelf()
    }

    override fun onDestroy() {
        if (watching != null) getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(network)
        scope.cancel()
        Notices.shownApprovals(this).forEach { Notices.clearApproval(this, it) } // nobody is left to take them down
        if (awake.isHeld) awake.release()
        super.onDestroy()
    }

    companion object {
        fun start(context: Context) = ContextCompat.startForegroundService(context, Intent(context, RelayMonitorService::class.java))
        fun stop(context: Context) = context.stopService(Intent(context, RelayMonitorService::class.java))
    }
}
