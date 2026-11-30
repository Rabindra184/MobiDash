package dev.xenon.agent.shaping

import android.net.VpnService

/** The Rust engine in `crates/xenon-shaper` (libxenon_shaper.so). */
object NativeShaper {
    /** False when the APK was built with `-PxenonShaper=none`: the Node then refuses shaping. */
    val loaded: Boolean = try {
        System.loadLibrary("xenon_shaper")
        true
    } catch (_: UnsatisfiedLinkError) {
        false
    }

    /**
     * Owns [fd] (detached from the tun) and relays the app's traffic over sockets protected by
     * [vpn] until [stop]. Blocks, so call it on its own thread; returns the final counters.
     */
    external fun run(vpn: VpnService, fd: Int, shapeJson: String): String

    /** Clears an earlier [stop]; call before starting [run]'s thread. */
    external fun reset(): Boolean

    external fun stop(): Boolean

    /** New figures for the running loop, at once. */
    external fun setShape(shapeJson: String): Boolean

    /** Counters as `key=value` pairs separated by spaces. Never an address. */
    external fun stats(): String

    /** False until [run] has registered its loop. */
    external fun expectProbe(nonce: Long): Boolean

    /** Bit 0: the IPv4 probe arrived; bit 1: the IPv6 one. */
    external fun probesSeen(): Int
}
