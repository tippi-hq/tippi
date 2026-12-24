using System;
using System.Collections.Generic;
using System.Linq;

namespace Tippi;

/// <summary>One line of tippi's tray menu: a separator when it has nothing to do.</summary>
internal sealed record MenuLine(string Label, MenuAction Action, string Target = "")
{
    public static readonly MenuLine Separator = new("", MenuAction.None);
}

internal enum MenuAction { None, OpenPath, OpenUrl, StopChat, StopBrowsers, InstallUpdate, Show, Quit }

internal sealed record MenuChat(string SessionId, string Title, string AgentName, string Status, string? Step, long UpdatedAt);

internal sealed record MenuBrowser(string ProjectId, string Name);

internal sealed record MenuUpdate(long Build, string NotesUrl);

/// <summary>What the engine last listed for the menu.</summary>
internal sealed record MenuState(
    IReadOnlyList<MenuChat> Chats, IReadOnlyList<MenuBrowser> Browsers, MenuUpdate? Update)
{
    public static readonly MenuState Empty = new([], [], null);

    public bool Waiting => Chats.Any(chat => chat.Status == "waiting");

    public MenuState With(JsonObject line) => line.Text("event") switch
    {
        "chats" => this with
        {
            Chats = [.. line.List("chats").Select(chat => new MenuChat(
                chat.Text("sessionId"), chat.Text("title"), chat.Text("agentName"), chat.Text("status"),
                chat.TextOrNull("step"), chat.Number("updatedAt")))],
        },
        "browsers" => this with
        {
            Browsers = [.. line.List("projects").Select(each => new MenuBrowser(each.Text("projectId"), each.Text("name")))],
        },
        "update-ready" => this with
        {
            Update = line.ObjectOrNull("update") is { } update
                ? new MenuUpdate(update.Number("build"), update.Text("notesUrl"))
                : null,
        },
        _ => this,
    };

    /// <summary>
    /// The tray's menu: a new chat, the chats the engine lists, running browsers, a waiting update and
    /// the app's own items.
    /// </summary>
    public IReadOnlyList<MenuLine> Lines(DateTimeOffset now)
    {
        List<MenuLine> lines = [new("New chat", MenuAction.OpenPath, "/")];
        if (Chats.Count > 0)
        {
            lines.Add(MenuLine.Separator);
            lines.AddRange(Chats.Select(chat => new MenuLine(LabelOf(chat, now), MenuAction.OpenPath, $"/chat/{chat.SessionId}")));
            lines.AddRange(Chats
                .Where(chat => chat.Status == "running")
                .Select(chat => new MenuLine($"Stop “{Shorten(chat.Title)}”", MenuAction.StopChat, chat.SessionId)));
        }
        if (Browsers.Count > 0)
        {
            lines.Add(MenuLine.Separator);
            lines.AddRange(Browsers.Select(each =>
                new MenuLine($"Browser running · {Shorten(each.Name)}", MenuAction.OpenPath, $"/projects/{each.ProjectId}")));
            lines.Add(new("Stop the browser", MenuAction.StopBrowsers));
        }
        if (Update is not null)
        {
            lines.Add(MenuLine.Separator);
            lines.Add(new($"Update ready: install build {Update.Build}", MenuAction.InstallUpdate));
            lines.Add(new("Release notes", MenuAction.OpenUrl, Update.NotesUrl));
        }
        lines.Add(MenuLine.Separator);
        lines.Add(new("Open tippi", MenuAction.Show));
        lines.Add(new("Settings", MenuAction.OpenPath, "/settings"));
        lines.Add(new("Quit tippi", MenuAction.Quit));
        return lines;
    }

    /// <summary>"Fix the invoice · Ada · Working · Searching the web"</summary>
    private static string LabelOf(MenuChat chat, DateTimeOffset now)
    {
        string?[] detail = chat.Status switch
        {
            "waiting" => ["Waiting on you", chat.Step],
            "running" => ["Working", chat.Step],
            "unread" => ["Unread", Ago(chat.UpdatedAt, now)],
            _ => [Ago(chat.UpdatedAt, now)],
        };
        string?[] parts = [Shorten(chat.Title), chat.AgentName, .. detail];
        return string.Join(" · ", parts.Where(part => !string.IsNullOrEmpty(part)));
    }

    private static string Shorten(string text) => text.Length > 40 ? text.Substring(0, 39).TrimEnd() + "…" : text;

    private static string Ago(long then, DateTimeOffset now)
    {
        double minutes = Math.Max(0, Math.Round((now - DateTimeOffset.FromUnixTimeMilliseconds(then)).TotalMinutes));
        if (minutes < 1) return "now";
        if (minutes < 60) return $"{minutes} min ago";
        double hours = Math.Round(minutes / 60);
        if (hours < 24) return $"{hours} h ago";
        double days = Math.Round(hours / 24);
        return days == 1 ? "yesterday" : $"{days} days ago";
    }
}
