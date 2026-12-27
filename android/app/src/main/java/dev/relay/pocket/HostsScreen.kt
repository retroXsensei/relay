package dev.relay.pocket

import android.content.ClipboardManager
import android.os.Build
import android.text.format.DateUtils
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch

@Composable
fun HostsScreen(state: HostState, onOpen: (String) -> Unit, onPaired: () -> Unit, onBack: (() -> Unit)?) {
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()), horizontalAlignment = Alignment.CenterHorizontally) {
        Column(Modifier.widthIn(max = 520.dp).fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Row(Modifier.heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                onBack?.let { IconButton(it) { Glyph(R.drawable.ic_back, "Back") } }
                Text(if (state.hosts.isEmpty()) "Pair with Relay" else "Paired computers", Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge)
            }
            state.hosts.forEach { HostRow(it, it.id == state.active?.id, onOpen) }
            if (state.hosts.isNotEmpty()) Text("Add a computer", Modifier.padding(top = 8.dp).semantics { heading() }, style = MaterialTheme.typography.titleMedium)
            PairForm(onPaired)
        }
    }
}

@Composable
private fun HostRow(host: HostProfile, active: Boolean, onOpen: (String) -> Unit) {
    val context = LocalContext.current
    var removing by remember { mutableStateOf(false) }
    Row(
        Modifier.fillMaxWidth().clip(MaterialTheme.shapes.large).background(Panel).border(1.dp, if (active) Cyan.copy(alpha = 0.4f) else Line, MaterialTheme.shapes.large)
            .clickable(onClickLabel = "Open") { onOpen(host.id) }.padding(start = 14.dp, top = 8.dp, bottom = 8.dp, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(host.name + if (active) " · selected" else "", maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(host.baseUrl, color = Dim, fontFamily = FontFamily.Monospace, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text("Connected ${DateUtils.getRelativeTimeSpanString(host.lastConnectedAt)}", color = Dim, fontSize = 12.sp)
        }
        IconButton({ removing = true }) { Glyph(R.drawable.ic_trash, "Remove ${host.name}", Dim) }
    }
    if (removing) AlertDialog(
        onDismissRequest = { removing = false },
        title = { Text("Remove ${host.name}?") },
        text = { Text("This phone forgets its token. To revoke it on the computer as well, open Pocket Companion there.") },
        confirmButton = { TextButton({ context.hosts.remove(host.id) }) { Text("Remove", color = Coral) } },
        dismissButton = { TextButton({ removing = false }) { Text("Cancel") } },
    )
}

@Composable
private fun PairForm(onPaired: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var address by rememberSaveable { mutableStateOf("") }
    var pin by rememberSaveable { mutableStateOf("") }
    var status by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }

    fun paste() {
        val clip = context.getSystemService(ClipboardManager::class.java).primaryClip?.getItemAt(0)?.coerceToText(context)?.toString().orEmpty()
        val link = pairingLinkOf(clip)
        if (link == null) error = "The clipboard has no pairing link. It looks like relay://pair?url=…&pin=…" else {
            address = link.url
            pin = link.pin
            error = null
        }
    }

    fun pair() {
        if (status != null) return
        error = null
        scope.launch {
            try {
                val url = baseUrlOf(address)
                val api = RelayApi(url)
                status = "Looking for Relay…"
                api.probe()
                status = "Pairing…"
                val paired = api.pair(pin, "${Build.MANUFACTURER} ${Build.MODEL}")
                context.hosts.add(url, paired)
                onPaired()
            } catch (e: Exception) {
                error = explain(e)
            } finally {
                status = null
            }
        }
    }

    Text("On your computer, open Relay, then Pocket Companion, and turn it on. It shows the address and a PIN.", color = Dim)
    OutlinedTextField(
        address, { address = it }, Modifier.fillMaxWidth(), label = { Text("Address") }, singleLine = true,
        placeholder = { Text("100.x.y.z:4321 or https://laptop.tailnet.ts.net") },
        supportingText = if (isUnencrypted(address)) ({ Text("Home network address: the connection is not encrypted, so anyone on that network could read it. Tailscale is safer.", color = Amber) }) else null,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false, imeAction = ImeAction.Next),
    )
    OutlinedTextField(
        pin, { pin = it.filter(Char::isDigit).take(6) }, Modifier.fillMaxWidth(), label = { Text("6-digit PIN") }, singleLine = true,
        textStyle = MaterialTheme.typography.titleLarge.copy(fontFamily = FontFamily.Monospace, letterSpacing = 6.sp),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword, imeAction = ImeAction.Done), keyboardActions = KeyboardActions { if (pin.length == 6) pair() },
    )
    error?.let { Text(it, Modifier.semantics { liveRegion = LiveRegionMode.Assertive }, color = Coral) }
    Button(::pair, Modifier.fillMaxWidth().heightIn(min = 48.dp), enabled = status == null && address.isNotBlank() && pin.length == 6, shape = MaterialTheme.shapes.small) { Text(status ?: "Test & Pair") }
    OutlinedButton(::paste, Modifier.fillMaxWidth().heightIn(min = 48.dp), enabled = status == null, shape = MaterialTheme.shapes.small) {
        Glyph(R.drawable.ic_paste)
        Text("Paste Pairing Link", Modifier.padding(start = 8.dp))
    }
}
