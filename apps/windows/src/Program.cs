using System;
using System.IO;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Tippi;

internal static class Program
{
    private const int ConnectTimeoutMs = 5000;

    /// <summary>
    /// Starts tippi, or tells the one already running for this data folder what to show.
    /// Arguments: <c>--background</c> starts in the tray, as at login; a <c>tippi:</c> link opens a
    /// chat, as from a notification.
    /// </summary>
    [STAThread]
    private static int Main(string[] arguments)
    {
        string request = arguments.Length > 0 ? arguments[0] : "";
        if (AppUpdate.Handled(request)) return 0;
        string name = InstanceName();
        using var only = new Mutex(true, $@"Local\{name}", out bool first);
        if (!first) return Tell(name, request) ? 0 : 1;

        Native.SetCurrentProcessExplicitAppUserModelID(Paths.AppId);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
        Application.ThreadException += (_, error) => Log.Error("app.unhandled", error.Exception);
        // From here on, `await` comes back to the window's thread.
        SynchronizationContext.SetSynchronizationContext(new WindowsFormsSynchronizationContext());
        using var app = new TippiApp();
        _ = Listen(name, app);
        app.Handle(request);
        Application.Run(app);
        return 0;
    }

    /// <summary>The chat a <c>tippi:</c> link names. Any page can make one, so nothing else is taken.</summary>
    internal static string? PathOf(string request)
    {
        Match match = Regex.Match(request, @"^tippi:(/chat/[0-9A-Z]{26}(\?focus=[0-9A-Z]{26})?)$");
        return match.Success ? match.Groups[1].Value : null;
    }

    /// <summary>One tippi runs per user and data folder.</summary>
    private static string InstanceName()
    {
        using WindowsIdentity user = WindowsIdentity.GetCurrent();
        using SHA256 hash = SHA256.Create();
        byte[] id = hash.ComputeHash(Encoding.UTF8.GetBytes($"{user.User}|{Paths.Data.ToLowerInvariant()}"));
        return "tippi-" + BitConverter.ToString(id, 0, 16).Replace("-", "");
    }

    private static bool Tell(string name, string request)
    {
        // Windows lets only the program the user just used bring a window forward.
        Native.AllowSetForegroundWindow(Native.AnyProcess);
        try
        {
            using var pipe = new NamedPipeClientStream(".", name, PipeDirection.Out);
            pipe.Connect(ConnectTimeoutMs);
            byte[] text = Encoding.UTF8.GetBytes(request);
            pipe.Write(text, 0, text.Length);
            return true;
        }
        catch (Exception error) when (error is IOException or TimeoutException or UnauthorizedAccessException)
        {
            Log.Error("app.tell_failed", error);
            return false;
        }
    }

    private static async Task Listen(string name, TippiApp app)
    {
        // Only this user's programs: agents' commands run as another one.
        var access = new PipeSecurity();
        using (WindowsIdentity user = WindowsIdentity.GetCurrent())
        {
            access.AddAccessRule(new PipeAccessRule(user.User!, PipeAccessRights.FullControl, AccessControlType.Allow));
        }
        // The next is made before the last one goes, so no other program can take the name in between.
        NamedPipeServerStream Open() =>
            new(name, PipeDirection.In, 2, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 0, 0, access);
        NamedPipeServerStream? next = null;
        while (true)
        {
            try
            {
                using NamedPipeServerStream pipe = next ?? Open();
                next = null;
                await pipe.WaitForConnectionAsync();
                next = Open();
                var text = new byte[256];
                int length = 0;
                int read;
                while (length < text.Length && (read = await pipe.ReadAsync(text, length, text.Length - length)) > 0)
                {
                    length += read;
                }
                app.Handle(Encoding.UTF8.GetString(text, 0, length));
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                Log.Error("app.listen_failed", error);
                await Task.Delay(1000);
            }
        }
    }
}
