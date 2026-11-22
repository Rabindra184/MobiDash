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
// The screen shows the state; nothing needs a tap once microphone permission is granted.

import AVFoundation
import CallKit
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

    func start() {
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
            try engine.start()
            player.play()
            let s = AVAudioSession.sharedInstance()
            log("engine running mode=\(mode) category=\(s.category.rawValue) audioMode=\(s.mode.rawValue) route=\(s.currentRoute.outputs.map { $0.portType.rawValue })")
            schedule(remaining: plays, after: delay)
        } catch { log("engine error \(error)") }
    }

    private func schedule(remaining: Int, after: Double) {
        guard remaining > 0 else {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.finish() }
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + after) {
            self.log("play \(self.plays - remaining + 1)/\(self.plays) at \(Date().timeIntervalSince1970)")
            self.player.scheduleBuffer(self.buffer, at: nil, options: []) {
                self.schedule(remaining: remaining - 1, after: 4)
            }
        }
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
