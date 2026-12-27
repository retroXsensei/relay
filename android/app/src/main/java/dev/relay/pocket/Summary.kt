package dev.relay.pocket

import org.json.JSONArray
import org.json.JSONObject

data class Space(val id: String, val name: String, val branch: String?)
data class RunnerState(val active: Boolean, val step: String?, val status: String, val elapsedMs: Long, val done: Int, val total: Int)
data class Approval(val id: String, val tool: String, val command: String, val step: String)
data class RelayEvent(val id: String, val type: String, val title: String, val body: String, val ts: Long)
data class Summary(val hostName: String, val space: Space?, val runner: RunnerState, val approvals: List<Approval>, val events: List<RelayEvent>)

/** `optString` turns JSON null into the word "null". */
private fun JSONObject.textOrNull(key: String) = if (isNull(key)) null else getString(key)
private fun <T> JSONArray.map(read: (JSONObject) -> T) = List(length()) { read(getJSONObject(it)) }

/** @throws org.json.JSONException when the answer is not a summary */
fun summaryOf(json: String): Summary {
    val root = JSONObject(json)
    val runner = root.getJSONObject("runner")
    val progress = runner.getJSONObject("progress")
    return Summary(
        hostName = root.getString("hostName"),
        space = root.optJSONObject("activeWorkspace")?.let { Space(it.getString("id"), it.getString("name"), it.textOrNull("branch")) },
        runner = RunnerState(runner.getBoolean("active"), runner.textOrNull("activeStepName"), runner.getString("status"), runner.getLong("elapsedMs"), progress.getInt("done"), progress.getInt("total")),
        approvals = root.getJSONArray("pendingApprovals").map { Approval(it.getString("id"), it.getString("toolName"), it.getString("commandPreview"), it.getString("stepName")) },
        events = root.getJSONArray("recentEvents").map { RelayEvent(it.getString("id"), it.getString("type"), it.getString("title"), it.getString("body"), it.getLong("ts")) },
    )
}

/** One line for the status notification and the controls sheet. */
fun RunnerState.describe(): String {
    val progress = if (total > 0) " · $done/$total" else ""
    return when (status) {
        "idle" -> "Queue is idle"
        "running" -> "Running ${step ?: "the queue"}$progress"
        "pausing" -> "Pausing after ${step ?: "this step"}$progress"
        "paused" -> "Paused$progress"
        "blocked" -> "Stopped: ${step ?: "a step"} failed$progress"
        "cooldown" -> "Waiting for the usage limit to reset$progress"
        "delay" -> "Scheduled to start"
        else -> status
    }
}

/* ── how often the watchdog looks ── */

/**
 * Seconds until the next look. Events arrive over the open stream by themselves, so this is only for what it does not
 * announce, and gets rarer while nothing happens. Without the stream it is all there is, and requests expire after two minutes.
 */
fun pollSeconds(summary: Summary, quietRounds: Int, streaming: Boolean): Long = when {
    summary.approvals.isNotEmpty() -> 5
    summary.runner.active && summary.runner.status in listOf("running", "pausing") -> 15
    else -> (30L shl quietRounds.coerceIn(0, 4)).coerceAtMost(if (streaming) 300 else 45)
}

/** Seconds to wait after `failures` failed connections in a row: 2, 4, 8 … 60. */
fun retrySeconds(failures: Int): Long = (1L shl failures.coerceIn(1, 6)).coerceAtMost(60)

private val ANNOUNCED = setOf("step-done", "step-failed", "queue-done", "queue-failed")

/** Events to announce, oldest first. On the first look (`lastTs` is null) everything is old news. */
fun newsIn(events: List<RelayEvent>, lastTs: Long?): List<RelayEvent> =
    if (lastTs == null) emptyList() else events.filter { it.ts > lastTs && it.type in ANNOUNCED }.sortedBy { it.ts }
