package dev.xenon.agent.shaping

import java.util.concurrent.atomic.AtomicReference

/** The figures a profile shapes with (ADR-0032 `Profile::shape()`); latency is round trip. */
data class Shape(val upKbps: Int, val downKbps: Int, val latencyMs: Int, val lossPpm: Int) {
    /** `up1000/down2000/lat100/loss0`: no commas, so `content query` stays parseable. */
    fun label() = "up$upKbps/down$downKbps/lat$latencyMs/loss$lossPpm"

    fun json() = """{"up_kbps":$upKbps,"down_kbps":$downKbps,"latency_ms":$latencyMs,"loss_ppm":$lossPpm}"""

    companion object {
        private const val MAX_KBPS = 10_000_000
        private const val MAX_LATENCY_MS = 10_000

        fun of(up: Int, down: Int, latency: Int, lossPpm: Int): Shape? {
            if (up !in 0..MAX_KBPS || down !in 0..MAX_KBPS) return null
            if (latency !in 0..MAX_LATENCY_MS || lossPpm !in 0..500_000) return null
            return Shape(up, down, latency, lossPpm)
        }
    }
}

/** One request from the guarded control service to the VPN service, handed over in-process. */
data class ShapingRequest(val req: String, val app: String, val shape: Shape, val profile: String)

/**
 * State shared by the control service, the VPN service and the status provider, all in this
 * process. It holds the app's package, the shape and counters; never an address or a host name.
 */
object Shaping {
    /** Queued by [ShapingControlService]; only [ShapingVpnService] takes it. */
    val pending = AtomicReference<ShapingRequest?>(null)

    /**
     * The Node's id for the last request handled, echoed in the status row. It changes only
     * through [answer], together with that request's state, so a row never pairs a new id with
     * an older request's state.
     */
    @Volatile var req: String = ""
        private set
    @Volatile var state: String = "idle"
        private set
    @Volatile var reason: String = ""
        private set
    @Volatile var app: String = ""
    @Volatile var shape: String = ""
    @Volatile var profile: String = ""
    @Volatile var probeMs: Long = -1
    @Volatile var families: String = ""
    @Volatile var stats: String = ""

    /** The running VPN service, if any; the control service sends `shape` and `stop` to it. */
    @Volatile var service: ShapingVpnService? = null

    /** A new request: its id with its first state (`starting`, `reshaping`, or a refusal). */
    @Synchronized
    fun answer(req: String, state: String, reason: String = "") {
        this.req = req
        this.state = state
        this.reason = reason
    }

    /** The current request moves on: its id stays. */
    @Synchronized
    fun set(state: String, reason: String = "") {
        this.state = state
        this.reason = reason
    }

    /** The current request moves on, unless a newer one has taken over meanwhile. */
    @Synchronized
    fun setFor(req: String, state: String, reason: String = "") {
        if (this.req == req) set(state, reason)
    }

    /** req, state and reason read together. */
    @Synchronized
    fun snapshot(): Triple<String, String, String> = Triple(req, state, reason)

    private val PACKAGE = Regex("^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+$")

    /**
     * The app under test, checked again here although the Node checked it: never Xenon's own
     * packages, Appium's, or the shell, whose traffic the VPN must not carry.
     */
    fun validApp(app: String?): Boolean {
        if (app == null || app.length > 255 || !PACKAGE.matches(app)) return false
        if (app.startsWith("dev.xenon.") || app.startsWith("io.appium.")) return false
        return app != "com.android.shell" && app != "android"
    }

    private val REQ = Regex("^[A-Za-z0-9-]{1,40}$")

    fun validReq(r: String?): Boolean = r != null && REQ.matches(r)

    /** Profile names are shown in the notification only; keep them short and plain. */
    fun validProfile(p: String?): Boolean = p != null && p.length <= 32 && p.all { it.isLetterOrDigit() || it == '_' || it == '-' }
}
