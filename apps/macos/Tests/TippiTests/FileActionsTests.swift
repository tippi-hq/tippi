import AppKit
import Testing

@testable import Tippi

/// The page may act on files in the projects folder, by an action the app knows, and nothing else.
@MainActor
final class FileActionsTests {
    @Test func copiesTheFileItself() throws {
        let file = FileManager.default.temporaryDirectory.appending(path: "Report v2 \(UUID().uuidString).html")
        try Data("x".utf8).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let clipboard = NSPasteboard.withUniqueName()
        defer { clipboard.releaseGlobally() }
        clipboard.setString("copied before", forType: .string)

        try FileActionsBridge.copy(file, to: clipboard)

        let copied = clipboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true])
        #expect((copied as? [URL])?.map(\.path) == [file.path])
    }

    @Test func acceptsKnownActionsOnProjectFilesOnly() throws {
        let made = FileManager.default.temporaryDirectory.appending(path: "tippi-actions-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: made, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: made) }
        let folder = URL(filePath: try #require(ProjectFile.realPath(made)))
        let file = folder.appending(path: "Report v2.html")
        try Data("x".utf8).write(to: file)
        let link = folder.appending(path: "link.html")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: file)

        let (action, found) = try FileActionsBridge.request(["action": "copy", "path": file.path], in: folder)
        #expect(action == .copy)
        #expect(found.path == file.path)
        let refused: [Any] = [
            ["action": "delete", "path": file.path], ["action": "copy", "path": "/etc/hosts"],
            ["action": "copy", "path": link.path], ["action": "copy"], file.path,
        ]
        for body in refused {
            #expect(throws: ProjectFile.NotAFile.self) { try FileActionsBridge.request(body, in: folder) }
        }
    }
}
