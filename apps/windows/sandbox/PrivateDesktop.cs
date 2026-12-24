using System;
using System.ComponentModel;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

namespace Tippi.Sandbox;

/// <summary>
/// A desktop nobody sees, in a window station of its own. On the user's, a command could read the
/// screen and the clipboard, and press keys in other apps.
/// </summary>
internal sealed class PrivateDesktop : IDisposable
{
    private readonly IntPtr station;
    private readonly IntPtr desktop;

    private PrivateDesktop(IntPtr station, IntPtr desktop, string name)
    {
        this.station = station;
        this.desktop = desktop;
        Name = name;
    }

    /// <summary>As a new process is told it.</summary>
    public string Name { get; }

    /// <summary>One that this process and those with <paramref name="allowed"/> can use.</summary>
    /// <param name="shared">
    /// The station may be the one other programs of this login use. Windows keeps a single unnamed one
    /// for each, and Chrome, Edge and tippi's own window run their pages in it.
    /// </param>
    public static PrivateDesktop Create(SecurityIdentifier allowed, bool shared = false)
    {
        using WindowsIdentity self = WindowsIdentity.GetCurrent();
        byte[] own = Bytes(new RawSecurityDescriptor($"D:(A;OICI;GA;;;{allowed})(A;OICI;GA;;;{self.User})"));
        IntPtr before = Native.GetProcessWindowStation();
        try
        {
            // Those programs open the station too if it is there already, so what they need stays.
            IntPtr station = MakeStation(shared ? Bytes(Open(RulesOf(before), allowed)) : own);
            if (shared) LetIn(station, allowed);
            // A desktop is made in the process's own station.
            if (!Native.SetProcessWindowStation(station)) throw new Win32Exception();
            string name = $"tippi-{Guid.NewGuid():N}";
            IntPtr desktop = With(own, (ref Native.SecurityAttributes access) =>
                Native.CreateDesktop(name, IntPtr.Zero, IntPtr.Zero, 0, Native.AllDesktopAccess, ref access));
            return new PrivateDesktop(station, desktop, $@"{NameOf(station)}\{name}");
        }
        finally
        {
            Native.SetProcessWindowStation(before);
        }
    }

    // Only an administrator may name one: Windows names it after this login.
    private static IntPtr MakeStation(byte[] rules) => With(rules, (ref Native.SecurityAttributes access) =>
        Native.CreateWindowStation(null, 0, Native.AllStationAccess, ref access));

    /// <summary>Another program may have made the station, with rules that know nothing of tippi's accounts.</summary>
    private static void LetIn(IntPtr station, SecurityIdentifier allowed)
    {
        RawSecurityDescriptor rules = RulesOf(station);
        bool open = rules.DiscretionaryAcl!.OfType<CommonAce>().Any(rule =>
            rule.AceQualifier == AceQualifier.AccessAllowed && rule.SecurityIdentifier == allowed
            && (rule.AceFlags & AceFlags.InheritOnly) == 0);
        if (open) return;
        uint parts = Native.DaclInformation;
        if (!Native.SetUserObjectSecurity(station, ref parts, Bytes(Open(rules, allowed)))) throw new Win32Exception();
    }

    private static RawSecurityDescriptor Open(RawSecurityDescriptor rules, SecurityIdentifier allowed)
    {
        RawAcl list = rules.DiscretionaryAcl!;
        list.InsertAce(list.Count, new CommonAce(
            AceFlags.None, AceQualifier.AccessAllowed, unchecked((int)Native.AllStationAccess), allowed, false, null));
        return rules;
    }

    private static RawSecurityDescriptor RulesOf(IntPtr station)
    {
        uint parts = Native.DaclInformation;
        Native.GetUserObjectSecurity(station, ref parts, null, 0, out int size);
        var bytes = new byte[size];
        if (!Native.GetUserObjectSecurity(station, ref parts, bytes, size, out _)) throw new Win32Exception();
        return new RawSecurityDescriptor(bytes, 0);
    }

    private static byte[] Bytes(RawSecurityDescriptor rules)
    {
        var bytes = new byte[rules.BinaryLength];
        rules.GetBinaryForm(bytes, 0);
        return bytes;
    }

    private delegate IntPtr Maker(ref Native.SecurityAttributes access);

    private static IntPtr With(byte[] rules, Maker make)
    {
        GCHandle pinned = GCHandle.Alloc(rules, GCHandleType.Pinned);
        try
        {
            var access = new Native.SecurityAttributes
            {
                Size = Marshal.SizeOf<Native.SecurityAttributes>(),
                Descriptor = pinned.AddrOfPinnedObject(),
            };
            IntPtr made = make(ref access);
            return made != IntPtr.Zero ? made : throw new Win32Exception();
        }
        finally
        {
            pinned.Free();
        }
    }

    public void Dispose()
    {
        Native.CloseDesktop(desktop);
        Native.CloseWindowStation(station);
    }

    private static string NameOf(IntPtr station)
    {
        var name = new StringBuilder(256);
        if (!Native.GetUserObjectInformation(station, Native.ObjectName, name, (uint)name.Capacity * 2, out _))
        {
            throw new Win32Exception();
        }
        return name.ToString();
    }
}
