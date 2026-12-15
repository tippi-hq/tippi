// swift-tools-version: 6.2
import PackageDescription

// The thin macOS shell: window, menu bar, launch at login and the engine process.
// Built with SwiftPM and assembled into Dotkin.app by scripts/bundle.sh.
let package = Package(
    name: "Dotkin",
    platforms: [.macOS(.v26)],
    targets: [
        .executableTarget(
            name: "Dotkin",
            path: "Sources/Dotkin",
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
    ]
)
