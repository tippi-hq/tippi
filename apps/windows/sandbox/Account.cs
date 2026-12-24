using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using Microsoft.Win32;

namespace Tippi.Sandbox;

internal sealed class NotSetUpException : Exception;

/// <summary>
/// A Windows account a user's sandboxed commands run as. Each is an ordinary local account that can
/// do less than any person's: nobody sees it on the login screen, and its password is random and
/// readable only by that user and administrators.
///
/// Commands that run at the same time each have an account of their own: Windows lets an account do
/// as it likes with its own processes, so a shared one would let a command take over another.
/// </summary>
internal sealed record Account(string Name, string Password, Mutex Turn) : IDisposable
{
    /// <summary>
    /// Every sandbox account on this PC is in this group. Files are opened to the group, never to an
    /// account: see <see cref="Permissions"/>.
    /// </summary>
    private const string GroupName = "tippi-sandbox";
    /// <summary>How many of a user's commands can run at once. The next waits for one to end.</summary>
    private const int Count = 16;
    /// <summary>
    /// Under HKEY_LOCAL_MACHINE, where only an administrator can write: a folder any program may make
    /// could be put there first by someone else.
    /// </summary>
    private const string Key = @"SOFTWARE\tippi\Sandbox";
    private const string HiddenUsers = @"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList";

    public static SecurityIdentifier Group => SidOf(GroupName);

    /// <summary>One of the accounts of the user who runs this, that no other command is using.</summary>
    public static Account Free()
    {
        using WindowsIdentity user = WindowsIdentity.GetCurrent();
        using RegistryKey machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
        using RegistryKey? key = machine.OpenSubKey($@"{Key}\{user.User}");
        if (key?.GetValue("Password") is not byte[] secret) throw new NotSetUpException();
        string password = Encoding.UTF8.GetString(ProtectedData.Unprotect(secret, null, DataProtectionScope.LocalMachine));

        string[] names = [.. NamesFor(user.User!)];
        // Commands can't make names here, so none can pretend to use an account.
        Mutex[] turns = [.. names.Select(name => new Mutex(false, $@"Local\{name}"))];
        int free;
        try
        {
            free = WaitHandle.WaitAny(turns);
        }
        catch (AbandonedMutexException ended)
        {
            // The command that had it was stopped: Windows ended all it had started, too.
            free = ended.MutexIndex;
        }
        for (int at = 0; at < turns.Length; at++) if (at != free) turns[at].Dispose();
        return new Account(names[free], password, turns[free]);
    }

    public void Dispose()
    {
        Turn.ReleaseMutex();
        Turn.Dispose();
    }

    /// <summary>Makes the accounts for the user with this SID, or gives those they have a new password.</summary>
    public static void SetUp(string userSid)
    {
        SecurityIdentifier user = PersonSid(userSid);
        string password = NewPassword();
        var group = new Native.GroupInfo1 { Name = GroupName, Comment = "Accounts tippi’s agents’ commands run as" };
        int result = Native.NetLocalGroupAdd(null, 1, ref group, out _);
        if (result != 0 && result != Native.GroupExists) throw new Win32Exception(result);
        string users = UsersGroup();
        using RegistryKey machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
        using RegistryKey hidden = machine.CreateSubKey(HiddenUsers);
        foreach (string name in NamesFor(user))
        {
            Add(name, password);
            hidden.SetValue(name, 0, RegistryValueKind.DWord);
            // Only members of Users may start programs on every PC.
            AddTo(users, SidOf(name));
            AddTo(GroupName, SidOf(name));
        }

        var access = new RegistrySecurity();
        access.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        foreach (WellKnownSidType each in new[] { WellKnownSidType.LocalSystemSid, WellKnownSidType.BuiltinAdministratorsSid })
        {
            access.AddAccessRule(new RegistryAccessRule(
                new SecurityIdentifier(each, null), RegistryRights.FullControl, AccessControlType.Allow));
        }
        access.AddAccessRule(new RegistryAccessRule(user, RegistryRights.ReadKey, AccessControlType.Allow));
        using RegistryKey key = machine.CreateSubKey($@"{Key}\{user}", RegistryKeyPermissionCheck.ReadWriteSubTree, access);
        // The rules above only apply to a new key.
        key.SetAccessControl(access);
        key.SetValue("Password", ProtectedData.Protect(Encoding.UTF8.GetBytes(password), null, DataProtectionScope.LocalMachine));
    }

    public static void Remove(string userSid)
    {
        SecurityIdentifier user = PersonSid(userSid);
        using RegistryKey machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
        using RegistryKey hidden = machine.CreateSubKey(HiddenUsers);
        foreach (string name in NamesFor(user))
        {
            int result = Native.NetUserDel(null, name);
            if (result != 0 && result != Native.UserNotFound) throw new Win32Exception(result);
            hidden.DeleteValue(name, throwOnMissingValue: false);
        }
        machine.DeleteSubKeyTree($@"{Key}\{user}", throwOnMissingSubKey: false);
    }

    private static void Add(string name, string password)
    {
        var details = new Native.UserInfo1
        {
            Name = name,
            Password = password,
            Privilege = Native.OrdinaryUser,
            Comment = "Runs tippi’s agents’ commands, apart from your own files",
            Flags = Native.ScriptFlag | Native.PasswordNeverExpires | Native.CannotChangePassword,
        };
        int result = Native.NetUserAdd(null, 1, ref details, out _);
        if (result == Native.UserExists)
        {
            var renewed = new Native.UserInfo1003 { Password = password };
            result = Native.NetUserSetInfo(null, name, 1003, ref renewed, out _);
        }
        if (result != 0) throw new Win32Exception(result);
    }

    /// <summary>A person's SID, on this PC or in its domain: never a group's or one of Windows' own.</summary>
    private static SecurityIdentifier PersonSid(string text)
    {
        var sid = new SecurityIdentifier(text);
        // Work accounts (Entra ID) are under S-1-12-1, all others under S-1-5-21.
        bool person = sid.IsAccountSid() || text.StartsWith("S-1-12-1-", StringComparison.OrdinalIgnoreCase);
        return person ? sid : throw new ArgumentException("That isn’t a user’s SID");
    }

    /// <summary>Each user has their own, named after theirs. Windows allows 20 characters.</summary>
    private static IEnumerable<string> NamesFor(SecurityIdentifier user)
    {
        using SHA256 hash = SHA256.Create();
        byte[] id = hash.ComputeHash(Encoding.ASCII.GetBytes(user.Value));
        string name = BitConverter.ToString(id, 0, 5).Replace("-", "").ToLowerInvariant();
        return Enumerable.Range(1, Count).Select(number => $"tippi-{name}-{number}");
    }

    private static string NewPassword()
    {
        var bytes = new byte[30];
        using RandomNumberGenerator random = RandomNumberGenerator.Create();
        random.GetBytes(bytes);
        // The end is for PCs that want every kind of character.
        return Convert.ToBase64String(bytes) + "aA1!";
    }

    private static SecurityIdentifier SidOf(string name)
    {
        try
        {
            var account = new NTAccount(Environment.MachineName, name);
            return (SecurityIdentifier)account.Translate(typeof(SecurityIdentifier));
        }
        catch (IdentityNotMappedException)
        {
            // Someone deleted the account.
            throw new NotSetUpException();
        }
    }

    /// <summary>What Windows' group of ordinary users is called, which differs by its language.</summary>
    private static string UsersGroup()
    {
        var users = (NTAccount)new SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, null).Translate(typeof(NTAccount));
        return users.Value.Substring(users.Value.IndexOf('\\') + 1);
    }

    private static void AddTo(string group, SecurityIdentifier sid)
    {
        var bytes = new byte[sid.BinaryLength];
        sid.GetBinaryForm(bytes, 0);
        GCHandle member = GCHandle.Alloc(bytes, GCHandleType.Pinned);
        try
        {
            IntPtr address = member.AddrOfPinnedObject();
            int result = Native.NetLocalGroupAddMembers(null, group, 0, ref address, 1);
            if (result != 0 && result != Native.AlreadyMember) throw new Win32Exception(result);
        }
        finally
        {
            member.Free();
        }
    }
}
