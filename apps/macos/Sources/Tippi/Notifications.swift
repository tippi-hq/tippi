import AppKit
import OSLog
import Security
import UserNotifications
import WebKit

/// Shows the engine's notifications in Notification Center, one thread per chat. The engine
/// decides what to notify; this only posts, withdraws and opens the chat when one is clicked.
@MainActor
final class Notifications: NSObject, UNUserNotificationCenterDelegate {
    /// The chat the page shows, if any. No notification is posted for it while tippi is in front.
    private(set) var viewing: String?
    /// Where the page goes next, after a click. The page takes it when it loads or is told to.
    private var pendingPath: String?
    /// Opens or raises the main window. Set by a view that is always alive, since only views can.
    var openWindow: (() -> Void)?
    weak var webView: WKWebView?

    private let center = UNUserNotificationCenter.current()
    /// The last notice being applied. Each waits for the one before, so a withdraw never runs
    /// before the post it cancels has been added.
    private var applying: Task<Void, Never>?
    /// IDs and states only, never a notification's text.
    private let logger = Logger(subsystem: "dev.tippi.mac", category: "notifications")

    override init() {
        super.init()
        center.delegate = self
        Task {
            let permission = await permission()
            logger.notice("permission at launch: \(permission, privacy: .public)")
        }
    }

    /// One line from the engine: a notify or a withdraw.
    func handle(line: Data) {
        guard let notice = try? JSONDecoder().decode(Notice.self, from: line) else {
            logger.error("the engine wrote a line that is not a notice")
            return
        }
        let previous = applying
        applying = Task {
            await previous?.value
            switch notice.event {
            case "notify": await post(notice)
            case "withdraw": withdraw(ids: [notice.id])
            default: break
            }
        }
    }

    private func post(_ notice: Notice) async {
        guard let sessionId = notice.sessionId else { return }
        if isLooking(at: sessionId) {
            logger.notice("skipped \(notice.id, privacy: .public): its chat is on screen")
            return
        }
        let content = Self.content(of: notice, sessionId: sessionId)
        let request = UNNotificationRequest(identifier: notice.id, content: content, trigger: nil)
        do {
            try await center.add(request)
            logger.notice("posted \(notice.id, privacy: .public)")
        } catch {
            logger.error("could not post \(notice.id, privacy: .public): \(error.localizedDescription, privacy: .public)")
        }
    }

    static func content(of notice: Notice, sessionId: String) -> UNNotificationContent {
        let content = UNMutableNotificationContent()
        content.title = notice.title ?? "tippi"
        content.body = notice.body ?? ""
        content.threadIdentifier = sessionId
        content.userInfo = ["sessionId": sessionId, "focusId": notice.focusId ?? ""]
        if notice.sound == true { content.sound = .default }
        if notice.quiet == true {
            content.interruptionLevel = .passive
        } else if notice.urgency == "time-sensitive" && mayBreakThroughFocus {
            content.interruptionLevel = .timeSensitive
        }
        return content
    }

    /// Present even while tippi is in front: only the chat on screen is skipped, when posting.
    nonisolated static func presentation(
        of content: UNNotificationContent
    ) -> UNNotificationPresentationOptions {
        content.interruptionLevel == .passive ? [.list] : [.banner, .list, .sound]
    }

    private func withdraw(ids: [String]) {
        center.removePendingNotificationRequests(withIdentifiers: ids)
        center.removeDeliveredNotifications(withIdentifiers: ids)
    }

    /// Opening a chat resolves everything it notified about.
    private func withdrawChat(_ sessionId: String) {
        Task {
            let delivered = await center.deliveredNotifications()
            withdraw(ids: delivered
                .filter { $0.request.content.threadIdentifier == sessionId }
                .map(\.request.identifier))
        }
    }

    /// The main window in front, not just tippi: the menu bar panel is a key window of its own.
    private func isLooking(at sessionId: String) -> Bool {
        viewing == sessionId && NSApp.isActive && webView?.window?.isKeyWindow == true
    }

    /// A page reloading in the background is not the user opening the chat: `windowBecameKey`
    /// withdraws once they come back.
    func setViewing(_ sessionId: String) {
        viewing = sessionId
        if isLooking(at: sessionId) { withdrawChat(sessionId) }
    }

    /// Only the chat on screen can leave it: the next chat's page may have said so first.
    func left(_ sessionId: String?) {
        if sessionId == nil || viewing == sessionId { viewing = nil }
    }

    /// Coming back to the main window on a chat counts as opening it; opening the menu bar panel
    /// does not.
    func windowBecameKey(_ window: NSWindow?) {
        guard let viewing, let window, window === webView?.window else { return }
        withdrawChat(viewing)
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        Self.presentation(of: notification.request.content)
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let info = response.notification.request.content.userInfo
        guard let sessionId = info["sessionId"] as? String else { return }
        let focusId = info["focusId"] as? String ?? ""
        await open(path: "/chat/\(sessionId)" + (focusId.isEmpty ? "" : "?focus=\(focusId)"))
    }

    /// Opens the window on a page of the app, such as a chat: from a notification or the menu bar.
    func open(path: String) {
        pendingPath = path
        openWindow?()
        NSApp.activate()
        // The page counts as looked at only with focus; a fresh window's web view takes it itself.
        if let webView { webView.window?.makeFirstResponder(webView) }
        webView?.evaluateJavaScript("dispatchEvent(new Event('tippi-open'))")
    }

    fileprivate func takePendingPath() -> String? {
        defer { pendingPath = nil }
        return pendingPath
    }

    fileprivate func permission() async -> String {
        switch await center.notificationSettings().authorizationStatus {
        case .notDetermined: "undetermined"
        case .denied: "denied"
        default: "granted"
        }
    }

    fileprivate func requestPermission() async -> String {
        do {
            _ = try await center.requestAuthorization(options: [.alert, .sound])
        } catch {
            // The page still gets the resulting status, which is what it shows.
            logger.error("asking for permission failed: \(error.localizedDescription, privacy: .public)")
        }
        return await permission()
    }

    fileprivate func openSystemSettings() {
        let id = Bundle.main.bundleIdentifier ?? ""
        if let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=\(id)") {
            NSWorkspace.shared.open(url)
        }
    }

    /// Time-sensitive needs an entitlement only release builds carry; ad hoc builds go without.
    private static let mayBreakThroughFocus: Bool = {
        guard let task = SecTaskCreateFromSelf(nil) else { return false }
        let entitlement = "com.apple.developer.usernotifications.time-sensitive" as CFString
        return SecTaskCopyValueForEntitlement(task, entitlement, nil) as? Bool == true
    }()
}

/// A line from the engine (DesktopNotice in packages/protocol).
struct Notice: Decodable {
    let event: String
    let id: String
    let urgency: String?
    let sessionId: String?
    let focusId: String?
    let title: String?
    let body: String?
    let sound: Bool?
    let quiet: Bool?
}

/// The page's side of notifications. It posts `{ kind }` messages:
/// `viewing` and `left` (with `sessionId`), `permission`, `request-permission`, `open-settings`, and
/// `take-open`, which answers with the path a clicked notification wants open, or null.
@MainActor
final class NotificationsBridge: NSObject, WKScriptMessageHandlerWithReply {
    static let name = "notifications"
    private let notifications: Notifications

    init(_ notifications: Notifications) {
        self.notifications = notifications
    }

    func userContentController(
        _ controller: WKUserContentController,
        didReceive message: WKScriptMessage
    ) async -> (Any?, String?) {
        guard message.frameInfo.isMainFrame else { return (nil, FrameGuard.refusal) }
        guard let body = message.body as? [String: Any], let kind = body["kind"] as? String else {
            return (nil, "Expected { kind }")
        }
        switch kind {
        case "viewing":
            guard let sessionId = body["sessionId"] as? String else { return (nil, "Expected sessionId") }
            notifications.setViewing(sessionId)
            return (nil, nil)
        case "left":
            notifications.left(body["sessionId"] as? String)
            return (nil, nil)
        case "permission":
            return (await notifications.permission(), nil)
        case "request-permission":
            return (await notifications.requestPermission(), nil)
        case "open-settings":
            notifications.openSystemSettings()
            return (nil, nil)
        case "take-open":
            return (notifications.takePendingPath(), nil)
        default:
            return (nil, "Unknown kind \(kind)")
        }
    }
}
