package dev.relay.pocket

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

private const val RELAY_PORT = 4321
private val IPV4 = Regex("""(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})""")

private fun octets(host: String): List<Int>? =
    IPV4.matchEntire(host)?.groupValues?.drop(1)?.map(String::toInt)?.takeIf { all -> all.all { it <= 255 } }

/** 100.64.0.0/10, the range Tailscale assigns. Traffic to it is encrypted by Tailscale itself. */
fun isTailscaleIp(host: String) = octets(host)?.let { (a, b) -> a == 100 && b in 64..127 } ?: false

private fun isHomeIp(host: String) =
    octets(host)?.let { (a, b) -> a == 10 || (a == 172 && b in 16..31) || (a == 192 && b == 168) } ?: false

/** The only hosts this app talks to without HTTPS. */
fun allowsCleartext(host: String) = isTailscaleIp(host) || isHomeIp(host)

/** Plain HTTP on a home network: allowed, but anyone on that network could read it. */
fun isUnencrypted(input: String) = runCatching { baseUrlOf(input) }.getOrNull()?.toHttpUrlOrNull()?.let { !it.isHttps && !isTailscaleIp(it.host) } ?: false

/** Turns what someone typed or pasted into `scheme://host[:port]`. @throws IllegalArgumentException with a message for them */
fun baseUrlOf(input: String): String {
    val typed = input.trim()
    require(typed.isNotEmpty()) { "Enter the address of your computer" }
    val withScheme = if ("://" in typed) typed else if (octets(typed.substringBefore('/').substringBefore(':')) != null) "http://$typed" else "https://$typed"
    val url = requireNotNull(withScheme.toHttpUrlOrNull()?.takeIf { it.username.isEmpty() && it.password.isEmpty() }) { "That is not a web address" }
    if (url.isHttps) return "https://${url.host}" + if (url.port == 443) "" else ":${url.port}"
    require(!url.host.endsWith(".ts.net")) { "Use https:// for a ts.net address" }
    require(allowsCleartext(url.host)) { "http:// works only with a Tailscale address (100.x.y.z) or a home network address. Use https:// for anything else." }
    return "http://${url.host}:${if (url.port == 80) RELAY_PORT else url.port}"
}

data class PairingLink(val url: String, val pin: String)

/** Reads `relay://pair?url=…&pin=…`, and the `http://…/#pair=…` link inside the QR code. */
fun pairingLinkOf(text: String): PairingLink? {
    val link = text.trim()
    val (url, pin) = if (link.startsWith("relay://pair?")) {
        val query = "https://link.invalid/?${link.substringAfter('?')}".toHttpUrlOrNull() ?: return null
        query.queryParameter("url") to query.queryParameter("pin")
    } else {
        link.substringBefore('#') to link.substringAfter("#pair=", "")
    }
    if (url == null || pin == null || !Regex("""\d{6}""").matches(pin)) return null
    return runCatching { PairingLink(baseUrlOf(url), pin) }.getOrNull()
}
