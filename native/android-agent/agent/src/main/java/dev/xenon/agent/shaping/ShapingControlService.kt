package dev.xenon.agent.shaping

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.AppOpsManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.VpnService
import android.os.Build
import android.os.IBinder
import android.os.Process

/**
 * The Node's way in (ADR-0049). Exported, but guarded by INTERACT_ACROSS_USERS_FULL, which the
 * shell holds and no ordinary app can get, so only `adb shell am start-foreground-service` starts
 * it:
 *
 *   am start-foreground-service -n dev.xenon.agent/.shaping.ShapingControlService \
 *     --es op start --es app <pkg> --es profile 3G --ei up 330 --ei down 780 --ei latency 100
 *
 * `op` is `start`, `shape` (new figures for the running VPN, no re-establish) or `stop`. Results
 * are read from [ShapingStatusProvider]. The VPN service itself is guarded by BIND_VPN_SERVICE,
 * which the shell lacks on Android 10, so this service hands the request over in-process.
 */
class ShapingControlService : Service() {
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Started with `am start-foreground-service`, so it must go foreground itself.
        startForeground(NOTIFICATION_CONTROL, notification(this, "Xenon network shaping"))
        try {
            handle(intent)
        } finally {
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf(startId)
        }
        return START_NOT_STICKY
    }

    private fun handle(intent: Intent?) {
        // Each request's id is set together with its first state, under one lock: the Node reads
        // only a row carrying its own id, and that row never shows an older request's state.
        val req = intent?.getStringExtra("req")?.takeIf(Shaping::validReq) ?: ""
        when (intent?.getStringExtra("op")) {
            "start" -> start(req, intent)
            "shape" -> {
                val shape = shapeOf(intent) ?: return Shaping.answer(req, "refused", "bad_request")
                val svc = Shaping.service ?: return Shaping.answer(req, "refused", "not_running")
                Shaping.answer(req, "reshaping")
                svc.reshape(req, shape, intent.getStringExtra("profile")?.takeIf(Shaping::validProfile) ?: "")
            }
            "stop" -> {
                Shaping.pending.set(null)
                val svc = Shaping.service
                if (svc == null) {
                    Shaping.answer(req, "stopped")
                } else {
                    Shaping.answer(req, "stopping")
                    svc.stopShaping(req, "stopped")
                }
            }
            else -> Shaping.answer(req, "refused", "bad_request")
        }
    }

    private fun start(req: String, intent: Intent) {
        val app = intent.getStringExtra("app")
        val profile = intent.getStringExtra("profile") ?: ""
        val shape = shapeOf(intent)
        if (!Shaping.validApp(app) || shape == null || !Shaping.validProfile(profile)) {
            return Shaping.answer(req, "refused", "bad_request")
        }
        if (Shaping.service != null) return Shaping.answer(req, "refused", "already_running")
        appRefusal(app!!)?.let { return Shaping.answer(req, "refused", it) }
        // Measured (ADR-0049): prepare() by a consented app revokes another app's VPN. Look first,
        // and never call prepare() while any VPN exists.
        if (anyVpn(this)) return Shaping.answer(req, "refused", "vpn_present")
        val consented = consented(this)
        // Only now, with no VPN up: prepare() by a pre-consented app could revoke one.
        val prepared = VpnService.prepare(this) == null
        if (!consented || !prepared) {
            // Both, for the device checks: prepare() alone can say yes without consent.
            Shaping.stats = "appop_allowed=$consented prepare_null=$prepared"
            return Shaping.answer(req, "refused", "no_consent")
        }
        Shaping.app = app
        Shaping.shape = shape.label()
        Shaping.profile = profile
        Shaping.probeMs = -1
        Shaping.families = ""
        Shaping.stats = ""
        Shaping.answer(req, "starting")
        Shaping.pending.set(ShapingRequest(req, app, shape, profile))
        startForegroundService(Intent(this, ShapingVpnService::class.java))
    }

    /**
     * Why the app cannot be shaped, or null. The VPN routes by uid (addAllowedApplication), so it
     * takes every process of the app's uid: a system uid (system_server is 1000) or one shared
     * with other packages would pull their traffic through the shaper too.
     */
    @Suppress("DEPRECATION") // sharedUserId: deprecated for apps to declare, still reported.
    private fun appRefusal(app: String): String? {
        val info = try {
            packageManager.getPackageInfo(app, 0)
        } catch (_: PackageManager.NameNotFoundException) {
            return "app_not_installed"
        }
        val uid = info.applicationInfo?.uid ?: return "app_not_installed"
        if (uid % PER_USER_RANGE < Process.FIRST_APPLICATION_UID) return "system_app"
        if (info.sharedUserId != null) return "system_app"
        return null
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        /** UserHandle.PER_USER_RANGE (hidden): a uid is user * this + app id. */
        private const val PER_USER_RANGE = 100_000
        const val CHANNEL = "xenon-shaping"
        const val NOTIFICATION_CONTROL = 7101
        const val NOTIFICATION_VPN = 7102

        fun shapeOf(i: Intent): Shape? = Shape.of(
            i.getIntExtra("up", -1),
            i.getIntExtra("down", -1),
            i.getIntExtra("latency", -1),
            i.getIntExtra("loss_ppm", 0),
        )

        /**
         * The ACTIVATE_VPN app-op itself, read before prepare(): prepare() alone also answers yes
         * for the last prepared package (Android's own record), which would let the agent start
         * without the Node's consent. Unreadable (an OEM without the op name): prepare() decides.
         */
        fun consented(ctx: Context): Boolean = try {
            val ops = ctx.getSystemService(AppOpsManager::class.java)
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ops.unsafeCheckOpNoThrow(OP_ACTIVATE_VPN, Process.myUid(), ctx.packageName)
            } else {
                @Suppress("DEPRECATION")
                ops.checkOpNoThrow(OP_ACTIVATE_VPN, Process.myUid(), ctx.packageName)
            }
            mode == AppOpsManager.MODE_ALLOWED
        } catch (_: Exception) {
            true
        }

        private const val OP_ACTIVATE_VPN = "android:activate_vpn"

        @Suppress("DEPRECATION")
        fun anyVpn(ctx: Context): Boolean {
            val cm = ctx.getSystemService(ConnectivityManager::class.java)
            return cm.allNetworks.any {
                cm.getNetworkCapabilities(it)?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true
            }
        }

        fun notification(ctx: Context, title: String): Notification {
            val nm = ctx.getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL, "Network shaping", NotificationManager.IMPORTANCE_LOW),
            )
            return Notification.Builder(ctx, CHANNEL)
                .setContentTitle(title)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setOngoing(true)
                .build()
        }
    }
}
