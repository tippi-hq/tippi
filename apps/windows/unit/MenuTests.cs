using System;
using System.Linq;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace Tippi.Tests;

[TestClass]
public class MenuTests
{
    private static readonly DateTimeOffset Now = DateTimeOffset.FromUnixTimeMilliseconds(1_700_000_000_000);

    private static MenuState After(params string[] lines) =>
        lines.Aggregate(MenuState.Empty, (menu, line) => menu.With(Json.Object(Json.Read(line))));

    [TestMethod]
    public void HasTheAppsOwnItemsWithNothingRunning()
    {
        string[] labels = [.. MenuState.Empty.Lines(Now).Select(line => line.Label)];
        CollectionAssert.AreEqual(new[] { "New chat", "", "Open tippi", "Settings", "Quit tippi" }, labels);
    }

    [TestMethod]
    public void ListsChatsWithWhatEachIsDoing()
    {
        MenuState menu = After("""
            {"event":"chats","chats":[
              {"sessionId":"A","title":"Pay the invoice","agentName":"Ada","status":"waiting","step":null,"updatedAt":1700000000000},
              {"sessionId":"B","title":"Plan a week of posts about the new spring range","agentName":"Bo","status":"running","step":"Searching the web","updatedAt":1700000000000},
              {"sessionId":"C","title":"Old","agentName":"Ada","status":"idle","step":null,"updatedAt":1699913600000}]}
            """);
        MenuLine[] lines = [.. menu.Lines(Now)];
        Assert.IsTrue(menu.Waiting);
        Assert.AreEqual("Pay the invoice · Ada · Waiting on you", lines[2].Label);
        Assert.AreEqual("/chat/A", lines[2].Target);
        Assert.AreEqual("Plan a week of posts about the new spri… · Bo · Working · Searching the web", lines[3].Label);
        Assert.AreEqual("Old · Ada · yesterday", lines[4].Label);
        Assert.AreEqual(new MenuLine("Stop “Plan a week of posts about the new spri…”", MenuAction.StopChat, "B"), lines[5]);
    }

    [TestMethod]
    public void OffersAnUpdateAndDropsItAgain()
    {
        const string ready = """{"event":"update-ready","update":{"build":7,"notesUrl":"https://tippi.test/7"}}""";
        Assert.IsTrue(After(ready).Lines(Now).Any(line => line.Action == MenuAction.InstallUpdate));
        const string none = """{"event":"update-ready","update":null}""";
        Assert.IsFalse(After(ready, none).Lines(Now).Any(line => line.Action == MenuAction.InstallUpdate));
    }
}
