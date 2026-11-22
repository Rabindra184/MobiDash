// Spike S2: capture a USB-connected iPhone screen through CoreMediaIO / AVFoundation
// (the path QuickTime uses), with no WebDriverAgent involved.
//
//   ios-capture list
//   ios-capture measure [--udid <udid>] [--seconds 20] [--no-encode]
//   ios-capture stream  [--udid <udid>] [--seconds N]     # H.264 Annex B on stdout
//
// Diagnostics go to stderr; `measure` prints one JSON summary line on stdout.

import AVFoundation
import CoreMediaIO
import Foundation
import VideoToolbox

func log(_ message: String) {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
}

/// iOS devices only show up as capture devices after this opt-in is set for the process.
func enableScreenCaptureDevices() {
    var address = CMIOObjectPropertyAddress(
        mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyAllowScreenCaptureDevices),
        mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
        mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain))
    var allow: UInt32 = 1
    let status = CMIOObjectSetPropertyData(
        CMIOObjectID(kCMIOObjectSystemObject), &address, 0, nil,
        UInt32(MemoryLayout<UInt32>.size), &allow)
    if status != 0 { log("warning: could not enable screen capture devices (status \(status))") }
}

func currentDevices() -> [AVCaptureDevice] {
    AVCaptureDevice.DiscoverySession(
        deviceTypes: [.external], mediaType: .muxed, position: .unspecified
    ).devices
}

/// Devices arrive asynchronously after the opt-in, so spin the run loop while polling.
func discoverDevices(timeout: TimeInterval) -> (devices: [AVCaptureDevice], waited: TimeInterval) {
    let start = Date()
    var firstSeen: Date?
    while Date().timeIntervalSince(start) < timeout {
        RunLoop.current.run(until: Date().addingTimeInterval(0.2))
        if !currentDevices().isEmpty {
            if firstSeen == nil { firstSeen = Date() }
            // Give further devices a second to appear after the first one.
            if Date().timeIntervalSince(firstSeen!) > 1.0 { break }
        }
    }
    return (currentDevices(), (firstSeen ?? Date()).timeIntervalSince(start))
}

func normalize(_ udid: String) -> String {
    udid.replacingOccurrences(of: "-", with: "").lowercased()
}

func ensureCameraAccess() -> Bool {
    switch AVCaptureDevice.authorizationStatus(for: .video) {
    case .authorized:
        return true
    case .notDetermined:
        log("camera access not determined; requesting (a macOS prompt may appear)")
        let semaphore = DispatchSemaphore(value: 0)
        var granted = false
        AVCaptureDevice.requestAccess(for: .video) { ok in
            granted = ok
            semaphore.signal()
        }
        semaphore.wait()
        return granted
    case .denied:
        log("camera access DENIED for this process (System Settings > Privacy & Security > Camera)")
        return false
    case .restricted:
        log("camera access RESTRICTED by policy")
        return false
    @unknown default:
        return false
    }
}

func cpuSeconds() -> Double {
    var usage = rusage()
    getrusage(RUSAGE_SELF, &usage)
    let user = Double(usage.ru_utime.tv_sec) + Double(usage.ru_utime.tv_usec) / 1e6
    let system = Double(usage.ru_stime.tv_sec) + Double(usage.ru_stime.tv_usec) / 1e6
    return user + system
}

final class Capture: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    let session = AVCaptureSession()
    let queue = DispatchQueue(label: "capture")
    let encode: Bool
    let writeStream: Bool
    let stdout = FileHandle.standardOutput

    private let lock = NSLock()
    private var encoder: VTCompressionSession?
    private(set) var width = 0
    private(set) var height = 0
    private(set) var frames = 0
    private(set) var dropped = 0
    private(set) var encodedFrames = 0
    private(set) var encodedBytes = 0
    private(set) var intervals: [Double] = []
    private(set) var deliveryLagMs: [Double] = []
    private(set) var encodeLagMs: [Double] = []
    private(set) var interruptions = 0
    private var lastArrival: Double?
    private var lastSecondFrames = 0
    private var lastSecondBytes = 0

    /// When set, every frame logs "motion <unix ms> <mean luma change>" so an external script
    /// can time how long an injected gesture takes to show up on screen.
    let motion: Bool
    private var previousSamples: [UInt8] = []

    init(encode: Bool, writeStream: Bool, motion: Bool = false) {
        self.encode = encode
        self.writeStream = writeStream
        self.motion = motion
    }

    /// Mean absolute luma difference against the previous frame, on a sparse 16-pixel grid.
    private func lumaChange(_ pixelBuffer: CVPixelBuffer) -> Double {
        CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddressOfPlane(pixelBuffer, 0) else { return 0 }
        let stride = CVPixelBufferGetBytesPerRowOfPlane(pixelBuffer, 0)
        let w = CVPixelBufferGetWidthOfPlane(pixelBuffer, 0)
        let h = CVPixelBufferGetHeightOfPlane(pixelBuffer, 0)
        let bytes = base.assumingMemoryBound(to: UInt8.self)
        var samples: [UInt8] = []
        samples.reserveCapacity((w / 16 + 1) * (h / 16 + 1))
        for y in Swift.stride(from: 0, to: h, by: 16) {
            for x in Swift.stride(from: 0, to: w, by: 16) {
                samples.append(bytes[y * stride + x])
            }
        }
        defer { previousSamples = samples }
        guard previousSamples.count == samples.count, !samples.isEmpty else { return 0 }
        var total = 0
        for i in 0..<samples.count { total += abs(Int(samples[i]) - Int(previousSamples[i])) }
        return Double(total) / Double(samples.count)
    }

    func start(device: AVCaptureDevice) throws {
        let input = try AVCaptureDeviceInput(device: device)
        guard session.canAddInput(input) else { throw NSError(domain: "capture", code: 1) }
        session.addInput(input)

        let output = AVCaptureVideoDataOutput()
        output.videoSettings = [
            kCVPixelBufferPixelFormatTypeKey as String:
                kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        ]
        output.alwaysDiscardsLateVideoFrames = true
        output.setSampleBufferDelegate(self, queue: queue)
        guard session.canAddOutput(output) else { throw NSError(domain: "capture", code: 2) }
        session.addOutput(output)

        let center = NotificationCenter.default
        center.addObserver(forName: .AVCaptureSessionRuntimeError, object: session, queue: nil) {
            note in
            self.lock.lock()
            self.interruptions += 1
            self.lock.unlock()
            log("session runtime error: \(String(describing: note.userInfo?[AVCaptureSessionErrorKey]))")
        }
        center.addObserver(forName: .AVCaptureDeviceWasDisconnected, object: nil, queue: nil) { _ in
            log("device disconnected")
        }
        center.addObserver(forName: .AVCaptureDeviceWasConnected, object: nil, queue: nil) { _ in
            log("device connected")
        }
        session.startRunning()
    }

    func stop() {
        session.stopRunning()
        if let encoder {
            VTCompressionSessionCompleteFrames(encoder, untilPresentationTimeStamp: .invalid)
            VTCompressionSessionInvalidate(encoder)
        }
    }

    /// Returns (frames, bytes) since the previous call; used for the per-second progress line.
    func tick() -> (Int, Int) {
        lock.lock()
        defer { lock.unlock() }
        let result = (frames - lastSecondFrames, encodedBytes - lastSecondBytes)
        lastSecondFrames = frames
        lastSecondBytes = encodedBytes
        return result
    }

    func captureOutput(
        _ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer,
        from connection: AVCaptureConnection
    ) {
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let now = CMClockGetTime(CMClockGetHostTimeClock()).seconds
        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)

        lock.lock()
        frames += 1
        width = CVPixelBufferGetWidth(pixelBuffer)
        height = CVPixelBufferGetHeight(pixelBuffer)
        if let last = lastArrival { intervals.append(now - last) }
        lastArrival = now
        // Host-side lag only: time from the frame's capture timestamp to delivery here.
        let lag = (now - pts.seconds) * 1000
        if lag > -1000 && lag < 5000 { deliveryLagMs.append(lag) }
        lock.unlock()

        if motion {
            let change = lumaChange(pixelBuffer)
            log(String(format: "motion %.0f %.3f", Date().timeIntervalSince1970 * 1000, change))
        }

        if encode { encodeFrame(pixelBuffer, pts: pts, capturedAt: now) }
    }

    func captureOutput(
        _ output: AVCaptureOutput, didDrop sampleBuffer: CMSampleBuffer,
        from connection: AVCaptureConnection
    ) {
        lock.lock()
        dropped += 1
        lock.unlock()
    }

    private func makeEncoder(width: Int, height: Int) -> VTCompressionSession? {
        var created: VTCompressionSession?
        let status = VTCompressionSessionCreate(
            allocator: nil, width: Int32(width), height: Int32(height),
            codecType: kCMVideoCodecType_H264, encoderSpecification: nil,
            imageBufferAttributes: nil, compressedDataAllocator: nil,
            outputCallback: nil, refcon: nil, compressionSessionOut: &created)
        guard status == noErr, let session = created else {
            log("encoder create failed: \(status)")
            return nil
        }
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(
            session, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        VTSessionSetProperty(
            session, key: kVTCompressionPropertyKey_ProfileLevel,
            value: kVTProfileLevel_H264_Main_AutoLevel)
        VTSessionSetProperty(
            session, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: 60 as CFNumber)
        VTSessionSetProperty(
            session, key: kVTCompressionPropertyKey_AverageBitRate, value: 8_000_000 as CFNumber)
        VTCompressionSessionPrepareToEncodeFrames(session)
        return session
    }

    private func encodeFrame(_ pixelBuffer: CVPixelBuffer, pts: CMTime, capturedAt: Double) {
        let w = CVPixelBufferGetWidth(pixelBuffer)
        let h = CVPixelBufferGetHeight(pixelBuffer)
        if encoder == nil { encoder = makeEncoder(width: w, height: h) }
        guard let encoder else { return }
        VTCompressionSessionEncodeFrame(
            encoder, imageBuffer: pixelBuffer, presentationTimeStamp: pts, duration: .invalid,
            frameProperties: nil, infoFlagsOut: nil
        ) { [self] status, _, sample in
            guard status == noErr, let sample else { return }
            let annexB = Self.annexB(from: sample)
            let done = CMClockGetTime(CMClockGetHostTimeClock()).seconds
            lock.lock()
            encodedFrames += 1
            encodedBytes += annexB.count
            encodeLagMs.append((done - capturedAt) * 1000)
            lock.unlock()
            if writeStream { stdout.write(annexB) }
        }
    }

    /// VideoToolbox emits AVCC (length-prefixed NAL units); browsers and ffmpeg want Annex B.
    static func annexB(from sample: CMSampleBuffer) -> Data {
        let startCode: [UInt8] = [0, 0, 0, 1]
        var out = Data()

        let attachments =
            CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
            as? [[CFString: Any]]
        let isKeyframe = !(attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool ?? false)

        if isKeyframe, let format = CMSampleBufferGetFormatDescription(sample) {
            var count = 0
            CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                format, parameterSetIndex: 0, parameterSetPointerOut: nil,
                parameterSetSizeOut: nil, parameterSetCountOut: &count, nalUnitHeaderLengthOut: nil)
            for index in 0..<count {
                var pointer: UnsafePointer<UInt8>?
                var size = 0
                CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                    format, parameterSetIndex: index, parameterSetPointerOut: &pointer,
                    parameterSetSizeOut: &size, parameterSetCountOut: nil,
                    nalUnitHeaderLengthOut: nil)
                if let pointer {
                    out.append(contentsOf: startCode)
                    out.append(pointer, count: size)
                }
            }
        }

        guard let block = CMSampleBufferGetDataBuffer(sample) else { return out }
        let total = CMBlockBufferGetDataLength(block)
        var bytes = [UInt8](repeating: 0, count: total)
        CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: total, destination: &bytes)
        var offset = 0
        while offset + 4 <= total {
            let length =
                Int(bytes[offset]) << 24 | Int(bytes[offset + 1]) << 16
                | Int(bytes[offset + 2]) << 8 | Int(bytes[offset + 3])
            offset += 4
            guard length > 0, offset + length <= total else { break }
            out.append(contentsOf: startCode)
            out.append(contentsOf: bytes[offset..<(offset + length)])
            offset += length
        }
        return out
    }

    func summary(seconds: Double, cpu: Double, discoveryWait: Double) -> [String: Any] {
        lock.lock()
        defer { lock.unlock() }
        func percentile(_ values: [Double], _ p: Double) -> Double {
            guard !values.isEmpty else { return 0 }
            let sorted = values.sorted()
            return sorted[min(sorted.count - 1, Int(Double(sorted.count) * p))]
        }
        func round1(_ value: Double) -> Double { (value * 10).rounded() / 10 }
        return [
            "width": width,
            "height": height,
            "seconds": round1(seconds),
            "frames": frames,
            "dropped": dropped,
            "fps_avg": round1(Double(frames) / seconds),
            "frame_interval_ms_p50": round1(percentile(intervals, 0.5) * 1000),
            "frame_interval_ms_p95": round1(percentile(intervals, 0.95) * 1000),
            "frame_interval_ms_max": round1((intervals.max() ?? 0) * 1000),
            "host_delivery_lag_ms_p50": round1(percentile(deliveryLagMs, 0.5)),
            "host_delivery_lag_ms_p95": round1(percentile(deliveryLagMs, 0.95)),
            "encode_lag_ms_p50": round1(percentile(encodeLagMs, 0.5)),
            "encode_lag_ms_p95": round1(percentile(encodeLagMs, 0.95)),
            "encoded_frames": encodedFrames,
            "bitrate_kbps": round1(Double(encodedBytes) * 8 / 1000 / seconds),
            "cpu_percent_of_one_core": round1(cpu / seconds * 100),
            "runtime_errors": interruptions,
            "discovery_wait_s": round1(discoveryWait),
        ]
    }
}

// MARK: - CLI

var arguments = Array(CommandLine.arguments.dropFirst())
let command = arguments.isEmpty ? "list" : arguments.removeFirst()

func option(_ name: String) -> String? {
    guard let index = arguments.firstIndex(of: name), index + 1 < arguments.count else { return nil }
    return arguments[index + 1]
}

enableScreenCaptureDevices()

switch command {
case "list":
    let (devices, waited) = discoverDevices(timeout: 8)
    log("camera authorization: \(AVCaptureDevice.authorizationStatus(for: .video).rawValue) (3 = authorized)")
    if devices.isEmpty { log("no iOS screen capture devices found after 8s (USB cable? trusted? unlocked?)") }
    for device in devices {
        print("\(device.uniqueID)\t\(device.localizedName)\t\(device.modelID)")
    }
    log(String(format: "discovery took %.1fs", waited))

case "measure", "stream":
    let isStream = command == "stream"
    let seconds = Double(option("--seconds") ?? (isStream ? "0" : "20")) ?? 20
    let encode = isStream || !arguments.contains("--no-encode")

    guard ensureCameraAccess() else { exit(2) }
    let (devices, waited) = discoverDevices(timeout: 10)
    let wanted = option("--udid").map(normalize)
    guard
        let device = devices.first(where: { wanted == nil || normalize($0.uniqueID) == wanted })
    else {
        log("device not found; available: \(devices.map(\.uniqueID))")
        exit(3)
    }
    log("capturing \(device.localizedName) (\(device.uniqueID))")

    let capture = Capture(
        encode: encode, writeStream: isStream, motion: arguments.contains("--motion"))
    do { try capture.start(device: device) } catch {
        log("could not start capture: \(error)")
        exit(4)
    }

    let startedAt = Date()
    let cpuAtStart = cpuSeconds()
    var nextTick = startedAt.addingTimeInterval(1)
    while seconds == 0 || Date().timeIntervalSince(startedAt) < seconds {
        RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        if Date() >= nextTick {
            let (frames, bytes) = capture.tick()
            log("fps=\(frames) kbps=\(bytes * 8 / 1000)")
            nextTick = nextTick.addingTimeInterval(1)
        }
    }
    let elapsed = Date().timeIntervalSince(startedAt)
    let cpu = cpuSeconds() - cpuAtStart
    capture.stop()

    if !isStream {
        let summary = capture.summary(seconds: elapsed, cpu: cpu, discoveryWait: waited)
        let data = try! JSONSerialization.data(withJSONObject: summary, options: [.sortedKeys])
        print(String(data: data, encoding: .utf8)!)
    }

default:
    log("usage: ios-capture list | measure [--udid U] [--seconds N] [--no-encode] | stream [--udid U]")
    exit(64)
}
