import AppKit
import TippiSandbox
import OSLog
import SwiftUI

@main
struct TippiApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        Window("tippi", id: "main") {
            MainView(engine: appDelegate.engine, notifications: appDelegate.notifications, wakeHelper: appDelegate.power.helper)
                .background(Color(nsColor: .tippiBackground))
                .background(WindowChrome())
                // No title bar of its own: the page runs under it and the window buttons sit in
                // the page's top row, as designed. The compact toolbar centres them in a row
                // `WindowChrome.topBarHeight` tall; its one item, a fixed spacer, draws nothing
                // and leaves the rest of the row to the page's clicks.
                .toolbar(removing: .title)
                .toolbarBackgroundVisibility(.hidden, for: .windowToolbar)
                .toolbar { ToolbarSpacer(.fixed) }
        }
        .windowToolbarStyle(.unifiedCompact)
        .defaultSize(width: 1240, height: 820)
        .commands {
            CommandGroup(replacing: .appInfo) {
                Button("About tippi") { appDelegate.showAbout() }
            }
        }

        MenuBarExtra {
            MenuPanel(
                engine: appDelegate.engine,
                notifications: appDelegate.notifications,
                recentChats: appDelegate.recentChats,
                updates: appDelegate.updates
            )
        } label: {
            MenuBarLabel(notifications: appDelegate.notifications, recentChats: appDelegate.recentChats)
        }
        .menuBarExtraStyle(.window)
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let engine = EngineProcess()
    /// Created with the delegate, so a click that launched tippi still reaches it.
    let notifications = Notifications()
    let recentChats = RecentChats()
    let power = Power()
    private(set) lazy var updates = AppUpdates(engine: engine)
    private var sandboxes: SandboxHost?

    /// The standard About panel, with the release that runs: engine updates (TP-266) move it past
    /// the app's own Info.plist, and Settings shows the same version and build (TP-259).
    func showAbout() {
        var options: [NSApplication.AboutPanelOptionKey: Any] = [:]
        if let running = engine.running {
            options[.applicationVersion] = running.version
            options[.version] = String(running.build)
        }
        NSApp.orderFrontStandardAboutPanel(options: options)
        NSApp.activate()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Writing to an engine that just exited must fail the write, not kill the app.
        signal(SIGPIPE, SIG_IGN)
        engine.onLine = { [notifications, recentChats, power, updates] line in
            switch (try? JSONDecoder().decode(EngineLine.self, from: line))?.event {
            case "chats": recentChats.handle(line: line)
            case "power": power.handle(line: line)
            case "update", "update-ready": updates.handle(line: line)
            default: notifications.handle(line: line)
            }
        }
        engine.onExit = { [recentChats] in recentChats.clear() }
        NotificationCenter.default.addObserver(
            self, selector: #selector(windowDidBecomeKey), name: NSWindow.didBecomeKeyNotification, object: nil
        )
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
            Logger(subsystem: "dev.tippi.mac", category: "sandbox")
                .error("sandbox host did not start: \(error.localizedDescription, privacy: .public)")
        }
    }

    @objc private func windowDidBecomeKey(_ notification: Notification) {
        notifications.windowBecameKey(notification.object as? NSWindow)
    }

    /// Agents keep working with the window closed; the menu bar item stays.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        Task {
            await engine.stop()
            await sandboxes?.stopAll()
            sender.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }
}

/// What kind of line the engine wrote after its ready line.
private struct EngineLine: Decodable {
    let event: String
}

struct MainView: View {
    let engine: EngineProcess
    let notifications: Notifications
    let wakeHelper: WakeHelper
    /// Grows with the page's text size (see PageZoomBridge).
    @State private var minWidth = WindowChrome.minWidth

    var body: some View {
        content.frame(minWidth: minWidth, minHeight: 560)
    }

    @ViewBuilder private var content: some View {
        switch engine.state {
        case .starting:
            StartingView()
        case let .ready(url, origin):
            WebView(url: url, origin: origin, notifications: notifications, wakeHelper: wakeHelper) { minWidth = $0 }
                .ignoresSafeArea()
        case let .failed(message):
            ContentUnavailableView {
                Label("tippi isn’t running", systemImage: "exclamationmark.triangle")
            } description: {
                Text(message)
            } actions: {
                Button("Try again") { engine.retry() }
            }
        }
    }
}

/// What shows while the engine starts: the app icon, its name and one line of progress.
struct StartingView: View {
    var body: some View {
        VStack(spacing: 40) {
            Spacer()
            VStack(spacing: 18) {
                TippiMark()
                    .fill(Color(nsColor: .tippiLogo))
                    .frame(width: 30, height: 30)
                    .frame(width: 64, height: 64)
                    .background(Color(nsColor: .tippiSurface), in: .rect(cornerRadius: 14))
                    .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(Color(nsColor: .tippiBorder)))
                Text("tippi")
                    .font(.system(size: 22, weight: .semibold))
                    .tracking(-0.77)
            }
            HStack(spacing: 10) {
                ProgressView().controlSize(.small)
                Text("Starting the engine")
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(.secondary)
            }
            Spacer()
            Text("Runs on this Mac · no account needed")
                .font(.system(size: 12))
                .foregroundStyle(.tertiary)
                .padding(.bottom, 14)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// The window's own background in the app's colour, so a resize never flashes another one.
struct WindowChrome: NSViewRepresentable {
    /// The height of the compact toolbar row the window buttons are centred in.
    static let topBarHeight = 40
    /// Below this width the page switches to its narrow layout (its lg breakpoint, 1024 CSS
    /// pixels), which hides the sidebar and has no room for the window buttons.
    static let minWidth: CGFloat = 1024

    func makeNSView(context: Context) -> NSView { NSView() }

    func updateNSView(_ view: NSView, context: Context) {
        DispatchQueue.main.async { view.window?.backgroundColor = .tippiBackground }
    }
}

/// The design's colours, dark and light; each follows the window's appearance like the web UI.
extension NSColor {
    /// The app background (--app).
    static let tippiBackground = themed(dark: 0x19191C, light: 0xF4F4F5)
    /// The app icon's tile (--tile, --tile-border) and the mark on it (--logo).
    static let tippiSurface = themed(dark: 0x1E1E21, light: 0xE4E4E7)
    static let tippiBorder = themed(dark: 0x2F2F35, light: 0xD4D4D8)
    static let tippiLogo = themed(dark: 0xE4E4E7, light: 0x1E1E21)
    /// Waiting on the user, and unread (--warn).
    static let tippiWarn = themed(dark: 0xFBBF24, light: 0xB45309)

    private static func themed(dark: UInt32, light: UInt32) -> NSColor {
        NSColor(name: nil) { appearance in
            let rgb = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light
            return NSColor(
                srgbRed: CGFloat((rgb >> 16) & 0xFF) / 255,
                green: CGFloat((rgb >> 8) & 0xFF) / 255,
                blue: CGFloat(rgb & 0xFF) / 255,
                alpha: 1
            )
        }
    }
}

/// The tippi mark: a tilted bar over a ball, drawn on the logo's 100-unit grid and fitted to the frame.
struct TippiMark: Shape {
    func path(in rect: CGRect) -> Path {
        var mark = Path(roundedRect: CGRect(x: 14, y: 24, width: 72, height: 13), cornerRadius: 6.5)
            .applying(CGAffineTransform(translationX: 50, y: 30.5)
                .rotated(by: -14 * .pi / 180)
                .translatedBy(x: -50, y: -30.5))
        mark.addEllipse(in: CGRect(x: 28, y: 43, width: 44, height: 44))
        let bounds = mark.boundingRect
        let scale = min(rect.width / bounds.width, rect.height / bounds.height)
        return mark.applying(CGAffineTransform(translationX: rect.midX, y: rect.midY)
            .scaledBy(x: scale, y: scale)
            .translatedBy(x: -bounds.midX, y: -bounds.midY))
    }
}

/// The mark as a template image, so the menu bar tints it for light and dark. A dot in its bottom
/// right corner, cut clear of the mark, says a chat is waiting on the user; there is never a count.
@MainActor
func menuBarIcon(dot: Bool) -> NSImage {
    let renderer = ImageRenderer(content: MenuBarMark(dot: dot))
    renderer.scale = 2
    let image = renderer.nsImage ?? NSImage(size: NSSize(width: 20, height: 16))
    image.isTemplate = true
    return image
}

private struct MenuBarMark: View {
    let dot: Bool

    var body: some View {
        // Beside the ball: the bar's end fills the top right, where a dot reads as part of it.
        ZStack(alignment: .bottomTrailing) {
            TippiMark().frame(width: 16, height: 16).frame(maxWidth: .infinity, alignment: .leading)
            if dot {
                Circle().frame(width: 9, height: 9).offset(x: 1.5, y: 1.5).blendMode(.destinationOut)
                Circle().frame(width: 6, height: 6)
            }
        }
        .frame(width: 20, height: 16)
        .compositingGroup()
    }
}

/// The menu bar icon. It is always on screen, so it lends notifications the way to open the
/// window, which only a view has.
struct MenuBarLabel: View {
    let notifications: Notifications
    let recentChats: RecentChats
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        Image(nsImage: menuBarIcon(dot: recentChats.anyWaiting))
            .accessibilityLabel(recentChats.anyWaiting ? "tippi, a chat is waiting for you" : "tippi")
            .onAppear { notifications.openWindow = { openWindow(id: "main") } }
    }
}
