// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "ios-audio-probe",
    platforms: [.macOS(.v14)],
    targets: [.executableTarget(name: "ios-audio-probe", path: "Sources/ios-audio-probe")]
)
