package dev.xenon.spike.vpnshaping

import java.net.InetAddress
import java.nio.ByteBuffer

/** Just enough IPv4 to read what the tun hands us and to write UDP back into it. */
data class Ip4(
    val proto: Int,
    val src: InetAddress,
    val dst: InetAddress,
    val headerLen: Int,
    val totalLen: Int,
) {
    companion object {
        const val UDP = 17
        const val TCP = 6

        fun parse(buf: ByteArray, len: Int): Ip4? {
            if (len < 20 || (buf[0].toInt() ushr 4) != 4) return null
            val ihl = (buf[0].toInt() and 0x0f) * 4
            val total = ((buf[2].toInt() and 0xff) shl 8) or (buf[3].toInt() and 0xff)
            return Ip4(
                proto = buf[9].toInt() and 0xff,
                src = InetAddress.getByAddress(buf.copyOfRange(12, 16)),
                dst = InetAddress.getByAddress(buf.copyOfRange(16, 20)),
                headerLen = ihl,
                totalLen = minOf(total, len),
            )
        }
    }
}

fun u16(buf: ByteArray, off: Int) = ((buf[off].toInt() and 0xff) shl 8) or (buf[off + 1].toInt() and 0xff)

fun tcpFlags(buf: ByteArray, ip: Ip4): String {
    val f = buf[ip.headerLen + 13].toInt() and 0xff
    return buildString {
        if (f and 0x02 != 0) append("SYN ")
        if (f and 0x10 != 0) append("ACK ")
        if (f and 0x01 != 0) append("FIN ")
        if (f and 0x04 != 0) append("RST ")
        if (f and 0x08 != 0) append("PSH ")
    }.trim()
}

private fun checksum(buf: ByteArray, off: Int, len: Int, initial: Long = 0): Int {
    var sum = initial
    var i = off
    while (i + 1 < off + len) {
        sum += u16(buf, i)
        i += 2
    }
    if (i < off + len) sum += (buf[i].toInt() and 0xff) shl 8
    while (sum ushr 16 != 0L) sum = (sum and 0xffff) + (sum ushr 16)
    return (sum.inv() and 0xffff).toInt()
}

/** An IPv4/UDP datagram from [src]:[sport] to [dst]:[dport], checksums filled in. */
fun buildUdp(src: InetAddress, sport: Int, dst: InetAddress, dport: Int, payload: ByteArray, plen: Int): ByteArray {
    val total = 20 + 8 + plen
    val b = ByteBuffer.allocate(total)
    b.put(0x45.toByte()).put(0).putShort(total.toShort())
    b.putShort(0).putShort(0x4000.toShort()) // id 0, DF
    b.put(64).put(Ip4.UDP.toByte()).putShort(0)
    b.put(src.address).put(dst.address)
    b.putShort(sport.toShort()).putShort(dport.toShort()).putShort((8 + plen).toShort()).putShort(0)
    b.put(payload, 0, plen)
    val out = b.array()
    val ipSum = checksum(out, 0, 20)
    out[10] = (ipSum ushr 8).toByte(); out[11] = ipSum.toByte()
    // Pseudo-header: src, dst, zero+proto, UDP length.
    var pseudo = 0L
    for (k in 0 until 4 step 2) pseudo += u16(out, 12 + k) + u16(out, 16 + k)
    pseudo += Ip4.UDP + 8 + plen
    var udpSum = checksum(out, 20, 8 + plen, pseudo)
    if (udpSum == 0) udpSum = 0xffff
    out[26] = (udpSum ushr 8).toByte(); out[27] = udpSum.toByte()
    return out
}

/** Swap source and destination (addresses and ports) of an IPv4/UDP packet in place; checksums stay valid. */
fun swapUdp(buf: ByteArray, ip: Ip4) {
    for (k in 0 until 4) {
        val t = buf[12 + k]; buf[12 + k] = buf[16 + k]; buf[16 + k] = t
    }
    val h = ip.headerLen
    for (k in 0 until 2) {
        val t = buf[h + k]; buf[h + k] = buf[h + 2 + k]; buf[h + 2 + k] = t
    }
}
