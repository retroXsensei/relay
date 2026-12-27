package dev.relay.pocket

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout

/** Approve and Deny in the notification. Android gives a receiver about ten seconds. */
class ApprovalReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val host = context.hosts.state.value.hosts.find { it.id == intent.getStringExtra("host") }
        val request = Approval(intent.getStringExtra("id") ?: return, intent.getStringExtra("tool").orEmpty(), intent.getStringExtra("command").orEmpty(), intent.getStringExtra("step").orEmpty())
        if (host == null) return Notices.clearApproval(context, request.id)
        val allow = intent.getBooleanExtra("allow", false)
        val pending = goAsync()
        Notices.approval(context, host, request, outcome = if (allow) "Approving…" else "Denying…")
        CoroutineScope(Dispatchers.IO).launch {
            try {
                withTimeout(9_000) { RelayApi(host).resolve(request.id, allow) }
                Notices.clearApproval(context, request.id)
            } catch (e: Exception) {
                if ((e as? RelayException)?.code == "APPROVAL_GONE") Notices.approval(context, host, request, outcome = "Already answered, or expired")
                else Notices.approval(context, host, request, trouble = "Not sent. ${(e as? RelayException)?.message ?: "Can't reach ${host.name}."} Try again:")
            } finally {
                pending.finish()
            }
        }
    }

    companion object {
        fun intent(context: Context, host: HostProfile, request: Approval, allow: Boolean): Intent = Intent(context, ApprovalReceiver::class.java)
            .putExtra("host", host.id).putExtra("id", request.id).putExtra("tool", request.tool).putExtra("command", request.command).putExtra("step", request.step).putExtra("allow", allow)
    }
}
