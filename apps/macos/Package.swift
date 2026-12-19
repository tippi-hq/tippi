// swift-tools-version: 6.2
import PackageDescription

// The thin macOS shell: window, menu bar, launch at login, the engine process and the sandbox host.
// Built with SwiftPM and assembled into tippi.app by scripts/bundle.sh.
let package = Package(
    name: "Tippi",
    platforms: [.macOS(.v26)],
    dependencies: [
        // Linux sandboxes on the Mac (docs/platform-tech-decisions.md, "Sandboxes"). Exact: it is
        // pre-1.0, and SandboxAssets pins the matching vminit image tag.
        .package(url: "https://github.com/apple/containerization.git", exact: "0.60.0"),
        // Already in Containerization's graph; its HTTP/1 parser serves the sandbox host API.
        .package(url: "https://github.com/apple/swift-nio.git", exact: "2.101.3"),
        // Whole-app updates (docs/platform-tech-decisions.md, "Updates"). Driven by the engine,
        // with no Sparkle windows: the web UI shows every state.
        .package(url: "https://github.com/sparkle-project/Sparkle.git", exact: "2.11.0"),
    ],
    targets: [
        .executableTarget(
            name: "Tippi",
            dependencies: [
                "TippiSandbox", "TippiWakeShared",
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
        // Kept apart from the UI so it builds and tests without AppKit.
        .target(
            name: "TippiSandbox",
            dependencies: [
                .product(name: "Containerization", package: "containerization"),
                .product(name: "ContainerizationArchive", package: "containerization"),
                .product(name: "ContainerizationEXT4", package: "containerization"),
                .product(name: "ContainerizationOCI", package: "containerization"),
                .product(name: "NIOCore", package: "swift-nio"),
                .product(name: "NIOPosix", package: "swift-nio"),
                .product(name: "NIOHTTP1", package: "swift-nio"),
            ],
            path: "Sources/TippiSandbox",
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
        .testTarget(
            name: "TippiSandboxTests",
            dependencies: ["TippiSandbox"],
            path: "Tests/TippiSandboxTests",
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
