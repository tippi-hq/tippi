using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Security.Principal;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

namespace Tippi;

/// <summary>
/// The one admin approval: it makes the accounts agents' commands run as (docs/windows-sandbox.md).
/// </summary>
internal static class SystemSetup
{
    private const int Refused = 1223;
    /// <summary>The uninstaller gives tippi a minute for everything.</summary>
    private const int RemoveTimeoutMs = 50_000;
    private static readonly string Asked = Path.Combine(Paths.Data, "setup-asked");

    /// <summary><c>done</c>, or <c>needed</c>: what the page and the Linux app say too.</summary>
    public static string Status
    {
        get
        {
            using RegistryKey machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
            using RegistryKey? account = machine.OpenSubKey($@"SOFTWARE\tippi\Sandbox\{UserSid()}");
            return account is null ? "needed" : "done";
        }
    }

    public static async Task<string> Run()
    {
        try
        {
            using Process setup = Process.Start(AsAdministrator("setup")) ?? throw new InvalidOperationException("The setup didn’t start");
            await Task.Run(() => setup.WaitForExit());
            if (setup.ExitCode != 0) throw new InvalidOperationException("The setup didn’t finish. Try again, or restart your PC first.");
        }
        catch (Win32Exception error) when (error.NativeErrorCode == Refused)
        {
            // The user said no to Windows' question. Settings has the button for later.
        }
        return Status;
    }

    /// <summary>Takes the accounts away, as tippi is uninstalled. Refused, they stay: they do nothing.</summary>
    public static void Remove()
    {
        if (Status != "done") return;
        try
        {
            using Process? remove = Process.Start(AsAdministrator("remove"));
            remove?.WaitForExit(RemoveTimeoutMs);
        }
        catch (Win32Exception error) when (error.NativeErrorCode == Refused)
        {
        }
    }

    private static ProcessStartInfo AsAdministrator(string command) =>
        new(Path.Combine(Paths.App, "engine", "tippi-sandbox.exe"), $"{command} {UserSid()}")
        {
            UseShellExecute = true,
            Verb = "runas",
            WindowStyle = ProcessWindowStyle.Hidden,
        };

    /// <summary>On first run, says what the admin question is for before it shows. Once: Settings has it too.</summary>
    public static async Task Offer(IWin32Window owner)
    {
        if (File.Exists(Asked) || Status == "done") return;
        Directory.CreateDirectory(Paths.Data);
        File.WriteAllText(Asked, "");
        // Leaves whatever opened the window first, so it isn't stuck behind the question.
        await Task.Yield();
        const string why =
            "Agents run commands in a sandbox, so they can only change files in their own project.\n\n"
            + "Windows asks an administrator once, to make the accounts those commands run as. Without it, "
            + "agents can’t run commands.\n\nSet it up now?";
        if (MessageBox.Show(owner, why, "Set up tippi’s sandbox", MessageBoxButtons.YesNo) != DialogResult.Yes) return;
        try
        {
            await Run();
        }
        catch (Exception error)
        {
            Log.Error("setup.failed", error);
            MessageBox.Show(owner, error.Message, "tippi", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    private static string UserSid()
    {
        using WindowsIdentity user = WindowsIdentity.GetCurrent();
        return user.User!.Value;
    }
}
