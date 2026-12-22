import AppKit
import IOKit.pwr_mgt
import OSLog
import ServiceManagement
import TippiWakeShared
import WebKit

/// How the wake helper is registered with macOS: SMAppService, or a stand-in in tests.
@MainActor
protocol WakeHelperService {
    var status: SMAppService.Status { get }
    func register() throws
    func unregister() async throws
}

extension SMAppService: WakeHelperService {}

/// The wake helper, from the app's side. Only builds signed by a team can use it: ad hoc builds
/// run jobs when the Mac next wakes.
@MainActor
final class WakeHelper {
    enum Status: String {
        case unavailable, off, needsApproval, on
    }

    private let service: any WakeHelperService
    /// Opens a connection to the helper. Nil when this build may not use it.
    private let connect: (() -> NSXPCConnection)?
    /// The wake last asked for, sent again once the user turns the helper on.
    private var wakeAt: Date?
    private var restarted = false
    private let logger = Logger(subsystem: "dev.tippi.mac", category: "power")

    convenience init() {
        let team = WakeService.teamIdentifier()
        self.init(
            service: SMAppService.daemon(plistName: WakeService.plistName),
            connect: team.map { team in
                {
                    let connection = NSXPCConnection(machServiceName: WakeService.name, options: .privileged)
                    connection.setCodeSigningRequirement(WakeService.requirement(identifier: WakeService.name, team: team))
                    return connection
                }
            }
        )
    }

    init(service: any WakeHelperService, connect: (() -> NSXPCConnection)?) {
        self.service = service
        self.connect = connect
    }

    var status: Status {
        guard connect != nil else { return .unavailable }
        switch service.status {
        case .enabled: return .on
        case .requiresApproval: return .needsApproval
        default: return .off
        }
    }

    /// Asked for from a job card. The user may still have to approve it in Login Items.
    func register() throws -> Status {
        do {
            try service.register()
        } catch {
            guard service.status == .requiresApproval else { throw error }
        }
        send()
        return status
    }

    func openSettings() { SMAppService.openSystemSettingsLoginItems() }

    func wake(at date: Date?) {
        wakeAt = date
        send()
    }

    /// Hands the helper the latest wake time; it replaces any earlier one.
    func send() {
        guard status == .on, let connect else { return }
        // Invalidated from XPC's reply queue; NSXPCConnection is thread-safe but not marked Sendable.
        nonisolated(unsafe) let connection = connect()
        connection.remoteObjectInterface = NSXPCInterface(with: WakeScheduling.self)
        connection.resume()
        let logger = logger
        // XPC calls this on its own queue. Without @Sendable it would belong to the main actor, and
        // Swift would crash the app there.
        let proxy = connection.remoteObjectProxyWithErrorHandler { @Sendable error in
            logger.error("wake helper unreachable: \(error.localizedDescription, privacy: .public)")
            connection.invalidate()
            Task { await self.restart() }
        } as? WakeScheduling
        proxy?.schedule(wakeAt: wakeAt) { failure in
            if let failure { logger.error("wake not scheduled: \(failure, privacy: .public)") }
            connection.invalidate()
        }
    }

    /// An app update leaves the old helper running, and macOS refuses its replies. Registering again
    /// stops it, and launchd starts the new one for the next message. Once per launch, so a helper
    /// that stays unreachable is not restarted forever.
    private func restart() async {
        guard !restarted else { return }
        restarted = true
        do {
            try await service.unregister()
            try service.register()
        } catch {
            logger.error("wake helper not restarted: \(error.localizedDescription, privacy: .public)")
        }
        send()
    }
}

/// Applies the engine's power lines: keep the Mac awake while a scheduled run is going, and wake
/// it for the next one.
@MainActor
final class Power {
    let helper = WakeHelper()
    private var running: IOPMAssertionID?
    private var wakeAt: Date?
    private let logger = Logger(subsystem: "dev.tippi.mac", category: "power")
    /// How long to stay up after a wake tippi asked for, until the run holds the Mac itself.
    private static let wakeGrace: Duration = .seconds(180)

    init() {
        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.woke() }
        }
    }

    func handle(line: Data) {
        guard let line = try? JSONDecoder().decode(PowerLine.self, from: line) else {
            logger.error("the engine wrote a power line that does not parse")
            return
        }
        wakeAt = line.wakeAt.map { Date(timeIntervalSince1970: $0 / 1000) }
        helper.wake(at: wakeAt.flatMap { $0 > .now ? $0 : nil })
        if line.keepAwake {
            running = running ?? Self.preventSleep("tippi is running a scheduled job")
        } else if let id = running {
            IOPMAssertionRelease(id)
            running = nil
        }
    }

    /// A wake for a job leaves the Mac in a short dark wake. Without this, it could sleep again
    /// before the job is due a minute later.
    private func woke() {
        guard let wakeAt, abs(wakeAt.timeIntervalSinceNow) < 300,
              let id = Self.preventSleep("tippi woke the Mac for a scheduled job") else { return }
        Task {
            try? await Task.sleep(for: Self.wakeGrace)
            IOPMAssertionRelease(id)
        }
    }

    private static func preventSleep(_ reason: String) -> IOPMAssertionID? {
        var id = IOPMAssertionID(0)
        let result = IOPMAssertionCreateWithName(
            kIOPMAssertPreventUserIdleSystemSleep as CFString,
            IOPMAssertionLevel(kIOPMAssertionLevelOn),
            reason as CFString,
            &id
        )
        return result == kIOReturnSuccess ? id : nil
    }
}

/// A power line from the engine (PowerLine in packages/protocol).
private struct PowerLine: Decodable {
    let wakeAt: Double?
    let keepAwake: Bool
}

/// Lets a job card ask whether tippi may wake the Mac, turn the helper on, or open Login Items.
/// Replies with the helper's status.
@MainActor
final class WakeHelperBridge: NSObject, WKScriptMessageHandlerWithReply {
    static let name = "wakeHelper"
    private let helper: WakeHelper

    init(_ helper: WakeHelper) { self.helper = helper }

    func userContentController(
        _ controller: WKUserContentController,
        didReceive message: WKScriptMessage
    ) async -> (Any?, String?) {
        guard message.frameInfo.isMainFrame else { return (nil, FrameGuard.refusal) }
        do {
            switch message.body as? String {
            case "register": return (try helper.register().rawValue, nil)
            case "openSettings": helper.openSettings()
            // Approval in Login Items happens outside tippi; a wake time waiting for it goes now.
            default: helper.send()
            }
            return (helper.status.rawValue, nil)
        } catch {
            return (nil, error.localizedDescription)
        }
    }
}
