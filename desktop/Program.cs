namespace PiMcpBridge.Desktop;

internal static class Program
{
    private const string MutexName = @"Local\pi-mcp-bridge-desktop";
    internal const string ShowEventName = @"Local\pi-mcp-bridge-desktop-show";

    [STAThread]
    private static void Main(string[] args)
    {
        using var mutex = new Mutex(initiallyOwned: true, MutexName, out var isFirst);
        if (!isFirst)
        {
            // 已经在运行：通知已有实例显示窗口后退出。
            try
            {
                using var show = EventWaitHandle.OpenExisting(ShowEventName);
                show.Set();
            }
            catch (WaitHandleCannotBeOpenedException)
            {
            }
            return;
        }

        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
        Application.ThreadException += (_, e) => ReportCrash(e.Exception);
        AppDomain.CurrentDomain.UnhandledException += (_, e) => ReportCrash(e.ExceptionObject as Exception);
        var startHidden = args.Any(a => string.Equals(a, "--minimized", StringComparison.OrdinalIgnoreCase));
        Application.Run(new MainForm(startHidden));
    }

    /// <summary>未处理的异常写入 desktop-crash.log 并提示，而不是让程序静默消失。</summary>
    private static void ReportCrash(Exception? ex)
    {
        try
        {
            var file = Path.Combine(Backend.DataDir, "logs", "desktop-crash.log");
            Directory.CreateDirectory(Path.GetDirectoryName(file)!);
            File.AppendAllText(file, $"==== {DateTime.Now:yyyy-MM-dd HH:mm:ss}{Environment.NewLine}{ex}{Environment.NewLine}");
            var zh = string.Equals(DesktopSettings.Load().Language, "zh", StringComparison.OrdinalIgnoreCase);
            var msg = zh
                ? $"pi-mcp-bridge 出现错误：{ex?.Message}\n\n详细信息已写入 {file}"
                : $"pi-mcp-bridge encountered an error: {ex?.Message}\n\nDetails were saved to {file}";
            MessageBox.Show(msg, "pi-mcp-bridge", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
        catch
        {
            // 报告失败时不再抛出
        }
    }
}
