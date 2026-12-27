package dev.relay.pocket

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

const val SUMMARY = """{"hostName":"LAPTOP","uptimeSeconds":9,"activeWorkspace":{"id":"w1","name":"Relay","branch":null},
"runner":{"active":true,"activeStepName":"Build","status":"running","elapsedMs":4000,"progress":{"done":2,"total":7}},
"pendingApprovals":[{"id":"a1","toolName":"Bash","commandPreview":"rm x","stepName":"Build","createdAt":5}],
"recentEvents":[{"id":"9","type":"step-failed","title":"Two","body":"exit 1","ts":9},{"id":"8","type":"limited","title":"Quota","body":"","ts":8},{"id":"7","type":"step-done","title":"One","body":"","ts":7}]}"""

class SummaryTest {
    private val busy = summaryOf(SUMMARY)
    private val calm = busy.copy(approvals = emptyList(), runner = busy.runner.copy(active = false, status = "idle"))

    @Test fun `a summary is read, and null stays null`() {
        assertEquals("LAPTOP", busy.hostName)
        assertNull(busy.space!!.branch)
        assertEquals("Running Build · 2/7", busy.runner.describe())
        assertEquals(Approval("a1", "Bash", "rm x", "Build"), busy.approvals.single())
        assertNull(summaryOf(SUMMARY.replace("""{"id":"w1","name":"Relay","branch":null}""", "null")).space)
    }

    @Test fun `it looks often while something waits, and rarely when nothing happens`() {
        assertEquals(5, pollSeconds(busy, 0, true))
        assertEquals(15, pollSeconds(busy.copy(approvals = emptyList()), 0, true))
        assertEquals(listOf(30L, 60L, 120L, 240L, 300L, 300L), (0..5).map { pollSeconds(calm, it, true) })
        assertEquals("well inside the two minutes a request waits", 45, pollSeconds(calm, 99, false))
        assertEquals(listOf(2L, 4L, 8L, 16L, 32L, 60L, 60L), (1..7).map(::retrySeconds))
    }

    @Test fun `only new results are announced, oldest first`() {
        assertEquals(emptyList<RelayEvent>(), newsIn(busy.events, null))
        assertEquals(listOf("One", "Two"), newsIn(busy.events, 0).map { it.title })
        assertEquals(listOf("Two"), newsIn(busy.events, 7).map { it.title })
        assertEquals(emptyList<RelayEvent>(), newsIn(busy.events, 9))
    }
}
