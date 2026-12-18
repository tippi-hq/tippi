import Foundation
import Security

/// What the app asks the wake helper over XPC. Only the helper runs as root, which waking the Mac
/// at a set time needs.
@objc public protocol WakeScheduling {
    /// Wake the Mac at this time, replacing any wake tippi asked for before. Nil only cancels.
    /// Replies with nil, or why it could not.
    func schedule(wakeAt: Date?, reply: @escaping @Sendable (String?) -> Void)
}

public enum WakeService {
    /// The helper's launchd label, Mach service and code signing identifier.
    public static let name = "dev.tippi.wake"
    public static let plistName = "dev.tippi.wake.plist"
    public static let appIdentifier = "dev.tippi.mac"

    /// Code signed by this team with this identifier. Each side holds the other to it.
    public static func requirement(identifier: String, team: String) -> String {
        "anchor apple generic and identifier \"\(identifier)\" and certificate leaf[subject.OU] = \"\(team)\""
    }

    /// The team that signed this process, or nil for an ad hoc build, which cannot use the helper.
    public static func teamIdentifier() -> String? {
        var code: SecCode?
        guard SecCodeCopySelf([], &code) == errSecSuccess, let code else { return nil }
        var staticCode: SecStaticCode?
        guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticCode else { return nil }
        var info: CFDictionary?
        let flags = SecCSFlags(rawValue: kSecCSSigningInformation)
        guard SecCodeCopySigningInformation(staticCode, flags, &info) == errSecSuccess else { return nil }
        return (info as? [String: Any])?[kSecCodeInfoTeamIdentifier as String] as? String
    }
}
