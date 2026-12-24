using System.Collections.Generic;
using System.Web.Script.Serialization;

namespace Tippi;

/// <summary>JSON with the reader Windows has, read into plain objects.</summary>
internal static class Json
{
    // The engine's lines are small, but a chat's title can hold anything.
    private static JavaScriptSerializer Serializer => new() { MaxJsonLength = 16 * 1024 * 1024 };

    public static object? Read(string text) => Serializer.DeserializeObject(text);

    public static string Write(object? value) => Serializer.Serialize(value);

    /// <summary>The object <paramref name="value"/> is, or an error if it is something else.</summary>
    public static JsonObject Object(object? value) =>
        value is Dictionary<string, object?> fields ? new JsonObject(fields) : throw new BadJsonException();
}

/// <summary>A JSON value that isn't what the app expects.</summary>
internal sealed class BadJsonException : System.Exception
{
    public BadJsonException() : base("tippi’s app didn’t understand that.") { }
}

/// <summary>An object's fields, each read as the type it must have.</summary>
internal sealed class JsonObject(Dictionary<string, object?> fields)
{
    public string Text(string name) => TextOrNull(name) ?? throw new BadJsonException();

    public string? TextOrNull(string name) => fields.TryGetValue(name, out object? value)
        ? value switch { null => null, string text => text, _ => throw new BadJsonException() }
        : null;

    public bool Flag(string name) => fields.TryGetValue(name, out object? value) && value is bool flag
        ? flag
        : throw new BadJsonException();

    public long Number(string name) => NumberOrNull(name) ?? throw new BadJsonException();

    public long? NumberOrNull(string name) => fields.TryGetValue(name, out object? value)
        ? value switch { null => null, int number => number, long number => number, _ => throw new BadJsonException() }
        : null;

    public object? Any(string name) => fields.TryGetValue(name, out object? value) ? value : null;

    public JsonObject? ObjectOrNull(string name) => Any(name) is { } value ? Json.Object(value) : null;

    public IEnumerable<JsonObject> List(string name)
    {
        if (Any(name) is not object[] items) throw new BadJsonException();
        foreach (object? item in items) yield return Json.Object(item);
    }
}
