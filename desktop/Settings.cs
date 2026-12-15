using System.Text.Json;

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

    public static DesktopSettings Load()
    {
        try
        {
            if (File.Exists(FilePath))
            {
                return JsonSerializer.Deserialize<DesktopSettings>(File.ReadAllText(FilePath), Options) ?? new DesktopSettings();
            }
        }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException)
        {
        }
        return new DesktopSettings();
    }

    public void Save()
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(FilePath)!);
            File.WriteAllText(FilePath, JsonSerializer.Serialize(this, Options));
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
        }
    }

    private static readonly JsonSerializerOptions Options = new()
    {
        WriteIndented = true,
        Converters = { new System.Text.Json.Serialization.JsonStringEnumConverter() },
    };
}
