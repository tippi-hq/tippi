using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace Tippi;

/// <summary>Opens, shows and copies files in projects, for the files the page lists.</summary>
internal static class ProjectFile
{
    /// <summary>
    /// Types whose app only shows them. Windows goes by a file's extension alone, so anything not
    /// here could be a program. Office documents that can hold macros aren't: they are one "Enable"
    /// click from running.
    /// </summary>
    private static readonly HashSet<string> Documents = new(StringComparer.OrdinalIgnoreCase)
    {
        ".pdf", ".json", ".rtf", ".txt", ".md", ".csv", ".docx", ".xlsx", ".pptx",
        ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tif", ".tiff", ".heic", ".avif",
        ".mp3", ".wav", ".m4a", ".flac", ".ogg", ".mp4", ".mov", ".webm", ".mkv", ".avi",
    };

    /// <summary>
    /// The file, by the path the engine located it at. The engine answers with a file's real path, so
    /// a path with a link or <c>..</c> in it, outside the projects folder, or naming a folder isn't
    /// what it located.
    /// </summary>
    public static string Checked(string path) => Checked(path, Paths.Projects);

    internal static string Checked(string path, string projects)
    {
        string? root = RealPath(projects);
        bool real = root is not null
            && string.Equals(RealPath(path), path, StringComparison.OrdinalIgnoreCase)
            && path.StartsWith(root + @"\", StringComparison.OrdinalIgnoreCase)
            && File.Exists(path);
        return real ? path : throw new ArgumentException("That isn’t a project file tippi can open.");
    }

    internal static bool OpensInViewer(string path) => Documents.Contains(Path.GetExtension(path));

    /// <summary>
    /// Opens a file in the app for its type. Agents write these files, so only documents open
    /// directly. A script or program would run outside the sandbox: it is shown in its folder instead.
    /// </summary>
    public static string Open(string path)
    {
        string file = Checked(path);
        if (OpensInViewer(file))
        {
            try
            {
                Process.Start(new ProcessStartInfo(file) { UseShellExecute = true })?.Dispose();
                return "opened";
            }
            catch (Win32Exception error)
            {
                // No app opens this type.
                Log.Error("file.open_failed", error);
            }
        }
        Reveal(file);
        return "revealed";
    }

    /// <summary>Shows the file, selected, in File Explorer.</summary>
    public static void Reveal(string path)
    {
        IntPtr item = Native.ILCreateFromPath(Checked(path));
        if (item == IntPtr.Zero) throw new FileNotFoundException("That file is gone.");
        try
        {
            Marshal.ThrowExceptionForHR(Native.SHOpenFolderAndSelectItems(item, 0, IntPtr.Zero, 0));
        }
        finally
        {
            Native.ILFree(item);
        }
    }

    /// <summary>The path with every link and <c>..</c> resolved, or null if nothing is there.</summary>
    private static string? RealPath(string path)
    {
        using SafeFileHandle file = Native.CreateFile(
            path, 0, FileShare.ReadWrite | FileShare.Delete, IntPtr.Zero, FileMode.Open, Native.BackupSemantics, IntPtr.Zero);
        if (file.IsInvalid) return null;
        var real = new StringBuilder(32_768);
        uint length = Native.GetFinalPathNameByHandle(file, real, (uint)real.Capacity, 0);
        if (length == 0 || length >= real.Capacity) return null;
        string found = real.ToString();
        return found.StartsWith(@"\\?\UNC\", StringComparison.Ordinal)
            ? @"\\" + found.Substring(8)
            : found.StartsWith(@"\\?\", StringComparison.Ordinal) ? found.Substring(4) : found;
    }
}
