using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Web.Script.Serialization;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace PiMcpBridge.Desktop;

/// <summary>
/// 主窗口 + 托盘。窗口里用 WebView2 显示后台提供的面板页面；支持英文（默认）与简体中文双向同步。
/// 托盘图标颜色表示状态：绿=运行中，红=有待处理请求，橙=已暂停，灰=后台未运行。
/// </summary>
internal sealed class MainForm : Form
{
    private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string RunValue = "pi-mcp-bridge";

    private readonly WebView2 _web = new() { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.FromArgb(246, 247, 249) };
    private readonly NotifyIcon _tray = new();
    private readonly ToolStripMenuItem _openItem = new();
    private readonly ToolStripMenuItem _pauseItem = new();
    private readonly ToolStripMenuItem _autostartItem = new();
    private readonly ToolStripMenuItem _closeMenu = new();
    private readonly ToolStripMenuItem _closeAskItem = new() { Tag = CloseAction.Ask };
    private readonly ToolStripMenuItem _closeTrayItem = new() { Tag = CloseAction.Tray };
    private readonly ToolStripMenuItem _closeExitItem = new() { Tag = CloseAction.Exit };
    private readonly ToolStripMenuItem _langMenu = new();
    private readonly ToolStripMenuItem _langEnItem = new("English") { Tag = "en" };
    private readonly ToolStripMenuItem _langZhItem = new("简体中文") { Tag = "zh" };
    private readonly ToolStripMenuItem _restartItem = new();
    private readonly ToolStripMenuItem _logItem = new();
    private readonly ToolStripMenuItem _configItem = new();
    private readonly ToolStripMenuItem _exitItem = new();
    private readonly DesktopSettings _settings = DesktopSettings.Load();
    private bool _trayHintShown;
    private readonly Backend _backend = new();
    private readonly HttpClient _http = new() { Timeout = TimeSpan.FromSeconds(3) };
    private readonly JavaScriptSerializer _json = new();
    private readonly System.Windows.Forms.Timer _poll = new() { Interval = 2000 };
    private readonly EventWaitHandle _showEvent = new(false, EventResetMode.AutoReset, Program.ShowEventName);
    private readonly bool _startHidden;
    private bool _exiting;
    private bool _webReady;
    private bool _paused;
    private int _lastPending;
    private string _lastTunnel = "";
    private TrayState _state = TrayState.Starting;

    private bool Zh => string.Equals(_settings.Language, "zh", StringComparison.OrdinalIgnoreCase);
    private string L(string en, string zh) => Zh ? zh : en;

    public MainForm(bool startHidden)
    {
        _startHidden = startHidden;
        Text = "pi-mcp-bridge";
        Icon = Icons.AppIcon();
        MinimumSize = new Size(760, 520);
        StartPosition = FormStartPosition.CenterScreen;
        Size = new Size(1100, 760);
        Controls.Add(_web);

        var menu = new ContextMenuStrip();
        _openItem.Click += (_, _) => ShowWindow();
        menu.Items.Add(_openItem);
        menu.Items.Add(new ToolStripSeparator());
        _pauseItem.Click += async (_, _) => await TogglePause();
        menu.Items.Add(_pauseItem);
        _autostartItem.Checked = AutostartEnabled();
        _autostartItem.Click += (_, _) => SetAutostart(!_autostartItem.Checked);
        menu.Items.Add(_autostartItem);

        foreach (var item in new[] { _closeAskItem, _closeTrayItem, _closeExitItem })
        {
            item.Click += (_, _) => SetCloseAction((CloseAction)item.Tag!);
            _closeMenu.DropDownItems.Add(item);
        }
        menu.Items.Add(_closeMenu);

        foreach (var item in new[] { _langEnItem, _langZhItem })
        {
            item.Click += async (_, _) => await SetLanguage((string)item.Tag!);
            _langMenu.DropDownItems.Add(item);
        }
        menu.Items.Add(_langMenu);

        menu.Items.Add(new ToolStripSeparator());
        _restartItem.Click += (_, _) => RestartBackend();
        menu.Items.Add(_restartItem);
        _logItem.Click += (_, _) => OpenPath(_backend.LogPath);
        menu.Items.Add(_logItem);
        _configItem.Click += (_, _) => OpenPath(Path.Combine(Backend.DataDir, "config.json"));
        menu.Items.Add(_configItem);
        menu.Items.Add(new ToolStripSeparator());
        _exitItem.Click += (_, _) => ExitApp();
        menu.Items.Add(_exitItem);

        _tray.ContextMenuStrip = menu;
        _tray.Icon = Icons.For(TrayState.Starting, 32);
        _tray.Visible = true;
        _tray.MouseClick += (_, e) =>
        {
            if (e.Button == MouseButtons.Left) ShowWindow();
        };
        _tray.BalloonTipClicked += (_, _) => ShowWindow();

        ApplyLanguage();
        UpdateCloseMenu();

        _backend.Ready += info => BeginInvoke((Action)(() => OnBackendReady(info)));
        _backend.Exited += code => BeginInvoke((Action)(() => OnBackendExited(code)));
        _poll.Tick += async (_, _) => await Poll();

        // 第二次启动 exe 时显示已有窗口。
        ThreadPool.RegisterWaitForSingleObject(_showEvent, (_, _) => BeginInvoke((Action)ShowWindow), null, Timeout.Infinite, false);
    }

    private void ApplyLanguage()
    {
        _openItem.Text = L("Open panel", "打开面板");
        _pauseItem.Text = _paused ? L("Resume remote access", "恢复远程访问") : L("Pause remote access", "暂停远程访问");
        _autostartItem.Text = L("Start with Windows", "开机自启");
        _closeMenu.Text = L("When closing window", "关闭窗口时");
        _closeAskItem.Text = L("Ask every time", "每次询问");
        _closeTrayItem.Text = L("Minimize to tray", "最小化到托盘");
        _closeExitItem.Text = L("Exit app", "退出程序");
        _langMenu.Text = L("Language", "语言");
        _langEnItem.Checked = !Zh;
        _langZhItem.Checked = Zh;
        _restartItem.Text = L("Restart background service", "重启后台服务");
        _logItem.Text = L("Open log file", "打开日志");
        _configItem.Text = L("Open config file", "打开配置文件");
        _exitItem.Text = L("Exit pi-mcp-bridge", "退出 pi-mcp-bridge");

        var stateText = _state switch
        {
            TrayState.Starting => L("Starting", "启动中"),
            TrayState.Running => L("Running", "运行中"),
            TrayState.Paused => L("Remote access paused", "已暂停远程访问"),
            TrayState.Pending => L($"{_lastPending} pending", $"{_lastPending} 个请求等待确认"),
            _ => L("Backend stopped", "后台未运行"),
        };
        SetTrayTip(stateText);
    }

    private Task PostJson(string url, object payload)
    {
        var content = new StringContent(_json.Serialize(payload), Encoding.UTF8, "application/json");
        return _http.PostAsync(url, content);
    }

    private async Task SetLanguage(string lang)
    {
        var normalized = string.Equals(lang, "zh", StringComparison.OrdinalIgnoreCase) ? "zh" : "en";
        if (!string.Equals(_settings.Language, normalized, StringComparison.OrdinalIgnoreCase))
        {
            _settings.Language = normalized;
            _settings.Save();
            ApplyLanguage();
        }
        if (_backend.Info == null) return;
        try
        {
            await PostJson($"http://127.0.0.1:{_backend.Info.UiPort}/api/language", new { language = normalized });
            if (_webReady) _web.CoreWebView2.PostWebMessageAsJson("{\"type\":\"refresh\"}");
        }
        catch (HttpRequestException)
        {
        }
    }

    protected override void SetVisibleCore(bool value)
    {
        // 带 --minimized 启动时只显示托盘图标。
        if (_startHidden && !IsHandleCreated)
        {
            CreateHandle();
            value = false;
        }
        base.SetVisibleCore(value);
    }

    protected override async void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        await InitWebView();
        StartBackend();
    }

    private async Task InitWebView()
    {
        try
        {
            var userData = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "pi-mcp-bridge", "WebView2");
            var env = await CoreWebView2Environment.CreateAsync(null, userData);
            await _web.EnsureCoreWebView2Async(env);
            var core = _web.CoreWebView2;
            core.Settings.AreDevToolsEnabled = Debugger.IsAttached;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.IsZoomControlEnabled = true;
            core.WebMessageReceived += OnWebMessage;
            core.NavigationStarting += OnNavigationStarting;
            core.NewWindowRequested += (_, e) =>
            {
                e.Handled = true;
                OpenExternal(e.Uri);
            };
            _webReady = true;
            ShowMessage(L("Starting background service…", "正在启动后台服务…"), "");
        }
        catch (WebView2RuntimeNotFoundException)
        {
            MessageBox.Show(
                this,
                L(
                    "Microsoft Edge WebView2 Runtime is not installed on this PC. Install it from https://go.microsoft.com/fwlink/p/?LinkId=2124703 and try again.",
                    "这台电脑没有安装 Microsoft Edge WebView2 运行时。请从 https://go.microsoft.com/fwlink/p/?LinkId=2124703 安装后重试。"
                ),
                "pi-mcp-bridge",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error
            );
        }
    }

    private void StartBackend()
    {
        try
        {
            _backend.Start();
            SetState(TrayState.Starting, L("Starting", "启动中"));
        }
        catch (Exception ex)
        {
            SetState(TrayState.Error, L("Backend stopped", "后台未运行"));
            ShowMessage(L("Failed to start background service", "无法启动后台服务"), ex.Message);
            ShowWindow();
        }
    }

    private void RestartBackend()
    {
        _poll.Stop();
        _backend.Stop(TimeSpan.FromSeconds(5));
        ShowMessage(L("Restarting background service…", "正在重启后台服务…"), "");
        StartBackend();
    }

    private void OnBackendReady(ReadyInfo info)
    {
        _http.DefaultRequestHeaders.Remove("x-pb-key");
        _http.DefaultRequestHeaders.Add("x-pb-key", info.UiKey);
        if (_webReady) _web.CoreWebView2.Navigate(info.PanelUrl);
        SetState(TrayState.Running, L("Running", "运行中"));
        _poll.Start();
    }

    private void OnBackendExited(int code)
    {
        _poll.Stop();
        SetState(TrayState.Error, L("Backend exited", "后台已退出"));
        ShowMessage(L($"Background service exited (code {code})", $"后台服务已退出（代码 {code}）"), _backend.Tail());
        _tray.ShowBalloonTip(
            8000,
            L("pi-mcp-bridge backend exited", "pi-mcp-bridge 后台已退出"),
            L("Remote clients cannot connect right now. Right-click the tray icon to restart.", "远程客户端暂时无法访问。右键托盘图标选择“重启后台服务”。"),
            ToolTipIcon.Error
        );
    }

    private static string GetStr(Dictionary<string, object> map, string key) =>
        map.TryGetValue(key, out var v) && v != null ? Convert.ToString(v) ?? "" : "";

    private static int GetInt(Dictionary<string, object> map, string key) =>
        map.TryGetValue(key, out var v) && v != null ? Convert.ToInt32(v) : 0;

    private static bool GetBool(Dictionary<string, object> map, string key) =>
        map.TryGetValue(key, out var v) && v is bool b && b;

    private async Task Poll()
    {
        if (_backend.Info == null) return;
        try
        {
            var raw = await _http.GetStringAsync($"http://127.0.0.1:{_backend.Info.UiPort}/api/summary");
            if (_json.DeserializeObject(raw) is not Dictionary<string, object> s) return;
            var lang = GetStr(s, "language");
            if ((lang == "en" || lang == "zh") && !string.Equals(lang, _settings.Language, StringComparison.OrdinalIgnoreCase))
            {
                _settings.Language = lang;
                _settings.Save();
                ApplyLanguage();
            }

            _paused = GetBool(s, "paused");
            var pending = GetInt(s, "pendingApprovals") + GetInt(s, "pendingAuth");
            _pauseItem.Text = _paused ? L("Resume remote access", "恢复远程访问") : L("Pause remote access", "暂停远程访问");
            if (pending > 0) SetState(TrayState.Pending, L($"{pending} pending", $"{pending} 个请求等待确认"));
            else if (_paused) SetState(TrayState.Paused, L("Remote access paused", "已暂停远程访问"));
            else SetState(TrayState.Running, L("Running", "运行中"));

            if (pending > _lastPending)
            {
                var auth = GetInt(s, "pendingAuth");
                _tray.ShowBalloonTip(
                    10000,
                    auth > 0 ? L("New client connection request", "有客户端请求连接") : L("Remote agent requests approval", "远程 Agent 请求确认"),
                    L("Click to open pi-mcp-bridge. Unhandled requests are auto-denied on timeout.", "点击这里打开 pi-mcp-bridge 处理。超时未处理会自动拒绝。"),
                    ToolTipIcon.Info
                );
                if (!Visible || WindowState == FormWindowState.Minimized) FlashTaskbar();
            }
            _lastPending = pending;

            var tunnel = GetStr(s, "tunnel");
            if (tunnel != _lastTunnel)
            {
                if (tunnel == "error")
                {
                    var errText = GetStr(s, "tunnelError");
                    _tray.ShowBalloonTip(
                        8000,
                        L("pi-mcp-bridge tunnel disconnected", "pi-mcp-bridge 隧道未连接"),
                        string.IsNullOrEmpty(errText) ? L("Remote clients cannot connect right now. Open the Connect tab for details.", "远程客户端暂时无法访问。打开 pi-mcp-bridge 的“连接”页查看。") : errText,
                        ToolTipIcon.Warning
                    );
                }
                else if (tunnel == "connected" && _lastTunnel == "error")
                {
                    _tray.ShowBalloonTip(5000, L("pi-mcp-bridge tunnel restored", "pi-mcp-bridge 隧道已恢复"), GetStr(s, "publicUrl"), ToolTipIcon.Info);
                }
                _lastTunnel = tunnel;
            }
        }
        catch (HttpRequestException)
        {
        }
        catch (TaskCanceledException)
        {
        }
    }

    private async Task TogglePause()
    {
        if (_backend.Info == null) return;
        try
        {
            await PostJson($"http://127.0.0.1:{_backend.Info.UiPort}/api/pause", new { paused = !_paused });
            await Poll();
            if (_webReady) _web.CoreWebView2.PostWebMessageAsJson("{\"type\":\"refresh\"}");
        }
        catch (HttpRequestException)
        {
        }
    }

    private void SetState(TrayState state, string text)
    {
        if (_state != state)
        {
            _state = state;
            _tray.Icon = Icons.For(state, 32);
        }
        SetTrayTip(text);
    }

    private void SetTrayTip(string text)
    {
        var tip = $"pi-mcp-bridge · {text}";
        _tray.Text = tip.Length > 63 ? tip.Substring(0, 63) : tip;
    }

    private void OnWebMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        Dictionary<string, object>? msg;
        try
        {
            msg = _json.DeserializeObject(e.WebMessageAsJson) as Dictionary<string, object>;
        }
        catch
        {
            return;
        }
        if (msg == null) return;
        var type = GetStr(msg, "type");
        if (type != "pickFolder" && type != "pickFile") return;
        var id = GetStr(msg, "id");
        string path = "";
        if (type == "pickFolder")
        {
            var title = GetStr(msg, "title");
            using var dialog = new FolderBrowserDialog
            {
                Description = string.IsNullOrEmpty(title) ? L("Select a folder to expose to remote agents", "选择要开放给远程 Agent 的文件夹") : title,
                ShowNewFolderButton = true,
            };
            if (dialog.ShowDialog(this) == DialogResult.OK) path = dialog.SelectedPath;
        }
        else
        {
            var filter = GetStr(msg, "filter");
            using var dialog = new OpenFileDialog
            {
                Title = L("Select MCP config file", "选择 MCP 配置文件"),
                Filter = string.IsNullOrEmpty(filter) ? L("All files|*.*", "所有文件|*.*") : filter,
                CheckFileExists = true,
            };
            if (dialog.ShowDialog(this) == DialogResult.OK) path = dialog.FileName;
        }
        var reply = new Dictionary<string, object> { ["type"] = "pickFolderResult", ["id"] = id, ["path"] = path };
        _web.CoreWebView2.PostWebMessageAsJson(_json.Serialize(reply));
    }

    /// <summary>窗口里只允许显示本机面板；其他链接交给默认浏览器。</summary>
    private void OnNavigationStarting(object? sender, CoreWebView2NavigationStartingEventArgs e)
    {
        if (e.Uri.StartsWith("data:", StringComparison.Ordinal) || e.Uri == "about:blank") return;
        var info = _backend.Info;
        if (info != null && Uri.TryCreate(e.Uri, UriKind.Absolute, out var uri) && uri.Host == "127.0.0.1" && uri.Port == info.UiPort) return;
        e.Cancel = true;
        OpenExternal(e.Uri);
    }

    private void ShowMessage(string title, string detail)
    {
        if (!_webReady) return;
        static string Esc(string s) => WebUtility.HtmlEncode(s);
        var tip = L("Right-click the tray icon to restart the background service or open logs.", "右键托盘图标可以重启后台服务或打开日志。");
        var html = $$"""
            <!doctype html><html><head><meta charset="utf-8"><style>
            body{font:14px/1.6 "Segoe UI","Microsoft YaHei",sans-serif;background:#f6f7f9;color:#1f2328;margin:0;padding:48px}
            h2{font-size:18px;margin:0 0 12px}pre{background:#fff;border:1px solid #d8dee4;border-radius:8px;padding:12px;white-space:pre-wrap;word-break:break-all;font:12px Consolas,monospace;max-height:60vh;overflow:auto}
            p{color:#6e7781}</style></head><body><h2>{{Esc(title)}}</h2>
            {{(string.IsNullOrWhiteSpace(detail) ? "" : $"<pre>{Esc(detail)}</pre><p>{Esc(tip)}</p>")}}
            </body></html>
            """;
        _web.CoreWebView2.NavigateToString(html);
    }

    private void ShowWindow()
    {
        if (!Visible) Show();
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Activate();
        BringToFront();
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (!_exiting && e.CloseReason == CloseReason.UserClosing)
        {
            var action = _settings.CloseAction;
            if (action == CloseAction.Ask) action = AskCloseAction();
            if (action == CloseAction.Exit)
            {
                e.Cancel = true;
                BeginInvoke((Action)ExitApp);
                return;
            }
            e.Cancel = true;
            if (action == CloseAction.Tray)
            {
                Hide();
                if (!_trayHintShown)
                {
                    _trayHintShown = true;
                    _tray.ShowBalloonTip(
                        4000,
                        L("pi-mcp-bridge is still running", "pi-mcp-bridge 仍在后台运行"),
                        L("Remote clients can continue connecting. Click the tray icon to reopen, or right-click to exit.", "远程客户端可以继续访问。点击托盘图标打开窗口，右键可以退出。"),
                        ToolTipIcon.Info
                    );
                }
            }
            return;
        }
        base.OnFormClosing(e);
    }

    /// <summary>询问关闭窗口时的行为；返回 Ask 表示取消关闭。</summary>
    private CloseAction AskCloseAction()
    {
        using var dlg = new Form
        {
            Text = "pi-mcp-bridge",
            Icon = Icons.AppIcon(),
            FormBorderStyle = FormBorderStyle.FixedDialog,
            StartPosition = FormStartPosition.CenterParent,
            MaximizeBox = false,
            MinimizeBox = false,
            ShowInTaskbar = false,
            AutoScaleMode = AutoScaleMode.Dpi,
            ClientSize = new Size(440, 180),
            Font = new Font("Segoe UI", 9.5f),
        };
        var heading = new Label
        {
            Text = L("Close window", "关闭窗口"),
            Font = new Font("Segoe UI", 12f, FontStyle.Bold),
            Location = new Point(20, 16),
            AutoSize = true,
        };
        var body = new Label
        {
            Text = L(
                "Minimizing to tray keeps pi-mcp-bridge running in the background so remote clients stay connected.\nExiting closes the tunnel and stops remote access.",
                "最小化到托盘后，pi-mcp-bridge 继续在后台运行，远程客户端可以继续访问这台电脑。\n退出则会断开隧道，远程客户端无法访问。"
            ),
            Location = new Point(20, 48),
            Size = new Size(400, 52),
        };
        var remember = new CheckBox
        {
            Text = L("Remember my choice (changeable in tray menu)", "记住我的选择（可在托盘菜单中修改）"),
            Location = new Point(20, 106),
            AutoSize = true,
        };
        CloseAction chosen = CloseAction.Ask;
        var trayBtn = new Button { Text = L("Minimize to tray", "最小化到托盘"), Location = new Point(120, 138), Size = new Size(118, 28) };
        var exitBtn = new Button { Text = L("Exit app", "退出程序"), Location = new Point(246, 138), Size = new Size(92, 28) };
        var cancelBtn = new Button { Text = L("Cancel", "取消"), Location = new Point(346, 138), Size = new Size(74, 28), DialogResult = DialogResult.Cancel };
        trayBtn.Click += (_, _) => { chosen = CloseAction.Tray; dlg.DialogResult = DialogResult.OK; dlg.Close(); };
        exitBtn.Click += (_, _) => { chosen = CloseAction.Exit; dlg.DialogResult = DialogResult.OK; dlg.Close(); };
        dlg.AcceptButton = trayBtn;
        dlg.CancelButton = cancelBtn;
        dlg.Controls.AddRange(new Control[] { heading, body, remember, trayBtn, exitBtn, cancelBtn });
        if (dlg.ShowDialog(this) != DialogResult.OK || chosen == CloseAction.Ask) return CloseAction.Ask;
        if (remember.Checked)
        {
            _settings.CloseAction = chosen;
            _settings.Save();
            UpdateCloseMenu();
        }
        return chosen;
    }

    private void SetCloseAction(CloseAction action)
    {
        _settings.CloseAction = action;
        _settings.Save();
        UpdateCloseMenu();
    }

    private void UpdateCloseMenu()
    {
        foreach (ToolStripMenuItem item in _closeMenu.DropDownItems)
        {
            item.Checked = item.Tag is CloseAction a && a == _settings.CloseAction;
        }
    }

    private void ExitApp()
    {
        _exiting = true;
        _poll.Stop();
        _tray.Visible = false;
        Cursor = Cursors.WaitCursor;
        _backend.Dispose();
        Close();
        Application.Exit();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _tray.Dispose();
            _poll.Dispose();
            _http.Dispose();
            _showEvent.Dispose();
            _backend.Dispose();
        }
        base.Dispose(disposing);
    }

    private static bool AutostartEnabled()
    {
        using var key = Registry.CurrentUser.OpenSubKey(RunKey);
        return key?.GetValue(RunValue) is string;
    }

    private void SetAutostart(bool enable)
    {
        using var key = Registry.CurrentUser.CreateSubKey(RunKey);
        if (enable) key.SetValue(RunValue, $"\"{Application.ExecutablePath}\" --minimized");
        else key.DeleteValue(RunValue, false);
        _autostartItem.Checked = AutostartEnabled();
    }

    private static void OpenPath(string path)
    {
        if (File.Exists(path)) Process.Start(new ProcessStartInfo(path) { UseShellExecute = true });
    }

    private static void OpenExternal(string url)
    {
        if (Uri.TryCreate(url, UriKind.Absolute, out var uri) && (uri.Scheme == Uri.UriSchemeHttps || uri.Scheme == Uri.UriSchemeHttp))
        {
            Process.Start(new ProcessStartInfo(uri.ToString()) { UseShellExecute = true });
        }
    }

    private void FlashTaskbar()
    {
        var info = new NativeMethods.FLASHWINFO
        {
            cbSize = (uint)System.Runtime.InteropServices.Marshal.SizeOf(typeof(NativeMethods.FLASHWINFO)),
            hwnd = Handle,
            dwFlags = 0x3 | 0xC, // FLASHW_ALL | FLASHW_TIMERNOFG
            uCount = 5,
        };
        NativeMethods.FlashWindowEx(ref info);
    }
}

internal static class NativeMethods
{
    [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
    public struct FLASHWINFO
    {
        public uint cbSize;
        public IntPtr hwnd;
        public uint dwFlags;
        public uint uCount;
        public uint dwTimeout;
    }

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    public static extern bool FlashWindowEx(ref FLASHWINFO pwfi);
}
