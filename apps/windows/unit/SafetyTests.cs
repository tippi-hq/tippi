using System;
using System.Collections.Generic;
using System.IO;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace Tippi.Tests;

/// <summary>What stands between something an agent or a web page wrote and the user's PC.</summary>
[TestClass]
public class SafetyTests
{
    [TestMethod]
    [DataRow("tippi:/chat/01M9X9PCBF0A3H1PKKWCM3GJA9", "/chat/01M9X9PCBF0A3H1PKKWCM3GJA9")]
    [DataRow("tippi:/chat/01M9X9PCBF0A3H1PKKWCM3GJA9?focus=01M9X9PCBF0A3H1PKKWCM3GJB0", "/chat/01M9X9PCBF0A3H1PKKWCM3GJA9?focus=01M9X9PCBF0A3H1PKKWCM3GJB0")]
    [DataRow("tippi:/settings", null)]
    [DataRow("tippi://evil.test/chat/01M9X9PCBF0A3H1PKKWCM3GJA9", null)]
    [DataRow("tippi:/chat/01M9X9PCBF0A3H1PKKWCM3GJA9/../../settings", null)]
    [DataRow("--background", null)]
    public void OnlyALinkToAChatOpensOne(string request, string? path) => Assert.AreEqual(path, Program.PathOf(request));

    [TestMethod]
    [DataRow("notes.md", true)]
    [DataRow("Report.PDF", true)]
    [DataRow("run.bat", false)]
    [DataRow("report.pdf.exe", false)]
    [DataRow("macro.docm", false)]
    [DataRow("old.doc", false)]
    [DataRow("drawing.svg", false)]
    [DataRow("page.html", false)]
    [DataRow("shortcut.lnk", false)]
    [DataRow("README", false)]
    public void OnlyDocumentsOpenDirectly(string name, bool opens) => Assert.AreEqual(opens, ProjectFile.OpensInViewer(name));

    [TestMethod]
    public void NotificationsShowAnAgentsWordsAsText()
    {
        JsonObject line = Json.Object(Json.Read("""
            {"event":"notify","id":"a","type":"approval","urgency":"time-sensitive","sessionId":"S","focusId":null,
             "title":"Ada","body":"</text><action content='x'/>","sound":false}
            """));
        string content = Notifications.Content(line);
        StringAssert.Contains(content, "&lt;/text&gt;&lt;action");
        StringAssert.Contains(content, "launch=\"tippi:/chat/S\"");
        StringAssert.Contains(content, "silent=\"true\"");
    }

    [TestMethod]
    [DataRow("false", false)]
    [DataRow("true", true)]
    public void OnlyAQuietNotificationHasNoPopup(string quiet, bool suppressed)
    {
        JsonObject line = Json.Object(Json.Read($$"""
            {"event":"notify","id":"a","type":"scheduled","urgency":"normal","quiet":{{quiet}},"sessionId":"S",
             "focusId":null,"title":"Ada","body":"2 new updates","sound":false}
            """));
        Assert.AreEqual(suppressed, Notifications.Toast(line).SuppressPopup);
    }

    [TestMethod]
    public void TheNewestEngineRunsUnlessItFailedOrNeedsANewerApp()
    {
        string home = Path.Combine(Path.GetTempPath(), Path.GetRandomFileName());
        void Add(int build, int minShellBuild)
        {
            string root = Path.Combine(home, "engines", build.ToString());
            Directory.CreateDirectory(root);
            File.WriteAllText(
                Path.Combine(root, "build.json"),
                $$"""{"build":{{build}},"version":"1.0.0","minShellBuild":{{minShellBuild}}}""");
        }
        var own = new EngineBuild(@"C:\app", 5, "1.0.0", 5, false);
        try
        {
            Assert.AreEqual(own, EngineBuild.Newest(own, home, []));
            Add(4, 1);
            Add(7, 5);
            Add(8, 5);
            Add(9, 6);
            Assert.AreEqual(8, EngineBuild.Newest(own, home, []).Build);
            File.WriteAllText(Path.Combine(home, "engines", "8", "failed"), "");
            Assert.AreEqual(7, EngineBuild.Newest(own, home, []).Build);
            Assert.AreEqual(own, EngineBuild.Newest(own, home, new HashSet<long> { 7 }));
        }
        finally
        {
            if (Directory.Exists(home)) Directory.Delete(home, recursive: true);
        }
    }
}
