using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Microsoft.Web.WebView2.Core;

namespace Tippi;

/// <summary>What the page can ask the app for, by name (<c>shellHandler</c> in the web UI).</summary>
internal sealed class Handlers : Dictionary<string, Func<object?, Task<object?>>>;

/// <summary>
/// Gives the page <c>window.tippiShell</c>. The script runs in every frame, but does nothing outside
/// tippi's own page, and WebView2 delivers what a frame posts somewhere else: a page an agent wrote
/// runs in a frame, and must not reach the app.
/// </summary>
internal static class Bridge
{
    public static async Task Install(CoreWebView2 page, Handlers handlers, Func<string?> origin)
    {
        page.WebMessageReceived += async (_, message) =>
        {
            // The page's own address, as WebView2 knows it.
            if (origin() is not { } own || !message.Source.StartsWith(own + "/", StringComparison.Ordinal)) return;
            string text = message.WebMessageAsJson;
            // Leaves this event first: a handler that opens a window would stall the page inside it.
            await Task.Yield();
            await Answer(page, handlers, text);
        };
        await page.AddScriptToExecuteOnDocumentCreatedAsync(Script(handlers.Keys));
    }

    private static async Task Answer(CoreWebView2 page, Handlers handlers, string text)
    {
        object? id = null;
        var answer = new Dictionary<string, object?>();
        try
        {
            JsonObject request = Json.Object(Json.Read(text));
            id = request.Any("id");
            string name = request.Text("name");
            if (!handlers.TryGetValue(name, out var handler))
            {
                throw new ArgumentException($"tippi’s app can’t do “{name}”");
            }
            answer["value"] = await handler(request.Any("body"));
        }
        catch (Exception error)
        {
            Log.Error("bridge.request_failed", error);
            answer["error"] = error.Message;
        }
        answer["id"] = id;
        page.PostWebMessageAsJson(Json.Write(answer));
    }

    /// <summary>The same handlers the Mac app has, each answering with a promise.</summary>
    private static string Script(IEnumerable<string> names) => $$"""
        if (window === window.top) {
          const app = window.chrome.webview;
          const waiting = new Map();
          let last = 0;
          app.addEventListener('message', ({ data: { id, value, error } }) => {
            const { resolve, reject } = waiting.get(id);
            waiting.delete(id);
            if (error === undefined) resolve(value);
            else reject(new Error(error));
          });
          const ask = (name, body) => new Promise((resolve, reject) => {
            waiting.set(++last, { resolve, reject });
            app.postMessage({ id: last, name, body });
          });
          window.tippiShell = Object.fromEntries(
            {{Json.Write(names)}}.map((name) => [name, { postMessage: (body) => ask(name, body) }]),
          );
          // This runs before the page has any element.
          const mark = () => {
            if (!document.documentElement) return false;
            document.documentElement.dataset.shell = 'windows';
            return true;
          };
          if (!mark()) {
            const seen = new MutationObserver(() => mark() && seen.disconnect());
            seen.observe(document, { childList: true });
          }
        }
        """;
}
