// Does the CoreMediaIO capture device Xenon uses for iPhone video (ADR-0006) also carry audio?
//
//   ios-audio-probe <seconds> <out.wav>
//
// Opts in to screen capture devices, opens the iPhone's muxed external device, adds only an
// AVCaptureAudioDataOutput, and writes what arrives as 16-bit PCM WAV. Prints one JSON line
// with the device's audio format, buffer count and level. Must run as an app bundle (see
// build-app.sh) so macOS asks for, and remembers, camera permission.

import AVFoundation
import CoreMediaIO
import Foundation

setvbuf(stdout, nil, _IONBF, 0)
let args = CommandLine.arguments
let seconds = args.count > 1 ? Double(args[1]) ?? 10 : 10
let outPath = args.count > 2 ? args[2] : "ios-audio.wav"

var address = CMIOObjectPropertyAddress(
    mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyAllowScreenCaptureDevices),
    mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
    mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain))
var allow: UInt32 = 1
CMIOObjectSetPropertyData(CMIOObjectID(kCMIOObjectSystemObject), &address, 0, nil,
                          UInt32(MemoryLayout<UInt32>.size), &allow)

func devices() -> [AVCaptureDevice] {
    AVCaptureDevice.DiscoverySession(deviceTypes: [.external], mediaType: .muxed,
                                     position: .unspecified).devices
}
var found: [AVCaptureDevice] = []
let deadline = Date().addingTimeInterval(8)
while Date() < deadline && found.isEmpty {
    RunLoop.current.run(until: Date().addingTimeInterval(0.2))
    found = devices()
}
func emit(_ d: [String: Any]) {
    print(String(data: try! JSONSerialization.data(withJSONObject: d), encoding: .utf8)!)
}
guard let device = found.first else { emit(["error": "no muxed capture device"]); exit(2) }

let sem = DispatchSemaphore(value: 0)
var granted = false
AVCaptureDevice.requestAccess(for: .video) { ok in granted = ok; sem.signal() }
sem.wait()
if !granted { emit(["error": "camera permission refused", "device": device.localizedName]); exit(3) }

final class Sink: NSObject, AVCaptureAudioDataOutputSampleBufferDelegate {
    var pcm = Data()
    var buffers = 0
    var asbd: AudioStreamBasicDescription?
    var peak: Float = 0
    func captureOutput(_ o: AVCaptureOutput, didOutput sb: CMSampleBuffer, from c: AVCaptureConnection) {
        buffers += 1
        if asbd == nil, let f = CMSampleBufferGetFormatDescription(sb) {
            asbd = CMAudioFormatDescriptionGetStreamBasicDescription(f)?.pointee
        }
        guard let a = asbd else { return }
        var abl = AudioBufferList()
        var block: CMBlockBuffer?
        let st = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sb, bufferListSizeNeededOut: nil, bufferListOut: &abl,
            bufferListSize: MemoryLayout<AudioBufferList>.size, blockBufferAllocator: nil,
            blockBufferMemoryAllocator: nil, flags: 0, blockBufferOut: &block)
        guard st == noErr, let mData = abl.mBuffers.mData else { return }
        let n = Int(abl.mBuffers.mDataByteSize)
        let isFloat = a.mFormatFlags & kAudioFormatFlagIsFloat != 0
        if isFloat {
            let p = mData.bindMemory(to: Float.self, capacity: n / 4)
            for i in 0..<(n / 4) {
                let v = max(-1, min(1, p[i]))
                peak = max(peak, abs(v))
                var s = Int16(v * 32767)
                pcm.append(Data(bytes: &s, count: 2))
            }
        } else if a.mBitsPerChannel == 16 {
            let p = mData.bindMemory(to: Int16.self, capacity: n / 2)
            for i in 0..<(n / 2) { peak = max(peak, abs(Float(p[i]) / 32768)) }
            pcm.append(Data(bytes: mData, count: n))
        }
    }
}

let session = AVCaptureSession()
do {
    let input = try AVCaptureDeviceInput(device: device)
    guard session.canAddInput(input) else { emit(["error": "cannot add input"]); exit(4) }
    session.addInput(input)
} catch { emit(["error": "input: \(error)"]); exit(4) }
let out = AVCaptureAudioDataOutput()
let sink = Sink()
out.setSampleBufferDelegate(sink, queue: DispatchQueue(label: "audio"))
guard session.canAddOutput(out) else { emit(["error": "cannot add audio output", "device": device.localizedName]); exit(5) }
session.addOutput(out)
// With XENON_PROBE_VIDEO=1 a video output is attached as well, as the real capture helper has.
final class VSink: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    var frames = 0
    func captureOutput(_ o: AVCaptureOutput, didOutput sb: CMSampleBuffer, from c: AVCaptureConnection) { frames += 1 }
}
let vsink = VSink()
if ProcessInfo.processInfo.environment["XENON_PROBE_VIDEO"] == "1" || args.contains("--video") {
    let v = AVCaptureVideoDataOutput()
    v.setSampleBufferDelegate(vsink, queue: DispatchQueue(label: "video"))
    if session.canAddOutput(v) { session.addOutput(v) }
}
let audioConns = out.connections.filter { c in c.inputPorts.contains { $0.mediaType == .audio } }
let start = Date()
session.startRunning()
RunLoop.current.run(until: Date().addingTimeInterval(seconds))
session.stopRunning()

var info: [String: Any] = ["device": device.localizedName, "buffers": sink.buffers,
                           "audio_connections": audioConns.count, "video_frames": vsink.frames,
                           "formats": device.formats.map { CMFormatDescriptionGetMediaSubType($0.formatDescription) }.map { String(format: "%08x", $0) }, "seconds": seconds,
                           "started": ISO8601DateFormatter().string(from: start)]
if let a = sink.asbd {
    info["sample_rate"] = a.mSampleRate
    info["channels"] = a.mChannelsPerFrame
    info["bits"] = a.mBitsPerChannel
    info["float"] = a.mFormatFlags & kAudioFormatFlagIsFloat != 0
    info["interleaved"] = a.mFormatFlags & kAudioFormatFlagIsNonInterleaved == 0
    info["peak_dbfs"] = 20 * log10(Double(max(sink.peak, 1e-12)))
    // WAV header
    let ch = UInt16(a.mChannelsPerFrame), sr = UInt32(a.mSampleRate)
    var h = Data()
    func u32(_ v: UInt32) { var x = v.littleEndian; h.append(Data(bytes: &x, count: 4)) }
    func u16(_ v: UInt16) { var x = v.littleEndian; h.append(Data(bytes: &x, count: 2)) }
    h.append("RIFF".data(using: .ascii)!); u32(UInt32(36 + sink.pcm.count))
    h.append("WAVEfmt ".data(using: .ascii)!); u32(16); u16(1); u16(ch); u32(sr)
    u32(sr * UInt32(ch) * 2); u16(ch * 2); u16(16)
    h.append("data".data(using: .ascii)!); u32(UInt32(sink.pcm.count))
    try! (h + sink.pcm).write(to: URL(fileURLWithPath: outPath))
    info["wav"] = outPath
}
emit(info)
