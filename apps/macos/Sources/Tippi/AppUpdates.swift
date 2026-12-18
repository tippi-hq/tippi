import AppKit
import Observation
import OSLog
import Sparkle

/// Whole-app updates. The engine decides everything: when to look for a new app, when to fetch
/// it and when to install it, and the web UI shows each state. This drives Sparkle accordingly
/// and reports back on the engine's stdin. Builds without a feed (local ones) have no updater.
@MainActor
@Observable
final class AppUpdates {
    /// A ready update waiting for the user, for the menu bar.
    struct Ready: Equatable {
        let build: Int
        let notesUrl: URL
    }

    private(set) var ready: Ready?
    @ObservationIgnored private let engine: EngineProcess
    @ObservationIgnored private let driver: SparkleDriver
    @ObservationIgnored private var updater: SPUUpdater?
    @ObservationIgnored private let logger = Logger(subsystem: "dev.tippi.mac", category: "updates")

    init(engine: EngineProcess) {
        self.engine = engine
        driver = SparkleDriver { state in engine.send(["event": "app-update", "state": state]) }
        let feed = Bundle.main.object(forInfoDictionaryKey: "SUFeedURL") as? String ?? ""
        guard !feed.isEmpty else { return }
        let updater = SPUUpdater(
            hostBundle: .main, applicationBundle: .main, userDriver: driver, delegate: nil
        )
        // The engine says when to check; Sparkle never checks on its own schedule.
        updater.automaticallyChecksForUpdates = false
        do {
            try updater.start()
            self.updater = updater
        } catch {
            logger.error("Sparkle did not start: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// One `update` or `update-ready` line from the engine.
    func handle(line: Data) {
        guard let line = try? JSONDecoder().decode(UpdateLine.self, from: line) else {
            logger.error("the engine wrote an update line the app cannot read")
            return
        }
        if line.event == "update-ready" {
            ready = line.update.flatMap { update in
                URL(string: update.notesUrl).map { Ready(build: update.build, notesUrl: $0) }
            }
            return
        }
        switch line.action {
        case "restart-engine":
            Task { await engine.restart() }
        case "check-app":
            guard let updater else {
                driver.report(["kind": "none"])
                return
            }
            if !driver.resend() {
                driver.checking()
                updater.checkForUpdatesInBackground()
            }
        case "download-app":
            driver.download()
        case "install-app":
            driver.install()
        default:
            logger.error("unknown update action")
        }
    }

    /// The menu bar's Install: the same go-ahead as the button in the app.
    func installFromMenu() {
        engine.send(["event": "install-update"])
    }
}

private struct UpdateLine: Decodable {
    struct Update: Decodable {
        let build: Int
        let notesUrl: String
    }

    let event: String
    let action: String?
    let update: Update?
}

/// Sparkle's user interface, with nothing on screen: it holds each of Sparkle's questions until
/// the engine answers it, and reports every step as an `app-update` state.
@MainActor
final class SparkleDriver: NSObject, SPUUserDriver {
    private let send: ([String: Any]) -> Void
    /// Sparkle found an app and waits to be told to fetch it.
    private var found: (build: Int, reply: (SPUUserUpdateChoice) -> Void)?
    /// The app is fetched and unpacked, and waits to be told to install and relaunch.
    private var unpacked: ((SPUUserUpdateChoice) -> Void)?
    /// What the engine waits to hear about: Sparkle ends a background session without a word
    /// when it finds nothing or fails, and the engine must still hear how it went.
    private enum Waiting { case nothing, check, download }
    private var waiting = Waiting.nothing
    private var expectedLength: UInt64 = 0
    private var receivedLength: UInt64 = 0
    private var reportedProgress = 0.0

    init(send: @escaping ([String: Any]) -> Void) {
        self.send = send
    }

    func report(_ state: [String: Any]) {
        send(state)
    }

    /// Tells a restarted engine what Sparkle already holds or is doing. False if nothing.
    func resend() -> Bool {
        if waiting == .download {
            report(["kind": "downloading", "progress": NSNull()])
            return true
        }
        if let found {
            report(["kind": "found", "build": found.build])
            return true
        }
        guard unpacked != nil else { return false }
        report(["kind": "ready"])
        return true
    }

    func checking() {
        waiting = .check
    }

    func download() {
        guard let found else {
            report(["kind": "failed"])
            return
        }
        waiting = .download
        found.reply(.install)
        self.found = nil
    }

    func install() {
        guard let unpacked else {
            report(["kind": "failed"])
            return
        }
        unpacked(.install)
        self.unpacked = nil
    }

    func show(_ request: SPUUpdatePermissionRequest, reply: @escaping (SUUpdatePermissionResponse) -> Void) {
        reply(SUUpdatePermissionResponse(automaticUpdateChecks: false, sendSystemProfile: false))
    }

    func showUserInitiatedUpdateCheck(cancellation: @escaping () -> Void) {}

    func showUpdateFound(
        with appcastItem: SUAppcastItem, state: SPUUserUpdateState,
        reply: @escaping (SPUUserUpdateChoice) -> Void
    ) {
        waiting = .nothing
        guard !appcastItem.isInformationOnlyUpdate, let build = Int(appcastItem.versionString) else {
            reply(.dismiss)
            report(["kind": "none"])
            return
        }
        found = (build, reply)
        report(["kind": "found", "build": build])
    }

    func showUpdateReleaseNotes(with downloadData: SPUDownloadData) {}

    func showUpdateReleaseNotesFailedToDownloadWithError(_ error: any Error) {}

    func showUpdateNotFoundWithError(_ error: any Error, acknowledgement: @escaping () -> Void) {
        waiting = .nothing
        acknowledgement()
        report(["kind": "none"])
    }

    func showUpdaterError(_ error: any Error, acknowledgement: @escaping () -> Void) {
        Logger(subsystem: "dev.tippi.mac", category: "updates")
            .error("Sparkle failed: \(error.localizedDescription, privacy: .public)")
        acknowledgement()
        waiting = .nothing
        found = nil
        unpacked = nil
        report(["kind": "failed"])
    }

    func showDownloadInitiated(cancellation: @escaping () -> Void) {
        expectedLength = 0
        receivedLength = 0
        reportedProgress = 0
        report(["kind": "downloading", "progress": NSNull()])
    }

    func showDownloadDidReceiveExpectedContentLength(_ expectedContentLength: UInt64) {
        expectedLength = expectedContentLength
    }

    func showDownloadDidReceiveData(ofLength length: UInt64) {
        receivedLength += length
        guard expectedLength > 0 else { return }
        let progress = min(1, Double(receivedLength) / Double(expectedLength))
        // Every 1%, so a fast link doesn't flood the engine.
        guard progress - reportedProgress >= 0.01 else { return }
        reportedProgress = progress
        report(["kind": "downloading", "progress": progress])
    }

    func showDownloadDidStartExtractingUpdate() {}

    func showExtractionReceivedProgress(_ progress: Double) {}

    func showReady(toInstallAndRelaunch reply: @escaping (SPUUserUpdateChoice) -> Void) {
        waiting = .nothing
        unpacked = reply
        report(["kind": "ready"])
    }

    func showInstallingUpdate(
        withApplicationTerminated applicationTerminated: Bool,
        retryTerminatingApplication: @escaping () -> Void
    ) {}

    func showUpdateInstalledAndRelaunched(_ relaunched: Bool, acknowledgement: @escaping () -> Void) {
        acknowledgement()
    }

    func dismissUpdateInstallation() {
        switch waiting {
        case .check: report(["kind": "none"])
        case .download: report(["kind": "failed"])
        case .nothing: break
        }
        waiting = .nothing
        found = nil
        unpacked = nil
    }
}
