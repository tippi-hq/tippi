import AppKit
import SwiftUI
import WebKit

/// The engine-served web UI. Links that leave the engine open in the default browser.
struct WebView: NSViewRepresentable {
    let url: URL
    let origin: URL
    let notifications: Notifications
    let wakeHelper: WakeHelper
    /// Takes the window width the page needs at its current text size.
    let setMinWidth: (CGFloat) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(origin: origin, notifications: notifications) }

    func makeNSView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.userContentController.addUserScript(Self.shellScript)
        configuration.userContentController.add(context.coordinator, name: "window")
        configuration.userContentController.add(PageZoomBridge(setMinWidth: setMinWidth), name: PageZoomBridge.name)
        configuration.userContentController.add(ThemeBridge(), name: ThemeBridge.name)
        configuration.userContentController.addScriptMessageHandler(
            LoginItemBridge(), contentWorld: .page, name: LoginItemBridge.name
        )
        configuration.userContentController.addScriptMessageHandler(
            NotificationsBridge(notifications), contentWorld: .page, name: NotificationsBridge.name
        )
        configuration.userContentController.addScriptMessageHandler(
            WakeHelperBridge(wakeHelper), contentWorld: .page, name: WakeHelperBridge.name
        )
        configuration.userContentController.addScriptMessageHandler(
            OpenFileBridge(), contentWorld: .page, name: OpenFileBridge.name
        )
        configuration.userContentController.addScriptMessageHandler(
            PickFolderBridge(), contentWorld: .page, name: PickFolderBridge.name
        )
        configuration.userContentController.addScriptMessageHandler(
            FileActionsBridge(), contentWorld: .page, name: FileActionsBridge.name
        )
        configuration.userContentController.addScriptMessageHandler(
            SignInBridge(), contentWorld: .page, name: SignInBridge.name
        )
        let view = WKWebView(frame: .zero, configuration: configuration)
        notifications.webView = view
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        // Off, as it is by default: a swipe meant to scroll left the chat for the one before (TP-350).
        view.allowsBackForwardNavigationGestures = false
        view.underPageBackgroundColor = .tippiBackground
        view.load(URLRequest(url: url))
        // Once in its window, take the keyboard: the page counts as looked at only with focus.
        DispatchQueue.main.async { view.window?.makeFirstResponder(view) }
        return view
    }

    func updateNSView(_ view: WKWebView, context: Context) {
        // A restarted engine has a new port and token: load its bootstrap link.
        guard context.coordinator.origin != origin else { return }
        context.coordinator.origin = origin
        view.load(URLRequest(url: url))
    }

    /// With the window closed, no chat is on screen.
    static func dismantleNSView(_ view: WKWebView, coordinator: Coordinator) {
        coordinator.notifications.left(nil)
        // A closed window's page must not take the path a notification click is opening.
        if coordinator.notifications.webView === view { coordinator.notifications.webView = nil }
    }

    /// Tells the page it runs in the Mac app, and lets the empty parts of its top row move the
    /// window, as a title bar would: a web view never moves the window itself. The web view's
    /// right-click menu is a browser's (Reload, Back, Look Up, Copy Link with Highlight), so it's
    /// left out everywhere but text fields and editors, where it offers Cut, Copy and Paste.
    /// Selected text still copies with ⌘C.
    static let shellScript = WKUserScript(
        source: """
        document.documentElement.dataset.shell = 'mac';
        addEventListener('mousedown', (event) => {
          if (event.button !== 0 || event.clientY > \(WindowChrome.topBarHeight)) return;
          if (event.target.closest('a, button, input, textarea, select, label, [contenteditable], [tabindex]:not([tabindex="-1"])')) return;
          window.webkit.messageHandlers.window.postMessage(event.detail === 2 ? 'double-click' : 'drag');
        });
        addEventListener('contextmenu', (event) => {
          if (event.target.closest('input, textarea, [contenteditable]')) return;
          event.preventDefault();
        });
        """,
        injectionTime: .atDocumentStart,
        forMainFrameOnly: true
    )

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        var origin: URL
        let notifications: Notifications

        init(origin: URL, notifications: Notifications) {
            self.origin = origin
            self.notifications = notifications
        }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame, let window = message.webView?.window else { return }
            guard message.body as? String == "double-click" else {
                if let event = NSApp.currentEvent { window.performDrag(with: event) }
                return
            }
            // The user's choice in Desktop & Dock: "Double-click a window's title bar to".
            switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
            case "Minimize": window.performMiniaturize(nil)
            case "None": break
            default: window.performZoom(nil)
            }
        }

        private nonisolated static func isEngine(_ url: URL?, origin: URL) -> Bool {
            url?.host() == origin.host() && url?.port == origin.port
        }

        /// The engine's pages load in the web view, and markup the page itself puts in a frame,
        /// such as the preview of a Word file (TP-310).
        nonisolated static func staysInside(_ url: URL?, inFrame: Bool, origin: URL) -> Bool {
            isEngine(url, origin: origin) || (inFrame && url?.absoluteString == "about:srcdoc")
        }

        /// Web and mail links open in their apps. The engine's own pages never do: a browser
        /// has no token for its API, and project files open through OpenFileBridge instead.
        nonisolated static func opensOutside(_ url: URL, origin: URL) -> Bool {
            !isEngine(url, origin: origin) && ["http", "https", "mailto"].contains(url.scheme)
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor action: WKNavigationAction
        ) async -> WKNavigationActionPolicy {
            let inFrame = action.targetFrame?.isMainFrame == false
            if Self.staysInside(action.request.url, inFrame: inFrame, origin: origin) { return .allow }
            // A page an agent wrote runs in a frame: only the user's click there opens the browser.
            let asked = action.sourceFrame.isMainFrame || action.navigationType == .linkActivated
            if asked, let url = action.request.url, Self.opensOutside(url, origin: origin) {
                NSWorkspace.shared.open(url)
            }
            return .cancel
        }

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for action: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            let asked = action.sourceFrame.isMainFrame || action.navigationType == .linkActivated
            if asked, let url = action.request.url, Self.opensOutside(url, origin: origin) {
                NSWorkspace.shared.open(url)
            }
            return nil
        }

        /// WebKit on macOS shows no file picker unless the app does: without this, attaching does nothing.
        func webView(
            _ webView: WKWebView,
            runOpenPanelWith parameters: WKOpenPanelParameters,
            initiatedByFrame frame: WKFrameInfo
        ) async -> [URL]? {
            let panel = NSOpenPanel()
            panel.allowsMultipleSelection = parameters.allowsMultipleSelection
            panel.canChooseDirectories = parameters.allowsDirectories
            guard let window = webView.window else {
                return panel.runModal() == .OK ? panel.urls : nil
            }
            return await panel.beginSheetModal(for: window) == .OK ? panel.urls : nil
        }
    }
}

/// Bridges are in every frame's reach, and an HTML artifact an agent wrote runs in one (TP-310):
/// only tippi's own page is answered.
enum FrameGuard {
    static let refusal = "Only tippi’s own page can ask for this."
}

/// Settings' text size. The page posts a zoom factor and the web view zooms as ⌘+ would: CSS zoom
/// would leave viewport units and popover positions measured at the unzoomed size.
final class PageZoomBridge: NSObject, WKScriptMessageHandler {
    static let name = "pageZoom"
    private let setMinWidth: (CGFloat) -> Void

    init(setMinWidth: @escaping (CGFloat) -> Void) {
        self.setMinWidth = setMinWidth
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let zoom = message.body as? Double, (0.5...3).contains(zoom), let view = message.webView else { return }
        view.pageZoom = zoom
        // Zoomed, the page still needs its minimum width in CSS pixels, as far as the screen allows.
        let screen = view.window?.screen ?? NSScreen.main
        setMinWidth(min(WindowChrome.minWidth * zoom, screen?.visibleFrame.width ?? .infinity))
    }
}

/// Settings' theme. The engine keeps it, but the window opens before the engine is up: the app
/// remembers it too, so its window, and the web view in it, never start in the Mac's own (TP-312).
final class ThemeBridge: NSObject, WKScriptMessageHandler {
    static let name = "theme"

    /// Puts the whole app in the theme the page last showed.
    @MainActor static func applySaved(from defaults: UserDefaults = .standard) {
        NSApplication.shared.appearance = appearance(for: defaults.string(forKey: name))
    }

    /// None, for `system`, follows the Mac.
    static func appearance(for theme: String?) -> NSAppearance? {
        switch theme {
        case "dark": NSAppearance(named: .darkAqua)
        case "light": NSAppearance(named: .aqua)
        default: nil
        }
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let theme = message.body as? String else { return }
        UserDefaults.standard.set(theme, forKey: Self.name)
        Self.applySaved()
    }
}
