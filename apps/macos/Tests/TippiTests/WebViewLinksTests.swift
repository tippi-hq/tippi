import Foundation
import Testing

@testable import Tippi

/// Links the page opens in a new window: web and mail links leave the app, the engine's never do.
struct WebViewLinksTests {
    private let origin = URL(string: "http://127.0.0.1:4100/?token=abc")!

    @Test(arguments: [
        "http://127.0.0.1:4100/v1/workspaces/W1/content?path=artifacts%2Fafter.mp4",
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
}
