import Foundation
import Observation
import OSLog

/// The projects whose agent browser runs, as the engine reports them, and the menu bar's way to
/// stop them all (TP-301).
@MainActor
@Observable
final class RunningBrowsers {
    private(set) var projects: [BrowserProject] = []
    private let logger = Logger(subsystem: "dev.tippi.mac", category: "menu")

    /// Takes the engine's list.
    func handle(line: Data) {
        do {
            projects = try JSONDecoder().decode(BrowsersLine.self, from: line).projects
        } catch {
            logger.error("the engine wrote a browser list that could not be read")
        }
    }

    /// The engine exited, and its browsers with it.
    func clear() {
        projects = []
    }

    /// Stops every project's browser. The engine's next list shows the result.
    func stopAll(engine: EngineProcess) async {
        guard let access = engine.access else {
            logger.error("could not stop the browser: the engine is not running")
            return
        }
        var request = URLRequest(url: access.origin.appending(path: "v1/browser/stop"))
        request.httpMethod = "POST"
        request.setValue("Bearer \(access.token)", forHTTPHeaderField: "Authorization")
        do {
            let (_, response) = try await URLSession.shared.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if status != 204 {
                logger.error("stopping the browser answered \(status, privacy: .public)")
            }
        } catch {
            logger.error("could not stop the browser: \(error.localizedDescription, privacy: .public)")
        }
    }
}

/// BrowsersLine's project in packages/protocol.
struct BrowserProject: Decodable, Identifiable, Equatable {
    let projectId: String
    let name: String

    var id: String { projectId }
}

private struct BrowsersLine: Decodable {
    let projects: [BrowserProject]
}
