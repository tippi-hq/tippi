using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

namespace Tippi.Sandbox;

/// <summary>
/// The half that runs as the sandbox account. It gives up every right but the command's own keys, and
/// starts the command with what is left. Windows lets a process do that only to itself.
/// </summary>
internal static class Inside
{
    /// <summary>
    /// What the command's token may match besides its keys: what every program needs of Windows, and
    /// this one login. Not Authenticated Users, who may write in C:\ and schedule tasks. The account is
    /// added too, for what programs make for themselves alone, such as pipes: files are never opened to it.
    /// </summary>
    private static readonly WellKnownSidType[] Everybody = [WellKnownSidType.WorldSid, WellKnownSidType.BuiltinUsersSid];

    public static int Run()
    {
        string command = Take(Launcher.CommandVariable);
        IEnumerable<SecurityIdentifier> keys = Take(Launcher.KeysVariable).Split(' ').Select(key => new SecurityIdentifier(key));
        if (!Native.OpenProcessToken(Native.GetCurrentProcess(), Native.AllTokenAccess, out IntPtr own)) throw new Win32Exception();
        Seal(own);
        using WindowsIdentity self = WindowsIdentity.GetCurrent();
        SecurityIdentifier login = LoginOf(own);
        IntPtr token = Restrict(own, [.. Everybody.Select(each => new SecurityIdentifier(each, null)), self.User!, login, .. keys]);
        SetDefaults(token, $"(A;;GA;;;{login})");

        using var desktop = PrivateDesktop.Create(login);
        var startup = new Native.StartupInfo
        {
            Size = Marshal.SizeOf<Native.StartupInfo>(),
            Desktop = desktop.Name,
            Flags = Native.UseStandardHandles,
            Input = Inheritable(Native.StandardInput),
            Output = Inheritable(Native.StandardOutput),
            Error = Inheritable(Native.StandardError),
        };
        var variables = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (DictionaryEntry each in Environment.GetEnvironmentVariables()) variables[(string)each.Key] = (string)each.Value;
        if (!Native.CreateProcessAsUser(
            token, null, new StringBuilder(command, Math.Max(command.Length + 1, 1024)), IntPtr.Zero, IntPtr.Zero, true,
            Native.CreateNoWindow | Native.UnicodeEnvironment, Launcher.EnvironmentBlock(variables),
            Environment.CurrentDirectory, ref startup, out Native.ProcessInformation process))
        {
            throw new Win32Exception();
        }
        Native.CloseHandle(process.Thread);
        Native.WaitForSingleObject(process.Process, Native.Infinite);
        if (!Native.GetExitCodeProcess(process.Process, out uint code)) throw new Win32Exception();
        return unchecked((int)code);
    }

    /// <summary>
    /// The command runs as the same account, but must not reach into this process and its rights. Owner
    /// Rights is named with next to nothing, or Windows lets an account undo all of this for what is its.
    /// </summary>
    private static void Seal(IntPtr token)
    {
        SetDefaults(token, "");
        byte[] nobody = Descriptor("D:P(A;;GA;;;SY)(A;;RC;;;OW)");
        if (!Native.SetKernelObjectSecurity(Native.GetCurrentProcess(), Native.DaclInformation, nobody)) throw new Win32Exception();
        // Threads that were there before the defaults changed.
        using Process self = Process.GetCurrentProcess();
        foreach (ProcessThread each in self.Threads)
        {
            IntPtr thread = Native.OpenThread(Native.WriteDac, false, each.Id);
            // One that ended meanwhile, or that has the new defaults, which don't let even us in.
            if (thread == IntPtr.Zero) continue;
            bool done = Native.SetKernelObjectSecurity(thread, Native.DaclInformation, nobody);
            Native.CloseHandle(thread);
            if (!done) throw new Win32Exception();
        }
    }

    /// <summary>A variable meant for this process, taken away so the command never sees it.</summary>
    private static string Take(string name)
    {
        string value = Environment.GetEnvironmentVariable(name) ?? throw new ArgumentException("Only `run` starts this");
        Environment.SetEnvironmentVariable(name, null);
        return value;
    }

    /// <summary>
    /// A token that Windows checks twice: once as the account, and once as only these SIDs. Both must be
    /// let in. Every privilege goes, except passing through folders.
    /// </summary>
    private static IntPtr Restrict(IntPtr token, IReadOnlyList<SecurityIdentifier> sids)
    {
        var pinned = new List<GCHandle>();
        try
        {
            var restricted = new Native.SidAndAttributes[sids.Count];
            for (int at = 0; at < sids.Count; at++)
            {
                var bytes = new byte[sids[at].BinaryLength];
                sids[at].GetBinaryForm(bytes, 0);
                pinned.Add(GCHandle.Alloc(bytes, GCHandleType.Pinned));
                restricted[at].Sid = pinned[at].AddrOfPinnedObject();
            }
            if (!Native.CreateRestrictedToken(
                token, Native.DisableMaxPrivilege, 0, IntPtr.Zero, 0, IntPtr.Zero, (uint)restricted.Length, restricted, out IntPtr result))
            {
                throw new Win32Exception();
            }
            return result;
        }
        finally
        {
            foreach (GCHandle each in pinned) each.Free();
        }
    }

    /// <summary>
    /// What a process makes in memory from now on is open to Windows and <paramref name="others"/> only,
    /// not to its owner: see <see cref="Seal"/>.
    /// </summary>
    private static void SetDefaults(IntPtr token, string others)
    {
        var acl = new RawSecurityDescriptor($"D:(A;;GA;;;SY)(A;;RC;;;OW){others}").DiscretionaryAcl;
        var bytes = new byte[acl.BinaryLength];
        acl.GetBinaryForm(bytes, 0);
        GCHandle pinned = GCHandle.Alloc(bytes, GCHandleType.Pinned);
        try
        {
            IntPtr address = pinned.AddrOfPinnedObject();
            if (!Native.SetTokenInformation(token, Native.TokenDefaultDacl, ref address, (uint)IntPtr.Size)) throw new Win32Exception();
        }
        finally
        {
            pinned.Free();
        }
    }

    /// <summary>The SID Windows made for this one login.</summary>
    private static SecurityIdentifier LoginOf(IntPtr token)
    {
        Native.GetTokenInformation(token, Native.TokenLogonSid, IntPtr.Zero, 0, out uint size);
        IntPtr memory = Marshal.AllocHGlobal((int)size);
        try
        {
            if (!Native.GetTokenInformation(token, Native.TokenLogonSid, memory, size, out _)) throw new Win32Exception();
            // A count, then that many SIDs with their attributes: a login has one.
            return new SecurityIdentifier(Marshal.ReadIntPtr(memory, IntPtr.Size));
        }
        finally
        {
            Marshal.FreeHGlobal(memory);
        }
    }

    private static IntPtr Inheritable(int which)
    {
        IntPtr handle = Native.GetStdHandle(which);
        Native.SetHandleInformation(handle, Native.Inherit, Native.Inherit);
        return handle;
    }

    private static byte[] Descriptor(string text)
    {
        var descriptor = new RawSecurityDescriptor(text);
        var bytes = new byte[descriptor.BinaryLength];
        descriptor.GetBinaryForm(bytes, 0);
        return bytes;
    }
}
