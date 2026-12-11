using System.Collections.Concurrent;
using System.Globalization;
using System.Text.Json;

namespace PhoneBox.Agent;

/// <summary>
/// In-memory cache of launchable apps reported by connected Android phones, used solely by the local
/// Settings page's app picker (GET /api/phone/apps). Kept in memory only: never written to disk.
/// </summary>
public sealed class PhoneAppCatalog
{
    public const int MaxApps = 1000;
    public const int MaxDevices = 16;
    public const int MaxBodyBytes = 256 * 1024;
    public const int MaxIdLength = 255;
    public const int MaxNameLength = 120;

    public sealed record PhoneAppEntry(string Id, string Name);
    public sealed record DeviceApps(string DeviceId, IReadOnlyList<PhoneAppEntry> Apps, long UpdatedAt);

    private readonly ConcurrentDictionary<string, DeviceApps> _byDevice = new(StringComparer.Ordinal);

    public static string NormalizeDeviceId(string? id)
    {
        if (string.IsNullOrWhiteSpace(id) || id.Length > 32 || !id.All(char.IsAsciiLetterOrDigit))
            return "default";
        return id;
    }

    public int Update(string? deviceId, IEnumerable<PhoneAppEntry>? raw)
    {
        var key = NormalizeDeviceId(deviceId);
        var cleaned = new List<PhoneAppEntry>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        if (raw is not null)
        {
            foreach (var item in raw)
            {
                if (item is null) continue;
                var id = (item.Id ?? "").Trim();
                if (!AppSelectionEdit.IsAppId(id) || !seen.Add(id)) continue;
                var name = CleanName(item.Name);
                cleaned.Add(new PhoneAppEntry(id, name.Length > 0 ? name : id));
                if (cleaned.Count >= MaxApps) break;
            }
        }
        cleaned.Sort((a, b) => StringComparer.OrdinalIgnoreCase.Compare(a.Name, b.Name));
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        _byDevice[key] = new DeviceApps(key, cleaned, now);

        while (_byDevice.Count > MaxDevices)
        {
            var oldest = _byDevice.Values.OrderBy(d => d.UpdatedAt).FirstOrDefault();
            if (oldest is null || oldest.DeviceId == key) break;
            _byDevice.TryRemove(oldest.DeviceId, out _);
        }
        return cleaned.Count;
    }

    public DeviceApps? Get(string? deviceId = null)
    {
        if (!string.IsNullOrWhiteSpace(deviceId))
        {
            var key = NormalizeDeviceId(deviceId);
            if (_byDevice.TryGetValue(key, out var exact)) return exact;
        }
        return _byDevice.Values.OrderByDescending(d => d.UpdatedAt).FirstOrDefault();
    }

    public IReadOnlyList<DeviceApps> Devices() =>
        [.. _byDevice.Values.OrderByDescending(d => d.UpdatedAt)];

    private static string CleanName(string? name)
    {
        if (string.IsNullOrWhiteSpace(name)) return "";
        var chars = name.Trim().Where(c => !char.IsControl(c)).Take(MaxNameLength).ToArray();
        return new string(chars).Trim();
    }
}

/// <summary>
/// Narrow write path for the phone to edit which apps are shown in a <c>phoneapps</c> or <c>apps</c> widget.
/// Keeps the widget's <c>selected</c> option in sync between the phone panel and the desktop Settings editor.
/// </summary>
public static class AppSelectionEdit
{
    public const string Key = "selected";
    public const int MaxSelected = 500;

    public sealed record Result(int Status, string? Error = null, string? Version = null, IReadOnlyList<string>? Selected = null);

    public static bool IsAppId(string? id) =>
        id is { Length: > 0 and <= PhoneAppCatalog.MaxIdLength } && !id.Any(char.IsControl);

    public static IReadOnlyList<string> Read(WidgetConfig w) =>
        w.Opt(Key) is { ValueKind: JsonValueKind.Array } a
            ? [.. a.EnumerateArray().Where(e => e.ValueKind == JsonValueKind.String).Select(e => e.GetString()).Where(IsAppId).Distinct(StringComparer.Ordinal).Take(MaxSelected).Select(s => s!)]
            : [];

    /// <param name="op">"toggle" (default) or "clear".</param>
    public static Result Apply(ConfigStore cfg, string pageId, string widgetId, string? op, string? id, bool on,
        long? expectedVersion = null)
    {
        if (expectedVersion is null) return new(400, "version is missing");
        var action = string.IsNullOrEmpty(op) ? "toggle" : op;
        if (action is not ("toggle" or "clear")) return new(400, "op must be toggle or clear");
        if (action == "toggle" && !IsAppId(id)) return new(400, "invalid app id");

        var (current, liveVersion) = cfg.GetLive();
        var version = expectedVersion.Value;
        var copy = JsonSerializer.Deserialize<AgentConfig>(JsonSerializer.Serialize(current, ConfigStore.WriteOpts), ConfigStore.WriteOpts);
        var widget = copy?.Pages?.FirstOrDefault(p => p.Id == pageId)?.Widgets?.FirstOrDefault(w => w.Id == widgetId);
        if (widget is null) return new(404, "widget not found");
        if (widget.Type is not ("phoneapps" or "apps")) return new(400, "option not allowed");

        if (version != liveVersion) return new(409, ConfigStore.Conflict);

        var list = Read(widget).ToList();
        var changed = false;
        if (action == "clear")
        {
            if (list.Count > 0) { list.Clear(); changed = true; }
            if (widget.Type == "phoneapps" && !string.IsNullOrWhiteSpace(widget.Str("only")))
            {
                widget.Set("only", "");
                changed = true;
            }
            if (!changed) return new(200, null, liveVersion.ToString(CultureInfo.InvariantCulture), list);
            widget.Set(Key, list);
        }
        else
        {
            var has = list.Contains(id!, StringComparer.Ordinal);
            if (on == has) return new(200, null, liveVersion.ToString(CultureInfo.InvariantCulture), list);
            if (on && list.Count >= MaxSelected) return new(400, "too many selected apps");
            if (on) list.Add(id!); else list.Remove(id!);
            widget.Set(Key, list);
        }

        var err = cfg.Save(JsonSerializer.Serialize(copy, ConfigStore.WriteOpts), version, out var savedVersion);
        if (err == ConfigStore.Conflict) return new(409, err);
        return err is null
            ? new(200, null, savedVersion.ToString(CultureInfo.InvariantCulture), list)
            : new(400, err);
    }
}
