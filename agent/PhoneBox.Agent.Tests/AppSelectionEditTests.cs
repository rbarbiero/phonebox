using Microsoft.AspNetCore.Http;
using PhoneBox.Agent;
using Xunit;

/// <summary>Phone app catalog and narrow app-selection edits for phoneapps and apps widgets.</summary>
public sealed class AppSelectionEditTests : IDisposable
{
    private readonly string _path = Path.Combine(Path.GetTempPath(), $"phonebox-appsel-{Guid.NewGuid():N}.json");
    private readonly ConfigStore _cfg;

    public AppSelectionEditTests()
    {
        File.WriteAllText(_path, """
            {"pages":[{"id":"p","title":"Apps","widgets":[
              {"id":"pa","type":"phoneapps","options":{"only":"Firefox"}},
              {"id":"pc","type":"apps","options":{"selected":["app.one", "app.one"]}},
              {"id":"n","type":"note","options":{"text":"hi"}}]}]}
            """);
        _cfg = new ConfigStore(_path);
    }

    public void Dispose() { try { File.Delete(_path); File.Delete(_path + ".bak"); } catch { } }

    private WidgetConfig Widget(string id) => _cfg.Get().Pages!.First().Widgets!.First(w => w.Id == id);

    [Fact]
    public void Toggle_and_clear_update_phoneapps_and_apps_widgets()
    {
        var r1 = AppSelectionEdit.Apply(_cfg, "p", "pa", "toggle", "com.spotify.music", true, _cfg.Version);
        Assert.Equal(200, r1.Status);
        Assert.Equal(["com.spotify.music"], AppSelectionEdit.Read(Widget("pa")));

        var r2 = AppSelectionEdit.Apply(_cfg, "p", "pa", "clear", null, false, _cfg.Version);
        Assert.Equal(200, r2.Status);
        Assert.Empty(AppSelectionEdit.Read(Widget("pa")));
        Assert.Equal("", Widget("pa").Str("only"));

        var r3 = AppSelectionEdit.Apply(_cfg, "p", "pc", "toggle", "app.two", true, _cfg.Version);
        Assert.Equal(200, r3.Status);
        Assert.Equal(["app.one", "app.two"], AppSelectionEdit.Read(Widget("pc")));

        var r4 = AppSelectionEdit.Apply(_cfg, "p", "pc", "toggle", "app.one", false, _cfg.Version);
        Assert.Equal(200, r4.Status);
        Assert.Equal(["app.two"], AppSelectionEdit.Read(Widget("pc")));
    }

    [Fact]
    public void Rejects_missing_version_wrong_widget_and_conflicts()
    {
        Assert.Equal(400, AppSelectionEdit.Apply(_cfg, "p", "pa", "toggle", "com.a", true, null).Status);
        Assert.Equal(400, AppSelectionEdit.Apply(_cfg, "p", "n", "toggle", "com.a", true, _cfg.Version).Status);
        Assert.Equal(404, AppSelectionEdit.Apply(_cfg, "p", "missing", "toggle", "com.a", true, _cfg.Version).Status);
        Assert.Equal(409, AppSelectionEdit.Apply(_cfg, "p", "pa", "toggle", "com.a", true, _cfg.Version - 1).Status);
    }

    [Fact]
    public void PhoneAppCatalog_deduplicates_sorts_and_returns_latest_device()
    {
        var cat = new PhoneAppCatalog();
        var count = cat.Update("dev123", [
            new("com.z", "Zeta"),
            new("com.a", "Alpha"),
            new("com.a", "Duplicate"),
            new("", "Ignored"),
        ]);
        Assert.Equal(2, count);
        var entry = cat.Get("dev123");
        Assert.NotNull(entry);
        Assert.Equal(["Alpha", "Zeta"], entry!.Apps.Select(a => a.Name).ToArray());
    }

    [Fact]
    public void Sync_path_is_allowed_over_lan_while_settings_picker_stays_local()
    {
        Assert.True(Lan.AllowedOverLan(new PathString("/api/phone/apps/sync")));
        Assert.False(Lan.AllowedOverLan(new PathString("/api/phone/apps")));
        Assert.True(Lan.AllowedOverLan(new PathString("/api/widget/p/pa/apps")));
    }
}
