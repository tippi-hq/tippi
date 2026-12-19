// swift-tools-version: 6.2
import PackageDescription

// The thin macOS shell: window, menu bar, launch at login and the engine process.
// Built with SwiftPM and assembled into tippi.app by scripts/bundle.sh.
let package = Package(
    name: "Tippi",
    platforms: [.macOS(.v26)],
    dependencies: [
        // Whole-app updates (docs/platform-tech-decisions.md, "Updates"). Driven by the engine,
        // with no Sparkle windows: the web UI shows every state.
        .package(url: "https://github.com/sparkle-project/Sparkle.git", exact: "2.11.0"),
    ],
    targets: [
        .executableTarget(
            name: "Tippi",
            dependencies: [
                "TippiWakeShared",
                .product(name: "Sparkle", package: "Sparkle"),
            ],
            path: "Sources/Tippi",
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
        // The privileged launch daemon that wakes the Mac for scheduled jobs, and the XPC
        // interface it shares with the app.
        .executableTarget(
            name: "TippiWake",
            dependencies: ["TippiWakeShared"],
            path: "Sources/TippiWake",
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
        .target(
            name: "TippiWakeShared",
            path: "Sources/TippiWakeShared",
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
        .testTarget(
            name: "TippiTests",
            dependencies: ["Tippi"],
            path: "Tests/TippiTests",
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
        .testTarget(
            name: "TippiTests",
            dependencies: ["Tippi"],
            path: "Tests/TippiTests",
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
    ]
)
