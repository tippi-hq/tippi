import Foundation
import OSLog
import Security

/// The engine's master keys, which it asks for through the app (TP-272).
enum VaultKeychain {
    /// Released apps keep them in the data protection keychain. Access there comes from the team's
    /// signature, so macOS never asks for a password, whichever build saved the key (TP-343).
    /// It needs a provisioning profile, so an ad hoc build uses the login keychain.
    static func get(account: String) throws -> String? {
        guard hasAppIdentifier else { return try KeychainStore.login.get(account) }
        return try moving(account, from: .login, to: .dataProtection)
    }

    static func set(account: String, value: String) throws {
        try (hasAppIdentifier ? KeychainStore.dataProtection : .login).set(account, value)
    }

    /// The key in `new`, moved there from `old` the first time. Reading `old` may ask the user for
    /// their password. It is deleted only once `new` gives the key back.
    static func moving(_ account: String, from old: KeychainStore, to new: KeychainStore) throws -> String? {
        if let value = try new.get(account) { return value }
        guard let value = try old.get(account) else { return nil }
        try new.set(account, value)
        guard try new.get(account) == value else { throw KeychainStore.Failure(status: errSecDecode) }
        do {
            try old.deleteFromLogin(account)
        } catch {
            // The key is safe in its new place, and the old copy still needs the user's password.
            Logger(subsystem: "dev.tippi.mac", category: "keychain")
                .error("could not delete the old master key: \(error.localizedDescription, privacy: .public)")
        }
        return value
    }

    /// Whether this build is signed with the team's profile, which grants the entitlement.
    private static let hasAppIdentifier: Bool = {
        guard let task = SecTaskCreateFromSelf(nil) else { return false }
        let entitlement = "com.apple.application-identifier" as CFString
        return SecTaskCopyValueForEntitlement(task, entitlement, nil) != nil
    }()
}

/// One of the Mac's two keychains, holding tippi's items under a service name.
struct KeychainStore {
    let service: String
    let dataProtection: Bool

    /// An item here trusts the app that made it, so another program asking for one (a sandboxed
    /// command running `security`, say) needs the user's password and Allow.
    static let login = KeychainStore(service: "tippi-vault", dataProtection: false)
    static let dataProtection = KeychainStore(service: "tippi-vault", dataProtection: true)

    struct Failure: LocalizedError {
        let status: OSStatus
        var errorDescription: String? {
            SecCopyErrorMessageString(status, nil) as String? ?? "Keychain error \(status)"
        }
    }

    func get(_ account: String) throws -> String? {
        var query = item(account)
        query[kSecReturnData] = true
        query[kSecMatchLimit] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw Failure(status: status) }
        return String(decoding: data, as: UTF8.self)
    }

    func set(_ account: String, _ value: String) throws {
        var added = item(account)
        added[kSecValueData] = Data(value.utf8)
        added[kSecAttrLabel] = "tippi"
        // The default is only while the Mac is unlocked, and tippi restarts on a locked one too.
        if dataProtection { added[kSecAttrAccessible] = kSecAttrAccessibleAfterFirstUnlock }
        // In the login keychain, no access object given: the item trusts only this app.
        var status = SecItemAdd(added as CFDictionary, nil)
        if status == errSecDuplicateItem {
            if dataProtection {
                let data = [kSecValueData: Data(value.utf8)]
                status = SecItemUpdate(item(account) as CFDictionary, data as CFDictionary)
            } else {
                // Replaced, not updated: an update keeps the programs the old item trusts.
                try deleteFromLogin(account)
                status = SecItemAdd(added as CFDictionary, nil)
            }
        }
        guard status == errSecSuccess else { throw Failure(status: status) }
    }

    /// Deletes a login keychain item through `security`: macOS refuses an app's own request to
    /// delete an item another build made, even one it may read.
    func deleteFromLogin(_ account: String) throws {
        let security = Process()
        security.executableURL = URL(filePath: "/usr/bin/security")
        security.arguments = ["delete-generic-password", "-s", service, "-a", account]
        security.standardOutput = FileHandle.nullDevice
        security.standardError = FileHandle.nullDevice
        try security.run()
        security.waitUntilExit()
        guard security.terminationStatus == 0 else { throw Failure(status: errSecInvalidOwnerEdit) }
    }

    private func item(_ account: String) -> [CFString: Any] {
        var item: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: account,
        ]
        if dataProtection { item[kSecUseDataProtectionKeychain] = true }
        return item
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
            throw KeychainStore.Failure(status: errSecParam)
        }
        switch (op, value) {
        case ("get", _): return try VaultKeychain.get(account: account)
        case let ("set", value?):
            try VaultKeychain.set(account: account, value: value)
            return nil
        default: throw KeychainStore.Failure(status: errSecParam)
        }
    }
}
