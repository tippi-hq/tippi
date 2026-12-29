import Foundation
import Security
import Testing

@testable import Tippi

/// The vault's master key must be readable only by the app that stored it: any other program
/// asking (a sandboxed command running `security`) needs the user's Allow.
@Suite(.serialized) struct VaultKeychainTests {
    @Test func storesAndReadsAKey() throws {
        let account = "vault-test-\(UUID().uuidString)"
        defer { remove(KeychainStore.login.service, account) }
        #expect(try VaultKeychain.get(account: account) == nil)
        try VaultKeychain.set(account: account, value: "first")
        try VaultKeychain.set(account: account, value: "second")
        #expect(try VaultKeychain.get(account: account) == "second")
    }

    @Test func trustsOnlyTheAppThatStoredIt() throws {
        let account = "vault-test-\(UUID().uuidString)"
        defer { remove(KeychainStore.login.service, account) }
        try VaultKeychain.set(account: account, value: "key")
        let trusted = try readers(KeychainStore.login.service, account)
        #expect(trusted?.count == 1)
        #expect(trusted?.contains("/usr/bin/security") == false)
    }

    @Test func aKeySavedOverSomeoneElsesItemTrustsOnlyTheApp() throws {
        let (store, _, account) = places()
        defer { remove(store.service, account) }
        // `-A`: any program may read it.
        #expect(try security([
            "add-generic-password", "-A", "-s", store.service, "-a", account, "-w", "planted",
        ]) == 0)
        try store.set(account, "key")
        #expect(try store.get(account) == "key")
        let trusted = try readers(store.service, account)
        #expect(trusted?.count == 1)
        #expect(trusted?.contains("/usr/bin/security") == false)
    }

    /// Released apps move the key out of the login keychain (TP-343). Tests have no profile, so both
    /// places are login keychain items here.
    @Test func movesTheKeyOnceAndDeletesTheOldItem() throws {
        let (old, new, account) = places()
        defer { remove(old.service, account); remove(new.service, account) }
        try old.set(account, "key")
        #expect(try VaultKeychain.moving(account, from: old, to: new) == "key")
        #expect(try new.get(account) == "key")
        #expect(try old.get(account) == nil)
        #expect(try VaultKeychain.moving(account, from: old, to: new) == "key")
    }

    @Test func aMovedKeyWinsOverAnOldOne() throws {
        let (old, new, account) = places()
        defer { remove(old.service, account); remove(new.service, account) }
        try old.set(account, "old")
        try new.set(account, "moved")
        #expect(try VaultKeychain.moving(account, from: old, to: new) == "moved")
        #expect(try old.get(account) == "old")
    }

    @Test func aKeyThatWasNeverSavedIsMissing() throws {
        let (old, new, account) = places()
        #expect(try VaultKeychain.moving(account, from: old, to: new) == nil)
    }

    /// How the engine stored its key before: open to anything that runs `security`. Shows the
    /// check above would catch it.
    @Test func anItemMadeBySecurityTrustsSecurity() throws {
        let service = "tippi-test", account = "vault-test-\(UUID().uuidString)"
        // Only `security` may delete it, too.
        defer { _ = try? security(["delete-generic-password", "-s", service, "-a", account]) }
        #expect(try security(["add-generic-password", "-s", service, "-a", account, "-w", "key"]) == 0)
        #expect(try readers(service, account)?.contains("/usr/bin/security") == true)
    }
}

private func places() -> (old: KeychainStore, new: KeychainStore, account: String) {
    (
        KeychainStore(service: "tippi-test-old", dataProtection: false),
        KeychainStore(service: "tippi-test-new", dataProtection: false),
        "vault-test-\(UUID().uuidString)"
    )
}

/// The programs an item trusts to read its secret without asking; nil when any program may.
private func readers(_ service: String, _ account: String) throws -> [String]? {
    var found: CFTypeRef?
    let query: [CFString: Any] = [
        kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: account,
        kSecReturnRef: true, kSecMatchLimit: kSecMatchLimitOne,
    ]
    let status = SecItemCopyMatching(query as CFDictionary, &found)
    guard status == errSecSuccess, let found, CFGetTypeID(found) == SecKeychainItemGetTypeID() else {
        throw KeychainStore.Failure(status: status)
    }
    var access: SecAccess?
    let item = unsafeBitCast(found, to: SecKeychainItem.self)
    guard SecKeychainItemCopyAccess(item, &access) == errSecSuccess, let access,
        let acls = SecAccessCopyMatchingACLList(access, kSecACLAuthorizationDecrypt) as? [SecACL]
    else { throw KeychainStore.Failure(status: errSecNoAccessForItem) }
    var paths: [String] = []
    for acl in acls {
        var apps: CFArray?
        var description: CFString?
        var prompt = SecKeychainPromptSelector()
        guard SecACLCopyContents(acl, &apps, &description, &prompt) == errSecSuccess else {
            throw KeychainStore.Failure(status: errSecNoAccessForItem)
        }
        guard let apps = apps as? [SecTrustedApplication] else { return nil }
        for app in apps {
            var data: CFData?
            guard SecTrustedApplicationCopyData(app, &data) == errSecSuccess, let data else { continue }
            paths.append(String(decoding: data as Data, as: UTF8.self).trimmingCharacters(in: .controlCharacters))
        }
    }
    return paths
}

private func security(_ arguments: [String]) throws -> Int32 {
    let process = Process()
    process.executableURL = URL(filePath: "/usr/bin/security")
    process.arguments = arguments
    try process.run()
    process.waitUntilExit()
    return process.terminationStatus
}

private func remove(_ service: String, _ account: String) {
    let query: [CFString: Any] = [
        kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: account,
    ]
    SecItemDelete(query as CFDictionary)
}
