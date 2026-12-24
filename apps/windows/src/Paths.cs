using System;
using System.IO;

namespace Tippi;

internal static class Paths
{
    public const string AppId = "dev.tippi.tippi";

    /// <summary>What ships with the app: this program, the engine, the web UI and the roles.</summary>
    public static readonly string App = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');

    /// <summary>Where the engine keeps its data (<c>dataFolder</c> in the engine's config).</summary>
    public static readonly string Data =
        Environment.GetEnvironmentVariable("TIPPI_HOME")
        ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "tippi");

    /// <summary>The engine's structured log: IDs only, never content.</summary>
    public static readonly string Log = Path.Combine(Data, "logs", "engine.log");

    /// <summary>
    /// Where project folders are: the page may open files there and nowhere else. The home folder as
    /// the engine finds it, which asks for the same variable.
    /// </summary>
    public static readonly string Projects =
        Path.Combine(Environment.GetEnvironmentVariable("USERPROFILE") ?? "", "tippi");
}
