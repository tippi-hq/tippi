using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Windows.Forms;

namespace Tippi;

/// <summary>tippi's icon beside the clock, with a dot while a chat waits on the user, and its menu.</summary>
internal sealed class Tray : IDisposable
{
    private readonly NotifyIcon icon = new() { Text = "tippi", ContextMenuStrip = new ContextMenuStrip() };
    private readonly Action<MenuLine> choose;
    private bool waiting;

    public Tray(Action<MenuLine> choose)
    {
        this.choose = choose;
        icon.MouseClick += (_, click) =>
        {
            if (click.Button == MouseButtons.Left) choose(new MenuLine("", MenuAction.Show));
        };
        Redraw();
        icon.Visible = true;
    }

    public void Show(IReadOnlyList<MenuLine> lines, bool waiting)
    {
        ToolStripItemCollection items = icon.ContextMenuStrip.Items;
        items.Clear();
        foreach (MenuLine line in lines)
        {
            if (line.Action == MenuAction.None)
            {
                items.Add(new ToolStripSeparator());
                continue;
            }
            // An ampersand marks the next letter as the item's key, unless it is doubled.
            items.Add(line.Label.Replace("&", "&&"), null, (_, _) => choose(line));
        }
        if (this.waiting == waiting) return;
        this.waiting = waiting;
        Redraw();
    }

    /// <summary>Draws the icon again, for a taskbar that turned light or dark.</summary>
    public void Redraw()
    {
        Icon? old = icon.Icon;
        icon.Icon = Draw(SystemInformation.SmallIconSize.Width, Theme.DarkTaskbar ? Color.White : Color.Black, waiting);
        if (old is not null) Destroy(old);
    }

    public void Dispose()
    {
        icon.Visible = false;
        if (icon.Icon is { } last) Destroy(last);
        icon.ContextMenuStrip.Dispose();
        icon.Dispose();
    }

    /// <summary>tippi's mark: a tilted bar over a circle, as in the app's icon.</summary>
    private static Icon Draw(int size, Color color, bool dot)
    {
        using var image = new Bitmap(size, size);
        using var brush = new SolidBrush(color);
        using (Graphics canvas = Graphics.FromImage(image))
        {
            canvas.SmoothingMode = SmoothingMode.AntiAlias;
            float unit = size / 16f;
            canvas.ScaleTransform(unit, unit);
            GraphicsState plain = canvas.Save();
            canvas.TranslateTransform(-2.4f, -2.9f);
            canvas.ScaleTransform(0.208f, 0.208f);
            canvas.FillEllipse(brush, 28, 43, 44, 44);
            canvas.TranslateTransform(50, 30.5f);
            canvas.RotateTransform(-14);
            using (var pen = new Pen(color, 13) { StartCap = LineCap.Round, EndCap = LineCap.Round })
            {
                canvas.DrawLine(pen, -29.5f, 0, 29.5f, 0);
            }
            canvas.Restore(plain);
            if (dot)
            {
                canvas.CompositingMode = CompositingMode.SourceCopy;
                canvas.FillEllipse(Brushes.Transparent, 8.8f, 8.8f, 8.4f, 8.4f);
                canvas.CompositingMode = CompositingMode.SourceOver;
                canvas.FillEllipse(brush, 10, 10, 6, 6);
            }
        }
        return Icon.FromHandle(image.GetHicon());
    }

    private static void Destroy(Icon icon)
    {
        // An icon made from a handle doesn't own it.
        Native.DestroyIcon(icon.Handle);
        icon.Dispose();
    }
}
