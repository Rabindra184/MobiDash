package dev.xenon.spike.vpnshaping

import android.app.Service
import android.content.Intent
import android.os.IBinder

/**
 * The VPN service is guarded by BIND_VPN_SERVICE, which adb's shell lacks on Android 10 (measured:
 * "Requires permission android.permission.BIND_VPN_SERVICE"). This unguarded service only
 * forwards the extras to it from inside the app.
 */
class ControlService : Service() {
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Started with `am start-foreground-service`, so it must go foreground itself.
        val nm = getSystemService(android.app.NotificationManager::class.java)
        nm.createNotificationChannel(android.app.NotificationChannel("spike", "spike", android.app.NotificationManager.IMPORTANCE_LOW))
        startForeground(2, android.app.Notification.Builder(this, "spike").setContentTitle("Xenon VPN spike")
            .setSmallIcon(android.R.drawable.ic_dialog_info).build())
        val fwd = Intent(this, ShapingVpnService::class.java)
        intent?.extras?.let { fwd.putExtras(it) }
        startForegroundService(fwd)
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        return START_NOT_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
