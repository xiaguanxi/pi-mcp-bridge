using System.Drawing.Drawing2D;
using System.Reflection;
using System.Runtime.InteropServices;

namespace PiMcpBridge.Desktop;

internal enum TrayState
{
    Starting,
    Running,
    Pending,
    Paused,
    Error,
}

/// <summary>窗口与托盘图标：基于内嵌应用图标（蓝紫渐变 π + 星芒），托盘图标在右下角叠加状态圆点。</summary>
internal static class Icons
{
    private static readonly Dictionary<(TrayState, int), Icon> Cache = new();
    private static Icon? _appIcon;
    private static Bitmap? _baseBitmap;

    public static Color ColorOf(TrayState state) => state switch
    {
        TrayState.Running => Color.FromArgb(22, 163, 74),
        TrayState.Pending => Color.FromArgb(220, 38, 38),
        TrayState.Paused => Color.FromArgb(217, 119, 6),
        TrayState.Error => Color.FromArgb(107, 114, 128),
        _ => Color.FromArgb(37, 99, 235),
    };

    public static Icon AppIcon()
    {
        if (_appIcon != null) return _appIcon;
        using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("PiMcpBridge.Desktop.app.ico");
        _appIcon = stream != null ? new Icon(stream, 64, 64) : For(TrayState.Running, 64);
        return _appIcon;
    }

    private static Bitmap? BaseBitmap()
    {
        if (_baseBitmap != null) return _baseBitmap;
        using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("PiMcpBridge.Desktop.app.ico");
        if (stream == null) return null;
        using var icon = new Icon(stream, 64, 64);
        _baseBitmap = icon.ToBitmap();
        return _baseBitmap;
    }

    public static Icon For(TrayState state, int size = 32)
    {
        if (Cache.TryGetValue((state, size), out var cached)) return cached;
        using var bmp = new Bitmap(size, size);
        using (var g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.Clear(Color.Transparent);

            var baseBmp = BaseBitmap();
            if (baseBmp != null)
            {
                g.DrawImage(baseBmp, new Rectangle(0, 0, size, size));
            }
            else
            {
                var pad = size / 16f;
                var rect = new RectangleF(pad, pad, size - 2 * pad, size - 2 * pad);
                using var bg = new LinearGradientBrush(rect, Color.FromArgb(29, 78, 216), Color.FromArgb(124, 58, 237), 315f);
                g.FillRectangle(bg, rect);
            }

            var padDot = size / 16f;
            var d = size * 0.40f;
            var dot = new RectangleF(size - d - padDot * 0.4f, size - d - padDot * 0.4f, d, d);
            using (var ring = new SolidBrush(Color.White)) g.FillEllipse(ring, RectangleF.Inflate(dot, size / 24f, size / 24f));
            using (var fill = new SolidBrush(ColorOf(state))) g.FillEllipse(fill, dot);
        }
        var handle = bmp.GetHicon();
        var icon = (Icon)Icon.FromHandle(handle).Clone();
        DestroyIcon(handle);
        Cache[(state, size)] = icon;
        return icon;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool DestroyIcon(IntPtr hIcon);
}
