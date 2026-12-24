using Microsoft.Win32;
using System.Windows.Forms;

namespace Tippi;

/// <summary>"Open tippi at login": the user's own list of startup apps, which Task Manager shows.</summary>
internal static class LoginItem
{
    private const string Run = @"Software\Microsoft\Windows\CurrentVersion\Run";
    /// <summary>Where Windows keeps those the user switched off in Settings or Task Manager.</summary>
    private const string Approved = @"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
    private const string Name = "tippi";

    public static bool Enabled
    {
        get
        {
            using RegistryKey? run = Registry.CurrentUser.OpenSubKey(Run);
            using RegistryKey? approved = Registry.CurrentUser.OpenSubKey(Approved);
            // An odd first byte means switched off.
            bool off = approved?.GetValue(Name) is byte[] { Length: > 0 } state && (state[0] & 1) == 1;
            return run?.GetValue(Name) is not null && !off;
        }
        set
        {
            using RegistryKey run = Registry.CurrentUser.CreateSubKey(Run);
            using RegistryKey approved = Registry.CurrentUser.CreateSubKey(Approved);
            approved.DeleteValue(Name, throwOnMissingValue: false);
            if (value) run.SetValue(Name, $"\"{Application.ExecutablePath}\" --background");
            else run.DeleteValue(Name, throwOnMissingValue: false);
        }
    }
}
