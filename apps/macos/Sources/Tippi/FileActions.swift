import AppKit
import Quartz
import WebKit

/// What the page can do with a project file besides opening it (TP-310). It posts
/// `{ action, path }`, with the file's absolute path as the engine located it.
@MainActor
final class FileActionsBridge: NSObject, WKScriptMessageHandlerWithReply {
    static let name = "fileActions"

    enum Action: String {
        case reveal, quickLook, copy, drag
    }

    private let preview = FilePreview()

    func userContentController(
        _ controller: WKUserContentController,
        didReceive message: WKScriptMessage
    ) async -> (Any?, String?) {
        guard message.frameInfo.isMainFrame else { return (nil, FrameGuard.refusal) }
        do {
            let (action, file) = try Self.request(message.body, in: ProjectFile.folder)
            switch action {
            case .reveal: NSWorkspace.shared.activateFileViewerSelecting([file])
            case .quickLook: preview.show(file)
            case .copy: try Self.copy(file, to: .general)
            case .drag: if let view = message.webView { drag(file, from: view) }
            }
            return (true, nil)
        } catch {
            return (nil, error.localizedDescription)
        }
    }

    struct NotCopied: LocalizedError {
        var errorDescription: String? { "The Mac didn't take the file on its clipboard. Try again." }
    }

    /// Puts the file itself on the clipboard: pasted in Finder, it's a copy with the same name.
    static func copy(_ file: URL, to clipboard: NSPasteboard) throws {
        clipboard.clearContents()
        guard clipboard.writeObjects([file as NSURL]) else { throw NotCopied() }
    }

    static func request(_ body: Any, in folder: URL) throws -> (Action, URL) {
        guard let body = body as? [String: String], let path = body["path"],
            let action = body["action"].flatMap(Action.init)
        else { throw ProjectFile.NotAFile() }
        let file = URL(filePath: path)
        try ProjectFile.check(file, in: folder)
        return (action, file)
    }

    /// A web page can't drag a real file out, so the web view starts the drag for it.
    private func drag(_ file: URL, from view: WKWebView) {
        guard let event = NSApp.currentEvent, [.leftMouseDragged, .leftMouseDown].contains(event.type) else { return }
        let item = NSDraggingItem(pasteboardWriter: file as NSURL)
        let icon = NSWorkspace.shared.icon(forFile: file.path)
        let at = view.convert(event.locationInWindow, from: nil)
        item.setDraggingFrame(NSRect(x: at.x - 16, y: at.y - 16, width: 32, height: 32), contents: icon)
        view.beginDraggingSession(with: [item], event: event, source: self)
    }
}

extension FileActionsBridge: NSDraggingSource {
    /// Copy only: dragging an artifact to Finder must not take it out of the chat's folder.
    nonisolated func draggingSession(
        _ session: NSDraggingSession,
        sourceOperationMaskFor context: NSDraggingContext
    ) -> NSDragOperation { .copy }
}

/// Quick Look's own panel, for types the page can't show, such as PowerPoint.
@MainActor
private final class FilePreview: NSObject, @preconcurrency QLPreviewPanelDataSource {
    private var file: URL?

    func show(_ file: URL) {
        self.file = file
        guard let panel = QLPreviewPanel.shared() else { return }
        panel.dataSource = self
        panel.reloadData()
        panel.makeKeyAndOrderFront(nil)
    }

    func numberOfPreviewItems(in panel: QLPreviewPanel!) -> Int { file == nil ? 0 : 1 }

    func previewPanel(_ panel: QLPreviewPanel!, previewItemAt index: Int) -> (any QLPreviewItem)! {
        file as NSURL?
    }
}
