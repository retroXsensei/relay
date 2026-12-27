package dev.relay.pocket

import android.graphics.Color
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.LocalContentColor
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.lifecycle.compose.collectAsStateWithLifecycle

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge(SystemBarStyle.dark(Color.TRANSPARENT), SystemBarStyle.dark(Color.TRANSPARENT))
        setContent {
            RelayTheme {
                CompositionLocalProvider(LocalContentColor provides Ink) {
                    Box(Modifier.fillMaxSize().background(Obsidian).windowInsetsPadding(WindowInsets.safeDrawing)) {
                        val state by hosts.state.collectAsStateWithLifecycle()
                        var managing by rememberSaveable { mutableStateOf(false) }
                        val host = state.active
                        if (host == null || managing) {
                            BackHandler(host != null) { managing = false }
                            HostsScreen(state, onOpen = { hosts.select(it); managing = false }, onPaired = { managing = false }, onBack = if (host == null) null else ({ managing = false }))
                        } else {
                            // A new token (paired again) is a new session, so the page starts over too.
                            key(host.id, host.token) { RemoteScreen(host, state, onManage = { managing = true }, onLeave = { finish() }) }
                        }
                    }
                }
            }
        }
    }

    override fun onStart() {
        super.onStart()
        if (hosts.state.value.watchdog) RelayMonitorService.start(this) // Android or a restart of the phone may have ended it
    }
}
