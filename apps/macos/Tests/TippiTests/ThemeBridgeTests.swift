import AppKit
import Testing

@testable import Tippi

/// The theme picked in Settings is the whole app's, from before its window is made.
@MainActor
struct ThemeBridgeTests {
    @Test(arguments: [("dark", NSAppearance.Name.darkAqua), ("light", .aqua)])
    func opensInTheThemePicked(theme: String, appearance: NSAppearance.Name) throws {
        #expect(try appearanceAfterLaunch(saved: theme)?.name == appearance)
    }

    @Test(arguments: ["system", nil])
    func followsTheMacOtherwise(theme: String?) throws {
        #expect(try appearanceAfterLaunch(saved: theme) == nil)
    }

    private func appearanceAfterLaunch(saved theme: String?) throws -> NSAppearance? {
        let suite = "ThemeBridgeTests"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer {
            defaults.removePersistentDomain(forName: suite)
            NSApplication.shared.appearance = nil
        }
        defaults.set(theme, forKey: ThemeBridge.name)
        ThemeBridge.applySaved(from: defaults)
        return NSApplication.shared.appearance
    }
}
