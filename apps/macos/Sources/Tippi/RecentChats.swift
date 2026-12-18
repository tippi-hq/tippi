import Foundation
import Observation
import OSLog

/// The chats the menu bar lists. The engine picks, orders and describes them, and sends the list
/// again on every change; this keeps the latest and asks the engine to stop a chat.
@MainActor
@Observable
final class RecentChats {
    private(set) var chats: [RecentChat] = []
    /// IDs and states only, never a chat's text.
    private let logger = Logger(subsystem: "dev.tippi.mac", category: "menu")

    /// Whether any chat waits on the user: the menu bar icon shows a dot.
    var anyWaiting: Bool { chats.contains { $0.status == .waiting } }

    /// Takes the engine's chat list.
    func handle(line: Data) {
        do {
            chats = try JSONDecoder().decode(ChatsLine.self, from: line).chats
        } catch {
            logger.error("the engine wrote a chat list that could not be read")
        }
    }

    /// The engine exited: its chats are unknown until the next one lists them.
    func clear() {
        chats = []
    }

    /// Stops all of the chat's work. The engine's next list shows the result.
    func stop(_ chat: RecentChat, engine: EngineProcess) async {
        guard let access = engine.access else {
            logger.error("could not stop \(chat.id, privacy: .public): the engine is not running")
            return
        }
        var request = URLRequest(url: access.origin.appending(path: "v1/sessions/\(chat.id)/stop"))
        request.httpMethod = "POST"
        request.setValue("Bearer \(access.token)", forHTTPHeaderField: "Authorization")
        do {
            let (_, response) = try await URLSession.shared.data(for: request)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if status != 204 {
                logger.error("stopping \(chat.id, privacy: .public) answered \(status, privacy: .public)")
            }
        } catch {
            logger.error("could not stop \(chat.id, privacy: .public): \(error.localizedDescription, privacy: .public)")
        }
    }
}

/// A chat in the list (RecentChat in packages/protocol).
struct RecentChat: Decodable, Identifiable, Equatable {
    enum Status: String, Decodable {
        case waiting, running, unread, idle
    }

    let sessionId: String
    let title: String
    let agentName: String
    let status: Status
    let step: String?
    /// Epoch milliseconds.
    let updatedAt: Double

    var id: String { sessionId }
}

/// RecentChatsLine in packages/protocol.
private struct ChatsLine: Decodable {
    let chats: [RecentChat]
}
