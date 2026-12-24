using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Tippi;

/// <summary>The app's one window: the engine-served web UI, or what stands in for it until it is ready.</summary>
internal sealed class MainWindow : FramelessForm
{
    /// <summary>Below this the page switches to its narrow layout, which hides the sidebar.</summary>
    private const int MinWidth = 1024;
    private const int MinHeight = 560;

    private readonly Handlers handlers;
    private readonly Action focused;
    private readonly Label title = new() { AutoSize = true, Anchor = AnchorStyles.None };
    private readonly Label detail = new() { AutoSize = true, Anchor = AnchorStyles.None, MaximumSize = new Size(560, 0) };
    private readonly Button tryAgain = new() { Text = "Try again", AutoSize = true, Anchor = AnchorStyles.None, Visible = false };
    private readonly WindowButtons buttons;
    private WebView2? view;
    private EngineState state = new EngineState.Starting();
    private string? origin;
    private double zoom = 1;

    public MainWindow(Handlers handlers, Action retry, Action focused)
    {
        this.handlers = handlers;
        this.focused = focused;
        handlers["pageZoom"] = SetZoom;
        handlers["window"] = request => Task.FromResult(Frame(Json.Object(request)));
        buttons = new WindowButtons(this);
        Controls.Add(buttons);
        Text = "tippi";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        AutoScaleMode = AutoScaleMode.Dpi;
        AutoScaleDimensions = new SizeF(96, 96);
        ClientSize = new Size(1240, 860);
        StartPosition = FormStartPosition.CenterScreen;

        title.Font = new Font("Segoe UI Semibold", 16);
        detail.Font = new Font("Segoe UI", 10);
        var message = new PanelUnderRow { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 5 };
        message.RowStyles.Add(new RowStyle(SizeType.Percent, 50));
        foreach (Control each in new Control[] { title, detail, tryAgain })
        {
            each.Margin = new Padding(0, 9, 0, 9);
            message.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            message.Controls.Add(each, 0, message.RowStyles.Count - 1);
        }
        message.RowStyles.Add(new RowStyle(SizeType.Percent, 50));
        Controls.Add(message);
        tryAgain.Click += (_, _) =>
        {
            retry();
            if (view is null) _ = OpenPage();
        };
        UseTheme(Theme.DarkApps);
        Say("tippi", "Starting the engine");
    }

    /// <summary>Whether the user is looking at it: the page's own focus is in another program's window.</summary>
    public bool InFront => Visible && WindowState != FormWindowState.Minimized && Native.GetForegroundWindow() == Handle;

    public void Present()
    {
        // Drawn on first use: tippi may run in the tray for days without its window.
        bool first = view is null && !Visible;
        Show();
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Activate();
        if (first) _ = OpenPage();
    }

    public void ShowEngine(EngineState state)
    {
        this.state = state;
        if (state is EngineState.Failed failed) Say("tippi isn’t running", failed.Message, canRetry: true);
        else if (state is EngineState.Starting) Say("tippi", "Starting the engine");
        ShowPage();
    }

    /// <summary>Tells the page there is somewhere to go, which it then asks for.</summary>
    public void AnnounceOpen()
    {
        _ = view?.CoreWebView2?.ExecuteScriptAsync("dispatchEvent(new Event('tippi-open'))");
    }

    /// <summary>A web page can't drag a real file out, so the window starts the drag for it.</summary>
    public void DragFile(string path)
    {
        // Copy only: dragging an artifact out must not take it from the chat's folder.
        DoDragDrop(new DataObject(DataFormats.FileDrop, new[] { path }), DragDropEffects.Copy);
    }

    /// <summary>Until the page is there to say which theme it has.</summary>
    public void FollowTheme()
    {
        if (view?.Visible != true) UseTheme(Theme.DarkApps);
    }

    private void UseTheme(bool dark)
    {
        BackColor = Theme.Page(dark);
        ForeColor = Theme.PageText(dark);
        buttons.Dark = dark;
        int value = dark ? 1 : 0;
        // It colours the border. Windows 10 before 2004 answers with an error we don't need.
        _ = Native.DwmSetWindowAttribute(Handle, Native.DarkTitleBar, ref value, sizeof(int));
    }

    /// <summary>What the page asks of the window it fills.</summary>
    private object? Frame(JsonObject request)
    {
        switch (request.Text("action"))
        {
            case "insets":
                return new { start = 0, end = (int)Math.Ceiling(buttons.Width / (DpiScale * zoom)) };
            case "theme":
                UseTheme(request.Flag("dark"));
                break;
            case "move":
                // After the page has its answer: Windows keeps this call until the user lets go.
                BeginInvoke(new Action(() =>
                {
                    // Let go already: the window would follow the pointer until the next click.
                    if (!Native.MainButtonDown) return;
                    Native.ReleaseCapture();
                    Native.SendMessage(Handle, Native.NonClientLeftDown, (IntPtr)Native.HitCaption, Native.PackPoint(Cursor.Position));
                }));
                break;
            case "maximize":
                WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
                break;
            default:
                throw new BadJsonException();
        }
        return true;
    }

    protected override void OnResize(EventArgs e)
    {
        base.OnResize(e);
        PlaceContent();
    }

    /// <summary>A maximised window can't be resized, so the page has the strip above it too.</summary>
    private void PlaceContent()
    {
        if (WindowState == FormWindowState.Minimized) return;
        int strip = Maximized ? 0 : (int)Math.Round(ResizeStrip * DpiScale);
        Padding = new Padding(0, strip, 0, 0);
        buttons?.Place(zoom, strip);
    }

    protected override void OnActivated(EventArgs e)
    {
        base.OnActivated(e);
        view?.Focus();
        focused();
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        base.OnFormClosing(e);
        if (e.CloseReason != CloseReason.UserClosing) return;
        // Agents keep working with the window closed.
        e.Cancel = true;
        Hide();
    }

    protected override void OnDpiChanged(DpiChangedEventArgs e)
    {
        base.OnDpiChanged(e);
        SetMinSize();
        PlaceContent();
    }

    protected override void OnLoad(EventArgs e)
    {
        base.OnLoad(e);
        SetMinSize();
        PlaceContent();
    }

    private async Task OpenPage()
    {
        var opened = new WebView2 { Dock = DockStyle.Fill, Visible = false, DefaultBackgroundColor = BackColor };
        view = opened;
        Controls.Add(opened);
        try
        {
            CoreWebView2Environment environment =
                await CoreWebView2Environment.CreateAsync(null, Path.Combine(Paths.Data, "webview"));
            await opened.EnsureCoreWebView2Async(environment);
        }
        catch (Exception error)
        {
            Log.Error("page.open_failed", error);
            ClosePage();
            string message = error is WebView2RuntimeNotFoundException
                ? "tippi shows its window with Microsoft Edge WebView2, which this PC doesn’t have. "
                    + "Install it from microsoft.com, then try again."
                : "Windows couldn’t open tippi’s page. Try again, or restart your PC.";
            Say("tippi can’t open its window", message, canRetry: true);
            return;
        }
        CoreWebView2 page = opened.CoreWebView2;
        SetUp(page);
        await Bridge.Install(page, handlers, () => origin);
        opened.ZoomFactor = zoom;
        origin = null;
        ShowPage();
    }

    private void SetUp(CoreWebView2 page)
    {
        // An app's window, not a browser's.
        CoreWebView2Settings settings = page.Settings;
        settings.AreBrowserAcceleratorKeysEnabled = false;
        settings.AreDevToolsEnabled = false;
        settings.AreHostObjectsAllowed = false;
        settings.IsBuiltInErrorPageEnabled = false;
        settings.IsGeneralAutofillEnabled = false;
        settings.IsPasswordAutosaveEnabled = false;
        settings.IsStatusBarEnabled = false;
        settings.IsSwipeNavigationEnabled = false;
        settings.IsZoomControlEnabled = false;

        page.NavigationStarting += (_, navigation) => Decide(navigation);
        page.FrameNavigationStarting += (_, navigation) => Decide(navigation);
        page.NewWindowRequested += (_, request) =>
        {
            // Never a second window.
            request.Handled = true;
            if (request.IsUserInitiated) OpenOutside(request.Uri);
        };
        page.DownloadStarting += (_, download) => download.Cancel = true;
        page.PermissionRequested += (_, request) =>
        {
            bool paste = request.PermissionKind == CoreWebView2PermissionKind.ClipboardRead && IsOwn(request.Uri);
            request.State = paste ? CoreWebView2PermissionState.Allow : CoreWebView2PermissionState.Deny;
        };
        // A browser's right-click menu has no place in the app, except its Cut, Copy and Paste.
        page.ContextMenuRequested += (_, menu) =>
        {
            if (!menu.ContextMenuTarget.IsEditable) menu.Handled = true;
        };
        page.ProcessFailed += (_, failure) =>
        {
            Log.Error("page.process_failed", failure.ProcessFailedKind.ToString());
            if (failure.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited) page.Reload();
            // The whole browser went, and took this view with it.
            if (failure.ProcessFailedKind != CoreWebView2ProcessFailedKind.BrowserProcessExited) return;
            BeginInvoke(new Action(() =>
            {
                ClosePage();
                _ = OpenPage();
            }));
        };
    }

    private void Decide(CoreWebView2NavigationStartingEventArgs navigation)
    {
        // Markup the page itself puts in a frame, such as the preview of a Word file, has no address.
        if (IsOwn(navigation.Uri) || navigation.Uri.StartsWith("about:", StringComparison.Ordinal)) return;
        navigation.Cancel = true;
        // A page an agent wrote runs in a frame: only the user's click there opens the browser.
        if (navigation.IsUserInitiated) OpenOutside(navigation.Uri);
    }

    private bool IsOwn(string url) => origin is not null
        && (url == origin || url.StartsWith(origin + "/", StringComparison.Ordinal));

    /// <summary>Web and mail links open in their apps. The engine's never do: a browser has no token for it.</summary>
    private void OpenOutside(string url)
    {
        if (!IsOwn(url)) OpenLink(url);
    }

    public static void OpenLink(string url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out Uri? link) || link.Scheme is not ("http" or "https" or "mailto")) return;
        try
        {
            Process.Start(new ProcessStartInfo(link.AbsoluteUri) { UseShellExecute = true })?.Dispose();
        }
        catch (System.ComponentModel.Win32Exception error)
        {
            Log.Error("link.open_failed", error);
        }
    }

    private void ShowPage()
    {
        if (view?.CoreWebView2 is not { } page) return;
        if (state is EngineState.Ready ready && ready.Origin != origin)
        {
            // A restarted engine has a new port and token: load its own link.
            origin = ready.Origin;
            page.Navigate(ready.Url);
        }
        view.Visible = state is EngineState.Ready;
        if (view.Visible)
        {
            view.BringToFront();
            buttons.BringToFront();
            view.Focus();
        }
    }

    private void ClosePage()
    {
        view?.Dispose();
        view = null;
    }

    private void Say(string heading, string text, bool canRetry = false)
    {
        title.Text = heading;
        detail.Text = text;
        tryAgain.Visible = canRetry;
    }

    private Task<object?> SetZoom(object? value)
    {
        double wanted = value is int or decimal or double ? Convert.ToDouble(value) : 0;
        if (wanted is >= 0.5 and <= 3)
        {
            zoom = wanted;
            if (view is not null) view.ZoomFactor = zoom;
            SetMinSize();
            PlaceContent();
        }
        return Task.FromResult<object?>(null);
    }

    /// <summary>The page needs its width in its own pixels, as far as the screen allows.</summary>
    private void SetMinSize()
    {
        Rectangle screen = Screen.FromControl(this).WorkingArea;
        double scale = DeviceDpi / 96.0;
        MinimumSize = new Size(
            Math.Min((int)(MinWidth * zoom * scale), screen.Width),
            Math.Min((int)(MinHeight * scale), screen.Height));
    }
}
