import AppKit
import UniformTypeIdentifiers
import WebKit

/// Opens a project file on the Mac, for the files, chat attachments and artifacts the page
/// lists. Agents write these files, so only documents whose default app just shows them open
/// directly. A script, app or executable would run outside the sandbox: it is shown in Finder.
enum ProjectFile {
    enum Outcome: String {
        case open = "opened"
        case reveal = "revealed"
    }

    struct NotAFile: LocalizedError {
        var errorDescription: String? { "That isn't a project file tippi can open." }
    }

    /// Where project folders are (WS-2): the page may open files there and nowhere else.
    static let folder = FileManager.default.homeDirectoryForCurrentUser.appending(path: "tippi")

    private static let viewable: [UTType] = [.image, .audiovisualContent, .pdf, .plainText, .json, .rtf]

    /// Office documents that can't hold macros, matched exactly: a macro-enabled or legacy file
    /// is one "Enable" click from running, and agent-written files carry no quarantine flag.
    private static let officeDocuments: [UTType] = [
        "org.openxmlformats.wordprocessingml.document",
        "org.openxmlformats.spreadsheetml.sheet",
        "org.openxmlformats.presentationml.presentation",
    ].compactMap(UTType.init)

    /// Types that run code when opened, though they also count as text or images: a `.command`
    /// file is text, and a browser runs the script in an SVG.
    private static let runnable: [UTType] = [.script, .executable, .bundle, .package, .svg]

    /// What a click on the file does. The engine answers with a file's real path, so a path with
    /// a symlink or `..` in it, outside `folder`, or naming a folder isn't what it located. An
    /// executable is never opened, whatever its name says: Finder runs one without an extension.
    static func outcome(for file: URL, in folder: URL) throws -> Outcome {
        try check(file, in: folder)
        guard try file.resourceValues(forKeys: [.isExecutableKey]).isExecutable != true,
            let type = contentType(of: file),
            viewable.contains(where: type.conforms(to:)) || officeDocuments.contains(type),
            !runnable.contains(where: type.conforms(to:))
        else { return .reveal }
        return .open
    }

    /// Throws unless `file` is a plain file really in `folder`, by its real path.
    static func check(_ file: URL, in folder: URL) throws {
        guard file.isFileURL, let real = realPath(file), real == file.path,
            let root = realPath(folder), real.hasPrefix(root + "/")
        else { throw NotAFile() }
        guard try file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true else { throw NotAFile() }
    }

    /// Opens the file in the default app for its type. The app is picked by type, never by the
    /// file: were the file swapped for a link to an app after the check, a viewer would get it.
    @MainActor
    static func open(_ file: URL, in folder: URL = ProjectFile.folder) async throws -> Outcome {
        if try outcome(for: file, in: folder) == .open, let type = contentType(of: file),
            let app = NSWorkspace.shared.urlForApplication(toOpen: type)
        {
            try await NSWorkspace.shared.open([file], withApplicationAt: app, configuration: .init())
            return .open
        }
        NSWorkspace.shared.activateFileViewerSelecting([file])
        return .reveal
    }

    private static func contentType(of file: URL) -> UTType? {
        UTType(filenameExtension: file.pathExtension)
    }

    /// The path with every symlink and `..` resolved, or nil if nothing is there.
    static func realPath(_ url: URL) -> String? {
        guard let resolved = realpath(url.path, nil) else { return nil }
        defer { free(resolved) }
        return String(cString: resolved)
    }
}

/// Lets the page open a project file. It posts the file's absolute path, as the engine located
/// it, and gets back "opened" or "revealed".
@MainActor
final class OpenFileBridge: NSObject, WKScriptMessageHandlerWithReply {
    static let name = "openFile"

    func userContentController(
        _ controller: WKUserContentController,
        didReceive message: WKScriptMessage
    ) async -> (Any?, String?) {
        guard message.frameInfo.isMainFrame, let path = message.body as? String else {
            return (nil, ProjectFile.NotAFile().localizedDescription)
        }
        do {
            return (try await ProjectFile.open(URL(filePath: path)).rawValue, nil)
        } catch {
            return (nil, error.localizedDescription)
        }
    }
}
