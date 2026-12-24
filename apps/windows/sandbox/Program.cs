using System;
using System.ComponentModel;
using System.Linq;

namespace Tippi.Sandbox;

/// <summary>
/// Runs agents' commands so they can change only their own project. How it does that is in
/// docs/windows-sandbox.md.
/// <list type="bullet">
/// <item><c>setup &lt;user-sid&gt;</c>: makes that user's sandbox accounts. Needs an administrator.</item>
/// <item><c>remove &lt;user-sid&gt;</c>: takes them away again. Needs an administrator.</item>
/// <item><c>run &lt;settings-file&gt; -- &lt;command&gt;...</c>: see <see cref="RunOptions"/>.</item>
/// <item><c>inside</c>: what <c>run</c> starts as a sandbox account.</item>
/// </list>
/// </summary>
internal static class Program
{
    /// <summary>What <c>run</c> exits with when the sandbox itself fails, so no command ran.</summary>
    internal const int SandboxFailed = 125;
    /// <summary>The user has no sandbox accounts yet.</summary>
    internal const int NotSetUp = 126;

    private static int Main(string[] arguments)
    {
        try
        {
            string[] rest = arguments.Skip(1).ToArray();
            switch (arguments.FirstOrDefault())
            {
                case "setup" when rest.Length == 1:
                    Account.SetUp(rest[0]);
                    return 0;
                case "remove" when rest.Length == 1:
                    Account.Remove(rest[0]);
                    return 0;
                case "run":
                    return Launcher.Run(RunOptions.From(rest));
                case "inside":
                    return Inside.Run();
                default:
                    throw new ArgumentException("usage: tippi-sandbox setup|remove <user-sid> | run <settings-file> -- <command>");
            }
        }
        catch (NotSetUpException)
        {
            Console.Error.WriteLine("tippi’s sandbox isn’t set up for this user.");
            return NotSetUp;
        }
        catch (Exception error)
        {
            string code = error is Win32Exception windows ? $" ({windows.NativeErrorCode})" : "";
            Console.Error.WriteLine($"tippi’s sandbox failed: {error.Message}{code}");
            return SandboxFailed;
        }
    }
}
