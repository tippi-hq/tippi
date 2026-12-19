import Testing
import WebKit

@testable import Tippi

/// Right-clicks run through the shell script in a real web view: the native menu shows only
/// where text can be edited.
@MainActor
struct WebViewContextMenuTests {
    private let page = """
        <p id="message">A chat message</p>
        <input id="field" value="typed">
        <textarea id="editor">draft</textarea>
        <div id="rich" contenteditable>rich text</div>
        """

    @Test func noMenuOnSelectedText() async throws {
        #expect(try await opensNativeMenu(on: "#message", selectingIt: true) == false)
    }

    @Test func noMenuOnPlainText() async throws {
        #expect(try await opensNativeMenu(on: "#message", selectingIt: false) == false)
    }

    @Test(arguments: ["#field", "#editor", "#rich"])
    func menuInTextFieldsAndEditors(selector: String) async throws {
        #expect(try await opensNativeMenu(on: selector, selectingIt: true))
    }

    /// Dispatches a right-click on the element and reports whether the page let the menu open.
    private func opensNativeMenu(on selector: String, selectingIt select: Bool) async throws -> Bool {
        let configuration = WKWebViewConfiguration()
        configuration.userContentController.addUserScript(WebView.shellScript)
        let view = WKWebView(frame: .zero, configuration: configuration)
        let loaded = PageLoad()
        view.navigationDelegate = loaded
        view.loadHTMLString(page, baseURL: nil)
        try await loaded.finished()
        let result = try await view.callAsyncJavaScript(
            """
            const target = document.querySelector(selector);
            if (select) getSelection().selectAllChildren(target); else getSelection().removeAllRanges();
            return target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
            """,
            arguments: ["selector": selector, "select": select],
            contentWorld: .page
        )
        return try #require(result as? Bool)
    }
}

@MainActor
private final class PageLoad: NSObject, WKNavigationDelegate {
    private var outcome: Result<Void, any Error>?
    private var waiting: CheckedContinuation<Void, any Error>?

    func finished() async throws {
        if let outcome { return try outcome.get() }
        try await withCheckedThrowingContinuation { waiting = $0 }
    }

    private func settle(_ result: Result<Void, any Error>) {
        outcome = result
        waiting?.resume(with: result)
        waiting = nil
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { settle(.success(())) }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        settle(.failure(error))
    }

    func webView(
        _ webView: WKWebView,
        didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: any Error
    ) {
        settle(.failure(error))
    }
}
