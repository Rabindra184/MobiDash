// Throwaway probe for XEN-110: each time it becomes active it records what data of an earlier
// run it can still see (files, preferences, keychain, memory), then writes that data again.
import SwiftUI
import Security

enum Probe {
    static var inMemory: String?
    static var last = "…"

    static func keychain(read: Bool, value: String = "") -> String? {
        let base: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                   kSecAttrService as String: "xenon-cleanup-probe",
                                   kSecAttrAccount as String: "marker"]
        if read {
            var q = base; q[kSecReturnData as String] = true
            var out: AnyObject?
            guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
            return String(data: d, encoding: .utf8)
        }
        SecItemDelete(base as CFDictionary)
        var q = base; q[kSecValueData as String] = value.data(using: .utf8)!
        SecItemAdd(q as CFDictionary, nil)
        return nil
    }

    static func run() {
        let fm = FileManager.default
        let home = URL(fileURLWithPath: NSHomeDirectory())
        let places = ["Documents/marker.txt", "Library/Application Support/marker.txt",
                      "Library/Caches/marker.txt", "tmp/marker.txt", "Documents/deep/er/marker.txt"]
        var found: [String: Any] = ["pid": ProcessInfo.processInfo.processIdentifier,
                                    "at": ISO8601DateFormatter().string(from: Date())]
        found["defaults"] = UserDefaults.standard.string(forKey: "marker") ?? NSNull()
        found["memory"] = inMemory ?? NSNull()
        found["keychain"] = keychain(read: true) ?? NSNull()
        for p in places {
            found[p] = (try? String(contentsOf: home.appendingPathComponent(p))) ?? NSNull()
        }
        let stamp = String(Int(Date().timeIntervalSince1970))
        for p in places {
            let url = home.appendingPathComponent(p)
            try? fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? stamp.write(to: url, atomically: true, encoding: .utf8)
        }
        UserDefaults.standard.set(stamp, forKey: "marker")
        UserDefaults.standard.synchronize()
        inMemory = stamp
        _ = keychain(read: false, value: stamp)
        let reports = home.appendingPathComponent("Documents/reports")
        try? fm.createDirectory(at: reports, withIntermediateDirectories: true)
        let data = try! JSONSerialization.data(withJSONObject: found, options: [.prettyPrinted, .sortedKeys])
        try? data.write(to: reports.appendingPathComponent("\(stamp).json"))
        last = String(data: data, encoding: .utf8)!
    }
}

@main
struct CleanupProbeApp: App {
    @State private var text = "…"
    var body: some Scene {
        WindowGroup {
            ScrollView { Text(text).font(.system(.footnote, design: .monospaced)).padding() }
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
                    Probe.run(); text = Probe.last
                }
        }
    }
}
