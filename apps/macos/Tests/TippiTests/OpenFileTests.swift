import Foundation
import Testing

@testable import Tippi

/// A click opens documents in their default app, shows anything that could run in Finder, and
/// refuses anything that isn't a file in the workspaces folder.
final class OpenFileTests {
    private let folder: URL
    private let workspace: URL

    init() throws {
        let made = FileManager.default.temporaryDirectory.appending(path: "tippi-open-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: made, withIntermediateDirectories: true)
        // The engine answers with real paths: the temporary folder itself sits behind /var → /private/var.
        folder = URL(filePath: try #require(WorkspaceFile.realPath(made)))
        workspace = folder.appending(path: "W1")
        try FileManager.default.createDirectory(at: workspace, withIntermediateDirectories: true)
    }

    deinit { try? FileManager.default.removeItem(at: folder) }

    private func file(_ name: String, in parent: URL? = nil, executable: Bool = false) throws -> URL {
        let url = (parent ?? workspace).appending(path: name)
        try Data("x".utf8).write(to: url)
        if executable { try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: url.path) }
        return url
    }

    private func outcome(_ url: URL) throws -> WorkspaceFile.Outcome {
        try WorkspaceFile.outcome(for: url, in: folder)
    }

    @Test(arguments: [
        "after.mp4", "after-after-stop.png", "report.pdf", "notes.md", "data.json", "song.m4a", "brief.docx", "plan.xlsx",
        "deck.pptx",
    ])
    func opensDocuments(name: String) throws {
        #expect(try outcome(file(name)) == .open)
    }

    @Test(arguments: [
        "run.command", "install.sh", "tool.py", "chart.svg", "page.html", "archive.zip", "unknown", "macro.xlsm", "macro.docm",
        "old.doc",
    ])
    func revealsAnythingElse(name: String) throws {
        #expect(try outcome(file(name)) == .reveal)
    }

    @Test func revealsAnExecutable() throws {
        #expect(try outcome(file("tool", executable: true)) == .reveal)
        #expect(try outcome(file("looks-like.png", executable: true)) == .reveal)
    }

    @Test func refusesFoldersSymlinksAndFilesElsewhere() throws {
        let app = workspace.appending(path: "Thing.app")
        try FileManager.default.createDirectory(at: app, withIntermediateDirectories: true)
        let link = workspace.appending(path: "link.png")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: file("real.png"))
        let madeElsewhere = FileManager.default.temporaryDirectory.appending(path: "tippi-elsewhere-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: madeElsewhere, withIntermediateDirectories: true)
        // Real, like folder: refused for being outside it, not for the /var symlink.
        let elsewhere = URL(filePath: try #require(WorkspaceFile.realPath(madeElsewhere)))
        defer { try? FileManager.default.removeItem(at: elsewhere) }
        let away = workspace.appending(path: "away")
        try FileManager.default.createSymbolicLink(at: away, withDestinationURL: elsewhere)
        _ = try file("secret.pdf", in: elsewhere)

        for refused in [
            app, link, away.appending(path: "secret.pdf"), elsewhere.appending(path: "secret.pdf"),
            workspace.appending(path: "../W1/real.png"), workspace.appending(path: "missing.png"),
        ] {
            #expect(throws: WorkspaceFile.NotAFile.self) { try self.outcome(refused) }
        }
    }
}
