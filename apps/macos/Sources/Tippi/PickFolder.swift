import AppKit
import WebKit

/// Lets the page ask for a folder with the Mac's own panel, to add to a project. It gets back the
/// folder's path, or nothing when the user cancels: a web page can't learn a folder's path itself.
@MainActor
final class PickFolderBridge: NSObject, WKScriptMessageHandlerWithReply {
    static let name = "pickFolder"

    func userContentController(
        _ controller: WKUserContentController,
        didReceive message: WKScriptMessage
    ) async -> (Any?, String?) {
        guard message.frameInfo.isMainFrame else { return (nil, "Only tippi’s own page can ask for a folder.") }
        let panel = NSOpenPanel()
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false
        panel.prompt = "Add Folder"
        let response = if let window = message.webView?.window {
            await panel.beginSheetModal(for: window)
        } else {
            panel.runModal()
        }
        guard response == .OK, let folder = panel.url else { return (nil, nil) }
        return (folder.path(percentEncoded: false), nil)
    }
}
