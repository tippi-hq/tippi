using System.Collections.Generic;
using System.Linq;
using System.Text;

namespace Tippi.Sandbox;

internal static class CommandLine
{
    /// <summary>One text that programs split back into the same arguments: Windows passes them no list.</summary>
    public static string Join(IEnumerable<string> arguments) => string.Join(" ", arguments.Select(Quote));

    private static string Quote(string argument)
    {
        if (argument.Length > 0 && argument.IndexOfAny([' ', '\t', '\n', '\v', '"']) < 0) return argument;
        var quoted = new StringBuilder("\"");
        int slashes = 0;
        foreach (char each in argument)
        {
            if (each == '\\')
            {
                slashes++;
                continue;
            }
            // Backslashes count as themselves, unless a quote follows them.
            quoted.Append('\\', each == '"' ? slashes * 2 + 1 : slashes).Append(each);
            slashes = 0;
        }
        return quoted.Append('\\', slashes * 2).Append('"').ToString();
    }
}
