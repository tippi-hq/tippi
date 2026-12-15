import AppKit
import DotkinSandbox
import OSLog
import ServiceManagement
import SwiftUI

@main
struct DotkinApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        Window("Dotkin", id: "main") {
            MainView(engine: appDelegate.engine)
                .frame(minWidth: 800, minHeight: 560)
        }
        .defaultSize(width: 1240, height: 820)

        MenuBarExtra("Dotkin", systemImage: "sparkles") {
            MenuContent(engine: appDelegate.engine)
        }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let engine = EngineProcess()
    private var sandboxes: SandboxHost?
    private let notifications = EngineNotifications()

    func applicationDidFinishLaunching(_ notification: Notification) {
        engine.onReady = { [notifications] origin, token in
            notifications.start(origin: origin, token: token)
        }
        Task {
            await startSandboxHost()
            engine.start()
        }
    }

    /// Serves Linux sandboxes to the engine. If it fails the engine still runs, without them.
    private func startSandboxHost() async {
        do {
            let root = SandboxHost.defaultRoot(environment: ProcessInfo.processInfo.environment)
            let host = try SandboxHost(root: root)
            engine.sandbox = try await SandboxServer.start(host: host)
            sandboxes = host
        } catch {
            Logger(subsystem: "app.dotkin.mac", category: "sandbox")
                .error("sandbox host did not start: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// Agents keep working with the window closed; the menu bar item stays.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        notifications.stop()
        Task {
            await engine.stop()
            await sandboxes?.stopAll()
            sender.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }
}

struct MainView: View {
    let engine: EngineProcess

    var body: some View {
        switch engine.state {
        case .starting:
            ProgressView("Starting Dotkin…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        case let .ready(url, origin, _):
            WebView(url: url, origin: origin)
                .ignoresSafeArea()
        case let .failed(message):
            ContentUnavailableView {
                Label("Dotkin isn’t running", systemImage: "exclamationmark.triangle")
            } description: {
                Text(message)
            } actions: {
                Button("Try again") { engine.retry() }
            }
        }
    }
}

struct MenuContent: View {
    let engine: EngineProcess
    @Environment(\.openWindow) private var openWindow
    @State private var pausedAll = false
    @State private var openAtLogin = SMAppService.mainApp.status == .enabled

    private var client: EngineClient? {
        guard case let .ready(_, origin, token) = engine.state else { return nil }
        return EngineClient(origin: origin, token: token)
    }

    var body: some View {
        Button("Open Dotkin") {
            openWindow(id: "main")
            NSApp.activate()
        }
        Toggle("Pause all agents", isOn: Binding(get: { pausedAll }, set: setPausedAll))
            .disabled(client == nil)
        Divider()
        Toggle("Open at login", isOn: Binding(get: { openAtLogin }, set: setOpenAtLogin))
        Divider()
        Button("Quit Dotkin") { NSApp.terminate(nil) }
            .keyboardShortcut("q")
            .task(id: engine.state) {
                pausedAll = (try? await client?.isPausedAll()) ?? false
            }
    }

    private func setPausedAll(_ paused: Bool) {
        guard let client else { return }
        Task {
            do {
                try await client.setPausedAll(paused)
                pausedAll = paused
            } catch {
                pausedAll = (try? await client.isPausedAll()) ?? pausedAll
            }
        }
    }

    private func setOpenAtLogin(_ enabled: Bool) {
        do {
            if enabled { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
        } catch {
            // The system can refuse (for example, until the user approves in Login Items).
            NSAlert(error: error).runModal()
        }
        openAtLogin = SMAppService.mainApp.status == .enabled
    }
}
