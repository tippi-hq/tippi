import ServiceManagement
import WebKit

/// "Open tippi at login", shared by the menu bar menu and the page's Settings.
enum LoginItem {
    static var isEnabled: Bool { SMAppService.mainApp.status == .enabled }

    /// The system can refuse, for example until the user approves tippi in Login Items.
    static func set(_ enabled: Bool) throws {
        if enabled { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
    }
}

/// Lets the page read and change the login item. It posts true or false to change it, or
/// anything else to read it, and gets back whether it is on.
@MainActor
final class LoginItemBridge: NSObject, WKScriptMessageHandlerWithReply {
    static let name = "loginItem"

    func userContentController(
        _ controller: WKUserContentController,
        didReceive message: WKScriptMessage
    ) async -> (Any?, String?) {
        guard message.frameInfo.isMainFrame else { return (nil, FrameGuard.refusal) }
        if let enabled = message.body as? Bool {
            do {
                try LoginItem.set(enabled)
            } catch {
                return (nil, error.localizedDescription)
            }
        }
        return (LoginItem.isEnabled, nil)
    }
}
