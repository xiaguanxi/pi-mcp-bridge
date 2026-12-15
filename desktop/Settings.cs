using System.Web.Script.Serialization;

namespace PiMcpBridge.Desktop;

internal enum CloseAction
{
    Ask,
    Tray,
    Exit,
}

/// <summary>桌面程序自己的设置（与后台的 config.json 分开），保存在 %APPDATA%\pi-mcp-bridge\desktop.json。</summary>
internal sealed class DesktopSettings
{
    public CloseAction CloseAction { get; set; } = CloseAction.Ask;
    public string Language { get; set; } = "en";

    private static string FilePath => Path.Combine(Backend.DataDir, "desktop.json");
    private static readonly JavaScriptSerializer Json = new();

    public static DesktopSettings Load()
    {
        var settings = new DesktopSettings();
        try
        {
            if (File.Exists(FilePath))
            {
                if (Json.DeserializeObject(File.ReadAllText(FilePath)) is Dictionary<string, object> map)
                {
                    if (map.TryGetValue("CloseAction", out var ca) && Enum.TryParse<CloseAction>(Convert.ToString(ca), true, out var parsed))
                        settings.CloseAction = parsed;
                    if (map.TryGetValue("Language", out var lang) && string.Equals(Convert.ToString(lang), "zh", StringComparison.OrdinalIgnoreCase))
                        settings.Language = "zh";
                }
            }
        }
        catch
        {
        }
        return settings;
    }

    public void Save()
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(FilePath)!);
            var payload = new Dictionary<string, object>
            {
                ["CloseAction"] = CloseAction.ToString(),
                ["Language"] = Language,
            };
            File.WriteAllText(FilePath, Json.Serialize(payload));
        }
        catch
        {
        }
    }
}
