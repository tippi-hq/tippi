import TippiSandbox
import Foundation
import Observation
import OSLog

/// Runs the bundled engine as a child process, finds it through its ready line and restarts it
/// if it exits. All business logic lives in the engine; this only manages the process.
@MainActor
@Observable
final class EngineProcess {
    enum State: Equatable {
        case starting
        case ready(url: URL, origin: URL)
        case failed(String)
    }

    private(set) var state: State = .starting

    /// The running engine's address and per-launch token, for the shell's own calls to its API.
    var access: (origin: URL, token: String)? {
        guard
            case let .ready(url, origin) = state,
            let token = URLComponents(url: url, resolvingAgainstBaseURL: false)?
                .queryItems?.first(where: { $0.name == "token" })?.value
        else { return nil }
        return (origin, token)
    }
    /// Where the engine reaches the sandbox host. Nil if it could not start: the engine then runs
    /// without sandboxes.
    var sandbox: SandboxEndpoint?
    /// Each line the engine writes after its ready line: a notification, or the menu bar's chats.
    var onLine: ((Data) -> Void)?
    /// An engine's output ended, after its last line: what it reported no longer holds.
    var onExit: (() -> Void)?

    private var process: Process?
    private var quickFailures = 0
    private var stopping = false
    private let logger = Logger(subsystem: "dev.tippi.mac", category: "engine")
    private static let maxQuickFailures = 5

    func start() {
        guard process == nil, !stopping else { return }
        state = .starting
        do {
            try launch()
        } catch {
            state = .failed("tippi’s engine could not start: \(error.localizedDescription)")
        }
    }

    /// Ask the engine to shut down cleanly, then force it after a grace period.
    func stop() async {
        stopping = true
        guard let process, process.isRunning else { return }
        process.terminate()
        for _ in 0..<50 where process.isRunning {
            try? await Task.sleep(for: .milliseconds(100))
        }
        if process.isRunning { kill(process.processIdentifier, SIGKILL) }
    }

    private func launch() throws {
        guard let resources = Bundle.main.resourceURL else { throw ShellError.missingResources }
        let engine = resources.appending(path: "engine")
        let process = Process()
        process.executableURL = engine.appending(path: "node")
        process.arguments = [
            "--disable-warning=ExperimentalWarning",
            engine.appending(path: "app/dist/main.js").path,
        ]
        var environment = ProcessInfo.processInfo.environment
        environment["TIPPI_WEB_DIR"] = resources.appending(path: "web").path
        environment["TIPPI_ROLES_DIR"] = resources.appending(path: "roles").path
        environment["TIPPI_PARENT_PID"] = String(ProcessInfo.processInfo.processIdentifier)
        if let sandbox {
            environment["TIPPI_SANDBOX_URL"] = sandbox.url
            environment["TIPPI_SANDBOX_TOKEN"] = sandbox.token
        }
        process.environment = environment

        let output = Pipe()
        process.standardOutput = output
        process.standardError = try EngineLog.handle()
        let started = Date()
        process.terminationHandler = { [weak self] ended in
            let status = ended.terminationStatus
            Task { @MainActor in self?.exited(status: status, after: Date().timeIntervalSince(started)) }
        }
        readLines(from: output, of: process)
        try process.run()
        self.process = process
    }

    /// The engine prints one JSON line on stdout when it is listening, then one per update. Lines
    /// are handled in order, and each launch's first line is its own ready line.
    private func readLines(from pipe: Pipe, of process: Process) {
        let buffer = LineBuffer()
        let (lines, continuation) = AsyncStream.makeStream(of: Data.self)
        pipe.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                continuation.finish()
                return
            }
            for line in buffer.append(data) { continuation.yield(line) }
        }
        Task { [weak self] in
            var first = true
            for await line in lines {
                guard let self else { return }
                if first {
                    first = false
                    // A ready line from an engine that has since exited points nowhere.
                    if self.process === process { self.ready(line: line) }
                } else {
                    self.onLine?(line)
                }
            }
            // Its output is over, notices included: what it reported no longer holds, unless a
            // newer engine has reported since.
            guard let self, self.process == nil || self.process === process else { return }
            self.onExit?()
        }
    }

    private func ready(line: Data) {
        guard
            let ready = try? JSONDecoder().decode(ReadyLine.self, from: line),
            let url = URL(string: ready.url),
            let origin = URL(string: "http://127.0.0.1:\(ready.port)")
        else {
            state = .failed("tippi’s engine started but did not report where it is.")
            return
        }
        logger.info("engine ready on port \(ready.port)")
        state = .ready(url: url, origin: origin)
    }

    private func exited(status: Int32, after seconds: TimeInterval) {
        process = nil
        guard !stopping else { return }
        logger.error("engine exited with status \(status)")
        quickFailures = seconds < 30 ? quickFailures + 1 : 0
        if quickFailures >= Self.maxQuickFailures {
            state = .failed("tippi’s engine keeps stopping. Its log is in ~/Library/Logs/tippi.")
            return
        }
        state = .starting
        let delay = Double(1 << quickFailures)
        Task {
            try? await Task.sleep(for: .seconds(delay))
            start()
        }
    }

    func retry() {
        quickFailures = 0
        start()
    }
}

private struct ReadyLine: Decodable {
    let port: Int
    let url: String
}

enum ShellError: LocalizedError {
    case missingResources

    var errorDescription: String? { "The app bundle is incomplete. Reinstall tippi." }
}

/// Splits bytes into lines, keeping a partial last line for the next chunk. Used from one reader
/// thread at a time.
private final class LineBuffer: @unchecked Sendable {
    private var data = Data()

    func append(_ chunk: Data) -> [Data] {
        data.append(chunk)
        var lines: [Data] = []
        while let end = data.firstIndex(of: UInt8(ascii: "\n")) {
            lines.append(Data(data[data.startIndex..<end]))
            data.removeSubrange(data.startIndex...end)
        }
        return lines
    }
}

/// The engine's structured log (IDs only, never content), kept where Console.app finds it.
enum EngineLog {
    static func handle() throws -> FileHandle {
        let directory = FileManager.default.homeDirectoryForCurrentUser
            .appending(path: "Library/Logs/tippi")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let file = directory.appending(path: "engine.log")
        if !FileManager.default.fileExists(atPath: file.path) {
            FileManager.default.createFile(atPath: file.path, contents: nil)
        }
        let handle = try FileHandle(forWritingTo: file)
        try handle.seekToEnd()
        return handle
    }
}
