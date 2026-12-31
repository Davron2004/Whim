package com.whim.webview

import android.webkit.WebSettings
import androidx.webkit.WebViewCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.WritableMap
import com.facebook.react.module.annotations.ReactModule
import com.whim.tone.NativeWhimWebViewSpec

/**
 * WhimWebView — which WebView this phone would run a mini-app in, asked before one is created
 * (`src/host/launcher/webview-floor.ts` compares it with the oldest one Whim allows).
 *
 * `provider` asks Android's WebView update service for the package in use: no WebView code is loaded.
 * `WebViewCompat` covers Android 7, which has the service but no public call for it. `userAgent` loads
 * the provider's code (no renderer, no WebView), for a phone maker's build whose version name isn't
 * Chromium's. The spec class is generated into `com.whim.tone`, the codegen `javaPackageName` of
 * every in-app spec.
 */
@ReactModule(name = WhimWebViewModule.NAME)
class WhimWebViewModule(reactContext: ReactApplicationContext) : NativeWhimWebViewSpec(reactContext) {

  override fun getName(): String = NAME

  override fun provider(): WritableMap? {
    val info = try {
      WebViewCompat.getCurrentWebViewPackage(reactApplicationContext)
    } catch (_: RuntimeException) {
      null
    } ?: return null
    return Arguments.createMap().apply {
      putString("packageName", info.packageName)
      putString("versionName", info.versionName ?: "")
    }
  }

  override fun userAgent(): String? =
    try {
      WebSettings.getDefaultUserAgent(reactApplicationContext)
    } catch (_: RuntimeException) {
      // No WebView installed, or its library didn't load (both are RuntimeExceptions on every version).
      null
    }

  companion object {
    const val NAME = "WhimWebView"
  }
}
