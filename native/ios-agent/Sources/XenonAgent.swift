// The Xenon iOS agent (ADR-0009). One long-running UI test that listens on a device port
// (XENON_AGENT_PORT, default 8300; set it as TEST_RUNNER_XENON_AGENT_PORT for xcodebuild) and
// answers one JSON command per line with one JSON reply per line.
//
// The command set matches the Android agent: info, find, tap, type, launchApp, terminateApp,
// currentApp, pressKey, screenshot. Waits, retries and assertions live in the Node runtime.

import Network
import XCTest

final class XenonAgent: XCTestCase {
    private var listener: NWListener?
    private var currentApp = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    private var currentAppId = "com.apple.springboard"

    func testServe() throws {
        let port = UInt16(ProcessInfo.processInfo.environment["XENON_AGENT_PORT"] ?? "") ?? 8300
        let listener = try NWListener(using: .tcp, on: NWEndpoint.Port(rawValue: port)!)
        listener.newConnectionHandler = { [weak self] connection in self?.serve(connection) }
        listener.start(queue: DispatchQueue(label: "xenon.agent.network"))
        self.listener = listener
        NSLog("XenonAgent listening on \(port)")
        // XCTest queries must run on the main thread: keep its run loop turning forever and
        // hop onto it for every command.
        while true {
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        }
    }

    // MARK: - Connection

    private func serve(_ connection: NWConnection) {
        connection.start(queue: DispatchQueue(label: "xenon.agent.connection"))
        var buffer = Data()
        func receive() {
            connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { data, _, done, error in
                if let data { buffer.append(data) }
                while let newline = buffer.firstIndex(of: 0x0A) {
                    let line = buffer.subdata(in: buffer.startIndex..<newline)
                    buffer.removeSubrange(buffer.startIndex...newline)
                    // Commands run one at a time on the main thread, in order.
                    var reply: [String: Any] = [:]
                    DispatchQueue.main.sync { reply = self.handle(line) }
                    var out = (try? JSONSerialization.data(withJSONObject: reply)) ?? Data("{}".utf8)
                    out.append(0x0A)
                    connection.send(content: out, completion: .contentProcessed { _ in })
                }
                if done || error != nil { connection.cancel() } else { receive() }
            }
        }
        receive()
    }

    // MARK: - Commands

    private func handle(_ line: Data) -> [String: Any] {
        guard let request = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] else {
            return error(nil, "invalid_request", "not a JSON object")
        }
        let id = request["id"]
        let started = Date()
        var reply: [String: Any]
        switch request["command"] as? String ?? "" {
        case "info":
            let size = XCUIApplication(bundleIdentifier: "com.apple.springboard").frame.size
            reply = ok(id).merging([
                "platform": "ios", "osVersion": UIDevice.current.systemVersion,
                "model": UIDevice.current.model, "width": size.width, "height": size.height,
            ]) { $1 }
        case "launchApp":
            guard let appId = request["appId"] as? String else { return error(id, "invalid_request", "appId is required") }
            let app = XCUIApplication(bundleIdentifier: appId)
            app.launch()
            currentApp = app
            currentAppId = appId
            reply = app.wait(for: .runningForeground, timeout: 10)
                ? ok(id) : error(id, "timeout", "\(appId) did not come to the foreground")
        case "terminateApp":
            guard let appId = request["appId"] as? String else { return error(id, "invalid_request", "appId is required") }
            XCUIApplication(bundleIdentifier: appId).terminate()
            reply = ok(id)
        case "currentApp":
            reply = ok(id).merging(["appId": currentAppId]) { $1 }
        case "find":
            reply = find(id, request["target"] as? [String: Any])
        case "tap":
            reply = tap(id, request)
        case "type":
            reply = type(id, request)
        case "pressKey":
            reply = pressKey(id, request["key"] as? String ?? "")
        case "screenshot":
            let png = XCUIScreen.main.screenshot().pngRepresentation
            reply = ok(id).merging(["png": png.base64EncodedString()]) { $1 }
        case let other:
            reply = error(id, "unsupported", "unknown command '\(other)'")
        }
        reply["agentMs"] = Int(Date().timeIntervalSince(started) * 1000)
        return reply
    }

    /// Builds the query for a target. accessibilityId and id both match the accessibility
    /// identifier on iOS; text matches the label or value.
    private func element(_ target: [String: Any]?) -> XCUIElement? {
        guard let target else { return nil }
        let all = currentApp.descendants(matching: .any)
        if let identifier = (target["accessibilityId"] ?? target["id"]) as? String {
            let byId = all.matching(identifier: identifier).firstMatch
            // Many iOS controls expose only a label; fall back to it for accessibilityId.
            if byId.exists || target["id"] != nil { return byId }
            return all.matching(NSPredicate(format: "label == %@", identifier)).firstMatch
        }
        if let text = target["text"] as? String {
            return all.matching(NSPredicate(format: "label == %@ OR value == %@", text, text)).firstMatch
        }
        if let text = target["text"] as? [String: Any], let contains = text["contains"] as? String {
            return all.matching(NSPredicate(format: "label CONTAINS[c] %@ OR value CONTAINS[c] %@", contains, contains)).firstMatch
        }
        return nil
    }

    private func describe(_ element: XCUIElement) -> [String: Any] {
        let f = element.frame
        return [
            "bounds": [f.minX, f.minY, f.maxX, f.maxY],
            "text": element.label,
            "accessibilityId": element.identifier,
            "className": String(describing: element.elementType.rawValue),
            "enabled": element.isEnabled,
        ]
    }

    /// No waiting here: the Node runtime polls with its own timeout.
    private func find(_ id: Any?, _ target: [String: Any]?) -> [String: Any] {
        guard let element = element(target) else { return error(id, "invalid_request", "target needs accessibilityId, id or text") }
        guard element.exists else { return ok(id).merging(["found": false]) { $1 } }
        return ok(id).merging(["found": true, "element": describe(element)]) { $1 }
    }

    private func tap(_ id: Any?, _ request: [String: Any]) -> [String: Any] {
        if let target = request["target"] as? [String: Any] {
            guard var element = element(target), element.exists else {
                return error(id, "element_not_found", "no element matches \(target)")
            }
            // Floating bars (Settings' search field, tab bars) cover the bottom of the screen
            // while XCTest still calls the row underneath hittable, so the tap lands on the bar.
            // Scroll such an element up first. A stopgap until the runtime's `scroll` action.
            let screen = currentApp.frame
            if !element.isHittable || element.frame.maxY > screen.maxY - screen.height * 0.15 {
                currentApp.swipeUp(velocity: .slow)
                element = self.element(target) ?? element
                guard element.exists else {
                    return error(id, "element_not_found", "\(target) disappeared while scrolling")
                }
            }
            let description = describe(element)
            element.tap()
            return ok(id).merging(["element": description]) { $1 }
        }
        guard let point = request["point"] as? [String: Any],
            let x = point["x"] as? Double, let y = point["y"] as? Double
        else { return error(id, "invalid_request", "tap needs a target or a point") }
        currentApp.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: y)).tap()
        return ok(id)
    }

    private func type(_ id: Any?, _ request: [String: Any]) -> [String: Any] {
        guard let text = request["text"] as? String else { return error(id, "invalid_request", "text is required") }
        if let target = request["target"] as? [String: Any] {
            guard let element = element(target), element.exists else {
                return error(id, "element_not_found", "no element matches \(target)")
            }
            element.tap()
            element.typeText(text)
        } else {
            currentApp.typeText(text)
        }
        return ok(id)
    }

    private func pressKey(_ id: Any?, _ key: String) -> [String: Any] {
        switch key {
        case "home": XCUIDevice.shared.press(.home)
        case "enter": currentApp.typeText("\n")
        default: return error(id, "unsupported", "key '\(key)' is not available on iOS")
        }
        return ok(id)
    }

    private func ok(_ id: Any?) -> [String: Any] { ["id": id ?? NSNull(), "status": "ok"] }

    private func error(_ id: Any?, _ code: String, _ message: String) -> [String: Any] {
        ["id": id ?? NSNull(), "status": "error", "code": code, "message": message]
    }
}
