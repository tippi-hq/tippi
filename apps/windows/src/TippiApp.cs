using System;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

namespace Tippi;

/// <summary>Wires the engine, the window, the tray and Windows together. All decisions are the engine's.</summary>
internal sealed class TippiApp : ApplicationContext
{
    private readonly EngineProcess engine;
    private readonly MainWindow window;
    private readonly Tray tray;
    private readonly Notifications notifications;
    private readonly Power power = new();
    private readonly HttpClient http = new();
    private MenuState menu = MenuState.Empty;
    /// <summary>Where the page goes next, after a click outside it. The page takes it once.</summary>
    private string? pendingPath;
    /// <summary>A newer app, to put in place when the user quits.</summary>
    private string? nextApp;

    public TippiApp()
    {
        window = new MainWindow(
            new Handlers
            {
                ["openFile"] = path => Task.FromResult<object?>(ProjectFile.Open(Text(path))),
                ["fileActions"] = request => Done(() => FileAction(Json.Object(request))),
                ["pickFolder"] = _ => Task.FromResult<object?>(FolderPicker.Pick(window!)),
                ["loginItem"] = SetLoginItem,
                ["notifications"] = request => Task.FromResult(Notification(Json.Object(request))),
                ["systemSetup"] = async request => request is "run" ? await SystemSetup.Run() : SystemSetup.Status,
                // Windows lets any app wake the PC: there is nothing to install or allow.
                ["wakeHelper"] = _ => Task.FromResult<object?>("on"),
            },
            () => engine!.Retry(),
            () => notifications!.Seen());
        notifications = new Notifications(() => window.InFront);
        tray = new Tray(Choose);
        engine = new EngineProcess(window.ShowEngine, Handle, () =>
        {
            menu = menu with { Chats = [], Browsers = [] };
            ShowMenu();
        });
        SystemEvents.UserPreferenceChanged += OnPreferenceChanged;
        ShowMenu();
        engine.Start();
    }

    /// <summary>What a start of the program asks for, this one or a later one while this runs.</summary>
    public void Handle(string request)
    {
        if (request == "--background") return;
        if (Program.PathOf(request) is { } path) Open(path);
        else Show();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            SystemEvents.UserPreferenceChanged -= OnPreferenceChanged;
            tray.Dispose();
            power.Dispose();
            window.Dispose();
            http.Dispose();
        }
        base.Dispose(disposing);
    }

    private void OnPreferenceChanged(object sender, UserPreferenceChangedEventArgs change)
    {
        if (change.Category != UserPreferenceCategory.General) return;
        window.FollowTheme();
        tray.Redraw();
    }

    private void Show()
    {
        window.Present();
        _ = SystemSetup.Offer(window);
    }

    private void Open(string path)
    {
        pendingPath = path;
        window.Present();
        window.AnnounceOpen();
    }

    private void Handle(JsonObject line)
    {
        switch (line.Text("event"))
        {
            case "keychain":
                engine.Send(VaultKey.Answer(line));
                break;
            case "power":
                power.Handle(line);
                break;
            case "notify":
            case "withdraw":
                notifications.Handle(line);
                break;
            case "update":
                Update(line.Text("action"), line.TextOrNull("file"));
                break;
            default:
                menu = menu.With(line);
                ShowMenu();
                break;
        }
    }

    private void Update(string action, string? file)
    {
        if (action == "restart-engine") _ = engine.Restart();
        // The engine finds and fetches a new app itself. The rest is for Sparkle, on a Mac.
        else if (action == "keep-app") nextApp = null;
        else if (file is not null && action == "install-app-on-quit") nextApp = file;
        else if (file is not null && action == "install-app")
        {
            try
            {
                AppUpdate.Apply(file, restart: true, inTray: !window.Visible);
            }
            catch (Exception error)
            {
                Log.Error("app.replace_failed", error);
                engine.Send(new { @event = "app-update", state = new { kind = "failed" } });
                return;
            }
            nextApp = null;
            _ = Quit();
        }
    }

    private void ShowMenu() => tray.Show(menu.Lines(DateTimeOffset.UtcNow), menu.Waiting);

    private void Choose(MenuLine line)
    {
        switch (line.Action)
        {
            case MenuAction.OpenPath:
                Open(line.Target);
                break;
            case MenuAction.OpenUrl:
                MainWindow.OpenLink(line.Target);
                break;
            case MenuAction.StopChat:
                _ = Post($"/v1/sessions/{line.Target}/stop");
                break;
            case MenuAction.StopBrowsers:
                _ = Post("/v1/browser/stop");
                break;
            case MenuAction.InstallUpdate:
                engine.Send(new { @event = "install-update" });
                break;
            case MenuAction.Show:
                Show();
                break;
            case MenuAction.Quit:
                _ = Quit();
                break;
        }
    }

    private async Task Quit()
    {
        window.Hide();
        await engine.Stop();
        try
        {
            if (nextApp is not null) AppUpdate.Apply(nextApp, restart: false);
        }
        catch (Exception error)
        {
            // This one goes on working, and the engine offers the new one again.
            Log.Error("app.replace_failed", error);
        }
        ExitThread();
    }

    /// <summary>The engine's API, for what the menu does. The engine's next list shows the result.</summary>
    private async Task Post(string path)
    {
        if (engine.State is not EngineState.Ready ready) return;
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, ready.Origin + path);
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", ready.Token);
            using HttpResponseMessage response = await http.SendAsync(request);
            if (!response.IsSuccessStatusCode) Log.Error("menu.request_refused", $"{(int)response.StatusCode}");
        }
        catch (HttpRequestException error)
        {
            Log.Error("menu.request_failed", error);
        }
    }

    private void FileAction(JsonObject request)
    {
        string path = ProjectFile.Checked(request.Text("path"));
        switch (request.Text("action"))
        {
            case "reveal":
                ProjectFile.Reveal(path);
                break;
            case "copy":
                Clipboard.SetFileDropList(new StringCollection { path });
                break;
            case "drag":
                window.DragFile(path);
                break;
            default:
                throw new ArgumentException("tippi can’t do that with a file on Windows.");
        }
    }

    private static Task<object?> SetLoginItem(object? enabled)
    {
        if (enabled is bool on) LoginItem.Enabled = on;
        return Task.FromResult<object?>(LoginItem.Enabled);
    }

    private object? Notification(JsonObject request)
    {
        switch (request.Text("kind"))
        {
            case "viewing":
                notifications.SetViewing(request.Text("sessionId"));
                return null;
            case "left":
                notifications.Left(request.TextOrNull("sessionId"));
                return null;
            // Windows asks no permission: the user turns an app's notifications off in Settings.
            case "permission":
            case "request-permission":
                return notifications.Permission;
            case "take-open":
                string? path = pendingPath;
                pendingPath = null;
                return path;
            default:
                return null;
        }
    }

    private static string Text(object? value) => value as string ?? throw new BadJsonException();

    private static Task<object?> Done(Action action)
    {
        action();
        return Task.FromResult<object?>(true);
    }
}
