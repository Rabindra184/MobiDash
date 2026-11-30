package dev.xenon.agent.shaping

import android.content.Intent
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.VpnService
import android.os.Build
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.nio.ByteBuffer
import java.security.SecureRandom
import java.util.concurrent.Executors
import kotlin.concurrent.thread

/**
 * The VPN that shapes the app under test (ADR-0049). It acts only on a request the guarded
 * [ShapingControlService] queued in this process; a start from anywhere else does nothing.
 *
 * Routes everything (0.0.0.0/0, and ::/0 when the phone's network has global IPv6; otherwise
 * IPv6 is left unconfigured, which the platform blocks for the VPN's apps) for two apps only:
 * the app under test and this agent, whose probe proves the routing is in place before the Node
 * is told `shaped`. The traffic goes to the Rust engine, which re-originates it over protected
 * sockets: it leaves by the phone's own network and never crosses the lab.
 */
class ShapingVpnService : VpnService() {
    /** Start, reshape and stop run one at a time, off the main thread. */
    private val ops = Executors.newSingleThreadExecutor()
    @Volatile private var loop: Thread? = null
    @Volatile private var running = false

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val req = Shaping.pending.getAndSet(null)
        val title = if (req == null) {
            "Xenon network shaping"
        } else {
            "Xenon is shaping ${req.app}'s network (${req.profile.ifEmpty { "custom" }})"
        }
        try {
            startForeground(ShapingControlService.NOTIFICATION_VPN, ShapingControlService.notification(this, title))
        } catch (_: Exception) {
            // A start not made by the control service may not go foreground; it does nothing.
        }
        if (req == null) {
            if (Shaping.service == null) {
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
            return START_NOT_STICKY
        }
        Shaping.service = this
        ops.execute { start(req) }
        return START_NOT_STICKY
    }

    private fun refuse(reason: String) {
        Shaping.set("refused", reason)
        Shaping.service = null
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun start(req: ShapingRequest) {
        if (!NativeShaper.loaded) return refuse("agent_unavailable")
        // Looked at again here, right before prepare(): prepare() by a consented app revokes
        // another app's VPN (measured, ADR-0049).
        if (ShapingControlService.anyVpn(this)) return refuse("vpn_present")
        if (prepare(this) != null) return refuse("no_consent")
        val cm = getSystemService(ConnectivityManager::class.java)
        val underlying: Network? = cm.activeNetwork
        val lp: LinkProperties? = underlying?.let { cm.getLinkProperties(it) }
        val caps: NetworkCapabilities? = underlying?.let { cm.getNetworkCapabilities(it) }
        val v6 = lp?.linkAddresses?.any { globalV6(it.address) } == true
        val dns = lp?.dnsServers.orEmpty().filter { it is Inet4Address || (v6 && it is Inet6Address) }
        if (dns.isEmpty()) return refuse("no_dns")
        val b = Builder()
            .setSession("xenon-shaping")
            .setMtu(1500)
            .addAddress(TUN_V4, 32)
            .addRoute("0.0.0.0", 0)
        if (v6) b.addAddress(TUN_V6, 128).addRoute("::", 0)
        // DNS goes through the tun too, so name lookups are shaped like everything else.
        dns.forEach { b.addDnsServer(it) }
        try {
            b.addAllowedApplication(req.app)
            b.addAllowedApplication(packageName)
        } catch (_: Exception) {
            return refuse("app_not_installed")
        }
        if (underlying != null) b.setUnderlyingNetworks(arrayOf(underlying))
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            b.setMetered(caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) != true)
        }
        val pfd = try {
            b.establish()
        } catch (_: Exception) {
            null
        } ?: return refuse("no_consent")
        val fd = pfd.detachFd()
        running = true
        NativeShaper.reset()
        loop = thread(name = "xenon-shaper") {
            val out = NativeShaper.run(this, fd, req.shape.json())
            Shaping.stats = out
            if (running) {
                // The engine ended by itself (an error): the VPN went with its fd.
                running = false
                ops.execute { finish("stopped", "engine_ended") }
            }
        }
        Shaping.set("probing")
        val probeMs = probe(v6)
        if (probeMs < 0) {
            stopLoop()
            return refuse("probe_failed")
        }
        // Measured on Android 13: 200 ms after routing is seen, no datagram of 20 leaked.
        Thread.sleep(SETTLE_MS)
        Shaping.probeMs = probeMs
        Shaping.families = if (v6) "v4+v6" else "v4"
        Shaping.set("shaped")
    }

    /**
     * Sends nonce-tagged datagrams to 198.18.0.1:9 (and its IPv6 twin) from an unprotected socket
     * until the engine has seen each family's: routing is then in place for this agent's uid,
     * installed with the app's. Milliseconds taken, or -1.
     */
    private fun probe(v6: Boolean): Long {
        val nonce = SecureRandom().nextLong().let { if (it == 0L) 1L else it }
        val t0 = System.nanoTime()
        val deadline = t0 + PROBE_TIMEOUT_MS * 1_000_000
        while (!NativeShaper.expectProbe(nonce)) {
            if (System.nanoTime() > deadline) return -1
            Thread.sleep(5)
        }
        val want = if (v6) 3 else 1
        val payload = ByteBuffer.allocate(PROBE_MAGIC.size + 8).put(PROBE_MAGIC).putLong(nonce).array()
        val targets = buildList {
            add(InetSocketAddress(InetAddress.getByName(PROBE_V4), 9))
            if (v6) add(InetSocketAddress(InetAddress.getByName(PROBE_V6), 9))
        }
        DatagramSocket().use { s ->
            while (System.nanoTime() < deadline) {
                for (t in targets) {
                    try {
                        s.send(DatagramPacket(payload, payload.size, t))
                    } catch (_: Exception) {
                        // Not routed yet (IPv6 unreachable before the VPN is up): try again.
                    }
                }
                Thread.sleep(PROBE_EVERY_MS)
                if (NativeShaper.probesSeen() and want == want) {
                    return (System.nanoTime() - t0) / 1_000_000
                }
            }
        }
        return -1
    }

    fun reshape(shape: Shape, profile: String) {
        ops.execute {
            if (!running) return@execute
            if (NativeShaper.setShape(shape.json())) {
                Shaping.shape = shape.label()
                if (profile.isNotEmpty()) Shaping.profile = profile
                Shaping.set("shaped")
            } else {
                Shaping.set(Shaping.state, "reshape_failed")
            }
        }
    }

    fun stats(): String = if (running) NativeShaper.stats() else Shaping.stats

    fun stopShaping(state: String) {
        ops.execute { finish(state, "") }
    }

    private fun stopLoop() {
        running = false
        NativeShaper.stop()
        loop?.join(STOP_JOIN_MS)
        loop = null
    }

    private fun finish(state: String, reason: String) {
        stopLoop()
        Shaping.service = null
        Shaping.set(state, reason)
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onRevoke() {
        // Another VPN took over (or the user revoked it): ours is gone; say so.
        ops.execute { finish("revoked", "revoked") }
    }

    override fun onDestroy() {
        if (running) stopLoop()
        if (Shaping.service === this) Shaping.service = null
        ops.shutdown()
        super.onDestroy()
    }

    private fun globalV6(a: InetAddress): Boolean =
        a is Inet6Address && !a.isLinkLocalAddress && !a.isLoopbackAddress && !a.isSiteLocalAddress &&
            (a.address[0].toInt() and 0xfe) != 0xfc

    companion object {
        const val TUN_V4 = "198.18.0.2"
        const val TUN_V6 = "fd00:7865:6e6f::2"
        const val PROBE_V4 = "198.18.0.1"
        const val PROBE_V6 = "fd00:7865:6e6f::1"
        val PROBE_MAGIC = "XENON-PROBE:".toByteArray()
        const val PROBE_TIMEOUT_MS = 3000L
        const val PROBE_EVERY_MS = 20L
        const val SETTLE_MS = 200L
        const val STOP_JOIN_MS = 2000L
    }
}
