package dev.xenon.spike.vpnshaping

import android.net.VpnService

/** The smoltcp TCP terminator in `rust/` (libsmolterm.so). */
object SmolTerm {
    init {
        System.loadLibrary("smolterm")
    }

    /**
     * Takes ownership of [fd] (a detached tun fd) and relays every TCP connection read from it over
     * a socket protected by [vpn], until [stop]. Blocks; returns its counters as `key=value` pairs.
     */
    external fun run(vpn: VpnService, fd: Int, delayMs: Int, rateKbps: Int): String

    /** Clears the stop flag. Call before starting [run]'s thread, so an early [stop] is kept. */
    external fun reset(): Boolean

    external fun stop(): Boolean
}
