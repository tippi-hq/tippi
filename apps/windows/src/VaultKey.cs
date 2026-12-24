using System;
using System.Collections.Generic;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace Tippi;

/// <summary>
/// The engine's master keys, in files Windows encrypts for this user's account (DPAPI). They are in
/// tippi's data folder, which agents' commands can't read, and are useless to any other account.
/// </summary>
internal static class VaultKey
{
    private static readonly string Folder = Path.Combine(Paths.Data, "keys");

    /// <summary>The answer to the engine's request for a key, or to keep one.</summary>
    public static Dictionary<string, object?> Answer(JsonObject request)
    {
        var answer = new Dictionary<string, object?>
        {
            ["event"] = "keychain",
            ["id"] = request.Text("id"),
            ["value"] = null,
            ["error"] = null,
        };
        try
        {
            string account = request.Text("account");
            if (!Regex.IsMatch(account, "^[A-Za-z0-9_-]+$")) throw new BadJsonException();
            string file = Path.Combine(Folder, $"{account}.key");
            if (request.Text("op") == "get") answer["value"] = Read(file);
            else Write(file, request.Text("value"));
        }
        catch (Exception error) when (error is CryptographicException or IOException or UnauthorizedAccessException or BadJsonException)
        {
            Log.Error("vault.key_failed", error);
            answer["error"] = error is CryptographicException
                ? "Windows couldn’t unlock tippi’s key for this account"
                : "tippi couldn’t reach its key";
        }
        return answer;
    }

    private static string? Read(string file) => File.Exists(file)
        ? Encoding.UTF8.GetString(ProtectedData.Unprotect(File.ReadAllBytes(file), null, DataProtectionScope.CurrentUser))
        : null;

    private static void Write(string file, string value)
    {
        Directory.CreateDirectory(Folder);
        // Beside it, then moved over it: a power cut mid-write must not lose every secret.
        string draft = $"{file}.new";
        byte[] sealedValue = ProtectedData.Protect(Encoding.UTF8.GetBytes(value), null, DataProtectionScope.CurrentUser);
        using (var stream = new FileStream(draft, FileMode.Create, FileAccess.Write))
        {
            stream.Write(sealedValue, 0, sealedValue.Length);
            stream.Flush(flushToDisk: true);
        }
        if (File.Exists(file)) File.Replace(draft, file, null);
        else File.Move(draft, file);
    }
}
