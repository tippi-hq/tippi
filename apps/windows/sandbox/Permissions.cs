using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace Tippi.Sandbox;

/// <summary>
/// Opens files to sandboxed commands with Windows' own permissions, and to no other command.
///
/// Every path a command may use has a key: a made-up SID, worked out from the path and what may be
/// done there. The path lets in the sandbox account and that key, and a command's token holds the
/// keys of its own paths only. Windows asks for both, so projects can share
/// accounts and still not reach each other. A path stays shared after the command ends, but only for commands that
/// are given its key again.
/// </summary>
internal sealed class Permissions(RunOptions options, SecurityIdentifier group)
{
    private const FileSystemRights Change = FileSystemRights.Modify | FileSystemRights.Synchronize;
    private const FileSystemRights ReadOnly = FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize;
    private const FileSystemRights Alter =
        FileSystemRights.Write | FileSystemRights.Delete | FileSystemRights.DeleteSubdirectoriesAndFiles
        | FileSystemRights.ChangePermissions | FileSystemRights.TakeOwnership;
    /// <summary>What a program needs of the folders above its own, to work out where it is.</summary>
    private const FileSystemRights LookUp = FileSystemRights.ReadAttributes | FileSystemRights.Synchronize;
    /// <summary>
    /// Whoever made a file may change who can use it, unless this SID is named. An account that made one
    /// for a project later runs another's commands.
    /// </summary>
    private static readonly SecurityIdentifier OwnerRights = new("S-1-3-4");
    private static readonly SecurityIdentifier AboveKey = KeyFor("above", "");

    /// <summary>Sets what isn't set yet, and returns the command's keys.</summary>
    public IReadOnlyList<SecurityIdentifier> Apply()
    {
        // One at a time: two that change the same file would undo each other's work.
        using var turn = new Mutex(false, @"Local\tippi-sandbox-permissions");
        try
        {
            turn.WaitOne();
        }
        catch (AbandonedMutexException)
        {
            // Its command was stopped half-way: Mark says what wasn't finished.
        }
        try
        {
            return Set();
        }
        finally
        {
            turn.ReleaseMutex();
        }
    }

    private IReadOnlyList<SecurityIdentifier> Set()
    {
        var keys = new HashSet<SecurityIdentifier> { AboveKey };
        List<string> write = [.. options.Write.Concat(options.Temporary).Where(Exists)];
        List<string> read = [.. options.Read.Where(Exists)];
        // First what must stay in place, so that no path below can be swapped for a link any more.
        IEnumerable<string> between = write.SelectMany(path => FoldersAbove(path).Where(folder => write.Any(root => IsWithin(folder, root))));
        foreach (string path in options.Fixed.Where(Exists).Concat(write.Where(Directory.Exists)).Concat(between).Distinct(StringComparer.OrdinalIgnoreCase))
        {
            Deny(path, write, "write", FileSystemRights.Delete, inherit: false);
        }
        foreach (string path in options.Keep.Where(Exists)) Deny(path, write, "write", Alter, inherit: true);
        foreach (string path in options.Hide.Where(Exists))
        {
            Deny(path, write, "write", FileSystemRights.FullControl, inherit: true);
            Deny(path, read, "read", FileSystemRights.FullControl, inherit: true);
        }
        // A path through a link isn't opened: where it leads is in the policy too, if it should be.
        write.RemoveAll(path => !IsReal(path));
        read.RemoveAll(path => !IsReal(path));
        foreach (string path in write)
        {
            keys.Add(KeyFor("write", path));
            Allow(path, KeyFor("write", path), Change);
        }
        foreach (string path in read)
        {
            keys.Add(KeyFor("read", path));
            try
            {
                Allow(path, KeyFor("read", path), ReadOnly);
            }
            catch (UnauthorizedAccessException)
            {
                // Not the user's to share, such as Program Files: everyone can read those already.
            }
        }
        foreach (string folder in write.Concat(read).SelectMany(Above).Distinct(StringComparer.OrdinalIgnoreCase))
        {
            AddAlone(folder, [.. new[] { group, AboveKey }.Select(sid => Alone(sid, LookUp))]);
        }
        return [.. keys];
    }

    /// <summary>Lets the group and the key in, to a folder and everything in it, now and later.</summary>
    private void Allow(string path, SecurityIdentifier key, FileSystemRights rights)
    {
        FileSystemAccessRule Rule(SecurityIdentifier sid, FileSystemRights allowed) =>
            new(sid, allowed, Inherit(path), PropagationFlags.None, AccessControlType.Allow);
        List<FileSystemAccessRule> rules = [Rule(group, rights), Rule(key, rights)];
        // Not in the temporary folder: Python makes its own there with permissions of its choice, which
        // Windows then refuses. Their names are random, and no other project's commands can list them.
        if (rights == Change && !options.Temporary.Contains(path))
        {
            rules.Add(Rule(OwnerRights, FileSystemRights.ReadPermissions));
            // Naming that SID takes the user's own say away too, where they have it only as the owner.
            using WindowsIdentity user = WindowsIdentity.GetCurrent();
            rules.Add(Rule(user.User!, FileSystemRights.FullControl));
        }
        Add(path, rules);
    }

    /// <summary>
    /// Keeps the holders of the keys of <paramref name="roots"/> around the path from doing something to
    /// it. Not the group, whose other commands may be allowed to.
    /// </summary>
    private static void Deny(string path, IEnumerable<string> roots, string kind, FileSystemRights rights, bool inherit)
    {
        // Never Synchronize: Windows opens hardly anything without it.
        FileSystemAccessRule[] rules = [.. roots.Where(root => IsWithin(path, root)).Select(root => new FileSystemAccessRule(
            KeyFor(kind, root), rights & ~FileSystemRights.Synchronize, inherit ? Inherit(path) : InheritanceFlags.None,
            PropagationFlags.None, AccessControlType.Deny))];
        if (inherit) Add(path, rules);
        else AddAlone(path, rules);
    }

    /// <summary>
    /// Adds the rules a path doesn't have yet. For a folder Windows writes them to everything in it,
    /// so the first time takes as long as listing it. A mark on the folder says that was finished.
    /// </summary>
    private static void Add(string path, IReadOnlyList<FileSystemAccessRule> rules)
    {
        if (rules.Count == 0) return;
        FileSystemSecurity access = Get(path);
        string about = string.Join("|", rules.Select(rule => $"{rule.IdentityReference} {rule.AccessControlType} {rule.FileSystemRights}"));
        FileSystemAccessRule mark = Alone(KeyFor("done", about), LookUp);
        bool folder = access is DirectorySecurity;
        if (rules.All(rule => Has(access, rule)) && (!folder || Has(access, mark))) return;
        foreach (FileSystemAccessRule rule in rules) access.AddAccessRule(rule);
        if (!folder)
        {
            File.SetAccessControl(path, (FileSecurity)access);
            return;
        }
        Directory.SetAccessControl(path, (DirectorySecurity)access);
        AddAlone(path, [mark]);
    }

    /// <summary>
    /// Adds rules for a path itself, and nothing in it: the usual way would have Windows look through
    /// the whole home folder.
    /// </summary>
    private static void AddAlone(string path, IReadOnlyList<FileSystemAccessRule> rules)
    {
        FileSystemSecurity access = Get(path);
        if (rules.All(rule => Has(access, rule))) return;
        foreach (FileSystemAccessRule rule in rules) access.AddAccessRule(rule);
        byte[] bytes = access.GetSecurityDescriptorBinaryForm();
        using SafeFileHandle handle = Open(path, Native.ReadControl | Native.WriteDac);
        if (handle.IsInvalid || !Native.SetKernelObjectSecurity(handle, Native.DaclInformation, bytes))
        {
            throw new Win32Exception();
        }
    }

    private static FileSystemAccessRule Alone(SecurityIdentifier sid, FileSystemRights rights) =>
        new(sid, rights, InheritanceFlags.None, PropagationFlags.None, AccessControlType.Allow);

    /// <summary>Whether a path names the very place it is, through no link.</summary>
    private static bool IsReal(string path)
    {
        using SafeFileHandle handle = Open(path, 0);
        var real = new StringBuilder(32_768);
        if (handle.IsInvalid || Native.GetFinalPathNameByHandle(handle, real, (uint)real.Capacity, 0) is 0) return false;
        string found = real.ToString();
        found = found.StartsWith(@"\\?\UNC\", StringComparison.Ordinal) ? @"\\" + found.Substring(8)
            : found.StartsWith(@"\\?\", StringComparison.Ordinal) ? found.Substring(4) : found;
        return found.Equals(path, StringComparison.OrdinalIgnoreCase);
    }

    private static SafeFileHandle Open(string path, uint access) => Native.CreateFile(
        path, access, FileShare.ReadWrite | FileShare.Delete, IntPtr.Zero, FileMode.Open, Native.BackupSemantics, IntPtr.Zero);

    private static FileSystemSecurity Get(string path) => Directory.Exists(path)
        ? Directory.GetAccessControl(path, AccessControlSections.Access)
        : File.GetAccessControl(path, AccessControlSections.Access);

    private static bool Has(FileSystemSecurity access, FileSystemAccessRule wanted) =>
        access.GetAccessRules(includeExplicit: true, includeInherited: false, typeof(SecurityIdentifier))
            .Cast<FileSystemAccessRule>()
            .Any(rule => rule.IdentityReference == wanted.IdentityReference
                && rule.AccessControlType == wanted.AccessControlType
                && (rule.FileSystemRights & wanted.FileSystemRights) == wanted.FileSystemRights
                && rule.InheritanceFlags == wanted.InheritanceFlags);

    /// <summary>The folders above a path that only the user can see into: those in the home folder.</summary>
    private IEnumerable<string> Above(string path) => FoldersAbove(path).Where(folder => IsWithin(folder, options.Home));

    private static IEnumerable<string> FoldersAbove(string path)
    {
        for (string? at = Path.GetDirectoryName(path); at is not null; at = Path.GetDirectoryName(at)) yield return at;
    }

    private static InheritanceFlags Inherit(string path) => Directory.Exists(path)
        ? InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit
        : InheritanceFlags.None;

    private static bool Exists(string path) => Directory.Exists(path) || File.Exists(path);

    private static bool IsWithin(string path, string folder) =>
        path.Equals(folder, StringComparison.OrdinalIgnoreCase)
        || path.StartsWith(folder + '\\', StringComparison.OrdinalIgnoreCase);

    private static SecurityIdentifier KeyFor(string kind, string path)
    {
        using SHA256 hash = SHA256.Create();
        byte[] id = hash.ComputeHash(Encoding.UTF8.GetBytes($"{kind}|{path.ToLowerInvariant()}"));
        // Shaped like an account's, which no real one can match: it has one number more.
        IEnumerable<uint> parts = Enumerable.Range(0, 6).Select(part => BitConverter.ToUInt32(id, part * 4));
        return new SecurityIdentifier($"S-1-5-21-{string.Join("-", parts)}");
    }
}
