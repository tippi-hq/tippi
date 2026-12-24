using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace Tippi;

/// <summary>
/// A window without a title bar: the page's top row takes its place. Windows still moves, snaps and
/// resizes it, and it keeps its border and shadow.
/// </summary>
internal class FramelessForm : Form
{
    /// <summary>A strip above the page, in the page's colour, to resize the window from its top.</summary>
    public const int ResizeStrip = 4;
    /// <summary>The page's top row, which the window buttons sit in, in the page's own pixels.</summary>
    public const int RowHeight = 40;

    protected double DpiScale => DeviceDpi / 96.0;

    protected bool Maximized => Native.IsZoomed(Handle);

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        // Has Windows ask for the frame's size again, now that this window answers.
        const uint frameChanged = 0x0020 | 0x0001 | 0x0002 | 0x0004 | 0x0010;
        Native.SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0, frameChanged);
    }

    /// <summary>Without this the window would grow by a title bar each time it is restored.</summary>
    protected override Size SizeFromClientSize(Size clientSize)
    {
        Size size = base.SizeFromClientSize(clientSize);
        return IsHandleCreated ? new Size(size.Width, size.Height - Native.TitleBarHeight(DeviceDpi)) : size;
    }

    protected override void WndProc(ref Message message)
    {
        switch (message.Msg)
        {
            case Native.NonClientSize when message.WParam != IntPtr.Zero:
                int top = Marshal.PtrToStructure<Native.Edges>(message.LParam).Top;
                base.WndProc(ref message);
                var page = Marshal.PtrToStructure<Native.Edges>(message.LParam);
                // Everything up to the top is ours. A maximised window hangs over the screen by its border.
                page.Top = top + (Maximized ? Native.BorderHeight(DeviceDpi) : 0);
                if (Maximized) LeaveRoomForTaskbar(ref page);
                Marshal.StructureToPtr(page, message.LParam, false);
                return;
            case Native.HitTest:
                base.WndProc(ref message);
                if (message.Result == (IntPtr)Native.HitClient) message.Result = (IntPtr)HitTop(message.LParam);
                return;
        }
        base.WndProc(ref message);
    }

    /// <summary>
    /// A window as large as the screen counts as full screen, over which a taskbar that hides itself
    /// never comes up. So it stays a little short of that edge.
    /// </summary>
    private void LeaveRoomForTaskbar(ref Native.Edges page)
    {
        const int sliver = 2;
        Rectangle screen = Screen.FromHandle(Handle).Bounds;
        if (Native.HidesTaskbarAt(0, screen)) page.Left += sliver;
        else if (Native.HidesTaskbarAt(1, screen)) page.Top += sliver;
        else if (Native.HidesTaskbarAt(2, screen)) page.Right -= sliver;
        else if (Native.HidesTaskbarAt(3, screen)) page.Bottom -= sliver;
    }

    /// <summary>Where the window itself shows: its top strip resizes it, and what stands in for the page moves it.</summary>
    private int HitTop(IntPtr position)
    {
        Point at = PointToClient(Native.ScreenPoint(position));
        if (!Maximized && at.Y < ResizeStrip * DpiScale) return Native.HitTopEdge;
        return at.Y < (ResizeStrip + RowHeight) * DpiScale ? Native.HitCaption : Native.HitClient;
    }
}

/// <summary>A panel whose top row belongs to the window behind it, which it moves.</summary>
internal sealed class PanelUnderRow : TableLayoutPanel
{
    protected override void WndProc(ref Message message)
    {
        base.WndProc(ref message);
        if (message.Msg != Native.HitTest) return;
        Point at = PointToClient(Native.ScreenPoint(message.LParam));
        if (at.Y < FramelessForm.RowHeight * DeviceDpi / 96.0) message.Result = (IntPtr)Native.HitTransparent;
    }
}

/// <summary>Minimise, maximise and close, over the end of the page's top row.</summary>
internal sealed class WindowButtons : Control
{
    private const int ButtonWidth = 46;

    private readonly Form window;
    // The icons are what Windows' own icon font calls them. Windows 10 and 11 both have it.
    private readonly WindowButton minimize = new("Minimize", "\uE921");
    private readonly WindowButton maximize = new("Maximize", "\uE922");
    private readonly WindowButton close = new("Close", "\uE8BB") { Closes = true };

    public WindowButtons(Form window)
    {
        this.window = window;
        SetStyle(ControlStyles.Selectable, false);
        Controls.AddRange([minimize, maximize, close]);
        minimize.Click += (_, _) => window.WindowState = FormWindowState.Minimized;
        maximize.Click += (_, _) => window.WindowState = Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
        close.Click += (_, _) => window.Close();
    }

    public bool Dark
    {
        set
        {
            foreach (Control each in Controls)
            {
                each.BackColor = Theme.Page(value);
                each.ForeColor = Theme.PageText(value);
            }
        }
    }

    private bool Maximized => window.WindowState == FormWindowState.Maximized;

    /// <summary>
    /// Puts them in the window's top right corner, as tall as the page's row at this zoom. The strip
    /// above that row stays the window's, to resize it by.
    /// </summary>
    public void Place(double zoom, int strip)
    {
        double scale = DeviceDpi / 96.0;
        var size = new Size((int)Math.Round(ButtonWidth * scale), (int)Math.Round(FramelessForm.RowHeight * zoom * scale) + strip);
        Bounds = new Rectangle(window.ClientSize.Width - 3 * size.Width, 0, 3 * size.Width, size.Height);
        for (int each = 0; each < Controls.Count; each++)
        {
            Controls[each].Bounds = new Rectangle(each * size.Width, 0, size.Width, size.Height);
            ((WindowButton)Controls[each]).Strip = strip;
        }
        maximize.Show(Maximized ? "Restore" : "Maximize", Maximized ? "\uE923" : "\uE922");
    }

    protected override void WndProc(ref Message message)
    {
        base.WndProc(ref message);
        // Only its buttons are anything to point at.
        if (message.Msg == Native.HitTest) message.Result = (IntPtr)Native.HitTransparent;
    }
}

/// <summary>One of the window's buttons, flat as Windows draws them.</summary>
internal sealed class WindowButton : Button
{
    private string icon;
    private bool hovered;
    private bool pressed;

    public WindowButton(string name, string icon)
    {
        AccessibleName = name;
        this.icon = icon;
        SetStyle(ControlStyles.Selectable, false);
        TabStop = false;
    }

    /// <summary>Red under the pointer, as everywhere on Windows.</summary>
    public bool Closes { get; init; }

    /// <summary>How much at the top belongs to the window.</summary>
    public int Strip { get; set; }

    public void Show(string name, string icon)
    {
        AccessibleName = name;
        this.icon = icon;
        Invalidate();
    }

    protected override void WndProc(ref Message message)
    {
        base.WndProc(ref message);
        if (message.Msg != Native.HitTest) return;
        if (PointToClient(Native.ScreenPoint(message.LParam)).Y < Strip) message.Result = (IntPtr)Native.HitTransparent;
    }

    protected override void OnMouseEnter(EventArgs e)
    {
        hovered = true;
        base.OnMouseEnter(e);
    }

    protected override void OnMouseLeave(EventArgs e)
    {
        hovered = false;
        base.OnMouseLeave(e);
    }

    protected override void OnMouseDown(MouseEventArgs e)
    {
        pressed = e.Button == MouseButtons.Left;
        base.OnMouseDown(e);
    }

    protected override void OnMouseUp(MouseEventArgs e)
    {
        pressed = false;
        base.OnMouseUp(e);
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        e.Graphics.Clear(BackColor);
        Color ink = ForeColor;
        if (hovered)
        {
            using var under = new SolidBrush(Closes ? Color.FromArgb(0xC4, 0x2B, 0x1C) : Color.FromArgb(pressed ? 14 : 24, ink));
            e.Graphics.FillRectangle(under, ClientRectangle);
            if (Closes) ink = Color.White;
        }
        using var font = new Font("Segoe MDL2 Assets", 10 * DeviceDpi / 96f, GraphicsUnit.Pixel);
        TextRenderer.DrawText(e.Graphics, icon, font, ClientRectangle, ink,
            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding);
    }
}
