using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace Tippi;

/// <summary>The Windows functions .NET has no way to call.</summary>
internal static class Native
{
    public const int AnyProcess = -1;
    public const uint Continuous = 0x80000000;
    public const uint SystemRequired = 0x00000001;
    /// <summary>Lets a folder be opened as a file is.</summary>
    public const uint BackupSemantics = 0x02000000;
    public const int DarkTitleBar = 20;

    public const int NonClientSize = 0x0083;
    public const int HitTest = 0x0084;
    public const int NonClientLeftDown = 0x00A1;
    public const int HitTransparent = -1;
    public const int HitClient = 1;
    public const int HitCaption = 2;
    public const int HitTopEdge = 12;

    private const int FrameHeight = 33;
    private const int PaddedBorder = 92;
    private const int CaptionHeight = 4;

    /// <summary>The border Windows gives a window that can be resized, on each side.</summary>
    public static int BorderHeight(int dpi) => GetSystemMetricsForDpi(FrameHeight, (uint)dpi) + GetSystemMetricsForDpi(PaddedBorder, (uint)dpi);

    /// <summary>What a title bar takes, with the border above it.</summary>
    public static int TitleBarHeight(int dpi) => BorderHeight(dpi) + GetSystemMetricsForDpi(CaptionHeight, (uint)dpi);

    [StructLayout(LayoutKind.Sequential)]
    public struct Edges
    {
        public int Left, Top, Right, Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct AppBar
    {
        public int Size;
        public IntPtr Window;
        public uint Message;
        public uint Edge;
        public Edges Screen;
        public IntPtr Parameter;
    }

    /// <summary>Whether a taskbar that hides itself is at this edge of the screen: 0 left, 1 top, 2 right, 3 bottom.</summary>
    public static bool HidesTaskbarAt(uint edge, System.Drawing.Rectangle screen)
    {
        const uint hiddenBarAt = 0x0000000B;
        var ask = new AppBar
        {
            Size = Marshal.SizeOf<AppBar>(),
            Edge = edge,
            Screen = new Edges { Left = screen.Left, Top = screen.Top, Right = screen.Right, Bottom = screen.Bottom },
        };
        return SHAppBarMessage(hiddenBarAt, ref ask) != IntPtr.Zero;
    }

    /// <summary>Whether the main mouse button is down at this moment, whatever messages still wait.</summary>
    public static bool MainButtonDown =>
        (GetAsyncKeyState(System.Windows.Forms.SystemInformation.MouseButtonsSwapped ? 2 : 1) & 0x8000) != 0;

    /// <summary>A position as mouse messages carry it.</summary>
    public static IntPtr PackPoint(System.Drawing.Point at) => (IntPtr)((at.Y << 16) | (at.X & 0xFFFF));

    [DllImport("shell32.dll")]
    private static extern IntPtr SHAppBarMessage(uint message, ref AppBar bar);

    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int key);

    /// <summary>A mouse message's position. Each half has a sign: screens lie left of and above the main one.</summary>
    public static System.Drawing.Point ScreenPoint(IntPtr position)
    {
        long both = position.ToInt64();
        return new System.Drawing.Point((short)(both & 0xFFFF), (short)((both >> 16) & 0xFFFF));
    }

    [DllImport("user32.dll")]
    private static extern int GetSystemMetricsForDpi(int index, uint dpi);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsZoomed(IntPtr window);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool ReleaseCapture();

    [DllImport("user32.dll")]
    public static extern IntPtr SendMessage(IntPtr window, int message, IntPtr wParam, IntPtr lParam);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    public static extern void SetCurrentProcessExplicitAppUserModelID(string id);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr ILCreateFromPath(string path);

    [DllImport("shell32.dll")]
    public static extern void ILFree(IntPtr item);

    [DllImport("shell32.dll")]
    public static extern int SHOpenFolderAndSelectItems(IntPtr folder, uint count, IntPtr items, uint flags);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool AllowSetForegroundWindow(int processId);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool DestroyIcon(IntPtr icon);

    [DllImport("dwmapi.dll")]
    public static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);

    [DllImport("kernel32.dll")]
    public static extern uint SetThreadExecutionState(uint state);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern SafeWaitHandle CreateWaitableTimer(IntPtr security, [MarshalAs(UnmanagedType.Bool)] bool manualReset, string? name);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool SetWaitableTimer(
        SafeWaitHandle timer, ref long due, int period, IntPtr completion, IntPtr argument, [MarshalAs(UnmanagedType.Bool)] bool wake);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool CancelWaitableTimer(SafeWaitHandle timer);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern SafeFileHandle CreateFile(
        string path, uint access, FileShare share, IntPtr security, FileMode mode, uint flags, IntPtr template);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern uint GetFinalPathNameByHandle(SafeFileHandle file, StringBuilder path, uint length, uint flags);
}
