using System;
using System.IO;

namespace Tippi;

internal static class Log
{
    /// <summary>
    /// One line in the app's own log: what failed and the kind of error, never a message, which may
    /// quote what the user or an agent wrote.
    /// </summary>
    public static void Error(string what, Exception error) => Error(what, $"{error.GetType().Name} 0x{error.HResult:x8}");

    public static void Error(string what, string detail)
    {
        try
        {
            string file = Path.Combine(Path.GetDirectoryName(Paths.Log)!, "app.log");
            Directory.CreateDirectory(Path.GetDirectoryName(file)!);
            File.AppendAllText(file, $"{DateTime.UtcNow:o} {what} {detail}\r\n");
        }
        catch (IOException)
        {
            // Another line is being written, or the disk is full: the app matters more than its log.
        }
    }
}
