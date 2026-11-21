// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "xenon-ios-capture",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(name: "xenon-ios-capture", path: "Sources/xenon-ios-capture")
    ]
)
