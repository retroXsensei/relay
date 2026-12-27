package dev.relay.pocket

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.view.HapticFeedbackConstants
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient

/** `window.RelayAndroid` in the page. Methods run on a thread of the WebView, not on the main one. */
class RelayBridge(private val web: WebView) {
    @JavascriptInterface
    fun haptic(type: String) {
        val modern = Build.VERSION.SDK_INT >= 30
        val effect = when (type) {
            "click" -> HapticFeedbackConstants.VIRTUAL_KEY
            "success", "approve" -> if (modern) HapticFeedbackConstants.CONFIRM else HapticFeedbackConstants.CONTEXT_CLICK
            "error" -> if (modern) HapticFeedbackConstants.REJECT else HapticFeedbackConstants.LONG_PRESS
            else -> return
        }
        web.post { web.performHapticFeedback(effect) }
    }

    @JavascriptInterface
    fun copyText(text: String) {
        web.post { web.context.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Relay", text)) }
    }
}

/** Relay's own phone page. `onFailed` means that it did not load; `onDead` that this WebView is unusable. */
@SuppressLint("SetJavaScriptEnabled", "ViewConstructor", "JavascriptInterface")
class RelayWeb(context: Context, private val host: HostProfile, private val onFailed: () -> Unit, private val onDead: () -> Unit) : WebView(context) {
    init {
        layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT) // otherwise the page's `height: 100%` is nothing
        setBackgroundColor(context.getColor(R.color.obsidian))
        overScrollMode = OVER_SCROLL_NEVER
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
        settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            mediaPlaybackRequiresUserGesture = false // the approval chime has to sound without a tap
        }
        addJavascriptInterface(RelayBridge(this), "RelayAndroid")
        webViewClient = Client()
        load()
    }

    /** The token goes along with the page itself; Relay answers with the cookie that the page's own requests use. */
    fun load() = loadUrl("${host.baseUrl}/", mapOf("Authorization" to "Bearer ${host.token}"))

    private fun isRelay(url: Uri) = "${url.scheme}://${url.encodedAuthority}" == host.baseUrl

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (isRelay(request.url)) return false
            if (request.url.scheme == "https" || request.url.scheme == "http") try {
                context.startActivity(Intent(Intent.ACTION_VIEW, request.url).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            } catch (_: ActivityNotFoundException) {
            }
            return true
        }

        /** Together with HostUrl.kt, this is what keeps cleartext to the one address you paired. */
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
            if (request.url.scheme in listOf("http", "https", "ws", "wss") && !isRelay(request.url)) WebResourceResponse("text/plain", "utf-8", 403, "Blocked", emptyMap(), null) else null

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) onFailed()
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            if (request.isForMainFrame) onFailed()
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            onDead()
            return true
        }
    }
}
