import Foundation
import OSLog

/// An engine the app can run: the one inside the app, or a newer one the engine downloaded into
/// `<home>/engines/<build>/`. Both hold `engine/`, `web/`, `roles/` and `build.json`.
struct EngineBuild {
    let root: URL
    let build: Int
    let version: String
    /// The oldest app (CFBundleVersion) it runs in.
    let minShellBuild: Int
    /// Downloaded rather than shipped inside the app, so the app can go back from it.
    let downloaded: Bool

    /// Marks a downloaded engine that would not start. The engine reports it and offers Try again.
    static let failedMarker = "failed"
    /// Marks a downloaded engine that once ran past its first moments: a later crash is not the
    /// update's fault, so it never sends the app back.
    static let startedMarker = "started"

    /// Whether it ever ran past its first moments.
    var started: Bool { FileManager.default.fileExists(atPath: root.appending(path: Self.startedMarker).path) }

    /// Where the engine keeps its data: `TIPPI_HOME` (`override`), or tippi's own folder. A local
    /// build, whose build number is 0, has one apart from the installed app's, so it never opens
    /// that app's chats or makes its master key (TP-343).
    static func home(override: String?, shellBuild: Int) -> URL {
        // An empty path would mean whatever folder the app was started from.
        if let override, !override.isEmpty { return URL(filePath: override) }
        return URL.applicationSupportDirectory.appending(path: shellBuild == 0 ? "tippi-dev" : "tippi")
    }

    /// The newest engine this app can run: the app's own, or a downloaded one that is newer, needs
    /// no newer app and has not failed to start (on disk, or in `failed` this session).
    static func newest(bundled: URL, home: URL, shellBuild: Int, failed: Set<Int>) throws -> EngineBuild {
        guard let own = read(bundled, downloaded: false) else { throw ShellError.missingResources }
        let folders = home.appending(path: "engines")
        let names = (try? FileManager.default.contentsOfDirectory(atPath: folders.path)) ?? []
        let downloaded = names.compactMap { name -> EngineBuild? in
            guard let build = Int(name), !failed.contains(build) else { return nil }
            let root = folders.appending(path: name)
            if FileManager.default.fileExists(atPath: root.appending(path: failedMarker).path) { return nil }
            guard let engine = read(root, downloaded: true), engine.minShellBuild <= shellBuild else { return nil }
            return engine
        }
        return ([own] + downloaded).max { $0.build < $1.build } ?? own
    }

    /// Never start this downloaded engine again: the app goes back to the one before.
    func markFailed() {
        mark(Self.failedMarker)
    }

    func markStarted() {
        mark(Self.startedMarker)
    }

    private func mark(_ marker: String) {
        guard downloaded else { return }
        if !FileManager.default.createFile(atPath: root.appending(path: marker).path, contents: nil) {
            Logger(subsystem: "dev.tippi.mac", category: "engine")
                .error("could not mark build \(build) as \(marker, privacy: .public)")
        }
    }

    private static func read(_ root: URL, downloaded: Bool) -> EngineBuild? {
        guard
            let data = try? Data(contentsOf: root.appending(path: "build.json")),
            let file = try? JSONDecoder().decode(BuildFile.self, from: data)
        else { return nil }
        return EngineBuild(
            root: root, build: file.build, version: file.version,
            minShellBuild: file.minShellBuild, downloaded: downloaded
        )
    }
}

/// `build.json`, written by scripts/bundle.sh.
private struct BuildFile: Decodable {
    let build: Int
    let version: String
    let minShellBuild: Int
}
