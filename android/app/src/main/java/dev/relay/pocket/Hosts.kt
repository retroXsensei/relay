package dev.relay.pocket

import android.content.Context
import android.content.SharedPreferences
import android.util.Log
import androidx.core.content.edit
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import java.util.UUID
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONArray
import org.json.JSONObject

data class HostProfile(val id: String, val name: String, val baseUrl: String, val token: String, val lastConnectedAt: Long)
data class HostState(val hosts: List<HostProfile> = emptyList(), val activeId: String? = null, val watchdog: Boolean = false) {
    val active get() = hosts.find { it.id == activeId } ?: hosts.firstOrNull()
}

/** Paired computers and their tokens, encrypted with a key held by the Android Keystore. */
class Hosts(context: Context) {
    private val prefs = open(context)
    private val flow = MutableStateFlow(read())
    val state = flow.asStateFlow()

    private fun read() = HostState(
        JSONArray(prefs.getString("hosts", "[]")).let { list ->
            List(list.length()) { i -> list.getJSONObject(i).run { HostProfile(getString("id"), getString("name"), getString("baseUrl"), getString("token"), getLong("lastConnectedAt")) } }
        },
        prefs.getString("active", null),
        prefs.getBoolean("watchdog", false),
    )

    @Synchronized
    private fun change(change: (HostState) -> HostState) {
        val next = change(flow.value)
        prefs.edit {
            putString("hosts", JSONArray(next.hosts.map { JSONObject(mapOf("id" to it.id, "name" to it.name, "baseUrl" to it.baseUrl, "token" to it.token, "lastConnectedAt" to it.lastConnectedAt)) }).toString())
            putString("active", next.activeId)
            putBoolean("watchdog", next.watchdog)
        }
        flow.value = next
    }

    /** Pairing the same address again replaces its old token. */
    fun add(baseUrl: String, paired: Paired) = change { old ->
        val id = old.hosts.find { it.baseUrl == baseUrl }?.id ?: UUID.randomUUID().toString()
        old.copy(hosts = old.hosts.filter { it.id != id } + HostProfile(id, paired.hostName, baseUrl, paired.token, System.currentTimeMillis()), activeId = id)
    }

    fun remove(id: String) = change { old -> old.copy(hosts = old.hosts.filter { it.id != id }) }
    fun select(id: String) = change { it.copy(activeId = id) }
    fun connected(id: String) = change { old -> old.copy(hosts = old.hosts.map { if (it.id == id) it.copy(lastConnectedAt = System.currentTimeMillis()) else it }) }

    fun setWatchdog(on: Boolean) {
        if (on) prefs.edit { flow.value.hosts.forEach { remove("news.${it.id}") } } // what happened while it was off is not news
        change { it.copy(watchdog = on) }
    }

    /** The time of the last event the watchdog has dealt with, on the computer's clock. */
    fun lastNews(id: String): Long? = if (prefs.contains("news.$id")) prefs.getLong("news.$id", 0) else null
    fun setLastNews(id: String, ts: Long) = prefs.edit { putLong("news.$id", ts) }

    @Suppress("DEPRECATION") // still maintained for security fixes, and the platform has no replacement
    private fun open(context: Context): SharedPreferences {
        fun create() = EncryptedSharedPreferences.create(
            context, "relay", MasterKey.Builder(context).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build(),
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV, EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
        )
        return try {
            create()
        } catch (e: Exception) {
            Log.w("Relay", "Saved hosts cannot be decrypted any more; starting without them", e) // the Keystore lost its key: pairing again is the only way
            context.deleteSharedPreferences("relay")
            create()
        }
    }
}
