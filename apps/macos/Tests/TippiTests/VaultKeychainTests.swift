import Foundation
import Security
import Testing

@testable import Tippi

/// The vault's master key must be readable only by the app that stored it: any other program
/// asking (a sandboxed command running `security`) needs the user's Allow.
@Suite(.serialized) struct VaultKeychainTests {
    @Test func storesAndReadsAKey() throws {
        let account = "vault-test-\(UUID().uuidString)"
        defer { remove(VaultKeychain.service, account) }
        #expect(try VaultKeychain.get(account: account) == nil)
        try VaultKeychain.set(account: account, value: "first")
        try VaultKeychain.set(account: account, value: "second")
        #expect(try VaultKeychain.get(account: account) == "second")
    }

    @Test func trustsOnlyTheAppThatStoredIt() throws {
        let account = "vault-test-\(UUID().uuidString)"
        defer { remove(VaultKeychain.service, account) }
        try VaultKeychain.set(account: account, value: "key")
        let trusted = try readers(VaultKeychain.service, account)
        #expect(trusted?.count == 1)
        #expect(trusted?.contains("/usr/bin/security") == false)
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

/// The programs an item trusts to read its secret without asking; nil when any program may.
private func readers(_ service: String, _ account: String) throws -> [String]? {
    var found: CFTypeRef?
    let query: [CFString: Any] = [
        kSecClass: kSecClassGenericPassword, kSecAttrService: service, kSecAttrAccount: account,
        kSecReturnRef: true, kSecMatchLimit: kSecMatchLimitOne,
    ]
    let status = SecItemCopyMatching(query as CFDictionary, &found)
    guard status == errSecSuccess, let found, CFGetTypeID(found) == SecKeychainItemGetTypeID() else {
        throw VaultKeychain.Failure(status: status)
    }
    var access: SecAccess?
    let item = unsafeBitCast(found, to: SecKeychainItem.self)
    guard SecKeychainItemCopyAccess(item, &access) == errSecSuccess, let access,
        let acls = SecAccessCopyMatchingACLList(access, kSecACLAuthorizationDecrypt) as? [SecACL]
    else { throw VaultKeychain.Failure(status: errSecNoAccessForItem) }
    var paths: [String] = []
    for acl in acls {
        var apps: CFArray?
        var description: CFString?
        var prompt = SecKeychainPromptSelector()
        guard SecACLCopyContents(acl, &apps, &description, &prompt) == errSecSuccess else {
            throw VaultKeychain.Failure(status: errSecNoAccessForItem)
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
