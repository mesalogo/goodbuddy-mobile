package expo.modules.goodbuddynode

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/** Explicit foreground read only. No persistent identity, network, wake lock or shell. */
class NodeObservationModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("GoodBuddyNodeObservation")
    AsyncFunction("observe") {
      check(appContext.currentActivity?.hasWindowFocus() == true) { "Foreground required" }
      val context = requireNotNull(appContext.reactContext)
      val began = SystemClock.elapsedRealtime()
      val battery = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
      val level = battery?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
      val scale = battery?.getIntExtra(BatteryManager.EXTRA_SCALE, -1) ?: -1
      val plugged = battery?.getIntExtra(BatteryManager.EXTRA_PLUGGED, -1) ?: -1
      val source = when (plugged) {
        0 -> "none"
        BatteryManager.BATTERY_PLUGGED_AC -> "ac"
        BatteryManager.BATTERY_PLUGGED_USB -> "usb"
        BatteryManager.BATTERY_PLUGGED_WIRELESS -> "wireless"
        else -> null
      }
      val interactive = (context.getSystemService(Context.POWER_SERVICE) as? PowerManager)?.isInteractive
      val ended = SystemClock.elapsedRealtime()
      mapOf(
        "observedAtMs" to System.currentTimeMillis(),
        "elapsedRealtimeMs" to ended,
        "sampleDurationMs" to (ended - began),
        "androidApi" to Build.VERSION.SDK_INT,
        "model" to Build.MODEL,
        "batteryPercent" to if (scale > 0 && level in 0..scale) level * 100.0 / scale else null,
        "powerSource" to source,
        "interactive" to interactive
      )
    }.runOnQueue(Queues.MAIN)
  }
}
