package dev.relay.pocket

import java.io.IOException
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONException
import org.json.JSONObject

/** Relay answered, and said no. `code` is null when the answer did not come from Relay itself. */
class RelayException(val status: Int, val code: String?, message: String) : IOException(message)

data class Paired(val token: String, val hostName: String)

private const val MAX_ANSWER = 256 * 1024L
private val JSON = "application/json".toMediaType()

/** Redirects are off: a token must never follow one to another host. */
private val client = OkHttpClient.Builder().connectTimeout(6, TimeUnit.SECONDS).callTimeout(12, TimeUnit.SECONDS).followRedirects(false).followSslRedirects(false).build()

/** The daemon writes a line every 25 seconds, so a longer silence means the connection is dead. */
private val streamClient = client.newBuilder().callTimeout(0, TimeUnit.SECONDS).readTimeout(75, TimeUnit.SECONDS).build()

class RelayApi(private val baseUrl: String, private val token: String? = null) {
    constructor(host: HostProfile) : this(host.baseUrl, host.token)

    private fun request(path: String) = Request.Builder().url(baseUrl + path).apply { token?.let { header("Authorization", "Bearer $it") } }

    private suspend fun send(request: Request): String = client.newCall(request).await().use { response ->
        val text = withContext(Dispatchers.IO) { response.peekBody(MAX_ANSWER).string() }
        if (response.isSuccessful) return text
        val error = runCatching { JSONObject(text).getJSONObject("error") }.getOrNull()
        throw RelayException(response.code, error?.optString("code"), error?.optString("message") ?: when (response.code) {
            502, 503, 504 -> "Tailscale answers, but Relay is not running on that computer"
            else -> "That address answers (${response.code}), but not as Relay"
        })
    }

    private suspend fun post(path: String, vararg body: Pair<String, String>) = send(request(path).post(JSONObject(body.toMap()).toString().toRequestBody(JSON)).build())

    /** Asks without a token. Relay's refusal proves that it is Relay, and costs no PIN. */
    suspend fun probe() {
        try {
            send(Request.Builder().url("$baseUrl/api/mobile/summary").build())
        } catch (e: RelayException) {
            if (e.code == "NOT_PAIRED") return
            throw e
        }
        throw RelayException(200, null, "That address answers, but not as Pocket Companion")
    }

    suspend fun pair(pin: String, deviceName: String): Paired = try {
        JSONObject(post("/api/mobile/pair", "pin" to pin, "deviceName" to deviceName.take(60))).let { Paired(it.getString("token"), it.getString("hostName")) }
    } catch (e: RelayException) {
        throw if (e.code == "NOT_PAIRED") RelayException(e.status, e.code, "This Relay is too old for the app. Restart Relay on your computer, then try again.") else e
    }

    suspend fun summary(): Summary = try {
        summaryOf(send(request("/api/mobile/summary").build()))
    } catch (e: JSONException) {
        throw RelayException(200, null, "That address answers, but not as Relay")
    }

    suspend fun resolve(approvalId: String, allow: Boolean) {
        post("/api/mobile/hooks/$approvalId/resolve", "decision" to if (allow) "allow" else "deny")
    }

    suspend fun queue(action: String, workspaceId: String) {
        post("/api/mobile/queue/action", "action" to action, "workspaceId" to workspaceId)
    }

    /** Holds the event stream open and calls back for every notice. Returns, or throws, only when the stream ends. */
    suspend fun listen(onOpen: () -> Unit, onNotice: () -> Unit) {
        val call = streamClient.newCall(request("/api/events?topics=notice").build())
        call.await().use { response ->
            if (!response.isSuccessful) throw RelayException(response.code, null, "No event stream (${response.code})")
            onOpen()
            coroutineScope {
                // A blocked read does not notice cancellation; closing the connection under it does the job.
                val closer = launch(start = CoroutineStart.UNDISPATCHED) { try { awaitCancellation() } finally { call.cancel() } }
                withContext(Dispatchers.IO) {
                    try {
                        val lines = response.body!!.source()
                        while (true) if ((lines.readUtf8Line() ?: break).startsWith("event:")) onNotice()
                    } catch (e: IOException) {
                        ensureActive() // closing it ourselves is a cancellation, not a failure
                        throw e
                    }
                }
                closer.cancel()
            }
        }
    }
}

private suspend fun Call.await(): Response = suspendCancellableCoroutine { waiting ->
    waiting.invokeOnCancellation { cancel() }
    enqueue(object : Callback {
        override fun onResponse(call: Call, response: Response) = waiting.resume(response) { _, late, _ -> late.close() }
        override fun onFailure(call: Call, e: IOException) = waiting.resumeWithException(e)
    })
}

/** What to tell someone when a request fails. */
fun explain(error: Throwable): String = when (error) {
    is CancellationException -> throw error
    is RelayException -> error.message!!
    is UnknownHostException -> "Can't find that address. Check that Tailscale is connected on this phone."
    is SSLException -> "The HTTPS certificate of that address is not valid"
    is IOException -> "Can't reach laptop — check Tailscale is connected"
    else -> error.message ?: "Something went wrong"
}
