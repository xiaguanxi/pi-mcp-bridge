using System.Diagnostics;
using System.Text;
using System.Web.Script.Serialization;

namespace PiMcpBridge.Desktop;

/// <summary>后台 Node 服务（MCP、OAuth、工具）启动后输出的连接信息。</summary>
internal sealed class ReadyInfo
{
    public string PanelUrl { get; set; } = "";
    public int UiPort { get; set; }
    public string UiKey { get; set; } = "";
    public int Port { get; set; }
    public string PublicUrl { get; set; } = "";
    public string? Tunnel { get; set; }
    public string? TunnelError { get; set; }
}

/// <summary>
/// 管理后台 Node 进程：定位 node.exe 和程序目录，以 --shell 模式启动，解析 PI_MCP_BRIDGE_READY 行，
/// 把输出写入日志。外壳退出时关闭 stdin，后台据此自行关闭隧道并退出。
/// </summary>
internal sealed class Backend : IDisposable
{
    private const string ReadyPrefix = "PI_MCP_BRIDGE_READY ";
    private const int MaxTail = 200;

    private Process? _process;
    private readonly Queue<string> _tail = new();
    private readonly object _lock = new();
    private readonly JavaScriptSerializer _json = new();
    private StreamWriter? _log;
    private bool _stopping;

    public event Action<ReadyInfo>? Ready;
    public event Action<int>? Exited;

    public string LogPath { get; } = Path.Combine(DataDir, "logs", "desktop-backend.log");
    public ReadyInfo? Info { get; private set; }
    public bool Running => _process is { HasExited: false };

    public static string DataDir => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "pi-mcp-bridge");

    public string Tail()
    {
        lock (_lock) return string.Join(Environment.NewLine, _tail);
    }

    /// <summary>程序目录：环境变量 PI_MCP_BRIDGE_APP_ROOT；exe 旁边的 app\；或向上查找 pi-mcp-bridge 的 package.json（开发时）。</summary>
    public static string? FindAppRoot()
    {
        var env = Environment.GetEnvironmentVariable("PI_MCP_BRIDGE_APP_ROOT");
        if (!string.IsNullOrWhiteSpace(env) && File.Exists(Path.Combine(env, "src", "main.ts"))) return env;
        var exeDir = AppDomain.CurrentDomain.BaseDirectory;
        var bundled = Path.Combine(exeDir, "app");
        if (File.Exists(Path.Combine(bundled, "src", "main.ts"))) return bundled;
        for (var dir = new DirectoryInfo(exeDir); dir != null; dir = dir.Parent)
        {
            var pkg = Path.Combine(dir.FullName, "package.json");
            if (File.Exists(pkg) && File.Exists(Path.Combine(dir.FullName, "src", "main.ts")) && File.ReadAllText(pkg).Contains("\"name\": \"pi-mcp-bridge\"")) return dir.FullName;
        }
        return null;
    }

    /// <summary>node.exe：exe 旁边的 runtime\node.exe，否则从 PATH 查找。</summary>
    public static string? FindNode()
    {
        var bundled = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "runtime", "node.exe");
        if (File.Exists(bundled)) return bundled;
        foreach (var dir in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(new[] { Path.PathSeparator }, StringSplitOptions.RemoveEmptyEntries))
        {
            try
            {
                var candidate = Path.Combine(dir.Trim(), "node.exe");
                if (File.Exists(candidate)) return candidate;
            }
            catch (ArgumentException)
            {
            }
        }
        return null;
    }

    public void Start()
    {
        if (Running) return;
        _stopping = false;
        Info = null;
        var root = FindAppRoot() ?? throw new InvalidOperationException("Cannot find pi-mcp-bridge app directory (src\\main.ts). Set PI_MCP_BRIDGE_APP_ROOT or reinstall.");
        var node = FindNode() ?? throw new InvalidOperationException("Cannot find node.exe. Install Node.js 22.19+ or place node.exe in runtime\\.");

        Directory.CreateDirectory(Path.GetDirectoryName(LogPath)!);
        _log?.Dispose();
        _log = new StreamWriter(new FileStream(LogPath, FileMode.Append, FileAccess.Write, FileShare.ReadWrite), new UTF8Encoding(false)) { AutoFlush = true };
        WriteLog($"==== {DateTime.Now:yyyy-MM-dd HH:mm:ss} 启动后台：{node} （{root}）");

        var psi = new ProcessStartInfo(node, "--no-warnings \"src\\main.ts\" --shell")
        {
            WorkingDirectory = root,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        psi.EnvironmentVariables["NO_COLOR"] = "1";
        var bundledCloudflared = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "runtime", "cloudflared.exe");
        if (File.Exists(bundledCloudflared)) psi.EnvironmentVariables["PI_MCP_BRIDGE_CLOUDFLARED"] = bundledCloudflared;

        var process = new Process { StartInfo = psi, EnableRaisingEvents = true };
        process.OutputDataReceived += (_, e) => OnLine(e.Data);
        process.ErrorDataReceived += (_, e) => OnLine(e.Data);
        process.Exited += (_, _) =>
        {
            var code = SafeExitCode(process);
            WriteLog($"==== 后台已退出，代码 {code}");
            if (!_stopping) Exited?.Invoke(code);
        };
        process.Start();
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();
        _process = process;
    }

    private void OnLine(string? line)
    {
        if (line == null) return;
        if (line.StartsWith(ReadyPrefix, StringComparison.Ordinal))
        {
            try
            {
                var info = _json.Deserialize<ReadyInfo>(line.Substring(ReadyPrefix.Length));
                if (info != null)
                {
                    Info = info;
                    WriteLog("后台就绪");
                    Ready?.Invoke(info);
                }
            }
            catch (Exception ex)
            {
                WriteLog($"无法解析就绪信息：{ex.Message}");
            }
            return; // 就绪行含面板密钥，不写入日志
        }
        WriteLog(line);
    }

    private void WriteLog(string line)
    {
        lock (_lock)
        {
            _tail.Enqueue(line);
            while (_tail.Count > MaxTail) _tail.Dequeue();
            try
            {
                _log?.WriteLine(line);
            }
            catch (ObjectDisposedException)
            {
            }
        }
    }

    private static int SafeExitCode(Process p)
    {
        try
        {
            return p.ExitCode;
        }
        catch (InvalidOperationException)
        {
            return -1;
        }
    }

    private static void KillTree(int pid)
    {
        try
        {
            using var killer = Process.Start(new ProcessStartInfo("taskkill", $"/pid {pid} /T /F")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
            });
            killer?.WaitForExit(3000);
        }
        catch
        {
        }
    }

    /// <summary>请求后台优雅退出（关闭 stdin），超时后结束整个进程树。</summary>
    public void Stop(TimeSpan timeout)
    {
        var process = _process;
        if (process == null) return;
        _stopping = true;
        try
        {
            if (!process.HasExited)
            {
                try
                {
                    process.StandardInput.Close();
                }
                catch (IOException)
                {
                }
                if (!process.WaitForExit((int)timeout.TotalMilliseconds))
                {
                    KillTree(process.Id);
                    try { if (!process.HasExited) process.Kill(); } catch { }
                }
            }
        }
        catch (InvalidOperationException)
        {
        }
        _process = null;
        process.Dispose();
    }

    public void Dispose()
    {
        Stop(TimeSpan.FromSeconds(5));
        _log?.Dispose();
    }
}
