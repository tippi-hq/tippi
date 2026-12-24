using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;

namespace Tippi;

/// <summary>
/// An engine the app can run: the one it came with, or a newer one the engine downloaded into
/// <c>&lt;home&gt;\engines\&lt;build&gt;\</c>. Both hold <c>engine</c>, <c>web</c>, <c>roles</c> and
/// <c>build.json</c>.
/// </summary>
internal sealed record EngineBuild(
    string Root, long Build, string Version, long MinShellBuild, bool Downloaded, string? UpdatesUrl = null)
{
    /// <summary>Marks a downloaded engine that would not start. The engine reports it and offers Try again.</summary>
    public string FailedMarker => Path.Combine(Root, "failed");

    /// <summary>Marks one that once ran past its first moments: a later crash is not the update's fault.</summary>
    public string StartedMarker => Path.Combine(Root, "started");

    /// <summary>A downloaded engine that hasn't yet shown it starts.</summary>
    public bool Unproven => Downloaded && !File.Exists(StartedMarker);

    public static EngineBuild? Read(string root, bool downloaded)
    {
        try
        {
            JsonObject file = Json.Object(Json.Read(File.ReadAllText(Path.Combine(root, "build.json"))));
            return new EngineBuild(
                root,
                file.Number("build"),
                file.Text("version"),
                file.Number("minShellBuild"),
                downloaded,
                // Only the one in the app itself counts, and only a release has it.
                file.TextOrNull("updatesUrl"));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException or BadJsonException)
        {
            // Not there, or a half-written download: as good as not there.
            return null;
        }
    }

    /// <summary>
    /// The newest engine this app can run: its own, or a downloaded one that is newer, needs no newer
    /// app and has not failed to start (on disk, or in <paramref name="failed"/> this session).
    /// </summary>
    public static EngineBuild Newest(EngineBuild own, string home, ICollection<long> failed)
    {
        string folder = Path.Combine(home, "engines");
        IEnumerable<string> names = Directory.Exists(folder) ? Directory.EnumerateDirectories(folder) : [];
        return names
            .Where(path => Path.GetFileName(path).All(char.IsDigit))
            .Select(path => Read(path, downloaded: true))
            .OfType<EngineBuild>()
            .Where(each => each.MinShellBuild <= own.Build && !failed.Contains(each.Build) && !File.Exists(each.FailedMarker))
            .Prepend(own)
            .OrderByDescending(each => each.Build)
            .First();
    }
}
