import AppKit
import SwiftUI

/// What opens from the menu bar icon: a new chat, the chats the engine lists, and the app's own
/// items. Opening anything raises the window, which closes the panel.
struct MenuPanel: View {
    let engine: EngineProcess
    let notifications: Notifications
    let recentChats: RecentChats
    let browsers: RunningBrowsers
    let updates: AppUpdates
    @Environment(\.openWindow) private var openWindow
    @State private var stoppingBrowsers = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            PanelItem { notifications.open(path: "/") } label: {
                Label("New chat", systemImage: "square.and.pencil")
            }
            if !recentChats.chats.isEmpty {
                Divider().padding(.vertical, 5)
                ForEach(recentChats.chats) { chat in
                    ChatRow(chat: chat) {
                        notifications.open(path: "/chat/\(chat.id)")
                    } stop: {
                        await recentChats.stop(chat, engine: engine)
                    }
                }
            }
            // The agents' browser runs unseen: the menu bar says so, and stops it.
            if !browsers.projects.isEmpty {
                Divider().padding(.vertical, 5)
                ForEach(browsers.projects) { project in
                    PanelItem { notifications.open(path: "/projects/\(project.id)") } label: {
                        Label("Browser running · \(project.name)", systemImage: "globe")
                    }
                }
                PanelItem {
                    stoppingBrowsers = true
                    Task {
                        await browsers.stopAll(engine: engine)
                        stoppingBrowsers = false
                    }
                } label: {
                    Label("Stop the browser", systemImage: "stop.circle")
                }
                .disabled(stoppingBrowsers)
            }
            // With Ask first on, an update waiting for the user shows here too.
            if let ready = updates.ready {
                Divider().padding(.vertical, 5)
                PanelItem { updates.installFromMenu() } label: {
                    Label("Update ready: install build \(ready.build)", systemImage: "arrow.down.circle")
                }
                PanelItem { NSWorkspace.shared.open(ready.notesUrl) } label: {
                    Text("Release notes")
                }
            }
            Divider().padding(.vertical, 5)
            PanelItem {
                openWindow(id: "main")
                NSApp.activate()
            } label: {
                Text("Open tippi")
            }
            PanelItem { notifications.open(path: "/settings") } label: {
                Shortcut("Settings…", key: "⌘,")
            }
            .keyboardShortcut(",")
            PanelItem { NSApp.terminate(nil) } label: {
                Shortcut("Quit tippi", key: "⌘Q")
            }
            .keyboardShortcut("q")
        }
        .padding(6)
        .frame(width: 320)
    }
}

/// An item's name, with its key on the right as a menu shows it.
private struct Shortcut: View {
    let name: String
    let key: String

    init(_ name: String, key: String) {
        self.name = name
        self.key = key
    }

    var body: some View {
        HStack {
            Text(name)
            Spacer()
            Text(key).foregroundStyle(.secondary)
        }
    }
}

/// One line of the panel that highlights under the pointer, as a menu item does.
private struct PanelItem<Content: View>: View {
    let action: () -> Void
    @ViewBuilder let label: Content

    var body: some View {
        Button(action: action) {
            label.frame(maxWidth: .infinity, alignment: .leading)
        }
        .buttonStyle(PanelItemStyle())
    }
}

private struct PanelItemStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        Hovering { hovered in
            configuration.label
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .contentShape(.rect)
                .background(
                    Color.primary.opacity(configuration.isPressed ? 0.14 : hovered ? 0.08 : 0),
                    in: .rect(cornerRadius: 6)
                )
        }
    }
}

/// Gives its content whether the pointer is over it.
private struct Hovering<Content: View>: View {
    @ViewBuilder let content: (Bool) -> Content
    @State private var hovered = false

    var body: some View {
        content(hovered).onHover { hovered = $0 }
    }
}

/// A chat: its status, title and what it is doing. Clicking opens it; a stop button shows while it
/// works.
private struct ChatRow: View {
    let chat: RecentChat
    let open: () -> Void
    let stop: () async -> Void
    @State private var stopping = false

    var body: some View {
        HStack(spacing: 8) {
            PanelItem(action: open) {
                HStack(spacing: 8) {
                    ChatStatusIcon(status: chat.status)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(chat.title)
                            .fontWeight(chat.status == .unread ? .semibold : .regular)
                            .lineLimit(1)
                        TimelineView(.everyMinute) { _ in
                            Text(detail)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                }
            }
            .accessibilityHint("Opens the chat")
            if chat.status == .running {
                Button("Stop", systemImage: "stop.circle") {
                    stopping = true
                    Task {
                        await stop()
                        stopping = false
                    }
                }
                .labelStyle(.iconOnly)
                .buttonStyle(.borderless)
                .foregroundStyle(.secondary)
                .help("Stop")
                .disabled(stopping)
                .padding(.trailing, 8)
            }
        }
    }

    /// "Ada · Working · Searching the web", "Ada · Unread · 5 min. ago".
    private var detail: String {
        let ago = Date(timeIntervalSince1970: chat.updatedAt / 1000)
            .formatted(.relative(presentation: .named, unitsStyle: .abbreviated))
        let parts: [String?] = switch chat.status {
        case .waiting: [chat.agentName, "Waiting on you", chat.step]
        case .running: [chat.agentName, "Working", chat.step]
        case .unread: [chat.agentName, "Unread", ago]
        case .idle: [chat.agentName, ago]
        }
        return parts.compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

/// As in the page's sidebar: a spinning arc while working, a pulsing amber dot while waiting on the
/// user, a steady one while unread. Nothing otherwise, so the title sits flush.
private struct ChatStatusIcon: View {
    let status: RecentChat.Status

    var body: some View {
        if status != .idle {
            Group {
                switch status {
                case .running:
                    // The page's loader: three quarters of a ring, once round every 0.8 s.
                    TimelineView(.animation) { context in
                        Circle()
                            .trim(from: 0, to: 0.75)
                            .stroke(.primary, style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
                            .frame(width: 10, height: 10)
                            .rotationEffect(.degrees(
                                context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 0.8) / 0.8 * 360
                            ))
                    }
                case .waiting:
                    PhaseAnimator([1.0, 0.4]) { opacity in
                        dot.opacity(opacity)
                    } animation: { _ in .easeInOut(duration: 1.2) }
                case .unread, .idle:
                    dot
                }
            }
            .frame(width: 14, height: 14)
            .accessibilityLabel(accessibilityText)
        }
    }

    private var dot: some View {
        Circle().fill(Color(nsColor: .tippiWarn)).frame(width: 6, height: 6)
    }

    private var accessibilityText: String {
        switch status {
        case .running: "Working"
        case .waiting: "Waiting for you"
        case .unread: "Unread"
        case .idle: ""
        }
    }
}
