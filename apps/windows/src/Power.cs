using System;
using System.ComponentModel;
using Microsoft.Win32.SafeHandles;

namespace Tippi;

/// <summary>
/// Applies the engine's power lines: keeps the PC awake while a scheduled run is going, and wakes it
/// for the next one. A program may do both without an administrator, unless the user turned wake
/// timers off in Windows' power options.
/// </summary>
internal sealed class Power : IDisposable
{
    private readonly SafeWaitHandle timer = Native.CreateWaitableTimer(IntPtr.Zero, true, null);

    public void Handle(JsonObject line)
    {
        // Stays until it is set again, from this thread, or the app quits.
        Native.SetThreadExecutionState(
            Native.Continuous | (line.Flag("keepAwake") ? Native.SystemRequired : 0));
        DateTimeOffset? at = line.NumberOrNull("wakeAt") is { } time ? DateTimeOffset.FromUnixTimeMilliseconds(time) : null;
        if (at is { } wake && wake > DateTimeOffset.UtcNow)
        {
            long due = wake.UtcDateTime.ToFileTimeUtc();
            if (!Native.SetWaitableTimer(timer, ref due, 0, IntPtr.Zero, IntPtr.Zero, true))
            {
                Log.Error("power.wake_failed", new Win32Exception());
            }
        }
        else
        {
            Native.CancelWaitableTimer(timer);
        }
    }

    public void Dispose()
    {
        Native.SetThreadExecutionState(Native.Continuous);
        timer.Dispose();
    }
}
