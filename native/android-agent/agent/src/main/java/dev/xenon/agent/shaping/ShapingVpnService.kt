package dev.xenon.agent.shaping

import android.content.Intent
import android.net.VpnService
import android.os.ParcelFileDescriptor

/** M0 stub: establishes a VPN routing only 198.18.0.0/15 for the app and the agent, and holds it. */
class ShapingVpnService : VpnService() {
    @Volatile private var pfd: ParcelFileDescriptor? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            startForeground(ShapingControlService.NOTIFICATION_VPN, ShapingControlService.notification(this, "Xenon network shaping"))
        } catch (_: Exception) {
        }
        val req = Shaping.pending.getAndSet(null)
        if (req == null || Shaping.service != null) {
            if (Shaping.service == null) {
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
            return START_NOT_STICKY
        }
        if (ShapingControlService.anyVpn(this)) {
            Shaping.set("refused", "vpn_present")
            stopSelf()
            return START_NOT_STICKY
        }
        if (prepare(this) != null) {
            Shaping.set("refused", "no_consent")
            stopSelf()
            return START_NOT_STICKY
        }
        val fd = Builder().setSession("xenon-shaping").setMtu(1500)
            .addAddress("198.18.0.2", 32)
            .addRoute("198.18.0.0", 15)
            .addAllowedApplication(req.app)
            .addAllowedApplication(packageName)
            .establish()
        if (fd == null) {
            Shaping.set("refused", "no_consent")
            stopSelf()
            return START_NOT_STICKY
        }
        pfd = fd
        Shaping.service = this
        Shaping.set("shaped")
        return START_NOT_STICKY
    }

    fun reshape(shape: Shape, profile: String) {
        Shaping.shape = shape.label()
        if (profile.isNotEmpty()) Shaping.profile = profile
    }

    fun stats(): String = ""

    fun stopShaping(state: String) {
        pfd?.close()
        pfd = null
        Shaping.service = null
        Shaping.set(state)
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onRevoke() {
        stopShaping("revoked")
    }
}
