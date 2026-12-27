import Foundation
import Testing

@testable import Tippi

/// The page may only have the sign-in window open web pages.
struct SignInTests {
    @Test func opensSecureWebPages() {
        #expect(SignInBridge.page("https://connect.composio.dev/link/lk_1")?.host() == "connect.composio.dev")
    }

    @Test(arguments: [
        "http://connect.composio.dev/link/lk_1", "file:///etc/passwd", "someapp://run", "javascript:alert(1)",
        "https://", "connect.composio.dev", "",
    ])
    func refusesAnythingElse(link: String) {
        #expect(SignInBridge.page(link) == nil)
    }

    @Test func refusesWhatIsNotText() {
        #expect(SignInBridge.page(42) == nil)
        #expect(SignInBridge.page(NSNull()) == nil)
    }
}
