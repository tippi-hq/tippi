import AppKit
import SwiftUI
import WebKit

/// The engine-served web UI. Links that leave the engine open in the default browser.
struct WebView: NSViewRepresentable {
    let url: URL
    let origin: URL

    func makeCoordinator() -> Coordinator { Coordinator(origin: origin) }

    func makeNSView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        // The web UI leaves notifications to the shell when it sees this.
        configuration.applicationNameForUserAgent = "DotkinShell"
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        view.allowsBackForwardNavigationGestures = true
        view.load(URLRequest(url: url))
        return view
    }

    func updateNSView(_ view: WKWebView, context: Context) {
        // A restarted engine has a new port and token: load its bootstrap link.
        guard context.coordinator.origin != origin else { return }
        context.coordinator.origin = origin
        view.load(URLRequest(url: url))
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        var origin: URL

        init(origin: URL) { self.origin = origin }

        private func isEngine(_ url: URL?) -> Bool {
            url?.host() == origin.host() && url?.port == origin.port
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor action: WKNavigationAction
        ) async -> WKNavigationActionPolicy {
            if isEngine(action.request.url) { return .allow }
            if let url = action.request.url, ["http", "https", "mailto"].contains(url.scheme) {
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
            if let url = action.request.url { NSWorkspace.shared.open(url) }
            return nil
        }
    }
}
