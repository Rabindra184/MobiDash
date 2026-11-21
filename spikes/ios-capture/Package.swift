// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "ios-capture",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(
            name: "ios-capture",
            path: "Sources/ios-capture",
            exclude: ["Info.plist"],
            linkerSettings: [
                // Embed Info.plist so macOS has a camera usage string to show in the TCC prompt.
                .unsafeFlags([
                    "-Xlinker", "-sectcreate",
                    "-Xlinker", "__TEXT",
                    "-Xlinker", "__info_plist",
                    "-Xlinker", "Sources/ios-capture/Info.plist",
                ])
            ]
        )
    ]
)
