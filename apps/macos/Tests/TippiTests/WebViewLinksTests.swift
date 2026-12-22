import Foundation
import Testing
import WebKit

@testable import Tippi

/// Links the page opens in a new window: web and mail links leave the app, the engine's never do.
struct WebViewLinksTests {
    private let origin = URL(string: "http://127.0.0.1:4100/?token=abc")!

    @Test(arguments: [
        "http://127.0.0.1:4100/v1/projects/W1/content?path=artifacts%2Fafter.mp4",
        "http://127.0.0.1:4100/chat/S1",
    ])
    func keepsEngineURLsInTheApp(link: String) throws {
        #expect(!WebView.Coordinator.opensOutside(try #require(URL(string: link)), origin: origin))
    }

    @Test(arguments: ["https://example.com/docs", "http://127.0.0.1:3000/", "mailto:someone@example.com"])
    func opensWebAndMailLinks(link: String) throws {
        #expect(WebView.Coordinator.opensOutside(try #require(URL(string: link)), origin: origin))
    }

    @Test(arguments: ["file:///Applications/Calculator.app", "x-apple.systempreferences:", "someapp://run"])
    func ignoresOtherSchemes(link: String) throws {
        #expect(!WebView.Coordinator.opensOutside(try #require(URL(string: link)), origin: origin))
    }

    @Test func keepsOtherPagesOutOfFramesAndTheWindow() {
        let inside = WebView.Coordinator.staysInside
        #expect(!inside(URL(string: "about:srcdoc"), false, origin))
        #expect(!inside(URL(string: "https://example.com/"), true, origin))
        #expect(!inside(URL(string: "about:blank"), true, origin))
    }

    @MainActor
    @Test func showsMarkupThePagePutsInAFrame() async throws {
        let rule = NavigationRule(origin: origin)
        let view = WKWebView()
        view.navigationDelegate = rule
        view.loadHTMLString("<iframe srcdoc='<p>Quarterly report</p>'></iframe>", baseURL: origin)
        var text: String?
        for _ in 0..<100 where text != "Quarterly report" {
            try await Task.sleep(for: .milliseconds(50))
            text = try? await view.evaluateJavaScript(
                "document.querySelector('iframe').contentDocument.body.innerText"
            ) as? String
        }
        #expect(text == "Quarterly report")
    }
}

/// The shell's rule for navigations, without the rest of the app.
private final class NavigationRule: NSObject, WKNavigationDelegate {
    private let origin: URL

    init(origin: URL) { self.origin = origin }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor action: WKNavigationAction
    ) async -> WKNavigationActionPolicy {
        let inFrame = action.targetFrame?.isMainFrame == false
        return WebView.Coordinator.staysInside(action.request.url, inFrame: inFrame, origin: origin)
            ? .allow : .cancel
    }
}
