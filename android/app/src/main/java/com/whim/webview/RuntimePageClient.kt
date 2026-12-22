package com.whim.webview

import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import com.reactnativecommunity.webview.RNCWebViewClient

/**
 * sandbox-egress (decision #92): answers the main frame's request for [PAGE_URL] with the HTML React
 * Native handed the WebView, so the page arrives as a response and can carry a header.
 *
 * `Connection-Allowlist: ()` tells Chromium that the document and every document it creates may
 * connect nowhere. It is the only thing that stops `<link rel="dns-prefetch">` (no CSP directive,
 * `x-dns-prefetch-control` or WebView setting does), it also covers preconnect and WebRTC, and page
 * code can't loosen it. Enforced from WebView 153; an older one ignores it, and the other layers stay.
 *
 * `Content-Security-Policy: sandbox allow-scripts` keeps the page's origin opaque, as it was when the
 * HTML loaded without an address. The mini-app frame takes capability answers only from such a parent
 * (syscall.js): without this every app runs, and none can save or load anything.
 */
internal class RuntimePageClient : RNCWebViewClient() {
  /** Written on the main thread, read by WebView's request thread. */
  @Volatile var html: String? = null

  override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
    val page = html
    if (page == null || !request.isForMainFrame || request.url.toString() != PAGE_URL) {
      return super.shouldInterceptRequest(view, request)
    }
    return WebResourceResponse("text/html", "utf-8", 200, "OK", HEADERS, page.byteInputStream())
  }

  companion object {
    /**
     * Never resolved: the request is answered here (`.invalid` can't exist, RFC 2606). `http`, not
     * `https`, so the page stays an insecure context and gains none of the APIs reserved for secure ones.
     */
    const val PAGE_URL = "http://whim-runtime.invalid/" // NOSONAR - never sent over a network, and https would add APIs (see above)
    private val HEADERS = mapOf(
      "Connection-Allowlist" to "()",
      "Content-Security-Policy" to "sandbox allow-scripts",
      "Cache-Control" to "no-store",
    )
  }
}
