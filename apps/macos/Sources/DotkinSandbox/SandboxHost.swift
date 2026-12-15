import Containerization
import ContainerizationEXT4
import ContainerizationOCI
import Foundation
import OSLog

enum SandboxState: String, Sendable {
    case running, paused, stopped
}

struct SandboxSpec: Sendable {
    let image: String
    let workspace: URL
    let cpus: Int
    let memoryMiB: UInt64
}

struct ExecCommand: Sendable {
    let argv: [String]
    let cwd: String
    let env: [String: String]
}

enum ExecEvent: Sendable, Equatable {
    case stdout(Data)
    case stderr(Data)
    case exit(Int32)
}

enum SandboxError: LocalizedError {
    case notFound
    case notReady(String)
    case conflict(String)

    var errorDescription: String? {
        switch self {
        case .notFound: "No such sandbox."
        case .notReady(let detail), .conflict(let detail): detail
        }
    }
}

/// Runs one Linux VM per sandbox with Apple's Containerization framework. It does only what the
/// engine asks: when to start, pause or delete a sandbox is the engine's decision.
public actor SandboxHost {
    private struct Live {
        let container: LinuxContainer
        var paused: Bool
    }

    private let assets: SandboxAssets
    private var manager: ContainerManager?
    private var live: [String: Live] = [:]
    private var busy = false
    private var waiting: [CheckedContinuation<Void, Never>] = []
    private let logger = Logger(subsystem: "app.dotkin.mac", category: "sandbox")

    public init(root: URL) throws {
        assets = try SandboxAssets(root: root)
    }

    /// `$DOTKIN_HOME/sandbox`, else beside the engine's data in Application Support.
    public static func defaultRoot(environment: [String: String]) -> URL {
        let home =
            environment["DOTKIN_HOME"].map { URL(filePath: $0) }
            ?? URL.applicationSupportDirectory.appending(path: "Dotkin")
        return home.appending(path: "sandbox")
    }

    func health() async -> (ready: Bool, detail: String?) {
        await assets.status()
    }

    func state(of id: String) throws -> SandboxState {
        if let entry = live[id] { return entry.paused ? .paused : .running }
        guard FileManager.default.fileExists(atPath: rootfs(id).path) else { throw SandboxError.notFound }
        return .stopped
    }

    /// Starts the sandbox, or resumes it if paused. Its root filesystem survives stops and restarts.
    func start(_ id: String, _ spec: SandboxSpec) async throws {
        await acquire()
        defer { release() }
        if let entry = live[id] {
            guard entry.paused else { return }
            try await entry.container.withVirtualMachineInstance { try await $0.resume() }
            live[id]?.paused = false
            logger.info("sandbox \(id, privacy: .public) resumed")
            return
        }
        guard let boot = await assets.bootFiles() else {
            throw SandboxError.notReady(await assets.status().detail ?? "The sandbox is not ready.")
        }
        var manager =
            try manager
            ?? ContainerManager(
                kernel: boot.kernel, initfs: boot.initfs, imageStore: assets.imageStore,
                network: VmnetNetwork())
        self.manager = manager
        let image = try await assets.image(spec.image)
        let vm = VMResources(
            cpus: spec.cpus, memoryInBytes: spec.memoryMiB.mib() + VMResources.guestMemoryOverhead)
        let configure = { (config: inout LinuxContainer.Configuration) in
            config.cpus = spec.cpus
            config.memoryInBytes = spec.memoryMiB.mib()
            // An idle first process keeps the container up; the engine's commands arrive as execs.
            config.process.arguments = ["sleep", "infinity"]
            config.useInit = true
            config.mounts.append(.share(source: spec.workspace.path, destination: "/workspace"))
        }
        let container = try await manager.create(
            id, image: image, rootfs: try await rootfsMount(id, image: image), vm: vm,
            configuration: configure)
        // The manager is a value holding the network's address allocations: keep the updated copy.
        self.manager = manager
        do {
            try await container.create()
            try await container.start()
        } catch {
            try? await container.stop()  // Best effort: the start error is the one to report.
            try self.manager?.releaseNetwork(id)
            throw error
        }
        live[id] = Live(container: container, paused: false)
        logger.info("sandbox \(id, privacy: .public) started")
    }

    /// Pauses the VM in memory. A paused sandbox does not survive an app restart; its disk does.
    func pause(_ id: String) async throws -> SandboxState {
        await acquire()
        defer { release() }
        guard let entry = live[id] else { return try state(of: id) }
        if !entry.paused {
            try await entry.container.withVirtualMachineInstance { try await $0.pause() }
            live[id]?.paused = true
            logger.info("sandbox \(id, privacy: .public) paused")
        }
        return .paused
    }

    /// Stops the sandbox and deletes its root filesystem.
    func delete(_ id: String) async throws {
        await acquire()
        defer { release() }
        _ = try state(of: id)
        try await stop(id)
        try FileManager.default.removeItem(at: rootfs(id).deletingLastPathComponent())
        logger.info("sandbox \(id, privacy: .public) deleted")
    }

    /// Stops every VM cleanly so their file systems are consistent when the app quits.
    public func stopAll() async {
        await acquire()
        defer { release() }
        for id in live.keys {
            do {
                try await stop(id)
            } catch {
                logger.error(
                    "sandbox \(id, privacy: .public) did not stop: \(error.localizedDescription, privacy: .public)"
                )
            }
        }
    }

    /// Runs a process in a running sandbox. Its output streams until it exits; ending the stream
    /// early (the client went away) kills it.
    func exec(_ id: String, _ command: ExecCommand) async throws -> AsyncThrowingStream<ExecEvent, Error> {
        guard let entry = live[id] else {
            _ = try state(of: id)
            throw SandboxError.conflict("The sandbox is stopped.")
        }
        guard !entry.paused else { throw SandboxError.conflict("The sandbox is paused.") }
        let (events, output) = AsyncThrowingStream<ExecEvent, Error>.makeStream()
        var config = LinuxProcessConfiguration(
            arguments: command.argv,
            environmentVariables: Self.merge(
                entry.container.config.process.environmentVariables, command.env),
            workingDirectory: command.cwd
        )
        config.stdout = OutputWriter(output: output, isStderr: false)
        config.stderr = OutputWriter(output: output, isStderr: true)
        let process = try await entry.container.exec(
            "exec-\(UUID().uuidString.lowercased())", configuration: config)
        do {
            try await process.start()
        } catch {
            try? await process.delete()  // Best effort: the start error is the one to report.
            throw error
        }
        output.onTermination = { reason in
            guard case .cancelled = reason else { return }
            Task { try? await process.kill(Signal(rawValue: SIGKILL)) }  // It may have just exited.
        }
        Task {
            do {
                let status = try await process.wait()
                output.yield(.exit(status.exitCode))
                output.finish()
            } catch {
                output.finish(throwing: error)
            }
            do {
                try await process.delete()
            } catch {
                logger.error(
                    "sandbox \(id, privacy: .public) exec cleanup failed: \(error.localizedDescription, privacy: .public)"
                )
            }
        }
        return events
    }

    private func stop(_ id: String) async throws {
        guard let entry = live.removeValue(forKey: id) else { return }
        // A paused VM cannot answer the guest agent, which stop needs to unmount cleanly.
        if entry.paused { try await entry.container.withVirtualMachineInstance { try await $0.resume() } }
        try await entry.container.stop()
        try manager?.releaseNetwork(id)
    }

    /// Where ContainerManager keeps a container's root filesystem.
    private func rootfs(_ id: String) -> URL {
        assets.imageStore.path.appending(path: "containers/\(id)/rootfs.ext4")
    }

    /// The sandbox's root filesystem, unpacked from the image the first time. Unlike
    /// ContainerManager's default it has a journal, so a crash or force quit cannot corrupt it.
    private func rootfsMount(_ id: String, image: Containerization.Image) async throws
        -> Containerization.Mount
    {
        let file = rootfs(id)
        if !FileManager.default.fileExists(atPath: file.path) {
            let folder = file.deletingLastPathComponent()
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            do {
                // Sparse: it takes only the space that is written.
                _ = try await EXT4Unpacker(capacityInBytes: 8.gib(), journal: .default)
                    .unpack(image, for: .current, at: file)
            } catch {
                try? FileManager.default.removeItem(at: folder)  // Best effort: the unpack error matters.
                throw error
            }
        }
        return .block(format: "ext4", source: file.path, destination: "/")
    }

    /// The image's environment, with the request's variables on top.
    static func merge(_ base: [String], _ overrides: [String: String]) -> [String] {
        var merged: [String: String] = [:]
        for entry in base {
            let parts = entry.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            merged[String(parts[0])] = parts.count > 1 ? String(parts[1]) : ""
        }
        merged.merge(overrides) { _, new in new }
        return merged.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }
    }

    // Lifecycle calls run one at a time: they share the manager's network allocations, and a
    // start must not race a pause or delete of the same VM.
    private func acquire() async {
        guard busy else {
            busy = true
            return
        }
        await withCheckedContinuation { waiting.append($0) }
    }

    private func release() {
        if waiting.isEmpty { busy = false } else { waiting.removeFirst().resume() }
    }
}

/// Forwards a process's output, as it arrives, into the exec stream.
private struct OutputWriter: Writer {
    let output: AsyncThrowingStream<ExecEvent, Error>.Continuation
    let isStderr: Bool

    func write(_ data: Data) throws {
        output.yield(isStderr ? .stderr(data) : .stdout(data))
    }

    func close() throws {}
}
