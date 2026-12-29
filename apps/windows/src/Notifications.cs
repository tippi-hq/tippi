using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Windows.Forms;
using System.Xml.Linq;
using Microsoft.Win32;
using Windows.UI.Notifications;
using XmlDocument = Windows.Data.Xml.Dom.XmlDocument;

namespace Tippi;

/// <summary>
/// Shows the engine's notifications. The engine decides what to notify; this only posts and
/// withdraws. A click opens a <c>tippi:</c> link, which Windows hands to the app even if it was
/// restarted since.
/// </summary>
internal sealed class Notifications
{
    private const string Group = "tippi";
    private const string Classes = @"Software\Classes\";
    private readonly Func<bool> inFront;
    private readonly ToastNotifier notifier;
    /// <summary>Each notification on screen, with its chat.</summary>
    private readonly Dictionary<string, string> shown = [];
    /// <summary>The chat the page shows, if any. Nothing is posted for it while the window is in front.</summary>
    private string? viewing;

    public Notifications(Func<bool> inFront)
    {
        this.inFront = inFront;
        Register();
        notifier = ToastNotificationManager.CreateToastNotifier(Paths.AppId);
    }

    public string Permission => notifier.Setting == NotificationSetting.Enabled ? "granted" : "denied";

    public void Handle(JsonObject line)
    {
        string id = line.Text("id");
        if (line.Text("event") == "withdraw")
        {
            Withdraw(id);
            return;
        }
        string sessionId = line.Text("sessionId");
        if (viewing == sessionId && inFront()) return;
        ToastNotification toast = Toast(line);
        shown[id] = sessionId;
        notifier.Show(toast);
    }

    public void SetViewing(string sessionId)
    {
        viewing = sessionId;
        Seen();
    }

    /// <summary>Only the chat on screen can leave it: the next chat's page may have said so first.</summary>
    public void Left(string? sessionId)
    {
        if (sessionId is null || viewing == sessionId) viewing = null;
    }

    /// <summary>Opening a chat, or coming back to the window on it, settles what it notified about.</summary>
    public void Seen()
    {
        if (viewing is null || !inFront()) return;
        foreach (string id in shown.Where(each => each.Value == viewing).Select(each => each.Key).ToList()) Withdraw(id);
    }

    internal static ToastNotification Toast(JsonObject line)
    {
        var content = new XmlDocument();
        content.LoadXml(Content(line));
        return new ToastNotification(content) { Tag = line.Text("id"), Group = Group, SuppressPopup = line.Flag("quiet") };
    }

    internal static string Content(JsonObject line)
    {
        string focus = line.TextOrNull("focusId") is { } id ? $"?focus={id}" : "";
        var toast = new XElement("toast",
            new XAttribute("activationType", "protocol"),
            new XAttribute("launch", $"tippi:/chat/{line.Text("sessionId")}{focus}"),
            new XElement("visual",
                new XElement("binding",
                    new XAttribute("template", "ToastGeneric"),
                    new XElement("text", line.Text("title")),
                    new XElement("text", line.Text("body")))));
        if (line.Text("urgency") == "time-sensitive") toast.Add(new XAttribute("duration", "long"));
        if (!line.Flag("sound")) toast.Add(new XElement("audio", new XAttribute("silent", "true")));
        return toast.ToString(SaveOptions.DisableFormatting);
    }

    private void Withdraw(string id)
    {
        if (shown.Remove(id)) ToastNotificationManager.History.Remove(id, Group, Paths.AppId);
    }

    /// <summary>Tells Windows tippi's name and icon for notifications, and to open <c>tippi:</c> links with it.</summary>
    private static void Register()
    {
        using (RegistryKey app = Registry.CurrentUser.CreateSubKey($@"{Classes}AppUserModelId\{Paths.AppId}"))
        {
            app.SetValue("DisplayName", "tippi");
            app.SetValue("IconUri", Path.Combine(Paths.App, "tippi.png"));
        }
        using RegistryKey link = Registry.CurrentUser.CreateSubKey($"{Classes}tippi");
        link.SetValue("", "URL:tippi");
        link.SetValue("URL Protocol", "");
        using RegistryKey command = link.CreateSubKey(@"shell\open\command");
        command.SetValue("", $"\"{Application.ExecutablePath}\" \"%1\"");
    }

    /// <summary>Takes both away again.</summary>
    public static void Unregister()
    {
        Registry.CurrentUser.DeleteSubKeyTree($@"{Classes}AppUserModelId\{Paths.AppId}", throwOnMissingSubKey: false);
        Registry.CurrentUser.DeleteSubKeyTree($"{Classes}tippi", throwOnMissingSubKey: false);
    }
}
