using System.Drawing.Drawing2D;
using System.Drawing.Text;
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

/// <summary>运行时绘制图标：深色圆角方块里一个 π，右下角的圆点表示状态。</summary>
internal static class Icons
{
    private static readonly Dictionary<(TrayState, int), Icon> Cache = new();

    public static Color ColorOf(TrayState state) => state switch
    {
        TrayState.Running => Color.FromArgb(22, 163, 74),
        TrayState.Pending => Color.FromArgb(220, 38, 38),
        TrayState.Paused => Color.FromArgb(217, 119, 6),
        TrayState.Error => Color.FromArgb(107, 114, 128),
        _ => Color.FromArgb(37, 99, 235),
    };

    public static Icon For(TrayState state, int size = 32)
    {
        if (Cache.TryGetValue((state, size), out var cached)) return cached;
        using var bmp = new Bitmap(size, size);
        using (var g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
            g.Clear(Color.Transparent);
            var pad = size / 16f;
            var rect = new RectangleF(pad, pad, size - 2 * pad, size - 2 * pad);
            using (var path = RoundRect(rect, size / 4.5f))
            using (var bg = new SolidBrush(Color.FromArgb(31, 41, 55)))
            {
                g.FillPath(bg, path);
            }
            using (var font = new Font("Segoe UI", size * 0.5f, FontStyle.Bold, GraphicsUnit.Pixel))
            using (var fg = new SolidBrush(Color.White))
            {
                var fmt = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center };
                g.DrawString("π", font, fg, new RectangleF(0, -size * 0.04f, size * 0.92f, size), fmt);
            }
            var d = size * 0.42f;
            var dot = new RectangleF(size - d - pad * 0.5f, size - d - pad * 0.5f, d, d);
            using (var ring = new SolidBrush(Color.White)) g.FillEllipse(ring, RectangleF.Inflate(dot, size / 24f, size / 24f));
            using (var fill = new SolidBrush(ColorOf(state))) g.FillEllipse(fill, dot);
        }
        var handle = bmp.GetHicon();
        var icon = (Icon)Icon.FromHandle(handle).Clone();
        DestroyIcon(handle);
        Cache[(state, size)] = icon;
        return icon;
    }

    private static GraphicsPath RoundRect(RectangleF r, float radius)
    {
        var path = new GraphicsPath();
        var d = radius * 2;
        path.AddArc(r.X, r.Y, d, d, 180, 90);
        path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
        path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool DestroyIcon(IntPtr hIcon);
}
