package com.opsifier.appswitcher

import android.app.Activity
import android.os.Build
import android.view.WindowManager
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Keeps what the app shows out of Android's app switcher. Android pictures the app as it leaves,
 * before anything drawn from JavaScript could cover it, so the system itself has to be told.
 */
class AppSwitcherModule : Module() {
  private var hidden = false

  override fun definition() = ModuleDefinition {
    Name("OpsifierAppSwitcher")

    AsyncFunction("setHidden") { hide: Boolean ->
      hidden = hide
      tellAndroid(appContext.throwingActivity)
    }.runOnQueue(Queues.MAIN)

    // Android may have made the window again since.
    OnActivityEntersForeground {
      appContext.currentActivity?.let { tellAndroid(it) }
    }
  }

  private fun tellAndroid(activity: Activity) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      activity.setRecentsScreenshotEnabled(!hidden)
    } else if (hidden) {
      // The only way before Android 13, which refuses screenshots too.
      activity.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
    } else {
      activity.window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
    }
  }
}
