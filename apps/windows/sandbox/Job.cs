using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

namespace Tippi.Sandbox;

/// <summary>A group of processes that Windows ends together when the last handle to it closes.</summary>
internal sealed class Job : IDisposable
{
    private readonly IntPtr handle;

    private Job(IntPtr handle) => this.handle = handle;

    public static Job Create()
    {
        IntPtr handle = Native.CreateJobObject(IntPtr.Zero, null);
        if (handle == IntPtr.Zero) throw new Win32Exception();
        var job = new Job(handle);
        var limits = new Native.JobLimits { Basic = { Flags = Native.KillOnJobClose } };
        job.Set(Native.ExtendedLimits, limits);
        // Nothing here may touch what the user's own windows share: the clipboard, windows' handles,
        // display settings, signing out.
        job.Set(Native.UiRestrictions, Native.AllUiLimitsButDesktop);
        return job;
    }

    public void Add(IntPtr process)
    {
        if (!Native.AssignProcessToJobObject(handle, process)) throw new Win32Exception();
    }

    public void Dispose() => Native.CloseHandle(handle);

    private void Set<T>(int kind, T value) where T : struct
    {
        int size = Marshal.SizeOf<T>();
        IntPtr memory = Marshal.AllocHGlobal(size);
        try
        {
            Marshal.StructureToPtr(value, memory, false);
            if (!Native.SetInformationJobObject(handle, kind, memory, (uint)size)) throw new Win32Exception();
        }
        finally
        {
            Marshal.FreeHGlobal(memory);
        }
    }
}
