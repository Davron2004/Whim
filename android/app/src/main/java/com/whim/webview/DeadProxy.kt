package com.whim.webview

import android.content.Context
import android.util.Log
import androidx.core.content.ContextCompat
import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import androidx.webkit.WebViewFeature

/**
 * sandbox-egress (decision #92): blockNetworkLoads does not reach `<link rel="preconnect">`, which
 * resolves a host the page names and opens a socket to it. With a fixed proxy and no direct
 * fallback, every WebView connection goes to the proxy instead, and nothing can listen on
 * loopback port 1 without root. The override covers the whole process; no Whim WebView uses the
 * network, and React Native's own networking does not go through it.
 *
 * Android applies the override asynchronously, so [whenApplied] holds a page back until the
 * platform confirms it. Where the platform can't do it, `ready` never runs and no page loads: the
 * launch ends on the app error surface, as iOS does without its rule list.
 */
internal object DeadProxy {
  private const val TAG = "WhimNetworkDeny"
  private const val NOWHERE = "127.0.0.1:1"

  private var requested = false
  private var applied = false
  private val waiting = mutableListOf<() -> Unit>()

  /** Main thread only, like every WebView call. */
  fun whenApplied(context: Context, ready: () -> Unit) {
    if (applied) {
      ready()
      return
    }
    waiting += ready
    if (requested) return
    requested = true
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
      Log.e(TAG, "this WebView has no proxy override; no page will load")
      return
    }
    val config = ProxyConfig.Builder().addProxyRule(NOWHERE).removeImplicitRules().build()
    ProxyController.getInstance().setProxyOverride(config, ContextCompat.getMainExecutor(context)) {
      applied = true
      waiting.forEach { it() }
      waiting.clear()
    }
  }
}
