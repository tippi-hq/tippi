using System.Drawing;
using Microsoft.Win32;

namespace Tippi;

/// <summary>Windows' light or dark choice, for apps and for the taskbar. The page follows it by itself.</summary>
internal static class Theme
{
    public static bool DarkApps => IsDark("AppsUseLightTheme");
    public static bool DarkTaskbar => IsDark("SystemUsesLightTheme");

    /// <summary>The page's own background (--app), whose theme may differ from Windows'.</summary>
    public static Color Page(bool dark) => dark ? Color.FromArgb(0x19, 0x19, 0x1C) : Color.FromArgb(0xF4, 0xF4, 0xF5);
    public static Color PageText(bool dark) => dark ? Color.FromArgb(0xE4, 0xE4, 0xE7) : Color.FromArgb(0x1E, 0x1E, 0x21);

    private static bool IsDark(string setting)
    {
        using RegistryKey? key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
        return key?.GetValue(setting) is 0;
    }
}
