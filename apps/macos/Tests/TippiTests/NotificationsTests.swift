import Foundation
import Testing
import UserNotifications

@testable import Tippi

/// A quiet notification changes the one in Notification Center without a banner or a sound.
@MainActor
struct NotificationsTests {
    private func content(quiet: Bool) throws -> UNNotificationContent {
        let line = """
            {"event":"notify","id":"chat:S","type":"scheduled","urgency":"normal","sessionId":"S",
             "focusId":null,"title":"Ada","body":"2 new updates","sound":false,"quiet":\(quiet)}
            """
        let notice = try JSONDecoder().decode(Notice.self, from: Data(line.utf8))
        return Notifications.content(of: notice, sessionId: "S")
    }

    @Test func showsABannerForNews() throws {
        let content = try content(quiet: false)
        #expect(content.interruptionLevel == .active)
        #expect(Notifications.presentation(of: content).contains(.banner))
    }

    @Test func onlyListsAQuietOne() throws {
        let content = try content(quiet: true)
        #expect(content.interruptionLevel == .passive)
        #expect(content.sound == nil)
        #expect(Notifications.presentation(of: content) == [.list])
    }
}
