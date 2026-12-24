using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

namespace Tippi.Sandbox;

/// <summary>The half that runs as the user: opens the command's paths and starts the other half.</summary>
internal static class Launcher
{
    /// <summary>What <see cref="Inside"/> reads: a command line itself can't hold them, at 1,024 characters.</summary>
    internal const string CommandVariable = "TIPPI_SANDBOX_COMMAND";
    internal const string KeysVariable = "TIPPI_SANDBOX_KEYS";

    public static int Run(RunOptions options)
    {
        using Account account = Account.Free();
        IReadOnlyList<SecurityIdentifier> keys = new Permissions(options, Account.Group).Apply();

        var variables = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (DictionaryEntry each in Environment.GetEnvironmentVariables()) variables[(string)each.Key] = (string)each.Value;
        variables[CommandVariable] = CommandLine.Join(options.Command);
        variables[KeysVariable] = string.Join(" ", keys.Select(key => key.Value));

        // Ends with this process, however it ends, and takes all that the command started along. Before
        // the account is free again.
        using Job job = Job.Create();
        // For the whole group: all of the user's launchers get the same window station. A command can't
        // use it, since its token matches nothing of the group's.
        using var desktop = PrivateDesktop.Create(Account.Group, shared: true);
        var startup = new Native.StartupInfo
        {
            Size = Marshal.SizeOf<Native.StartupInfo>(),
            Desktop = desktop.Name,
            Flags = Native.UseStandardHandles,
            Input = Native.GetStdHandle(Native.StandardInput),
            Output = Native.GetStdHandle(Native.StandardOutput),
            Error = Native.GetStdHandle(Native.StandardError),
        };
        string program = System.Reflection.Assembly.GetExecutingAssembly().Location;
        var line = new StringBuilder(CommandLine.Join([program, "inside"]));
        if (!Native.CreateProcessWithLogon(
            account.Name, ".", account.Password, 0, program, line,
            Native.CreateSuspended | Native.CreateNoWindow | Native.UnicodeEnvironment,
            EnvironmentBlock(variables), Environment.CurrentDirectory, ref startup, out Native.ProcessInformation process))
        {
            throw new Win32Exception();
        }
        try
        {
            job.Add(process.Process);
            if (Native.ResumeThread(process.Thread) == uint.MaxValue) throw new Win32Exception();
            return WaitFor(process.Process, options.Parent);
        }
        catch
        {
            Native.TerminateProcess(process.Process, Program.SandboxFailed);
            throw;
        }
        finally
        {
            Native.CloseHandle(process.Thread);
            Native.CloseHandle(process.Process);
        }
    }

    /// <summary>The process's exit code, or this one's own end once the engine is gone.</summary>
    private static int WaitFor(IntPtr process, int parent)
    {
        IntPtr engine = parent == 0 ? IntPtr.Zero : Native.OpenProcess(Native.Synchronize, false, parent);
        if (parent != 0 && engine == IntPtr.Zero) return Program.SandboxFailed;
        IntPtr[] either = engine == IntPtr.Zero ? [process] : [process, engine];
        uint ended = Native.WaitForMultipleObjects((uint)either.Length, either, false, Native.Infinite);
        if (ended != 0) return Program.SandboxFailed;
        if (!Native.GetExitCodeProcess(process, out uint code)) throw new Win32Exception();
        return unchecked((int)code);
    }

    /// <summary>Variables as Windows takes them: each ended by a zero, and the last by two.</summary>
    internal static byte[] EnvironmentBlock(IDictionary<string, string> variables) =>
        Encoding.Unicode.GetBytes(string.Concat(variables.Select(each => $"{each.Key}={each.Value}\0")) + "\0");
}
