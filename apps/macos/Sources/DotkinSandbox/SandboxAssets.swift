import Containerization
import ContainerizationArchive
import ContainerizationOCI
import CryptoKit
import Foundation
import OSLog

/// The files every sandbox VM boots from, downloaded on first use so users install nothing.
actor SandboxAssets {
    /// The kernel Containerization's own integration tests boot (its Makefile's KATA_BINARY_PACKAGE).
    /// A literal, so the force unwrap can only fail in development, never for users.
    private static let kernelArchive = URL(
        string:
            "https://github.com/kata-containers/kata-containers/releases/download/3.17.0/kata-static-3.17.0-arm64.tar.xz"
    )!
    private static let kernelArchiveSHA256 =
        "647c7612e6edf789d5e14698c48c99d8bac15ad139ffaa1c8bb7d229f748d181"
    private static let kernelMember = "opt/kata/share/kata-containers/vmlinux-6.12.28-153"
    /// The guest init must speak the same protocol as the linked framework: keep the tag equal to
    /// the containerization version pinned in Package.swift.
    private static let initImage = "ghcr.io/apple/containerization/vminit:0.60.0"

    let imageStore: ImageStore
    private let kernelFile: URL
    private let initfsFile: URL
    private let downloads: URL
    private var preparing: Task<Void, Never>?
    private var detail: String?
    private let logger = Logger(subsystem: "app.dotkin.mac", category: "sandbox")

    init(root: URL) throws {
        imageStore = try ImageStore(path: root.appending(path: "store"))
        kernelFile = root.appending(path: "kernel/\(URL(filePath: Self.kernelMember).lastPathComponent)")
        initfsFile = root.appending(path: "vminit-0.60.0.ext4")
        downloads = root.appending(path: "downloads")
    }

    /// The kernel and init filesystem, or nil while they are missing. Asking starts the download.
    func bootFiles() -> (kernel: Kernel, initfs: Containerization.Mount)? {
        let manager = FileManager.default
        guard manager.fileExists(atPath: kernelFile.path), manager.fileExists(atPath: initfsFile.path) else {
            prepareInBackground()
            return nil
        }
        return (
            Kernel(path: kernelFile, platform: .linuxArm),
            .block(format: "ext4", source: initfsFile.path, destination: "/", options: ["ro"])
        )
    }

    /// What the download is doing, for `/v1/health`.
    func status() -> (ready: Bool, detail: String?) {
        bootFiles() == nil ? (false, detail ?? "Preparing the sandbox") : (true, nil)
    }

    /// An image for this Mac's architecture, pulled the first time it is asked for.
    func image(_ reference: String) async throws -> Containerization.Image {
        if let image = try await imageStore.getOrNil(reference: reference) { return image }
        return try await imageStore.pull(reference: reference, platform: .current)
    }

    private func prepareInBackground() {
        guard preparing == nil else { return }
        preparing = Task {
            do {
                try await prepare()
                detail = nil
                logger.info("sandbox boot files ready")
            } catch {
                detail = "Sandbox setup failed: \(error.localizedDescription) It retries on the next check."
                logger.error("sandbox boot files failed: \(error.localizedDescription, privacy: .public)")
            }
            preparing = nil
        }
    }

    private func prepare() async throws {
        let manager = FileManager.default
        try manager.createDirectory(at: downloads, withIntermediateDirectories: true)
        if !manager.fileExists(atPath: kernelFile.path) {
            detail = "Downloading the Linux kernel"
            try await Self.downloadKernel(to: kernelFile)
        }
        if !manager.fileExists(atPath: initfsFile.path) {
            detail = "Downloading the sandbox init image"
            let image = try await image(Self.initImage)
            // initBlock refuses to overwrite, so build aside and move into place when complete.
            let partial = downloads.appending(path: initfsFile.lastPathComponent)
            try? manager.removeItem(at: partial)  // A leftover from an interrupted run, if any.
            _ = try await InitImage(image: image).initBlock(at: partial, for: .linuxHost)
            try manager.moveItem(at: partial, to: initfsFile)
        }
    }

    /// Off the actor: hashing and unpacking the archive take seconds, and health checks must not wait.
    @concurrent
    private static func downloadKernel(to kernelFile: URL) async throws {
        let (temporary, _) = try await URLSession.shared.download(from: kernelArchive)
        defer { try? FileManager.default.removeItem(at: temporary) }  // Best effort: it is a temp file.
        guard try sha256(of: temporary) == kernelArchiveSHA256 else {
            throw SandboxError.notReady("The kernel download did not match its checksum.")
        }
        let (_, kernel) = try ArchiveReader(file: temporary).extractFile(path: kernelMember)
        try FileManager.default.createDirectory(
            at: kernelFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        try kernel.write(to: kernelFile, options: .atomic)
    }

    private static func sha256(of file: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }  // Read-only: a failed close loses nothing.
        var hash = SHA256()
        while let chunk = try handle.read(upToCount: 1 << 20), !chunk.isEmpty {
            hash.update(data: chunk)
        }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }
}
