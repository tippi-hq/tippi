// swift-tools-version: 6.2
import PackageDescription

// The thin macOS shell: window, menu bar, launch at login, the engine process and the sandbox host.
// Built with SwiftPM and assembled into Dotkin.app by scripts/bundle.sh.
let package = Package(
    name: "Dotkin",
    platforms: [.macOS(.v26)],
    dependencies: [
        // Linux sandboxes on the Mac (docs/platform-tech-decisions.md, "Sandboxes"). Exact: it is
        // pre-1.0, and SandboxAssets pins the matching vminit image tag.
        .package(url: "https://github.com/apple/containerization.git", exact: "0.60.0"),
        // Already in Containerization's graph; its HTTP/1 parser serves the sandbox host API.
        .package(url: "https://github.com/apple/swift-nio.git", exact: "2.101.3"),
    ],
    targets: [
        .executableTarget(
            name: "Dotkin",
            dependencies: ["DotkinSandbox"],
            path: "Sources/Dotkin",
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
        // Kept apart from the UI so it builds and tests without AppKit.
        .target(
            name: "DotkinSandbox",
            dependencies: [
                .product(name: "Containerization", package: "containerization"),
                .product(name: "ContainerizationArchive", package: "containerization"),
                .product(name: "ContainerizationEXT4", package: "containerization"),
                .product(name: "ContainerizationOCI", package: "containerization"),
                .product(name: "NIOCore", package: "swift-nio"),
                .product(name: "NIOPosix", package: "swift-nio"),
                .product(name: "NIOHTTP1", package: "swift-nio"),
            ],
            path: "Sources/DotkinSandbox",
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
        .testTarget(
            name: "DotkinSandboxTests",
            dependencies: ["DotkinSandbox"],
            path: "Tests/DotkinSandboxTests",
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
    ]
)
