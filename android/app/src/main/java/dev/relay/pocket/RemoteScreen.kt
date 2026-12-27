package dev.relay.pocket

import android.Manifest
import android.content.Intent
import android.os.Build
import android.provider.Settings
import android.text.format.DateUtils
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.IconButton
import androidx.compose.material3.IconToggleButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import java.io.IOException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private enum class Link(val label: String, val color: Color) {
    Connecting("Connecting", Amber), Connected("Connected", Emerald), Reconnecting("Reconnecting", Amber), Offline("Offline", Coral), SignedOut("Signed out", Coral),
}

private const val WHILE_OPEN = 5_000L
private const val TRIES_BEFORE_OFFLINE = 3

@Composable
fun RemoteScreen(host: HostProfile, state: HostState, onManage: () -> Unit, onLeave: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val api = remember { RelayApi(host) }
    var link by remember { mutableStateOf(Link.Connecting) }
    var trouble by remember { mutableStateOf("") }
    var summary by remember { mutableStateOf<Summary?>(null) }
    var web by remember { mutableStateOf<RelayWeb?>(null) }
    var opened by remember { mutableStateOf(false) } // the page is created after the first answer, so it never shows a browser error
    var pageFailed by remember { mutableStateOf(false) }
    var lives by remember { mutableIntStateOf(0) }
    var attempt by remember { mutableIntStateOf(0) }
    var controls by remember { mutableStateOf(false) }
    var switching by remember { mutableStateOf(false) }
    var leaving by remember { mutableStateOf(false) }

    LaunchedEffect(attempt) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            var failures = 0
            while (true) {
                try {
                    summary = api.summary()
                    failures = 0
                    if (link != Link.Connected) context.hosts.connected(host.id)
                    if (pageFailed) web?.load()
                    pageFailed = false
                    link = Link.Connected
                    opened = true
                } catch (e: IOException) {
                    trouble = explain(e)
                    link = when {
                        (e as? RelayException)?.status == 401 -> Link.SignedOut
                        link == Link.Offline || ++failures >= TRIES_BEFORE_OFFLINE || !opened -> Link.Offline
                        else -> Link.Reconnecting
                    }
                }
                if (link == Link.Offline) pageFailed = true // after a gap its stream may be dead, and a browser does not always reopen one
                if (link == Link.SignedOut) break
                delay(if (link == Link.Reconnecting) 1_500 else WHILE_OPEN)
            }
        }
    }

    BackHandler { web?.takeIf { it.canGoBack() && link == Link.Connected }?.goBack() ?: run { leaving = true } }

    Column(Modifier.fillMaxSize()) {
        TopBar(host, state, link, switching, onSwitching = { switching = it }, onManage = onManage, onControls = { controls = true })
        HorizontalDivider(color = Line)
        Box(Modifier.weight(1f).fillMaxWidth()) {
            if (opened) key(lives) {
                AndroidView(
                    factory = { RelayWeb(it, host, onFailed = { pageFailed = true }, onDead = { lives++ }).also { page -> web = page } },
                    modifier = Modifier.fillMaxSize(),
                    onRelease = { it.destroy(); if (web === it) web = null },
                )
            }
            when {
                link == Link.SignedOut -> Card("This phone was signed out", "Pair it again with a new PIN from Pocket Companion on your computer.", "Pair again", onManage)
                link == Link.Offline -> Card(if ("Tailscale" in trouble) "No connection" else "Relay did not answer", trouble, "Retry") { link = Link.Connecting; attempt++ }
                !opened || pageFailed -> Box(Modifier.fillMaxSize().background(Obsidian), Alignment.Center) { Text("Connecting to ${host.name}…", color = Dim) }
            }
        }
    }

    if (controls) Controls(
        summary, connected = link == Link.Connected, api, onClose = { controls = false },
        onDone = { attempt++ },
        onRefresh = { controls = false; if (link == Link.Connected) web?.load(); attempt++ },
        onSwitch = { controls = false; switching = true }, onManage = onManage,
    )
    if (leaving) AlertDialog(
        onDismissRequest = { leaving = false },
        title = { Text("Close Relay Pocket?") },
        text = { Text(if (state.watchdog) "The watchdog keeps running and will notify you." else "The watchdog is off, so you will not hear about permission requests.") },
        confirmButton = { TextButton(onLeave) { Text("Close") } },
        dismissButton = { TextButton({ leaving = false }) { Text("Stay") } },
    )
}

@Composable
private fun TopBar(host: HostProfile, state: HostState, link: Link, switching: Boolean, onSwitching: (Boolean) -> Unit, onManage: () -> Unit, onControls: () -> Unit) {
    val context = LocalContext.current
    Row(Modifier.fillMaxWidth().background(Obsidian).padding(horizontal = 8.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.weight(1f)) {
            Row(
                Modifier.clip(MaterialTheme.shapes.small).background(Panel).clickable(onClickLabel = "Switch computer") { onSwitching(true) }.heightIn(min = 48.dp).padding(horizontal = 12.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(Modifier.size(8.dp).clip(CircleShape).background(link.color))
                Column(Modifier.weight(1f, fill = false)) {
                    Text(host.name, fontSize = 14.sp, lineHeight = 18.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(link.label, Modifier.semantics { liveRegion = LiveRegionMode.Polite }, color = Dim, fontSize = 11.sp, lineHeight = 14.sp)
                }
                Glyph(R.drawable.ic_chevron, tint = Dim)
            }
            DropdownMenu(switching, { onSwitching(false) }) {
                state.hosts.forEach { other ->
                    DropdownMenuItem({ Text(other.name + if (other.id == host.id) " · selected" else "") }, { onSwitching(false); context.hosts.select(other.id) }, leadingIcon = { Glyph(R.drawable.ic_computer, tint = if (other.id == host.id) Cyan else Dim) })
                }
                HorizontalDivider(color = Line)
                DropdownMenuItem({ Text("Manage paired hosts") }, { onSwitching(false); onManage() })
            }
        }
        WatchdogToggle(state.watchdog)
        IconButton(onControls, Modifier.size(48.dp)) { Glyph(R.drawable.ic_controls, "Quick controls") }
    }
}

@Composable
private fun WatchdogToggle(on: Boolean) {
    val context = LocalContext.current
    var refused by remember { mutableStateOf(false) }
    fun turnOn() {
        if (!Notices.allowed(context)) { refused = true; return }
        context.hosts.setWatchdog(true)
        RelayMonitorService.start(context)
    }
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { turnOn() }
    IconToggleButton(on, { wanted ->
        if (!wanted) {
            context.hosts.setWatchdog(false)
            RelayMonitorService.stop(context)
        } else if (Build.VERSION.SDK_INT >= 33 && !Notices.allowed(context)) ask.launch(Manifest.permission.POST_NOTIFICATIONS) else turnOn()
    }, Modifier.size(48.dp)) { Glyph(if (on) R.drawable.ic_bell else R.drawable.ic_bell_off, "Background watchdog", if (on) Emerald else Dim) }
    if (refused) AlertDialog(
        onDismissRequest = { refused = false },
        title = { Text("Notifications are off") },
        text = { Text("The watchdog can only reach you through notifications. Allow them for Relay Pocket in Android's settings, then turn it on again.") },
        confirmButton = { TextButton({ refused = false; context.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)) }) { Text("Open settings") } },
        dismissButton = { TextButton({ refused = false }) { Text("Not now") } },
    )
}

@Composable
private fun Card(title: String, text: String, action: String, onAction: () -> Unit) = Box(Modifier.fillMaxSize().background(Obsidian).clickable(enabled = false) {}, Alignment.Center) {
    Column(Modifier.widthIn(max = 420.dp).padding(24.dp), Arrangement.spacedBy(12.dp), Alignment.CenterHorizontally) {
        Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge)
        Text(text, Modifier.semantics { liveRegion = LiveRegionMode.Polite }, color = Dim, textAlign = TextAlign.Center)
        Button(onAction, Modifier.heightIn(min = 48.dp), shape = MaterialTheme.shapes.small) { Text(action) }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun Controls(summary: Summary?, connected: Boolean, api: RelayApi, onClose: () -> Unit, onDone: () -> Unit, onRefresh: () -> Unit, onSwitch: () -> Unit, onManage: () -> Unit) {
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var sure by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val runner = summary?.runner
    val space = summary?.space
    val canPause = runner?.status in listOf("running", "cooldown", "delay")
    val canResume = runner?.status in listOf("idle", "paused", "cooldown", "delay")

    fun act(action: String) {
        val id = space?.id ?: return
        scope.launch {
            busy = true
            error = null
            try {
                api.queue(action, id)
                onDone()
            } catch (e: IOException) {
                error = explain(e)
            } finally {
                busy = false
                sure = false
            }
        }
    }

    ModalBottomSheet(onClose, containerColor = Panel) {
        Column(Modifier.padding(start = 20.dp, end = 20.dp, bottom = 12.dp), Arrangement.spacedBy(12.dp)) {
            Text(space?.name ?: "No space", Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium)
            if (runner != null) Text(listOfNotNull(runner.describe(), space?.branch, if (runner.active) DateUtils.formatElapsedTime(runner.elapsedMs / 1000) else null).joinToString(" · "), color = Dim)
            error?.let { Text(it, Modifier.semantics { liveRegion = LiveRegionMode.Assertive }, color = Coral) }
            val ready = connected && !busy && space != null
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                val action = Modifier.weight(1f).heightIn(min = 48.dp)
                if (canResume) OutlinedButton({ act("start") }, action, ready, MaterialTheme.shapes.small) { Glyph(R.drawable.ic_play); Text(if (runner?.active == true) "Resume" else "Run Queue", Modifier.padding(start = 6.dp)) }
                else OutlinedButton({ act("pause") }, action, ready && canPause, MaterialTheme.shapes.small) { Glyph(R.drawable.ic_pause); Text("Pause Queue", Modifier.padding(start = 6.dp)) }
                OutlinedButton({ if (sure) act("abort") else sure = true }, action, ready && runner?.active == true, MaterialTheme.shapes.small) {
                    val tint = if (ready && runner?.active == true) Coral else Dim
                    Glyph(R.drawable.ic_stop, tint = tint)
                    Text(if (sure) "Tap to confirm" else "Abort Run", Modifier.padding(start = 6.dp), color = tint)
                }
            }
        }
        HorizontalDivider(color = Line)
        SheetRow(R.drawable.ic_refresh, "Refresh", onRefresh)
        SheetRow(R.drawable.ic_swap, "Switch Host", onSwitch)
        SheetRow(R.drawable.ic_computer, "Manage Paired Hosts", onManage)
        Spacer(Modifier.size(12.dp))
    }
}

@Composable
private fun SheetRow(@DrawableRes icon: Int, text: String, onClick: () -> Unit) =
    Row(Modifier.fillMaxWidth().clickable(onClick = onClick).heightIn(min = 52.dp).padding(horizontal = 20.dp), Arrangement.spacedBy(14.dp), Alignment.CenterVertically) {
        Glyph(icon, tint = Dim)
        Text(text)
    }
