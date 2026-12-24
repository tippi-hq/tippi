using System;
using System.Diagnostics;
using System.IO;

namespace Tippi;

/// <summary>
/// Replaces the whole app with a newer one the engine downloaded and checked. Velopack's updater,
/// which the installer put beside the app's folder, does the work once tippi has ended.
/// </summary>
internal static class AppUpdate
{
    private static readonly string Updater = Path.Combine(Path.GetDirectoryName(Paths.App)!, "Update.exe");

    /// <summary>
    /// The updater waits for this process, puts the new app in place, or the old one back if it can't,
    /// and starts it if asked to.
    /// </summary>
    public static void Apply(string package, bool restart, bool inTray = false)
    {
        if (!File.Exists(package)) throw new FileNotFoundException("The new app isn’t there any more");
        using Process self = Process.GetCurrentProcess();
        string then = !restart ? " --norestart" : inTray ? " -- --background" : "";
        var start = new ProcessStartInfo(Updater, $"--silent apply --waitPid {self.Id} --package \"{package}\"{then}")
        {
            UseShellExecute = false,
            WorkingDirectory = Path.GetDirectoryName(Updater)!,
        };
        using Process? updater = Process.Start(start);
    }

    /// <summary>
    /// Velopack also runs the program as it installs, updates and removes it, and waits for it to end.
    /// True if this was such a run.
    /// </summary>
    public static bool Handled(string request)
    {
        if (!request.StartsWith("--veloapp-", StringComparison.Ordinal)) return false;
        if (request == "--veloapp-uninstall") Uninstall();
        return true;
    }

    /// <summary>Takes away what tippi set up in Windows. The user's chats and projects stay.</summary>
    private static void Uninstall()
    {
        LoginItem.Enabled = false;
        Notifications.Unregister();
        try
        {
            SystemSetup.Remove();
        }
        catch (Exception error)
        {
            Log.Error("setup.remove_failed", error);
        }
    }
}
