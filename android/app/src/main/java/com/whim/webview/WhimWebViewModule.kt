package com.whim.webview

import android.view.Choreographer
import android.view.ViewGroup
import android.webkit.WebSettings
import androidx.webkit.WebViewCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.bridge.WritableMap
import com.facebook.react.module.annotations.ReactModule
import com.facebook.react.uimanager.UIManagerHelper
import com.whim.tone.NativeWhimWebViewSpec
import java.lang.ref.WeakReference

/**
 * WhimWebView — which WebView this phone would run a mini-app in, asked before one is created
 * (`src/host/launcher/webview-floor.ts` compares it with the oldest one Whim allows).
 *
 * `provider` asks Android's WebView update service for the package in use: no WebView code is loaded.
 * `WebViewCompat` covers Android 7, which has the service but no public call for it. `userAgent` loads
 * the provider's code (no renderer, no WebView), for a phone maker's build whose version name isn't
 * Chromium's. The spec class is generated into `com.whim.tone`, the codegen `javaPackageName` of
 * every in-app spec.
 *
 * `setFocusBlocked` keeps a hardware keyboard's or D-pad's focus out of the WebView that waits unseen
 * for the next app (#198): it works on the plain view around it, never on the WebView or its manager.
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

  /** The views blocked now, by tag, and `null` for one still to be found. UI thread only. Letting focus
   *  in again goes through the view kept here, not its tag: React Native may have dropped the view by
   *  then, and reuses it for another screen, whose fields a block left behind would keep from typing. */
  private val blockedViews = HashMap<Int, WeakReference<ViewGroup>?>()

  override fun setFocusBlocked(viewTag: Double, blocked: Boolean) {
    val tag = viewTag.toInt()
    UiThreadUtil.runOnUiThread {
      if (blocked) {
        blockedViews[tag] = null
        block(tag, ATTACH_FRAMES)
      } else {
        // Before descendants is a ViewGroup's own default.
        blockedViews.remove(tag)?.get()?.descendantFocusability = ViewGroup.FOCUS_BEFORE_DESCENDANTS
      }
    }
  }

  /** The view may be mounted a frame or more after JavaScript asked. */
  private fun block(tag: Int, framesLeft: Int) {
    if (!blockedViews.containsKey(tag) || blockedViews[tag] != null) return
    val view = try {
      UIManagerHelper.getUIManagerForReactTag(reactApplicationContext, tag)?.resolveView(tag) as? ViewGroup
    } catch (_: RuntimeException) {
      null
    }
    if (view != null) {
      view.descendantFocusability = ViewGroup.FOCUS_BLOCK_DESCENDANTS
      blockedViews[tag] = WeakReference(view)
    } else if (framesLeft > 0) {
      Choreographer.getInstance().postFrameCallback { block(tag, framesLeft - 1) }
    } else {
      blockedViews.remove(tag)
    }
  }

  companion object {
    const val NAME = "WhimWebView"
    private const val ATTACH_FRAMES = 60
  }
}
