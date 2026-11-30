package dev.xenon.agent.shaping

import android.content.Intent
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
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
 *
 * The VPN is built on one underlying network, its DNS servers and IPv6 included. When that
 * network goes or changes (Wi-Fi to mobile, a new DNS server), the VPN is built again on the new
 * one, or stops with a reason when there is none.
 */
class ShapingVpnService : VpnService() {
    /** Start, reshape, rebuild and stop run one at a time, off the main thread. */
    private val ops = Executors.newSingleThreadExecutor()
    @Volatile private var loop: Thread? = null
    @Volatile private var running = false
    private var current: ShapingRequest? = null
    /** The figures now (a reshape changes them), for a rebuild's new engine. */
    @Volatile private var shapeNow: Shape? = null
    @Volatile private var built: Built? = null
    private var watcher: ConnectivityManager.NetworkCallback? = null

    /** What the VPN was built on. */
    private data class Built(val network: Network, val dns: List<InetAddress>, val v6: Boolean)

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

    private fun refuse(req: ShapingRequest, reason: String) {
        Shaping.setFor(req.req, "refused", reason)
        Shaping.service = null
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun start(req: ShapingRequest) {
        if (!NativeShaper.loaded) return refuse(req, "agent_unavailable")
        // Looked at again here, right before prepare(): prepare() by a consented app revokes
        // another app's VPN (measured, ADR-0049).
        if (ShapingControlService.anyVpn(this)) return refuse(req, "vpn_present")
        if (!ShapingControlService.consented(this) || prepare(this) != null) {
            return refuse(req, "no_consent")
        }
        // Coming back from Offline the radios are on before the network is: wait for one.
        val network = waitForNetwork() ?: return refuse(req, "no_network")
        current = req
        shapeNow = req.shape
        val reason = establishOn(network, req)
        if (reason != null) {
            current = null
            stopLoop()
            return refuse(req, reason)
        }
        watch()
        Shaping.setFor(req.req, "shaped")
    }

    /**
     * Builds the VPN on [network] and starts the engine, probes, and settles. A refusal reason,
     * or null when shaped.
     */
    private fun establishOn(network: Network, req: ShapingRequest): String? {
        val cm = getSystemService(ConnectivityManager::class.java)
        val lp: LinkProperties? = cm.getLinkProperties(network)
        val caps: NetworkCapabilities? = cm.getNetworkCapabilities(network)
        val v6 = lp?.linkAddresses?.any { globalV6(it.address) } == true
        val dns = lp?.dnsServers.orEmpty().filter { it is Inet4Address || (v6 && it is Inet6Address) }
        if (dns.isEmpty()) return "no_dns"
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
            return "app_not_installed"
        }
        b.setUnderlyingNetworks(arrayOf(network))
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            b.setMetered(caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) != true)
        }
        // A rebuild replaces the tun: the old engine stops first (its connections end, as they
        // would on any network change).
        stopLoop()
        val pfd = try {
            b.establish()
        } catch (_: Exception) {
            null
        } ?: return "no_consent"
        val fd = pfd.detachFd()
        running = true
        NativeShaper.reset()
        val figures = (shapeNow ?: req.shape).json()
        loop = thread(name = "xenon-shaper") {
            val out = NativeShaper.run(this, fd, figures)
            Shaping.stats = out
            if (running && loop === Thread.currentThread()) {
                // The engine ended by itself (an error): the VPN went with its fd.
                running = false
                ops.execute { finish(null, "stopped", "engine_ended") }
            }
        }
        Shaping.set("probing")
        val probeMs = probe(v6)
        if (probeMs < 0) return "probe_failed"
        // Measured on Android 13: 200 ms after routing is seen, no datagram of 20 leaked.
        Thread.sleep(SETTLE_MS)
        Shaping.probeMs = probeMs
        Shaping.families = if (v6) "v4+v6" else "v4"
        built = Built(network, dns, v6)
        return null
    }

    /** A validated, non-VPN network with internet, preferring the system's default; or null. */
    private fun bestNetwork(): Network? {
        val cm = getSystemService(ConnectivityManager::class.java)
        fun ok(n: Network): Boolean {
            val c = cm.getNetworkCapabilities(n) ?: return false
            return c.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
                c.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) &&
                c.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
        }
        cm.activeNetwork?.takeIf(::ok)?.let { return it }
        @Suppress("DEPRECATION")
        val all = cm.allNetworks.filter(::ok)
        return all.firstOrNull {
            cm.getNetworkCapabilities(it)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
        } ?: all.firstOrNull()
    }

    private fun isWifi(n: Network): Boolean =
        getSystemService(ConnectivityManager::class.java).getNetworkCapabilities(n)
            ?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true

    /**
     * A network to build on. While Wi-Fi is switched on but not yet validated (the radios just
     * came back from Offline) it waits a little for Wi-Fi, which the phone will prefer, rather
     * than build on mobile data and move a moment later.
     */
    private fun waitForNetwork(): Network? {
        val t0 = System.nanoTime()
        val deadline = t0 + NETWORK_WAIT_MS * 1_000_000
        val wifiGrace = t0 + WIFI_GRACE_MS * 1_000_000
        @Suppress("DEPRECATION")
        val wifiOn = try {
            getSystemService(android.net.wifi.WifiManager::class.java)?.isWifiEnabled == true
        } catch (_: Exception) {
            false
        }
        while (true) {
            val best = bestNetwork()
            if (best != null && (isWifi(best) || !wifiOn || System.nanoTime() > wifiGrace)) return best
            if (System.nanoTime() > deadline) return best
            Thread.sleep(200)
        }
    }

    /** Follows the phone's networks while shaping: a lost or changed underlying network rebuilds. */
    private fun watch() {
        if (watcher != null) return
        val cm = getSystemService(ConnectivityManager::class.java)
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onLost(network: Network) {
                if (built?.network == network) ops.execute { rebuild("network_lost") }
            }

            override fun onLinkPropertiesChanged(network: Network, lp: LinkProperties) {
                val b = built ?: return
                if (b.network == network && lp.dnsServers.toSet() != b.dns.toSet()) {
                    ops.execute { rebuild("dns_changed") }
                }
            }

            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                // Wi-Fi validated while the VPN sits on mobile data: the phone moves to Wi-Fi, so
                // does the VPN (else the carrier's DNS servers stay pinned).
                val b = built ?: return
                if (b.network != network &&
                    caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
                    caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) &&
                    !isWifi(b.network)
                ) {
                    ops.execute { rebuild("network_changed") }
                }
            }
        }
        val request = NetworkRequest.Builder()
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
            .build()
        cm.registerNetworkCallback(request, cb)
        watcher = cb
    }

    private fun unwatch() {
        val cb = watcher ?: return
        watcher = null
        try {
            getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(cb)
        } catch (_: Exception) {
        }
    }

    /** On the executor: the VPN built again on the best network now, or stopped with a reason. */
    private fun rebuild(why: String) {
        val req = current ?: return
        if (!running && built == null) return
        val network = waitForNetwork()
        if (network == null) return finish(null, "stopped", "no_network")
        val b = built
        if (b != null && b.network == network && why != "dns_changed" && why != "network_lost") {
            val lp = getSystemService(ConnectivityManager::class.java).getLinkProperties(network)
            if (lp?.dnsServers.orEmpty().toSet() == b.dns.toSet()) return
        }
        val reason = establishOn(network, req)
        if (reason != null) return finish(null, "stopped", reason)
        Shaping.set("shaped")
    }

    fun reshape(req: String, shape: Shape, profile: String) {
        ops.execute {
            if (!running) {
                Shaping.setFor(req, "refused", "not_running")
                return@execute
            }
            if (NativeShaper.setShape(shape.json())) {
                shapeNow = shape
                Shaping.shape = shape.label()
                if (profile.isNotEmpty()) Shaping.profile = profile
                Shaping.setFor(req, "shaped")
            } else {
                Shaping.setFor(req, "refused", "reshape_failed")
            }
        }
    }

    fun stats(): String = if (running) NativeShaper.stats() else Shaping.stats

    fun stopShaping(req: String, state: String) {
        ops.execute { finish(req, state, "") }
    }

    private fun stopLoop() {
        running = false
        NativeShaper.stop()
        val t = loop
        loop = null
        t?.join(STOP_JOIN_MS)
    }

    /** Down for good. With [req], it answers that request; else the current one moves on. */
    private fun finish(req: String?, state: String, reason: String) {
        unwatch()
        stopLoop()
        current = null
        built = null
        Shaping.service = null
        if (req != null) Shaping.setFor(req, state, reason) else Shaping.set(state, reason)
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onRevoke() {
        // Another VPN took over (or the user revoked it): ours is gone; say so.
        ops.execute { finish(null, "revoked", "revoked") }
    }

    override fun onDestroy() {
        unwatch()
        if (running) stopLoop()
        if (Shaping.service === this) Shaping.service = null
        ops.shutdown()
        super.onDestroy()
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
        /** How long a start waits for a validated network (radios coming back from Offline). */
        const val NETWORK_WAIT_MS = 8000L
        /** How long a start waits for Wi-Fi that is switched on but not yet validated. */
        const val WIFI_GRACE_MS = 5000L
    }
}
