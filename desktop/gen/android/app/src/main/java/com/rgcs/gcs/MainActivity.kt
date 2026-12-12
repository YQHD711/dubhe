package com.rgcs.gcs

import android.content.Intent
import android.os.Bundle
import android.view.ViewGroup
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    immersiveFullscreen()
    // 飞控插着时点「用 rgcs 打开」，启动 intent 里就是 ATTACHED
    UsbSerialBridge.onUsbIntent(this, intent)
    // 飞控重启进 bootloader 时 USB 会重新枚举，靠守护线程自动接回来
    UsbSerialBridge.startWatchdog(this)
  }

  override fun onResume() {
    super.onResume()
    // 从后台回来时系统栏会自己回来，重新收进去（不影响 UsbSerialBridge 的扫描）
    hideSystemBars()
    // 冷启动那条路：飞控早就插着，系统不会再发 ATTACHED，得自己扫一遍
    UsbSerialBridge.autoConnect(this)
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (hasFocus) hideSystemBars()
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    UsbSerialBridge.onUsbIntent(this, intent)
  }

  /**
   * **沉浸式全屏：状态栏与导航条都不占位。**
   *
   * 在此之前这里是给根视图加 systemBars padding：横屏真机上顶栏 25 px、底栏 33 px
   * 被让出去，WebView 的 CSS 视口只剩 317 px（物理 375）。也就是**六分之一的屏
   * 用来看时间和手势条**；而地面站真正需要的是给地图/曲线的每一像素。
   *
   * 现在的行为：
   *   - 系统栏隐藏，内容铺到**物理边缘，包括挖孔那一圈**；
   *   - 从屏幕边缘上滑/下滑可以临时把系统栏呼出（BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE），
   *     所以"想看一眼电量"仍然做得到，只是平时不占地方。
   *
   * 挖孔 insets 也不再让位：横屏时挖孔在左侧，让出来的 34 px 是**整块地图的一列**，
   * 而挖孔本身只是屏幕角落一个小圆点 —— 地图是可拖动的，让它压住那一点没有损失。
   * 地面站宁可"角落被咬一口"也不要"整条边空着"。
   *
   * 为什么不在网页里用 env(safe-area-inset-*)：那是 iOS Safari 的特性，
   * Android WebView 一律返回 0，写了也白写。
   */
  private fun immersiveFullscreen() {
    WindowCompat.setDecorFitsSystemWindows(window, false)
    hideSystemBars()

    // 视图 padding 归零：不认 insets，内容直接铺到物理边缘
    val root = findViewById<ViewGroup>(android.R.id.content)
    root.setPadding(0, 0, 0, 0)
  }

  /** 单独立出来：onResume / onWindowFocusChanged 都要再收一次 */
  private fun hideSystemBars() {
    val controller = WindowInsetsControllerCompat(window, window.decorView)
    controller.hide(WindowInsetsCompat.Type.systemBars())
    controller.systemBarsBehavior =
      WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
  }
}
