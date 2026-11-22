// Spike S4 iOS call-audio test app: plays the stimulus in the audio mode a call app would use, so
// the Mac can check whether the CoreMediaIO capture (ios-audio-probe) hears it.
//
// Launch arguments (pass through WebDriverAgent / Appium `processArguments`):
//   -mode media     AVAudioSession .playback (control, same as Safari media)
//   -mode voicechat .playAndRecord + .voiceChat, voice processing on, microphone running
//                   (what a two-way VoIP app does)
//   -mode callkit   voicechat inside a CallKit call (CXStartCallAction, audio session activated
//                   by CallKit), like WhatsApp or Teams on iOS
//   -delay N        seconds before the first play (default 4)
//   -plays N        number of plays, 4 s apart after each stimulus (default 3)
//   -tapPort N      device port for the downlink tap (default 8301; reach it with iproxy)
//
// Downlink tap (the "app-side tap" a VoIP app under test could ship in debug builds): the app
// streams the decoded far-end audio it hands to the audio stack, the way a VoIP SDK's
// remote-audio frame callback would, to whoever connects to the tap port: one JSON header line
// {"sr","ch","format":"f32le","t0"} sent on connect, then float32 PCM in real time (100 ms
// frames, silence between plays). t0 is the device wall clock (s) of the first sample. It does
// not depend on the route iOS picks, so it works in CallKit calls. It sits upstream of the audio
// stack, so it shows what the app received, not that the speaker played it. (A render tap on the
// player was tried first; it gave nothing only because the engine had stopped, see below.)
// Status: device port 8302 sends one JSON line per second (engine, player, route).
// The screen shows the state; nothing needs a tap once microphone permission is granted.

import AVFoundation
import CallKit
import Network
import SwiftUI

final class Runner: NSObject, ObservableObject, CXProviderDelegate {
    @Published var status = "idle"
    let mode: String
    let delay: Double
    let plays: Int
    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private var buffer: AVAudioPCMBuffer!
    private var provider: CXProvider?
    private let controller = CXCallController()
    private let callID = UUID()
    private var listener: NWListener?
    private var tapConn: NWConnection?
    private var tapHeaderSent = false
    private var tapTimer: DispatchSourceTimer?
    private var restarts = 0
    private var statusListener: NWListener?
    private var statusConns: [NWConnection] = []
    private var downlinkPos: Int?   // read position in the stimulus while a play is "received"
    private let tapQueue = DispatchQueue(label: "tap")

    override init() {
        let d = UserDefaults.standard  // `-mode x` launch arguments land in the argument domain
        mode = d.string(forKey: "mode") ?? "media"
        delay = d.object(forKey: "delay") as? Double ?? Double(d.string(forKey: "delay") ?? "") ?? 4
        plays = Int(d.string(forKey: "plays") ?? "") ?? 3
        super.init()
    }

    func log(_ s: String) {
        NSLog("callaudio: %@", s)
        DispatchQueue.main.async { self.status = s }
    }

    private func startTapServer() {
        let port = UInt16(UserDefaults.standard.string(forKey: "tapPort") ?? "") ?? 8301
        guard let l = try? NWListener(using: .tcp, on: NWEndpoint.Port(rawValue: port)!) else {
            log("tap listener failed"); return
        }
        l.newConnectionHandler = { conn in
            self.tapQueue.async {
                self.tapConn?.cancel()
                self.tapConn = conn
                let hdr = "{\"sr\":48000,\"ch\":1,\"format\":\"f32le\",\"t0\":\(Date().timeIntervalSince1970),\"mode\":\"\(self.mode)\"}\n"
                conn.send(content: hdr.data(using: .utf8), completion: .idempotent)
                self.tapHeaderSent = true
            }
            conn.start(queue: self.tapQueue)
        }
        l.start(queue: tapQueue)
        listener = l
    }

    /// 100 ms frames of the downlink: stimulus samples while a play is being "received",
    /// silence otherwise. Runs whenever a client is connected, from launch on.
    private func startTapPump() {
        let t = DispatchSource.makeTimerSource(queue: tapQueue)
        t.schedule(deadline: .now(), repeating: .milliseconds(100), leeway: .milliseconds(2))
        let n = 4800
        t.setEventHandler {
            var frame = [Float](repeating: 0, count: n)
            if let pos = self.downlinkPos, let b = self.buffer, let src = b.floatChannelData?[0] {
                let len = Int(b.frameLength)
                let k = max(0, min(n, len - pos))
                for i in 0..<k { frame[i] = src[pos + i] }
                self.downlinkPos = pos + n < len ? pos + n : nil
            }
            guard let c = self.tapConn, self.tapHeaderSent else { return }
            c.send(content: frame.withUnsafeBufferPointer { Data(buffer: $0) }, completion: .idempotent)
        }
        t.resume()
        tapTimer = t
    }

    /// Port 8302: one JSON status line per second (engine and player state, route), readable
    /// with iproxy even when WebDriverAgent is not available.
    private func startStatusServer() {
        guard let l = try? NWListener(using: .tcp, on: 8302) else { return }
        l.newConnectionHandler = { c in
            c.start(queue: self.tapQueue)
            self.tapQueue.async { self.statusConns.append(c) }
        }
        l.start(queue: tapQueue)
        statusListener = l
        Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in
            let s = AVAudioSession.sharedInstance()
            let t = self.player.lastRenderTime.flatMap { self.player.playerTime(forNodeTime: $0) }
            let d: [String: Any] = [
                "t": Date().timeIntervalSince1970, "status": self.status, "mode": self.mode,
                "engineRunning": self.engine.isRunning, "playerPlaying": self.player.isPlaying,
                "playerSample": t?.sampleTime ?? -1, "engineRestarts": self.restarts,
                "outputFormat": "\(self.engine.outputNode.outputFormat(forBus: 0))",
                "route": s.currentRoute.outputs.map { $0.portType.rawValue },
                "category": s.category.rawValue, "audioMode": s.mode.rawValue,
            ]
            var line = (try? JSONSerialization.data(withJSONObject: d)) ?? Data()
            line.append(10)
            self.tapQueue.async { self.statusConns.forEach { $0.send(content: line, completion: .idempotent) } }
        }
    }

    func start() {
        startStatusServer()
        startTapServer()
        startTapPump()
        let url = Bundle.main.url(forResource: "stimulus", withExtension: "wav")!
        let file = try! AVAudioFile(forReading: url)
        buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length))
        try! file.read(into: buffer)
        let session = AVAudioSession.sharedInstance()
        do {
            if mode == "media" {
                try session.setCategory(.playback, mode: .default)
                try session.setActive(true)
                runEngine(voice: false)
            } else {
                try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker])
                AVAudioApplication.requestRecordPermission { ok in
                    self.log("mic permission \(ok)")
                    DispatchQueue.main.async {
                        if self.mode == "callkit" { self.startCall() } else {
                            try? session.setActive(true)
                            self.runEngine(voice: true)
                        }
                    }
                }
            }
        } catch { log("session error \(error)") }
    }

    private func startCall() {
        let config = CXProviderConfiguration()
        config.supportsVideo = false
        config.maximumCallGroups = 1
        config.supportedHandleTypes = [.generic]
        let p = CXProvider(configuration: config)
        p.setDelegate(self, queue: nil)
        provider = p
        let action = CXStartCallAction(call: callID, handle: CXHandle(type: .generic, value: "xenon-callee"))
        controller.request(CXTransaction(action: action)) { err in
            self.log(err == nil ? "callkit call requested" : "callkit error \(err!)")
        }
    }

    func providerDidReset(_ provider: CXProvider) {}

    func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
        provider.reportOutgoingCall(with: action.callUUID, startedConnectingAt: Date())
        action.fulfill()
        provider.reportOutgoingCall(with: action.callUUID, connectedAt: Date())
    }

    func provider(_ provider: CXProvider, perform action: CXEndCallAction) { action.fulfill() }

    // CallKit owns activation: audio may only start once the system activates the session.
    func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
        log("callkit audio session activated")
        runEngine(voice: true)
    }

    private func runEngine(voice: Bool) {
        do {
            if voice {
                try engine.inputNode.setVoiceProcessingEnabled(true)
                // keep the microphone running, as in a call
                let fmt = engine.inputNode.outputFormat(forBus: 0)
                engine.inputNode.installTap(onBus: 0, bufferSize: 1024, format: fmt) { _, _ in }
            }
            engine.attach(player)
            engine.connect(player, to: engine.mainMixerNode, format: buffer.format)
            // Turning on voice processing (and CallKit's route change) reconfigures the I/O and
            // stops the engine: without this restart nothing plays in the call modes.
            NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange,
                                                   object: engine, queue: .main) { _ in
                self.restarts += 1
                do { try self.engine.start(); self.player.play() } catch { self.log("restart failed \(error)") }
            }
            try engine.start()
            player.play()
            let s = AVAudioSession.sharedInstance()
            log("engine running mode=\(mode) category=\(s.category.rawValue) audioMode=\(s.mode.rawValue) route=\(s.currentRoute.outputs.map { $0.portType.rawValue })")
            schedulePlays()
        } catch { log("engine error \(error)") }
    }

    /// Plays at fixed times (delay, then every stimulus length + 4 s). Not chained on the
    /// player's completion: an engine restart drops pending completions.
    private func schedulePlays() {
        let period = Double(buffer.frameLength) / buffer.format.sampleRate + 4
        for i in 0..<plays {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay + Double(i) * period) {
                self.log("play \(i + 1)/\(self.plays) at \(Date().timeIntervalSince1970) restarts=\(self.restarts)")
                self.tapQueue.async { self.downlinkPos = 0 }   // the same frames go to the tap
                if !self.engine.isRunning { try? self.engine.start() }
                self.player.scheduleBuffer(self.buffer, at: nil, options: [], completionHandler: nil)
                if !self.player.isPlaying { self.player.play() }
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + delay + Double(plays) * period + 1) { self.finish() }
    }

    private func finish() {
        if mode == "callkit" {
            controller.request(CXTransaction(action: CXEndCallAction(call: callID))) { _ in }
        }
        log("done mode=\(mode)")
    }
}

@main
struct CallAudioProbeApp: App {
    @StateObject private var runner = Runner()
    var body: some Scene {
        WindowGroup {
            VStack(spacing: 12) {
                Text("Call audio probe").font(.headline)
                Text(runner.status).font(.system(.body, design: .monospaced))
            }
            .padding()
            .onAppear { runner.start() }
        }
    }
}
