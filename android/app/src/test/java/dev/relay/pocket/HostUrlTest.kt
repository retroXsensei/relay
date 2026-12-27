package dev.relay.pocket

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class HostUrlTest {
    @Test fun `addresses are completed and cleaned`() {
        for ((typed, url) in mapOf(
            "100.101.2.3" to "http://100.101.2.3:4321",
            " 100.101.2.3:5000/ " to "http://100.101.2.3:5000",
            "http://192.168.0.5:4321/#pair=123456" to "http://192.168.0.5:4321",
            "laptop.tail1234.ts.net" to "https://laptop.tail1234.ts.net",
            "https://Laptop.tail1234.ts.net:8443/x?y" to "https://laptop.tail1234.ts.net:8443",
        )) assertEquals(url, baseUrlOf(typed))
    }

    @Test fun `cleartext never leaves tailscale and private networks`() {
        for (bad in listOf("http://example.com", "http://8.8.8.8:4321", "8.8.8.8", "http://100.63.255.255", "http://100.128.0.1", "http://172.32.0.1", "http://192.169.0.1", "http://010.0.0.1", "http://10.0.0.1.evil.com", "http://10.0.0.1@evil.com", "http://laptop.tail1234.ts.net", "http://laptop", "ftp://10.0.0.1", "javascript:alert(1)", "")) {
            assertThrows(bad, IllegalArgumentException::class.java) { baseUrlOf(bad) }
        }
        for (ok in listOf("100.64.0.0", "100.127.255.255", "10.0.0.1", "172.16.0.1", "172.31.0.1", "192.168.1.1")) assertTrue(ok, allowsCleartext(ok))
        assertTrue(isUnencrypted("192.168.1.1"))
        assertFalse(isUnencrypted("100.64.0.1") || isUnencrypted("https://a.b.ts.net") || isUnencrypted("nonsense here"))
    }

    @Test fun `both kinds of pairing link are read`() {
        val link = PairingLink("http://100.64.0.7:4321", "012345")
        assertEquals(link, pairingLinkOf("relay://pair?url=http%3A%2F%2F100.64.0.7%3A4321&pin=012345\n"))
        assertEquals(link, pairingLinkOf("http://100.64.0.7:4321/#pair=012345"))
        assertEquals("https://laptop.tail1234.ts.net", pairingLinkOf("relay://pair?url=https://laptop.tail1234.ts.net&pin=012345")?.url)
        for (bad in listOf("", "hello", "relay://pair?pin=012345", "relay://pair?url=http://evil.com&pin=012345", "relay://pair?url=http://100.64.0.7&pin=12345", "http://100.64.0.7:4321/")) assertNull(bad, pairingLinkOf(bad))
    }
}
