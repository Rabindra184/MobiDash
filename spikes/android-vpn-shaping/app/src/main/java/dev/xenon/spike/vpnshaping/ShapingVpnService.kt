package dev.xenon.spike.vpnshaping

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.VpnService
import android.os.ParcelFileDescriptor
import android.os.Process
import android.system.Os
import android.system.OsConstants
import android.system.StructPollfd
import android.util.Log
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlin.concurrent.thread
import kotlin.random.Random

/**
 * Spike S8 (XEN-133). Every experiment is started from adb:
 *
 *   am start-foreground-service -n <pkg>/dev.xenon.spike.vpnshaping.ShapingVpnService --es exp <name> ...
 *
 * and logs `R key=value` lines under the tag XSPIKE. Only this app's own uid is ever put inside
 * the VPN (addAllowedApplication), so no other app on the phone is affected.
 */
class ShapingVpnService : VpnService() {
    private val tag = "XSPIKE"
    private val tunAddr: InetAddress = InetAddress.getByName("10.111.0.2")
    @Volatile private var running = false

    private fun r(msg: String) = Log.i(tag, "R $msg")

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        foreground()
        val i = intent ?: return START_NOT_STICKY
        val exp = i.getStringExtra("exp") ?: "probe"
        thread(name = "exp-$exp") {
            try {
                run(exp, i)
            } catch (t: Throwable) {
                Log.e(tag, "R exp=$exp error=${t.javaClass.simpleName}: ${t.message}", t)
            } finally {
                r("exp=$exp done")
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
        }
        return START_NOT_STICKY
    }

    override fun onRevoke() {
        r("pkg=$packageName revoked")
        running = false
        super.onRevoke()
    }

    private fun foreground() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel("spike", "spike", NotificationManager.IMPORTANCE_LOW))
        startForeground(1, Notification.Builder(this, "spike").setContentTitle("Xenon VPN spike")
            .setSmallIcon(android.R.drawable.ic_dialog_info).build())
    }

    /** What an app can see of VPNs: every network with the VPN transport, and the default one. */
    private fun detect(label: String) {
        val cm = getSystemService(ConnectivityManager::class.java)
        @Suppress("DEPRECATION")
        val vpns = cm.allNetworks.count { cm.getNetworkCapabilities(it)?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true }
        val active = cm.activeNetwork?.let { cm.getNetworkCapabilities(it) }
        r("detect=$label pkg=$packageName vpn_networks=$vpns active_is_vpn=${active?.hasTransport(NetworkCapabilities.TRANSPORT_VPN)}")
    }

    /** Extra wait after the VPN is the default network (extra `settleMs`); see establish(). */
    private var settleMs = 0

    private fun establish(routes: List<String>, v6: Boolean = false): ParcelFileDescriptor? {
        val b = Builder().setSession("xenon-spike").setMtu(1500)
            .addAddress(tunAddr, 32)
            .addAllowedApplication(packageName)
        if (v6) b.addAddress("fd00:1::2", 128)
        for (route in routes) {
            val (a, p) = route.split("/")
            b.addRoute(a, p.toInt())
        }
        val t0 = System.nanoTime()
        val pfd = b.establish()
        val estMs = (System.nanoTime() - t0) / 1_000_000
        // Measured: establish() returns before the uid's routing moves to the tun; packets sent in
        // between leave by the real network. Wait until this app's default network is the VPN.
        val cm = getSystemService(ConnectivityManager::class.java)
        var waited = 0
        while (pfd != null && waited < 5000 &&
            cm.activeNetwork?.let { cm.getNetworkCapabilities(it) }?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) != true) {
            Thread.sleep(10); waited += 10
        }
        if (settleMs > 0) Thread.sleep(settleMs.toLong())
        r("establish routes=$routes ok=${pfd != null} ms=$estMs vpn_default_after_ms=$waited settle_ms=$settleMs")
        return pfd
    }

    private fun run(exp: String, i: Intent) {
        // Measured: prepare() by a pre-consented app revokes another app's VPN, so look first.
        if (exp == "detect") { detect("no_prepare"); return }
        settleMs = i.getIntExtra("settleMs", 0)
        val prepared = prepare(this) == null
        r("exp=$exp pkg=$packageName sdk=${android.os.Build.VERSION.SDK_INT} prepared=$prepared")
        detect("before")
        if (exp == "probe") return
        if (exp == "udp" && i.getBooleanExtra("direct", false)) {
            udpClient(i, direct = true)
            return
        }
        if (exp == "https" && i.getStringExtra("path") != "vpn") {
            download(i, "direct")
            return
        }
        if (!prepared) {
            r("exp=$exp skipped=not_prepared")
            return
        }
        val target = i.getStringExtra("target") ?: "198.18.0.1"
        when (exp) {
            "hold" -> {
                val pfd = establish(listOf(i.getStringExtra("route") ?: "198.18.0.0/15")) ?: return
                running = true
                Thread.sleep(500)
                detect("established")
                val until = System.currentTimeMillis() + i.getIntExtra("holdMs", 20000)
                while (running && System.currentTimeMillis() < until) Thread.sleep(100)
                pfd.close()
                Thread.sleep(500)
                detect("closed")
            }
            "reinject" -> reinject(i, target)
            "udp" -> {
                val pfd = establish(listOf("$target/32")) ?: return
                relay(pfd, i) { udpClient(i, direct = false) }
            }
            "tcp" -> tcp(i, target)
            "loopback" -> loopback(i, target)
            "https" -> smoltcp(i, target)
            else -> r("exp=$exp unknown")
        }
    }

    // --- tun reading -----------------------------------------------------------------------

    /** Reads packets until [running] is false, polling so it can stop. */
    private fun readTun(pfd: ParcelFileDescriptor, onPacket: (ByteArray, Int) -> Unit) {
        val input = FileInputStream(pfd.fileDescriptor)
        val buf = ByteArray(32767)
        val pfds = arrayOf(StructPollfd().apply { fd = pfd.fileDescriptor; events = OsConstants.POLLIN.toShort() })
        while (running) {
            if (Os.poll(pfds, 100) <= 0) continue
            val n = input.read(buf)
            if (n > 0) onPacket(buf, n)
        }
    }

    // --- 3a: what does writing to the tun do? ------------------------------------------------

    private fun reinject(i: Intent, target: String) {
        val mode = i.getStringExtra("mode") ?: "same"
        val port = i.getIntExtra("port", 9999)
        val count = i.getIntExtra("count", 20)
        val pfd = establish(listOf("$target/32")) ?: return
        val out = FileOutputStream(pfd.fileDescriptor)
        val seen = AtomicInteger()
        running = true
        val reader = thread {
            readTun(pfd) { buf, n ->
                val ip = Ip4.parse(buf, n) ?: return@readTun
                if (ip.proto != Ip4.UDP) return@readTun
                seen.incrementAndGet()
                if (mode == "swap") swapUdp(buf, ip)
                synchronized(out) { out.write(buf, 0, n) }
            }
        }
        val sock = DatagramSocket().apply { soTimeout = 300 }
        var got = 0
        val rx = ByteArray(2048)
        for (k in 0 until count) {
            val msg = "reinject-$k".toByteArray()
            sock.send(DatagramPacket(msg, msg.size, InetSocketAddress(target, port)))
            try {
                val p = DatagramPacket(rx, rx.size)
                sock.receive(p)
                got++
                if (k == 0) r("reinject first_reply_from=${p.address.hostAddress}:${p.port}")
            } catch (_: java.net.SocketTimeoutException) {
            }
        }
        running = false
        reader.join()
        r("reinject mode=$mode sent=$count tun_seen=${seen.get()} app_received=$got")
        sock.close()
        pfd.close()
    }

    // --- 3b: a shaped UDP relay over protected sockets --------------------------------------

    /** Delay, random loss and a rate limit for one direction, with a bounded queue. */
    private class Shaper(val delayMs: Int, val lossPct: Double, val rateKbps: Int, val limit: Int = 256) {
        private val exec = Executors.newSingleThreadScheduledExecutor()
        private var nextFreeNs = 0L
        private val queued = AtomicInteger()
        val dropped = AtomicLong()

        fun submit(bytes: Int, send: () -> Unit) {
            if (lossPct > 0 && Random.nextDouble(100.0) < lossPct) { dropped.incrementAndGet(); return }
            if (queued.get() >= limit) { dropped.incrementAndGet(); return }
            val now = System.nanoTime()
            var departNs = now
            if (rateKbps > 0) synchronized(this) {
                departNs = maxOf(now, nextFreeNs)
                nextFreeNs = departNs + bytes * 8L * 1_000_000L / rateKbps
            }
            val waitNs = departNs - now + delayMs * 1_000_000L
            if (waitNs <= 0) { send(); return }
            queued.incrementAndGet()
            exec.schedule({ queued.decrementAndGet(); send() }, waitNs, TimeUnit.NANOSECONDS)
        }

        fun close() = exec.shutdownNow()
    }

    private fun relay(pfd: ParcelFileDescriptor, i: Intent, client: () -> Unit) {
        val delay = i.getIntExtra("delayMs", 0)
        val loss = i.getStringExtra("lossPct")?.toDouble() ?: 0.0
        val rate = i.getIntExtra("rateKbps", 0)
        val up = Shaper(delay, loss, rate)
        val down = Shaper(delay, loss, rate)
        val out = FileOutputStream(pfd.fileDescriptor)
        val flows = ConcurrentHashMap<String, DatagramSocket>()
        val tunIn = AtomicLong()
        val tunOut = AtomicLong()
        running = true
        val reader = thread(name = "tun") {
            readTun(pfd) { buf, n ->
                val ip = Ip4.parse(buf, n) ?: return@readTun
                if (ip.proto != Ip4.UDP) return@readTun
                tunIn.incrementAndGet()
                val h = ip.headerLen
                val sport = u16(buf, h)
                val dport = u16(buf, h + 2)
                val payload = buf.copyOfRange(h + 8, ip.totalLen)
                val key = "$sport>${ip.dst.hostAddress}:$dport"
                val sock = flows.getOrPut(key) {
                    // The whole trick: a protected socket leaves by the real network, not the tun.
                    val s = DatagramSocket()
                    protect(s)
                    s.connect(InetSocketAddress(ip.dst, dport))
                    val app = ip.src
                    thread(name = "flow-$sport") {
                        val rx = ByteArray(65535)
                        while (running) {
                            val p = DatagramPacket(rx, rx.size)
                            try { s.receive(p) } catch (_: Exception) { break }
                            val pkt = buildUdp(ip.dst, dport, app, sport, rx, p.length)
                            down.submit(pkt.size) {
                                synchronized(out) { out.write(pkt) }
                                tunOut.incrementAndGet()
                            }
                        }
                    }
                    s
                }
                up.submit(n) { try { sock.send(DatagramPacket(payload, payload.size)) } catch (_: Exception) {} }
            }
        }
        r("relay delayMs=$delay lossPct=$loss rateKbps=$rate")
        client()
        running = false
        flows.values.forEach { it.close() }
        reader.join()
        up.close(); down.close()
        r("relay tun_in=${tunIn.get()} tun_out=${tunOut.get()} up_dropped=${up.dropped.get()} down_dropped=${down.dropped.get()} flows=${flows.size}")
        pfd.close()
    }

    /** Ping-pong latency, then windowed throughput, against a UDP echo server. */
    private fun udpClient(i: Intent, direct: Boolean) {
        val target = InetAddress.getByName(i.getStringExtra("target") ?: "198.18.0.1")
        val port = i.getIntExtra("port", 9999)
        val pings = i.getIntExtra("pings", 100)
        val size = i.getIntExtra("size", 1200)
        val seconds = i.getIntExtra("seconds", 10)
        val window = i.getIntExtra("window", 64)
        val label = if (direct) "direct" else "relay"

        val s = DatagramSocket().apply { soTimeout = 1000; connect(target, port) }
        val rtts = ArrayList<Double>()
        var lost = 0
        val rx = ByteArray(65535)
        for (k in 0 until pings) {
            val msg = ByteArray(64).also { java.nio.ByteBuffer.wrap(it).putInt(k) }
            val t0 = System.nanoTime()
            s.send(DatagramPacket(msg, msg.size))
            var ok = false
            while (!ok) {
                try {
                    val p = DatagramPacket(rx, rx.size); s.receive(p)
                    if (java.nio.ByteBuffer.wrap(rx).int == k) { ok = true; rtts.add((System.nanoTime() - t0) / 1e6) }
                } catch (_: java.net.SocketTimeoutException) { lost++; break }
            }
            Thread.sleep(20)
        }
        rtts.sort()
        fun pct(q: Double) = if (rtts.isEmpty()) -1.0 else rtts[((rtts.size - 1) * q).toInt()]
        r("udp path=$label ping n=$pings lost=$lost p50=${"%.1f".format(pct(0.5))} p90=${"%.1f".format(pct(0.9))} p99=${"%.1f".format(pct(0.99))} min=${"%.1f".format(pct(0.0))}")

        // Throughput: keep at most `window` datagrams unanswered.
        val sent = AtomicLong()
        val recv = AtomicLong()
        val recvBytes = AtomicLong()
        val sending = java.util.concurrent.atomic.AtomicBoolean(true)
        val cpu0 = Process.getElapsedCpuTime()
        val t0 = System.nanoTime()
        s.soTimeout = 200
        val rxThread = thread {
            val buf = ByteArray(65535)
            val end = { !sending.get() && System.nanoTime() - t0 > (seconds + 1) * 1_000_000_000L }
            while (!end()) {
                try { val p = DatagramPacket(buf, buf.size); s.receive(p); recv.incrementAndGet(); recvBytes.addAndGet(p.length.toLong()) }
                catch (_: java.net.SocketTimeoutException) {}
            }
        }
        val payload = ByteArray(size)
        var credit = 0L
        var lastProgress = System.nanoTime()
        var lastRecv = 0L
        while (System.nanoTime() - t0 < seconds * 1_000_000_000L) {
            val rcv = recv.get()
            if (rcv != lastRecv) { lastRecv = rcv; lastProgress = System.nanoTime() }
            if (System.nanoTime() - lastProgress > 100_000_000L) { credit = sent.get() - rcv; lastProgress = System.nanoTime() }
            if (sent.get() - rcv - credit < window) { s.send(DatagramPacket(payload, size)); sent.incrementAndGet() }
            else Thread.sleep(0, 200_000)
        }
        sending.set(false)
        rxThread.join()
        val wall = (System.nanoTime() - t0) / 1e9
        val cpu = Process.getElapsedCpuTime() - cpu0
        r("udp path=$label tput size=$size window=$window seconds=$seconds sent=${sent.get()} recv=${recv.get()} goodput_mbps=${"%.2f".format(recvBytes.get() * 8 / (seconds * 1e6))} pps=${"%.0f".format(recv.get() / seconds.toDouble())} cpu_ms=$cpu cpu_pct=${"%.0f".format(cpu / (wall * 10))}")
        s.close()
    }

    // --- 3c: TCP has nobody to answer it ---------------------------------------------------

    private fun tcp(i: Intent, target: String) {
        val port = i.getIntExtra("port", 9998)
        val pfd = establish(listOf("$target/32")) ?: return
        val seen = ArrayList<String>()
        running = true
        val reader = thread {
            readTun(pfd) { buf, n ->
                val ip = Ip4.parse(buf, n) ?: return@readTun
                if (ip.proto == Ip4.TCP) synchronized(seen) { seen.add(tcpFlags(buf, ip)) }
            }
        }
        val t0 = System.nanoTime()
        val result = try {
            Socket().use { it.connect(InetSocketAddress(target, port), 5000); "connected" }
        } catch (e: Exception) { e.javaClass.simpleName }
        r("tcp connect=$result ms=${(System.nanoTime() - t0) / 1_000_000} tun_tcp=${synchronized(seen) { seen.toList() }}")
        running = false
        reader.join()
        pfd.close()
    }

    // --- 4: loopback (adb reverse) and the VPN ---------------------------------------------

    private fun loopback(i: Intent, target: String) {
        val rport = i.getIntExtra("rport", 18766)
        val port = i.getIntExtra("port", 9999)
        val pfd = establish(listOf("0.0.0.0/0", "::/0"), v6 = true) ?: return
        val count = AtomicInteger()
        val first = ArrayList<String>()
        running = true
        val reader = thread {
            readTun(pfd) { buf, n ->
                // IPv6 housekeeping (router solicitations and the like) is not counted.
                val ip = Ip4.parse(buf, n) ?: return@readTun
                count.incrementAndGet()
                synchronized(first) { if (first.size < 5) first.add("${ip.proto}>${ip.dst.hostAddress}") }
            }
        }
        Thread.sleep(300)
        val before = count.get()
        val reply = try {
            Socket().use { s ->
                s.connect(InetSocketAddress("127.0.0.1", rport), 3000)
                s.soTimeout = 3000
                s.getOutputStream().write("hello-from-phone\n".toByteArray())
                s.getInputStream().bufferedReader().readLine()
            }
        } catch (e: Exception) { "error:${e.javaClass.simpleName}" }
        Thread.sleep(300)
        val afterLoop = count.get()
        r("loopback rport=$rport reply=$reply tun_ipv4_packets_during=${afterLoop - before}")
        DatagramSocket().use { s ->
            val msg = "control".toByteArray()
            s.send(DatagramPacket(msg, msg.size, InetSocketAddress(target, port)))
        }
        Thread.sleep(500)
        r("loopback control_udp_to=$target:$port tun_ipv4_packets_during=${count.get() - afterLoop} first=${synchronized(first) { first.toList() }}")
        running = false
        reader.join()
        pfd.close()
    }

    // --- S8b: TCP terminated on the phone by smoltcp (rust/) -------------------------------

    /** Routes [target]/32 into the tun, hands the tun to Rust, and downloads through it. */
    private fun smoltcp(i: Intent, target: String) {
        val pfd = establish(listOf("$target/32")) ?: return
        val delay = i.getIntExtra("delayMs", 0)
        val rate = i.getIntExtra("rateKbps", 0)
        var stats = ""
        val fd = pfd.detachFd() // Rust owns and closes it.
        SmolTerm.reset()
        val loop = thread(name = "smolterm") { stats = SmolTerm.run(this, fd, delay, rate) }
        try {
            download(i, "vpn delayMs=$delay rateKbps=$rate")
        } finally {
            SmolTerm.stop()
            loop.join()
            r("smolterm $stats")
        }
    }

    /** utime + stime of this process from /proc/self/stat, in ms (USER_HZ is 100 on Android). */
    private fun procCpuMs(): Long {
        val f = java.io.File("/proc/self/stat").readText().substringAfterLast(')').trim().split(' ')
        // After the command name: state is field 3, utime 14 and stime 15 (1-based).
        return (f[11].toLong() + f[12].toLong()) * 10
    }

    /** An SSLContext that trusts only the certificate in `certB64` (DER, base64); fresh per run. */
    private fun pinnedContext(certB64: String): javax.net.ssl.SSLContext {
        val cert = java.security.cert.CertificateFactory.getInstance("X.509")
            .generateCertificate(java.io.ByteArrayInputStream(android.util.Base64.decode(certB64, 0)))
        val ks = java.security.KeyStore.getInstance(java.security.KeyStore.getDefaultType()).apply {
            load(null, null); setCertificateEntry("spike", cert)
        }
        val tmf = javax.net.ssl.TrustManagerFactory.getInstance(javax.net.ssl.TrustManagerFactory.getDefaultAlgorithm())
        tmf.init(ks)
        return javax.net.ssl.SSLContext.getInstance("TLS").apply { init(null, tmf.trustManagers, null) }
    }

    private class Dl(var bytes: Long = 0, var connectMs: Double = -1.0, var tlsMs: Double = -1.0,
                     var ttfbMs: Double = -1.0, var totalMs: Double = 0.0, var tls: String = "-", var error: String? = null)

    /**
     * Downloads `url` (`par` copies at once). `client=raw` (default) times TCP connect, TLS and the
     * first byte separately over a plain Socket (also the only way to plain HTTP under
     * targetSdk 33); `client=url` uses HttpsURLConnection, whose connect covers TCP and TLS.
     */
    private fun download(i: Intent, label: String) {
        val url = java.net.URL(i.getStringExtra("url") ?: run { r("https error=no_url"); return })
        val client = i.getStringExtra("client") ?: "raw"
        val par = i.getIntExtra("par", 1)
        val certB64 = i.getStringExtra("certB64")
        val cpu0 = Process.getElapsedCpuTime()
        val proc0 = procCpuMs()
        val t0 = System.nanoTime()
        val results = (0 until par).map { Dl() }
        val threads = results.map { d ->
            thread { try { if (client == "url") viaUrl(url, certB64, d) else viaSocket(url, certB64, d) } catch (e: Exception) { d.error = "${e.javaClass.simpleName}:${e.message}" } }
        }
        threads.forEach { it.join() }
        val wall = (System.nanoTime() - t0) / 1e9
        val cpu = Process.getElapsedCpuTime() - cpu0
        val proc = procCpuMs() - proc0
        val bytes = results.sumOf { it.bytes }
        val mb = bytes / 1e6
        results.forEachIndexed { k, d ->
            r("https conn=$k ${url.protocol} bytes=${d.bytes} connect_ms=${"%.1f".format(d.connectMs)} tls_ms=${"%.1f".format(d.tlsMs)} ttfb_ms=${"%.1f".format(d.ttfbMs)} total_ms=${"%.0f".format(d.totalMs)} tls=${d.tls} error=${d.error}")
        }
        r("https path=$label scheme=${url.protocol} client=$client par=$par bytes=$bytes seconds=${"%.3f".format(wall)} mbps=${"%.2f".format(bytes * 8 / wall / 1e6)} " +
            "connect_ms=${"%.1f".format(results[0].connectMs)} tls_ms=${"%.1f".format(results[0].tlsMs)} ttfb_ms=${"%.1f".format(results[0].ttfbMs)} " +
            "cpu_ms=$cpu proc_cpu_ms=$proc cpu_ms_per_mb=${"%.1f".format(if (mb > 0) cpu / mb else -1.0)} cpu_pct=${"%.0f".format(cpu / (wall * 10))} errors=${results.count { it.error != null }}")
    }

    private fun viaSocket(url: java.net.URL, certB64: String?, d: Dl) {
        val port = if (url.port > 0) url.port else url.defaultPort
        val t0 = System.nanoTime()
        val raw = Socket()
        raw.connect(InetSocketAddress(url.host, port), 15000)
        raw.soTimeout = 30000
        val t1 = System.nanoTime()
        d.connectMs = (t1 - t0) / 1e6
        val sock: Socket = if (url.protocol == "https") {
            val ctx = pinnedContext(certB64 ?: error("certB64 needed for https"))
            val s = ctx.socketFactory.createSocket(raw, url.host, port, true) as javax.net.ssl.SSLSocket
            // Hostname (IP SAN) checked as HttpsURLConnection would.
            s.sslParameters = s.sslParameters.apply { endpointIdentificationAlgorithm = "HTTPS" }
            s.startHandshake()
            d.tlsMs = (System.nanoTime() - t1) / 1e6
            d.tls = s.session.protocol
            s
        } else raw
        sock.use {
            val t2 = System.nanoTime()
            it.getOutputStream().write("GET ${url.path} HTTP/1.1\r\nHost: ${url.host}\r\nConnection: close\r\n\r\n".toByteArray())
            it.getOutputStream().flush()
            val input = it.getInputStream()
            val buf = ByteArray(65536)
            var n = input.read(buf)
            d.ttfbMs = (System.nanoTime() - t2) / 1e6
            var header = -1
            var total = 0L
            while (n > 0) {
                if (header < 0) {
                    val h = String(buf, 0, minOf(n, 4096), Charsets.ISO_8859_1).indexOf("\r\n\r\n")
                    if (h >= 0) { header = h + 4; total -= header }
                }
                total += n
                n = input.read(buf)
            }
            d.bytes = total
        }
        d.totalMs = (System.nanoTime() - t0) / 1e6
    }

    private fun viaUrl(url: java.net.URL, certB64: String?, d: Dl) {
        val t0 = System.nanoTime()
        val c = url.openConnection() as java.net.HttpURLConnection
        if (c is javax.net.ssl.HttpsURLConnection) c.sslSocketFactory = pinnedContext(certB64 ?: error("certB64 needed")).socketFactory
        c.setRequestProperty("Connection", "close")
        c.useCaches = false
        c.connectTimeout = 15000
        c.readTimeout = 30000
        c.connect()
        val t1 = System.nanoTime()
        d.connectMs = (t1 - t0) / 1e6 // TCP and TLS together
        if (c is javax.net.ssl.HttpsURLConnection) d.tls = c.cipherSuite
        c.inputStream.use { input ->
            val buf = ByteArray(65536)
            var n = input.read(buf)
            d.ttfbMs = (System.nanoTime() - t1) / 1e6
            var total = 0L
            while (n > 0) { total += n; n = input.read(buf) }
            d.bytes = total
        }
        c.disconnect()
        d.totalMs = (System.nanoTime() - t0) / 1e6
    }
}
