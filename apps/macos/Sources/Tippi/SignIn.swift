import AppKit
import AuthenticationServices
import WebKit

/// Lets the page sign the user in to an app in a browser window tippi can close again, which a tab
/// opened in the browser never is. It is the system's own sign-in window: a real browser with the
/// user's logins and passkeys, so it also works where a web view is refused, as Google does.
///
/// The page posts the sign-in page's address, and is answered once that window is gone. It posts
/// null to close the window: only the engine knows when the sign-in is done.
@MainActor
final class SignInBridge: NSObject, WKScriptMessageHandlerWithReply, ASWebAuthenticationPresentationContextProviding {
    static let name = "signIn"

    private struct Shown {
        let id: UUID
        let session: ASWebAuthenticationSession
        let gone: CheckedContinuation<Void, Never>
    }

    private var shown: Shown?
    private weak var window: NSWindow?

    func userContentController(
        _ controller: WKUserContentController,
        didReceive message: WKScriptMessage
    ) async -> (Any?, String?) {
        guard message.frameInfo.isMainFrame else { return (nil, FrameGuard.refusal) }
        if message.body is NSNull {
            close()
            return (nil, nil)
        }
        guard let url = Self.page(message.body), let window = message.webView?.window else {
            return (nil, "That isn’t a sign-in page tippi can open.")
        }
        close()
        self.window = window
        return await show(url) ? (nil, nil) : (nil, "The sign-in window could not open.")
    }

    /// Sign-in pages are on the web, and never in the clear.
    nonisolated static func page(_ body: Any) -> URL? {
        guard let url = (body as? String).flatMap(URL.init(string:)), url.scheme == "https",
            let host = url.host(), !host.isEmpty
        else { return nil }
        return url
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        window ?? ASPresentationAnchor()
    }

    /// Returns once the window is gone, or false if it never opened.
    private func show(_ url: URL) async -> Bool {
        let id = UUID()
        var opened = false
        await withCheckedContinuation { gone in
            // No callback address: the sign-in ends on Composio's page, not back in tippi. The
            // system may call this on any thread.
            let session = ASWebAuthenticationSession(url: url, callbackURLScheme: nil) { @Sendable [weak self] _, _ in
                Task { @MainActor in self?.ended(id) }
            }
            session.presentationContextProvider = self
            shown = Shown(id: id, session: session, gone: gone)
            opened = session.start()
            if !opened { ended(id) }
        }
        return opened
    }

    private func close() {
        guard let shown else { return }
        shown.session.cancel()
        ended(shown.id)
        // The browser was in front: bring the user back to tippi.
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate()
    }

    /// Both closing the window and the system's own word that it closed end up here, in any order.
    private func ended(_ id: UUID) {
        guard let shown, shown.id == id else { return }
        self.shown = nil
        shown.gone.resume()
    }
}
