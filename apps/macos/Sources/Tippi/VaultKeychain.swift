import Foundation
import Security

/// The engine's master keys, in login keychain items this app creates. An item trusts the app
/// that made it, so another program asking for one (a sandboxed command running `security`, say)
/// needs the user's Allow. The engine asks for its key through the app (TP-272).
enum VaultKeychain {
    static let service = "tippi-vault"

    struct Failure: LocalizedError {
        let status: OSStatus
        var errorDescription: String? {
            SecCopyErrorMessageString(status, nil) as String? ?? "Keychain error \(status)"
        }
    }

    static func get(account: String) throws -> String? {
        var query = item(account)
        query[kSecReturnData] = true
        query[kSecMatchLimit] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw Failure(status: status) }
        return String(decoding: data, as: UTF8.self)
    }

    static func set(account: String, value: String) throws {
        let data = Data(value.utf8)
        let updated = SecItemUpdate(item(account) as CFDictionary, [kSecValueData: data] as CFDictionary)
        if updated == errSecSuccess { return }
        guard updated == errSecItemNotFound else { throw Failure(status: updated) }
        var added = item(account)
        added[kSecValueData] = data
        added[kSecAttrLabel] = "tippi"
        // No access object given: the item trusts only this app.
        let status = SecItemAdd(added as CFDictionary, nil)
        guard status == errSecSuccess else { throw Failure(status: status) }
    }

    private static func item(_ account: String) -> [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: account]
    }
}

/// A master-key request the engine writes on stdout.
struct KeychainRequest: Decodable, Sendable {
    let event: String
    let id: String
    let op: String
    let account: String
    let value: String?

    /// Carries it out: the value read (nil when there is none), or nothing after a store. Only
    /// the engine's own master keys: the app reads nothing else for it.
    func perform() throws -> String? {
        guard account.range(of: "^vault-[A-Za-z0-9_-]+$", options: .regularExpression) != nil else {
            throw VaultKeychain.Failure(status: errSecParam)
        }
        switch (op, value) {
        case ("get", _): return try VaultKeychain.get(account: account)
        case let ("set", value?):
            try VaultKeychain.set(account: account, value: value)
            return nil
        default: throw VaultKeychain.Failure(status: errSecParam)
        }
    }
}
