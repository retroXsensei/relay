package dev.relay.pocket

import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class RelayApiTest {
    private val server = MockWebServer().apply { start() }
    private val base = "http://127.0.0.1:${server.port}"
    private val api = RelayApi(base, "relay_mob_x")
    @After fun stop() = server.shutdown()

    private fun answer(code: Int, body: String) = server.enqueue(MockResponse().setResponseCode(code).setBody(body))
    private fun refusal(code: String) = """{"error":{"code":"$code","message":"No: $code"}}"""

    @Test fun `it pairs without a token and sends it afterwards`() = runBlocking {
        answer(401, refusal("NOT_PAIRED"))
        answer(200, """{"ok":true,"token":"relay_mob_y","deviceId":"d","hostName":"LAPTOP"}""")
        RelayApi(base).run { probe(); assertEquals(Paired("relay_mob_y", "LAPTOP"), pair("123456", "Pixel".repeat(30))) }
        assertEquals("/api/mobile/summary", server.takeRequest().path)
        server.takeRequest().run {
            assertEquals("/api/mobile/pair", path)
            assertEquals(null, getHeader("Authorization"))
            assertTrue(getHeader("Content-Type")!!.startsWith("application/json"))
            assertTrue(body.readUtf8().length < 110)
        }
        answer(200, SUMMARY)
        assertEquals("LAPTOP", api.summary().hostName)
        assertEquals("Bearer relay_mob_x", server.takeRequest().getHeader("Authorization"))
        answer(200, "{}")
        api.resolve("a1", allow = false)
        server.takeRequest().run { assertEquals("/api/mobile/hooks/a1/resolve" to """{"decision":"deny"}""", path to body.readUtf8()) }
    }

    @Test fun `failures say what is wrong, and redirects are not followed`() {
        fun message(call: suspend () -> Unit) = explain(assertThrows(java.io.IOException::class.java) { runBlocking { call() } })
        answer(403, refusal("COMPANION_OFF"))
        assertEquals("No: COMPANION_OFF", message { api.probe() })
        answer(502, "bad gateway")
        assertEquals("Tailscale answers, but Relay is not running on that computer", message { api.summary() })
        answer(200, "<html>")
        assertEquals("That address answers, but not as Relay", message { api.summary() })
        server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "$base/elsewhere"))
        message { api.summary() }
        assertEquals(4, server.requestCount)
        server.shutdown()
        assertEquals("Can't reach laptop — check Tailscale is connected", message { api.summary() })
    }

    @Test fun `the stream rings for events, not for pings, and can be cancelled`() = runBlocking {
        server.enqueue(MockResponse().setHeader("Content-Type", "text/event-stream").setBody(": ping\n\nevent: notice\ndata: {}\n\n: ping\n\nevent: notice\ndata: {}\n\n"))
        val rings = AtomicInteger()
        api.listen({}) { rings.incrementAndGet() }
        assertEquals(2, rings.get())

        server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
        server.enqueue(MockResponse().setBody("event: notice\n".repeat(200)).throttleBody(20, 200, java.util.concurrent.TimeUnit.MILLISECONDS))
        withTimeout(5_000) { // a blocked read must not hold up a switch to another host
            repeat(2) { launch { api.listen({}) {} }.run { delay(300); cancelAndJoin() } }
        }
    }
}
