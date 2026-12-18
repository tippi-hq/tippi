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

        MenuBarExtra {
            MenuContent(engine: appDelegate.engine)
        } label: {
            MenuBarLabel(notifications: appDelegate.notifications)
        }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let engine = EngineProcess()
    /// Created with the delegate, so a click that launched tippi still reaches it.
    let notifications = Notifications()
    let power = Power()
    private var sandboxes: SandboxHost?

    func applicationDidFinishLaunching(_ notification: Notification) {
        engine.onLine = { [notifications, power] line in
            if (try? JSONDecoder().decode(EngineLine.self, from: line))?.event == "power" {
                power.handle(line: line)
            } else {
                notifications.handle(line: line)
            }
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
            Logger(subsystem: "dev.tippi.mac", category: "sandbox")
                .error("sandbox host did not start: \(error.localizedDescription, privacy: .public)")
        }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        notifications.appBecameActive()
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

/// The mark as a template image, so the menu bar tints it for light and dark.
@MainActor
func menuBarIcon() -> NSImage {
    let renderer = ImageRenderer(content: TippiMark().frame(width: 16, height: 16))
    renderer.scale = 2
    let image = renderer.nsImage ?? NSImage(size: NSSize(width: 16, height: 16))
    image.isTemplate = true
    return image
}

/// The menu bar icon. It is always on screen, so it lends notifications the way to open the
/// window, which only a view has.
struct MenuBarLabel: View {
    let notifications: Notifications
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        Image(nsImage: menuBarIcon())
            .accessibilityLabel("tippi")
            .onAppear { notifications.openWindow = { openWindow(id: "main") } }
    }
}

struct MenuContent: View {
    let engine: EngineProcess
    @Environment(\.openWindow) private var openWindow
    @State private var openAtLogin = LoginItem.isEnabled

    var body: some View {
        Button("Open tippi") {
            openWindow(id: "main")
            NSApp.activate()
        }
        // A closure, not the method itself: Swift 6.3 crashes converting a method to this setter.
        Toggle("Open at login", isOn: Binding(get: { openAtLogin }, set: { setOpenAtLogin($0) }))
            // Settings in the page can change it too.
            .onAppear { openAtLogin = LoginItem.isEnabled }
        Divider()
        Button("Quit tippi") { NSApp.terminate(nil) }
            .keyboardShortcut("q")
    }

    private func setOpenAtLogin(_ enabled: Bool) {
        do {
            try LoginItem.set(enabled)
        } catch {
            NSAlert(error: error).runModal()
        }
        openAtLogin = LoginItem.isEnabled
    }
}
