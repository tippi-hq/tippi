using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading.Tasks;

namespace Tippi;

internal abstract record EngineState
{
    public sealed record Starting : EngineState;
    public sealed record Ready(string Url, string Origin, string Token) : EngineState;
    public sealed record Failed(string Message) : EngineState;
}

/// <summary>
/// Runs the newest engine as a child process, finds it through its ready line and restarts it if it
/// exits. A downloaded engine that will not start is marked failed, and the one before it runs
/// instead. Everything else is the engine's business. All of it runs on the window's thread.
/// </summary>
internal sealed class EngineProcess(Action<EngineState> onState, Action<JsonObject> onLine, Action onEnded)
{
    private static readonly TimeSpan StopGrace = TimeSpan.FromSeconds(5);
    private const int MaxQuickFailures = 5;
    /// <summary>An engine that stops sooner than this failed to start, if it was just downloaded.</summary>
    private static readonly TimeSpan StartGrace = TimeSpan.FromSeconds(30);
    /// <summary>A downloaded engine that says nothing for this long is stopped, which counts as failing.</summary>
    private static readonly TimeSpan ReadyTimeout = TimeSpan.FromSeconds(60);

    private Process? child;
    /// <summary>Downloaded builds that failed, in case their marker could not be written.</summary>
    private readonly HashSet<long> failed = [];
    private int quickFailures;
    private bool stopping;

    public EngineState State { get; private set; } = new EngineState.Starting();

    public void Start()
    {
        if (child is not null || stopping) return;
        // Swapping engines keeps the page up until the new one is ready.
        if (State is not EngineState.Ready) Show(new EngineState.Starting());
        EngineBuild? build = null;
        try
        {
            EngineBuild own = EngineBuild.Read(Paths.App, downloaded: false)
                ?? throw new FileNotFoundException("build.json is missing from the app");
            build = EngineBuild.Newest(own, Paths.Data, failed);
            Launch(build, own);
        }
        catch (Exception error)
        {
            Log.Error("engine.launch_failed", error);
            child = null;
            if (build is { Downloaded: true })
            {
                // Such as one an antivirus took a file from: the one before it may run.
                GiveUpOn(build);
                Start();
                return;
            }
            Show(new EngineState.Failed("tippi’s engine could not start. Reinstall tippi."));
        }
    }

    public void Retry()
    {
        quickFailures = 0;
        Start();
    }

    /// <summary>Asks the engine to shut down cleanly, then ends it.</summary>
    public async Task Stop()
    {
        stopping = true;
        if (child is not { } stopped) return;
        // Windows has no signal to ask with: the engine stops when the app's end of its input closes.
        CloseInput(stopped);
        await Task.WhenAny(Exit(stopped), Task.Delay(StopGrace));
        if (!stopped.HasExited) End(stopped);
        await Exit(stopped);
        child = null;
    }

    /// <summary>The engine staged an update and reached a safe point: run the newest one in its place.</summary>
    public async Task Restart()
    {
        await Stop();
        stopping = false;
        Retry();
    }

    public void Send(object line)
    {
        if (child is null) return;
        try
        {
            // Not through StandardInput, which writes in the system's old code page.
            byte[] bytes = Encoding.UTF8.GetBytes(Json.Write(line) + "\n");
            Stream input = child.StandardInput.BaseStream;
            input.Write(bytes, 0, bytes.Length);
            input.Flush();
        }
        catch (Exception error) when (error is IOException or ObjectDisposedException)
        {
            Log.Error("engine.write_failed", error);
        }
    }

    private void Launch(EngineBuild build, EngineBuild own)
    {
        string engine = Path.Combine(build.Root, "engine");
        var start = new ProcessStartInfo(Path.Combine(engine, "node.exe"))
        {
            Arguments = $"--disable-warning=ExperimentalWarning \"{Path.Combine(engine, "app", "dist", "main.js")}\"",
            WorkingDirectory = engine,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        using (Process self = Process.GetCurrentProcess())
        {
            start.Environment["TIPPI_PARENT_PID"] = self.Id.ToString();
        }
        start.Environment["TIPPI_HOME"] = Paths.Data;
        start.Environment["TIPPI_WEB_DIR"] = Path.Combine(build.Root, "web");
        start.Environment["TIPPI_ROLES_DIR"] = Path.Combine(build.Root, "roles");
        start.Environment["TIPPI_VERSION"] = build.Version;
        start.Environment["TIPPI_BUILD"] = build.Build.ToString();
        start.Environment["TIPPI_SHELL_BUILD"] = own.Build.ToString();
        start.Environment["TIPPI_KEYCHAIN"] = "app";
        if (own.UpdatesUrl is not null) start.Environment["TIPPI_UPDATES_URL"] = own.UpdatesUrl;

        Directory.CreateDirectory(Path.GetDirectoryName(Paths.Log)!);
        var log = new FileStream(Paths.Log, FileMode.Create, FileAccess.Write, FileShare.ReadWrite);
        child = Process.Start(start) ?? throw new InvalidOperationException("No process started");
        _ = Keep(child.StandardError.BaseStream, log);
        _ = Follow(child, build);
    }

    private static async Task Keep(Stream output, FileStream log)
    {
        using (log)
        {
            var buffer = new byte[4096];
            int read;
            while ((read = await output.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false)) > 0)
            {
                await log.WriteAsync(buffer, 0, read).ConfigureAwait(false);
                await log.FlushAsync().ConfigureAwait(false);
            }
        }
    }

    /// <summary>Reads the engine's lines in order until its output ends, then sees why it did.</summary>
    private async Task Follow(Process process, EngineBuild build)
    {
        var ran = Stopwatch.StartNew();
        bool ready = false;
        bool unproven = build.Unproven;
        if (unproven) _ = Prove(process, build, () => ready);
        while (await process.StandardOutput.ReadLineAsync() is { } text)
        {
            try
            {
                JsonObject line = Json.Object(Json.Read(text));
                if (line.Text("event") != "ready")
                {
                    onLine(line);
                    continue;
                }
                ready = true;
                string url = line.Text("url");
                string token = url.Substring(url.IndexOf("token=", StringComparison.Ordinal) + "token=".Length);
                if (process == child) Show(new EngineState.Ready(url, $"http://127.0.0.1:{line.Number("port")}", token));
            }
            catch (Exception error)
            {
                // One line the app can't use must not stop it reading the rest.
                Log.Error("engine.bad_line", error);
            }
        }
        await Exit(process);
        if (process != child) return;
        onEnded();
        if (!stopping) Exited(build, ran.Elapsed, unproven && !ready);
    }

    /// <summary>Gives a new engine a limited time to be ready, and marks it good once it has run a while.</summary>
    private async Task Prove(Process process, EngineBuild build, Func<bool> ready)
    {
        await Task.Delay(StartGrace);
        if (process != child || process.HasExited) return;
        if (!ready())
        {
            await Task.Delay(ReadyTimeout - StartGrace);
            if (process != child || process.HasExited) return;
            if (!ready())
            {
                End(process);
                return;
            }
        }
        Mark(build.StartedMarker);
    }

    private void Exited(EngineBuild build, TimeSpan ranFor, bool neverReady)
    {
        child = null;
        Log.Error("engine.exited", $"build {build.Build} after {ranFor.TotalSeconds:0} s");
        if (build.Unproven && (neverReady || ranFor < StartGrace))
        {
            GiveUpOn(build);
            Start();
            return;
        }
        quickFailures = ranFor < StartGrace ? quickFailures + 1 : 0;
        if (quickFailures >= MaxQuickFailures)
        {
            Show(new EngineState.Failed($"tippi’s engine keeps stopping. Its log is in {Paths.Log}."));
            return;
        }
        Show(new EngineState.Starting());
        _ = StartLater(TimeSpan.FromSeconds(1 << quickFailures));
    }

    private void GiveUpOn(EngineBuild build)
    {
        failed.Add(build.Build);
        Mark(build.FailedMarker);
    }

    private async Task StartLater(TimeSpan wait)
    {
        await Task.Delay(wait);
        Start();
    }

    private void Show(EngineState state)
    {
        State = state;
        onState(state);
    }

    private static Task Exit(Process process) => Task.Run(() => process.WaitForExit());

    private static void End(Process process)
    {
        try
        {
            process.Kill();
        }
        catch (Exception error) when (error is InvalidOperationException or System.ComponentModel.Win32Exception)
        {
            // It exited by itself meanwhile.
        }
    }

    private static void CloseInput(Process process)
    {
        try
        {
            process.StandardInput.Close();
        }
        catch (IOException)
        {
            // It exited already, with something unread.
        }
    }

    private static void Mark(string file)
    {
        try
        {
            File.WriteAllText(file, "");
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            Log.Error("engine.mark_failed", error);
        }
    }
}
