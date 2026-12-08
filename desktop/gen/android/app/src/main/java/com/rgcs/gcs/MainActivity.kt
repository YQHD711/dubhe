package com.rgcs.gcs

import android.content.Intent
import android.os.Bundle
import android.view.ViewGroup
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    applySystemBarsPadding()
    // 飞控插着时点「用 rgcs 打开」，启动 intent 里就是 ATTACHED
    UsbSerialBridge.onUsbIntent(this, intent)
  }

  override fun onResume() {
    super.onResume()
    // 冷启动那条路：飞控早就插着，系统不会再发 ATTACHED，得自己扫一遍
    UsbSerialBridge.autoConnect(this)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    UsbSerialBridge.onUsbIntent(this, intent)
  }

  /**
   * Android 15/16 强制 edge-to-edge：不处理 insets 的话，顶栏会钻到状态栏
   * （刘海、下拉通知栏）下面，**看得见但点不到**。
   *
   * 为什么不在网页里用 env(safe-area-inset-*)：那是 iOS Safari 的特性，
   * Android WebView 一律返回 0，写了也白写 —— 只能在这边把内容区让出来。
   */
  private fun applySystemBarsPadding() {
    val root = findViewById<ViewGroup>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      )
      view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      insets
    }
  }
}
