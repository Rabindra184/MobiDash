// Xenon iOS screen capture helper (docs/adr/0006). Captures a USB-connected iPhone through
// CoreMediaIO / AVFoundation, the route QuickTime uses, with no WebDriverAgent involved.
//
//   xenon-ios-capture list
//       One JSON line per capture device: {"uniqueID","name"}.
//   xenon-ios-capture serve (--unique-id ID | --device-name NAME) --connect 127.0.0.1:PORT --token T
//                          [--max-size 1280]
//       With --device-name, picks the capture device of that name, or the only one there is.
//       (Choosing here rather than from a separate `list` run matters: right after another
//       process enumerates the iPhone's capture device it is briefly unavailable.)
//       Connects to the Node, sends "T\n", then the scrcpy 2.x stream layout so the Node can reuse
//       its reader: 12-byte codec meta ("h264", width, height as big-endian u32, sent once the
//       first frame shows the device's size), then frames of
//       8-byte pts (bit 63 = codec config, bit 62 = keyframe, microseconds) + 4-byte length +
//       H.264 Annex B payload. Exits when the Node closes the connection or the device goes away.
//       The Node sends nothing after it connects, so its end closing is seen by reading, not by
//       the next write: a capture that has stopped delivering frames never writes again.
//
// `serve` must run as its own app (see build-app.sh) to hold camera permission.

import AVFoundation
import CoreMediaIO
import Foundation
import VideoToolbox

setvbuf(stderr, nil, _IONBF, 0)

func log(_ message: String) {
    FileHandle.standardError.write(("xenon-ios-capture: " + message + "\n").data(using: .utf8)!)
}

func fail(_ message: String, code: Int32) -> Never {
    log(message)
    exit(code)
}

/// iOS devices only appear as capture devices after this opt-in.
func enableScreenCaptureDevices() {
    var address = CMIOObjectPropertyAddress(
        mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyAllowScreenCaptureDevices),
        mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
        mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain))
    var allow: UInt32 = 1
    CMIOObjectSetPropertyData(
        CMIOObjectID(kCMIOObjectSystemObject), &address, 0, nil,
        UInt32(MemoryLayout<UInt32>.size), &allow)
}

func captureDevices() -> [AVCaptureDevice] {
    AVCaptureDevice.DiscoverySession(
        deviceTypes: [.external], mediaType: .muxed, position: .unspecified
    ).devices
}

/// Devices arrive asynchronously after the opt-in; spin the run loop until they settle.
func waitForDevices(timeout: TimeInterval, until found: ([AVCaptureDevice]) -> Bool) -> [AVCaptureDevice] {
    let deadline = Date().addingTimeInterval(timeout)
    var settledAt: Date?
    while Date() < deadline {
        RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        let devices = captureDevices()
        if found(devices) { return devices }
        if !devices.isEmpty {
            settledAt = settledAt ?? Date()
            if Date().timeIntervalSince(settledAt!) > 1.5 { return devices }
        }
    }
    return captureDevices()
}

func option(_ name: String, in args: [String]) -> String? {
    guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
    return args[i + 1]
}

// MARK: - Output

/// Writes the framed stream to the Node. A write to a closed socket raises SIGPIPE, which ends
/// the process: exactly what should happen when the Node stops the stream. A helper with no
/// frames to write would never find out that way, so the socket is also watched for the Node's
/// end closing (`exitWhenNodeCloses`).
final class Output {
    private let handle: FileHandle
    private let fd: Int32
    private var closeWatch: DispatchSourceRead?
    private let lock = NSLock()
    private var lastConfig = Data()

    init(host: String, port: UInt16, token: String) {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { fail("socket() failed", code: 5) }
        var noDelay: Int32 = 1
        setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &noDelay, socklen_t(MemoryLayout<Int32>.size))
        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        inet_pton(AF_INET, host, &addr.sin_addr)
        let connected = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard connected == 0 else { fail("cannot connect to the Node at \(host):\(port)", code: 5) }
        self.fd = fd
        handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        handle.write((token + "\n").data(using: .utf8)!)
    }

    /// The Node never sends anything, so the socket becoming readable is its end closing (or
    /// the Node dying). Without this a helper whose capture delivers no frames stays for ever,
    /// holding the phone's capture device.
    func exitWhenNodeCloses() {
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .global())
        let fd = self.fd
        source.setEventHandler {
            var scratch = [UInt8](repeating: 0, count: 64)
            let n = recv(fd, &scratch, scratch.count, 0)
            // A reset is the usual close: the Node drops a socket with frames still unread.
            if n == 0 || (n < 0 && errno != EAGAIN && errno != EINTR) {
                fail("the Node closed the connection", code: 0)
            }
        }
        source.resume()
        closeWatch = source
    }

    func meta(width: Int, height: Int) {
        var data = Data("h264".utf8)
        data.append(be32(UInt32(width)))
        data.append(be32(UInt32(height)))
        write(data)
    }

    /// Sends the codec config only when it changed, then the picture.
    func frame(config: Data?, keyframe: Bool, ptsMicros: UInt64, payload: Data) {
        lock.lock()
        defer { lock.unlock() }
        if let config, config != lastConfig {
            lastConfig = config
            writeLocked(packet(pts: 1 << 63, payload: config))
        }
        let flags: UInt64 = keyframe ? 1 << 62 : 0
        writeLocked(packet(pts: flags | (ptsMicros & ((1 << 62) - 1)), payload: payload))
    }

    private func packet(pts: UInt64, payload: Data) -> Data {
        var data = Data(capacity: 12 + payload.count)
        data.append(be64(pts))
        data.append(be32(UInt32(payload.count)))
        data.append(payload)
        return data
    }

    private func write(_ data: Data) {
        lock.lock()
        writeLocked(data)
        lock.unlock()
    }

    private func writeLocked(_ data: Data) { handle.write(data) }
}

func be32(_ v: UInt32) -> Data { withUnsafeBytes(of: v.bigEndian) { Data($0) } }
func be64(_ v: UInt64) -> Data { withUnsafeBytes(of: v.bigEndian) { Data($0) } }

// MARK: - Capture and encode

final class Capture: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    let session = AVCaptureSession()
    let queue = DispatchQueue(label: "xenon.capture")
    let output: Output
    let maxSize: Int
    private let video = AVCaptureVideoDataOutput()
    /// Learned from the first frame: the device's size is not known before capture starts, and
    /// learned again when the device turns between portrait and landscape.
    private var target: (width: Int, height: Int)?
    private var encoder: VTCompressionSession?
    private var firstPts: CMTime?
    /// The codec meta goes out once; a later size reaches the viewer in the new codec config.
    private var announced = false
    /// The device's screen in pixels the way it is turned now, from the first frame (which comes
    /// before any scaling is set up). A turn only swaps it.
    private var native: (Int, Int)?
    /// The first encode failure is logged; a run of them would fill the log.
    private var encodeFailed = false

    init(output: Output, maxSize: Int) {
        self.output = output
        self.maxSize = maxSize
    }

    private func settings(width: Int? = nil, height: Int? = nil) -> [String: Any] {
        var settings: [String: Any] = [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        ]
        if let width, let height {
            settings[kCVPixelBufferWidthKey as String] = width
            settings[kCVPixelBufferHeightKey as String] = height
        }
        return settings
    }

    func start(device: AVCaptureDevice) throws {
        let input = try AVCaptureDeviceInput(device: device)
        guard session.canAddInput(input) else { throw NSError(domain: "capture", code: 1) }
        session.addInput(input)
        video.videoSettings = settings()
        video.alwaysDiscardsLateVideoFrames = true
        video.setSampleBufferDelegate(self, queue: queue)
        guard session.canAddOutput(video) else { throw NSError(domain: "capture", code: 2) }
        session.addOutput(video)

        NotificationCenter.default.addObserver(
            forName: .AVCaptureDeviceWasDisconnected, object: device, queue: nil
        ) { _ in fail("device disconnected", code: 0) }
        NotificationCenter.default.addObserver(
            forName: .AVCaptureSessionRuntimeError, object: session, queue: nil
        ) { note in
            fail("capture error: \(String(describing: note.userInfo?[AVCaptureSessionErrorKey]))", code: 6)
        }
        // Only said, not acted on: macOS can stop a capture without disconnecting the phone
        // (docs/adr/0006), and the Node decides what a stream without frames means.
        for (name, what) in [
            (Notification.Name.AVCaptureSessionWasInterrupted, "capture interrupted"),
            (Notification.Name.AVCaptureSessionInterruptionEnded, "capture interruption ended"),
            (Notification.Name.AVCaptureSessionDidStopRunning, "capture stopped running"),
        ] {
            NotificationCenter.default.addObserver(forName: name, object: session, queue: nil) { _ in
                log(what)
            }
        }
        session.startRunning()
    }

    private func makeEncoder(width: Int, height: Int) -> VTCompressionSession? {
        var created: VTCompressionSession?
        guard VTCompressionSessionCreate(
            allocator: nil, width: Int32(width), height: Int32(height),
            codecType: kCMVideoCodecType_H264, encoderSpecification: nil,
            imageBufferAttributes: nil, compressedDataAllocator: nil,
            outputCallback: nil, refcon: nil, compressionSessionOut: &created) == noErr,
            let session = created
        else { return nil }
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_Main_AutoLevel)
        // A keyframe at least every 2 seconds so a new viewer starts quickly.
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: 2 as CFNumber)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_MaxKeyFrameInterval, value: 120 as CFNumber)
        VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: 6_000_000 as CFNumber)
        VTCompressionSessionPrepareToEncodeFrames(session)
        return session
    }

    func captureOutput(
        _ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer,
        from connection: AVCaptureConnection
    ) {
        guard let pixels = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let size = (CVPixelBufferGetWidth(pixels), CVPixelBufferGetHeight(pixels))
        if let current = target, let turned = native,
            (size.0 > size.1) != (current.width > current.height)
        {
            // The device turned: the output still scales to the old size, so frames arrive
            // letterboxed in the other orientation and would all be dropped below. The screen
            // itself is the same size the other way round; start a new encoder for that, whose
            // codec config tells the viewer the new size.
            log("device turned: \(size.0)x\(size.1) frames for a \(current.width)x\(current.height) stream")
            if let old = encoder { VTCompressionSessionInvalidate(old) }
            encoder = nil
            target = nil
            native = (turned.1, turned.0)
        }
        if target == nil {
            if native == nil { native = size }
            let source = native ?? size
            let goal = scaled(source, maxSize: maxSize)
            target = goal
            guard let made = makeEncoder(width: goal.0, height: goal.1) else {
                fail("could not create the H.264 encoder", code: 4)
            }
            encoder = made
            if !announced {
                self.output.meta(width: goal.0, height: goal.1)
                announced = true
            }
            log("device \(source.0)x\(source.1), streaming \(goal.0)x\(goal.1)")
            // Scaling in the capture output, before encoding, keeps encode time and bitrate down.
            if goal != size { video.videoSettings = settings(width: goal.0, height: goal.1) }
        }
        // Frames from before the size change are dropped.
        guard let encoder, let target, size == (target.width, target.height) else { return }
        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        if firstPts == nil { firstPts = pts }
        let micros = UInt64(max(0, CMTimeGetSeconds(CMTimeSubtract(pts, firstPts!)) * 1_000_000))
        VTCompressionSessionEncodeFrame(
            encoder, imageBuffer: pixels, presentationTimeStamp: pts, duration: .invalid,
            frameProperties: nil, infoFlagsOut: nil
        ) { [self] status, _, sample in
            guard status == noErr, let sample else {
                if !self.encodeFailed {
                    self.encodeFailed = true
                    log("the H.264 encoder refused a frame (status \(status)); later failures are not logged")
                }
                return
            }
            let (config, payload, keyframe) = Self.split(sample)
            self.output.frame(config: config, keyframe: keyframe, ptsMicros: micros, payload: payload)
        }
    }

    /// VideoToolbox emits AVCC; the viewer wants Annex B, with the parameter sets on their own.
    static func split(_ sample: CMSampleBuffer) -> (config: Data?, payload: Data, keyframe: Bool) {
        let startCode: [UInt8] = [0, 0, 0, 1]
        let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]]
        let keyframe = !(attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool ?? false)

        var config: Data?
        if keyframe, let format = CMSampleBufferGetFormatDescription(sample) {
            var count = 0
            CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                format, parameterSetIndex: 0, parameterSetPointerOut: nil, parameterSetSizeOut: nil,
                parameterSetCountOut: &count, nalUnitHeaderLengthOut: nil)
            var sets = Data()
            for index in 0..<count {
                var pointer: UnsafePointer<UInt8>?
                var size = 0
                CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                    format, parameterSetIndex: index, parameterSetPointerOut: &pointer,
                    parameterSetSizeOut: &size, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil)
                if let pointer {
                    sets.append(contentsOf: startCode)
                    sets.append(pointer, count: size)
                }
            }
            config = sets
        }

        var payload = Data()
        if let block = CMSampleBufferGetDataBuffer(sample) {
            let total = CMBlockBufferGetDataLength(block)
            var bytes = [UInt8](repeating: 0, count: total)
            CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: total, destination: &bytes)
            var offset = 0
            while offset + 4 <= total {
                let length = Int(bytes[offset]) << 24 | Int(bytes[offset + 1]) << 16
                    | Int(bytes[offset + 2]) << 8 | Int(bytes[offset + 3])
                offset += 4
                guard length > 0, offset + length <= total else { break }
                payload.append(contentsOf: startCode)
                payload.append(contentsOf: bytes[offset..<(offset + length)])
                offset += length
            }
        }
        return (config, payload, keyframe)
    }
}

/// Largest size within `maxSize` on the long edge, keeping the aspect ratio, with even sides.
func scaled(_ size: (Int, Int), maxSize: Int) -> (Int, Int) {
    let (w, h) = size
    let longest = max(w, h)
    guard longest > maxSize else { return (w & ~1, h & ~1) }
    let factor = Double(maxSize) / Double(longest)
    return (Int(Double(w) * factor) & ~1, Int(Double(h) * factor) & ~1)
}

// MARK: - CLI

let args = Array(CommandLine.arguments.dropFirst())
enableScreenCaptureDevices()

switch args.first {
case "list":
    for device in waitForDevices(timeout: 6, until: { _ in false }) {
        let line: [String: Any] = ["uniqueID": device.uniqueID, "name": device.localizedName]
        let data = try! JSONSerialization.data(withJSONObject: line, options: [.sortedKeys])
        print(String(data: data, encoding: .utf8)!)
    }

case "serve":
    let uniqueID = option("--unique-id", in: args)
    let deviceName = option("--device-name", in: args)
    guard uniqueID != nil || deviceName != nil,
        let connectTo = option("--connect", in: args),
        let token = option("--token", in: args)
    else {
        fail("usage: serve (--unique-id ID | --device-name NAME) --connect HOST:PORT --token T [--max-size N]", code: 64)
    }
    let parts = connectTo.split(separator: ":")
    guard parts.count == 2, let port = UInt16(parts[1]) else { fail("bad --connect \(connectTo)", code: 64) }
    let maxSize = Int(option("--max-size", in: args) ?? "1280") ?? 1280

    switch AVCaptureDevice.authorizationStatus(for: .video) {
    case .authorized: break
    case .notDetermined:
        log("asking for camera permission (a macOS prompt appears on this host's screen)")
        let wait = DispatchSemaphore(value: 0)
        var granted = false
        AVCaptureDevice.requestAccess(for: .video) { granted = $0; wait.signal() }
        wait.wait()
        if !granted { fail("camera permission denied", code: 2) }
    default:
        fail("camera permission denied: allow Xenon Capture in System Settings > Privacy & Security > Camera", code: 2)
    }

    func choose(_ devices: [AVCaptureDevice]) -> AVCaptureDevice? {
        if let uniqueID { return devices.first { $0.uniqueID == uniqueID } }
        let named = devices.filter { $0.localizedName == deviceName }
        if named.count == 1 { return named[0] }
        // CoreMediaIO does not expose the UDID; with one iPhone attached there is no doubt.
        return named.isEmpty && devices.count == 1 ? devices[0] : nil
    }
    let devices = waitForDevices(timeout: 20) { choose($0) != nil }
    guard let device = choose(devices) else {
        if devices.isEmpty { fail("no iOS screen capture device found (is the iPhone on USB?)", code: 3) }
        fail("cannot tell which capture device is \(uniqueID ?? deviceName ?? "")"
            + " among \(devices.map(\.localizedName)): give each iPhone a unique name", code: 3)
    }
    let output = Output(host: String(parts[0]), port: port, token: token)
    output.exitWhenNodeCloses()
    let capture = Capture(output: output, maxSize: maxSize)
    do { try capture.start(device: device) } catch { fail("could not start capture: \(error)", code: 4) }
    log("capturing \(device.localizedName)")
    RunLoop.current.run()

default:
    fail("usage: xenon-ios-capture list | serve --unique-id ID --connect HOST:PORT --token T [--max-size N]", code: 64)
}
