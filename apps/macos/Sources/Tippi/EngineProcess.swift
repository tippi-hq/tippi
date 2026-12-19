import Foundation
import Observation
import OSLog

/// Runs the newest engine as a child process, finds it through its ready line and restarts it if
/// it exits. A downloaded engine that will not start is marked failed, and the one before it runs
/// instead. All business logic lives in the engine; this only manages the process.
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
    /// Each line the engine writes after its ready line: a notification, or the menu bar's chats.
    var onLine: ((Data) -> Void)?
    /// An engine's output ended, after its last line: what it reported no longer holds.
    var onExit: (() -> Void)?

    private var process: Process?
    /// Where the engine reads the app's lines: Sparkle's progress and the menu bar's Install.
    private var input: FileHandle?
    /// The engine build running now, which may be newer than the app (TP-266).
    private(set) var running: EngineBuild?
    /// Downloaded builds that failed to start, in case their marker could not be written.
    private var failedBuilds: Set<Int> = []
    private var quickFailures = 0
    private var stopping = false
    private let logger = Logger(subsystem: "dev.tippi.mac", category: "engine")
    private static let maxQuickFailures = 5
    /// A downloaded engine that stops sooner than this, or never says it is ready, failed to start.
    private static let startGrace: TimeInterval = 30
    private static let readyTimeout: Duration = .seconds(60)
    private static let environment = ProcessInfo.processInfo.environment

    func start() {
        guard process == nil, !stopping else { return }
        // Swapping engines keeps the page up until the new one is ready.
        if case .ready = state {} else { state = .starting }
        do {
            try launch()
        } catch {
            state = .failed("tippi’s engine could not start: \(error.localizedDescription)")
        }
    }

    /// Ask the engine to shut down cleanly, then force it after a grace period.
    func stop() async {
        stopping = true
        guard let process else { return }
        if process.isRunning { process.terminate() }
        for _ in 0..<50 where process.isRunning {
            try? await Task.sleep(for: .milliseconds(100))
        }
        if process.isRunning { kill(process.processIdentifier, SIGKILL) }
        self.process = nil
        input = nil
    }

    /// The engine staged an update and reached a safe point: run the newest engine in its place.
    func restart() async {
        await stop()
        stopping = false
        quickFailures = 0
        start()
    }

    /// Writes one JSON line on the engine's stdin.
    func send(_ line: [String: Any]) {
        guard let input, let data = try? JSONSerialization.data(withJSONObject: line) else { return }
        do {
            try input.write(contentsOf: data + Data("\n".utf8))
        } catch {
            logger.error("could not write to the engine: \(error.localizedDescription, privacy: .public)")
        }
    }

    private func launch() throws {
        guard let resources = Bundle.main.resourceURL else { throw ShellError.missingResources }
        let info = Bundle.main.infoDictionary ?? [:]
        let shellBuild = Int(info["CFBundleVersion"] as? String ?? "") ?? 0
        let home = Self.environment["TIPPI_HOME"].map { URL(filePath: $0) }
            ?? URL.applicationSupportDirectory.appending(path: "tippi")
        let build = try EngineBuild.newest(
            bundled: resources, home: home, shellBuild: shellBuild, failed: failedBuilds
        )
        let engine = build.root.appending(path: "engine")
        let process = Process()
        process.executableURL = engine.appending(path: "node")
        process.arguments = [
            "--disable-warning=ExperimentalWarning",
            engine.appending(path: "app/dist/main.js").path,
        ]
        var environment = Self.environment
        environment["TIPPI_WEB_DIR"] = build.root.appending(path: "web").path
        environment["TIPPI_ROLES_DIR"] = build.root.appending(path: "roles").path
        environment["TIPPI_PARENT_PID"] = String(ProcessInfo.processInfo.processIdentifier)
        environment["TIPPI_VERSION"] = build.version
        environment["TIPPI_BUILD"] = String(build.build)
        environment["TIPPI_SHELL_BUILD"] = String(shellBuild)
        // The engine asks this app for its master key, which only this app can read.
        environment["TIPPI_KEYCHAIN"] = "app"
        if let feed = info["TippiUpdatesURL"] as? String, !feed.isEmpty {
            environment["TIPPI_UPDATES_URL"] = feed
        }
        process.environment = environment

        let output = Pipe()
        let input = Pipe()
        process.standardOutput = output
        process.standardInput = input
        process.standardError = try EngineLog.handle()
        let started = Date()
        process.terminationHandler = { [weak self] ended in
            let status = ended.terminationStatus
            Task { @MainActor in
                self?.exited(ended, status: status, after: Date().timeIntervalSince(started))
            }
        }
        readLines(from: output, of: process)
        try process.run()
        self.process = process
        self.input = input.fileHandleForWriting
        running = build
        logger.info("engine build \(build.build) starting")
        if build.downloaded, !build.started { watchStart(of: process, build: build) }
    }

    /// A downloaded engine that never reports ready is stopped, which counts as failing to start.
    private func watchStart(of process: Process, build: EngineBuild) {
        Task { [weak self] in
            try? await Task.sleep(for: Self.readyTimeout)
            guard let self, self.process === process, self.announced !== process else { return }
            self.logger.error("engine build \(build.build) did not report ready")
            process.terminate()
        }
    }

    /// The engine whose ready line arrived last.
    private weak var announced: Process?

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
                // Master-key requests can come before the ready line: opening may need the key.
                if let request = try? JSONDecoder().decode(KeychainRequest.self, from: line),
                    request.event == "keychain" {
                    self.answer(request)
                    continue
                }
                if first {
                    first = false
                    // A ready line from an engine that has since exited points nowhere.
                    if self.process === process {
                        self.announced = process
                        self.ready(line: line)
                        self.watchStarted(process)
                    }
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

    /// Reads or stores the engine's master key, off the main thread: the keychain may ask the
    /// user first (an ad hoc build trusts only the build that made the item).
    private func answer(_ request: KeychainRequest) {
        Task.detached { [weak self] in
            let value: String?
            let failure: String?
            do {
                value = try request.perform()
                failure = nil
            } catch {
                value = nil
                failure = error.localizedDescription
            }
            await self?.send([
                "event": "keychain",
                "id": request.id,
                "value": value ?? NSNull(),
                "error": failure ?? NSNull(),
            ])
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

    /// A downloaded engine still up after its grace period has started: from then on it is kept.
    private func watchStarted(_ process: Process) {
        guard let build = running, build.downloaded, !build.started else { return }
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(Self.startGrace))
            guard let self, self.process === process, process.isRunning else { return }
            build.markStarted()
        }
    }

    private func exited(_ ended: Process, status: Int32, after seconds: TimeInterval) {
        // An engine stopped on purpose, or replaced since, is not a crash.
        guard ended === process, !stopping else { return }
        process = nil
        input = nil
        logger.error("engine exited with status \(status)")
        if let running, running.downloaded, !running.started,
            seconds < Self.startGrace || announced !== ended {
            logger.error("engine build \(running.build) failed to start: going back")
            running.markFailed()
            failedBuilds.insert(running.build)
            start()
            return
        }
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
