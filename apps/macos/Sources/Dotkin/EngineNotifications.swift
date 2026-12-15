import AppKit
import Foundation
import OSLog
import UserNotifications

/// Shows the engine's `notification` events as macOS notifications (PRO-4). The engine decides
/// what is worth an interruption and keeps quiet hours; the shell only delivers it.
@MainActor
final class EngineNotifications: NSObject, UNUserNotificationCenterDelegate {
    private var listening: Task<Void, Never>?
    private let logger = Logger(subsystem: "app.dotkin.mac", category: "notifications")

    private struct Event: Decodable {
        let type: String
        let title: String?
        let body: String?
    }

    /// Listen on the engine's event socket, reconnecting until `stop` or the next `start`.
    func start(origin: URL, token: String) {
        stop()
        // Notifications need an app bundle; a bare `swift run` has none.
        guard Bundle.main.bundleIdentifier != nil else { return }
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.requestAuthorization(options: [.alert, .sound]) { _, _ in }

        guard var components = URLComponents(url: origin, resolvingAgainstBaseURL: false) else { return }
        components.scheme = "ws"
        components.path = "/v1/events"
        guard let url = components.url else { return }
        var request = URLRequest(url: url)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        listening = Task { [weak self] in
            while !Task.isCancelled {
                await self?.listen(request)
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }

    func stop() {
        listening?.cancel()
        listening = nil
    }

    private func listen(_ request: URLRequest) async {
        let socket = URLSession.shared.webSocketTask(with: request)
        socket.resume()
        defer { socket.cancel(with: .goingAway, reason: nil) }
        do {
            while !Task.isCancelled {
                guard case let .string(text) = try await socket.receive(),
                    let event = try? JSONDecoder().decode(Event.self, from: Data(text.utf8)),
                    event.type == "notification"
                else { continue }
                post(title: event.title ?? "Dotkin", body: event.body ?? "")
            }
        } catch {
            logger.info("event socket closed: \(error.localizedDescription, privacy: .public)")
        }
    }

    private func post(title: String, body: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        await MainActor.run { NSApp.activate() }
    }
}
