import DotkinSandbox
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
        case ready(url: URL, origin: URL, token: String)
        case failed(String)
    }

    private(set) var state: State = .starting
    /// Where the engine reaches the sandbox host. Nil if it could not start: the engine then runs
    /// without sandboxes.
    var sandbox: SandboxEndpoint?
    /// Called each time an engine is ready, with where to reach it.
    var onReady: ((_ origin: URL, _ token: String) -> Void)?

    private var process: Process?
    private var quickFailures = 0
    private var stopping = false
    private let logger = Logger(subsystem: "app.dotkin.mac", category: "engine")
    private static let maxQuickFailures = 5

    func start() {
        guard process == nil, !stopping else { return }
        state = .starting
        do {
            try launch()
        } catch {
            state = .failed("Dotkin’s engine could not start: \(error.localizedDescription)")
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
        environment["DOTKIN_WEB_DIR"] = resources.appending(path: "web").path
        environment["DOTKIN_ROLES_DIR"] = resources.appending(path: "roles").path
        environment["DOTKIN_PARENT_PID"] = String(ProcessInfo.processInfo.processIdentifier)
        if let sandbox {
            environment["DOTKIN_SANDBOX_URL"] = sandbox.url
            environment["DOTKIN_SANDBOX_TOKEN"] = sandbox.token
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
        readReadyLine(from: output)
        try process.run()
        self.process = process
    }

    /// The engine prints exactly one JSON line on stdout when it is listening.
    private func readReadyLine(from pipe: Pipe) {
        let buffer = LineBuffer()
        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                return
            }
            guard let line = buffer.append(data) else { return }
            handle.readabilityHandler = nil
            Task { @MainActor in self?.ready(line: line) }
        }
    }

    private func ready(line: Data) {
        guard
            let ready = try? JSONDecoder().decode(ReadyLine.self, from: line),
            let url = URL(string: ready.url),
            let token = URLComponents(url: url, resolvingAgainstBaseURL: false)?
                .queryItems?.first(where: { $0.name == "token" })?.value,
            let origin = URL(string: "http://127.0.0.1:\(ready.port)")
        else {
            state = .failed("Dotkin’s engine started but did not report where it is.")
            return
        }
        logger.info("engine ready on port \(ready.port)")
        state = .ready(url: url, origin: origin, token: token)
        onReady?(origin, token)
    }

    private func exited(status: Int32, after seconds: TimeInterval) {
        process = nil
        guard !stopping else { return }
        logger.error("engine exited with status \(status)")
        quickFailures = seconds < 30 ? quickFailures + 1 : 0
        if quickFailures >= Self.maxQuickFailures {
            state = .failed("Dotkin’s engine keeps stopping. Its log is in ~/Library/Logs/Dotkin.")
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

    var errorDescription: String? { "The app bundle is incomplete. Reinstall Dotkin." }
}

/// Collects bytes until the first newline. Used from one reader thread at a time.
private final class LineBuffer: @unchecked Sendable {
    private var data = Data()

    func append(_ chunk: Data) -> Data? {
        data.append(chunk)
        guard let end = data.firstIndex(of: UInt8(ascii: "\n")) else { return nil }
        return data[..<end]
    }
}

/// The engine's structured log (IDs only, never content), kept where Console.app finds it.
enum EngineLog {
    static func handle() throws -> FileHandle {
        let directory = FileManager.default.homeDirectoryForCurrentUser
            .appending(path: "Library/Logs/Dotkin")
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
