using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;

namespace Tippi.Sandbox;

/// <summary>What one command may touch, as the engine's sandbox policy says it.</summary>
internal sealed class RunOptions
{
    /// <summary>Folders and files it can change.</summary>
    public List<string> Write { get; } = [];
    /// <summary>Its own temporary folders, which it can change too.</summary>
    public List<string> Temporary { get; } = [];
    /// <summary>What it can read, besides Windows and its programs.</summary>
    public List<string> Read { get; } = [];
    /// <summary>Inside a writable folder, but kept as they are.</summary>
    public List<string> Keep { get; } = [];
    /// <summary>Folders that can't be moved or deleted, since what is kept is inside them.</summary>
    public List<string> Fixed { get; } = [];
    /// <summary>Never readable, even inside a folder that is.</summary>
    public List<string> Hide { get; } = [];
    public string Home { get; private set; } = "";
    /// <summary>The engine: when it goes, the command does too.</summary>
    public int Parent { get; private set; }
    public string[] Command { get; private set; } = [];

    /// <summary>
    /// Reads <c>&lt;settings-file&gt; -- &lt;command&gt;...</c>. The file has a setting and its value on
    /// two lines each: a folder of many repositories has more than a command line can hold.
    /// </summary>
    public static RunOptions From(string[] arguments)
    {
        if (arguments.Length < 3 || arguments[1] != "--") throw new ArgumentException("Nothing to run");
        return Parse([.. File.ReadAllLines(arguments[0]), .. arguments.Skip(1)]);
    }

    private static RunOptions Parse(string[] arguments)
    {
        var options = new RunOptions();
        int at = 0;
        string Next() => ++at < arguments.Length ? arguments[at] : throw new ArgumentException("A setting has no value");
        for (; at < arguments.Length; at++)
        {
            string name = arguments[at];
            switch (name)
            {
                case "--write": options.Write.Add(Full(Next())); break;
                case "--temp": options.Temporary.Add(Full(Next())); break;
                case "--read": options.Read.Add(Full(Next())); break;
                case "--keep": options.Keep.Add(Full(Next())); break;
                case "--fixed": options.Fixed.Add(Full(Next())); break;
                case "--hide": options.Hide.Add(Full(Next())); break;
                case "--home": options.Home = Full(Next()); break;
                case "--parent": options.Parent = int.Parse(Next()); break;
                case "--":
                    options.Command = arguments.Skip(at + 1).ToArray();
                    if (options.Command.Length == 0 || options.Home == "") throw new ArgumentException("Nothing to run");
                    return options;
                default:
                    throw new ArgumentException($"Unknown setting {name}");
            }
        }
        throw new ArgumentException("Nothing to run");
    }

    private static string Full(string path) => Path.IsPathRooted(path)
        ? Path.GetFullPath(path).TrimEnd('\\')
        : throw new ArgumentException($"Not a full path: {path}");
}
