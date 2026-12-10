using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.IO.Pipes;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace YmPanLocal
{
    internal static class NativeWin32
    {
        public const int WM_NCCALCSIZE = 0x0083;
        public const int WM_NCLBUTTONDOWN = 0x00A1;
        public const int WM_GETMINMAXINFO = 0x0024;
        public const int WM_SIZE = 0x0005;

        public const int HTCAPTION = 2;
        public const int HTLEFT = 10;
        public const int HTRIGHT = 11;
        public const int HTTOP = 12;
        public const int HTTOPLEFT = 13;
        public const int HTTOPRIGHT = 14;
        public const int HTBOTTOM = 15;
        public const int HTBOTTOMLEFT = 16;
        public const int HTBOTTOMRIGHT = 17;

        public const int SM_CXSIZEFRAME = 32;
        public const int SM_CYSIZEFRAME = 33;
        public const int SM_CXPADDEDBORDER = 92;

        public const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
        public const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
        public const int DWMWA_BORDER_COLOR = 34;
        public const int DWMWCP_ROUND = 2;

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct NCCALCSIZE_PARAMS
        {
            public RECT rgrc0;
            public RECT rgrc1;
            public RECT rgrc2;
            public IntPtr lppos;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MARGINS
        {
            public int cxLeftWidth;
            public int cxRightWidth;
            public int cyTopHeight;
            public int cyBottomHeight;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool SetDllDirectory(string lpPathName);

        [DllImport("user32.dll")]
        public static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        public static extern IntPtr SendMessage(IntPtr hWnd, int Msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern int GetSystemMetrics(int nIndex);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("dwmapi.dll")]
        public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        [DllImport("dwmapi.dll")]
        public static extern int DwmExtendFrameIntoClientArea(IntPtr hWnd, ref MARGINS pMarInset);

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        public static void ApplyDarkFramelessDwm(IntPtr handle)
        {
            try
            {
                int dark = 1;
                DwmSetWindowAttribute(handle, DWMWA_USE_IMMERSIVE_DARK_MODE, ref dark, sizeof(int));

                int corner = DWMWCP_ROUND;
                DwmSetWindowAttribute(handle, DWMWA_WINDOW_CORNER_PREFERENCE, ref corner, sizeof(int));

                // COLORREF is 0x00BBGGRR -> #262626
                int borderColor = 0x00262626;
                DwmSetWindowAttribute(handle, DWMWA_BORDER_COLOR, ref borderColor, sizeof(int));

                // 1px bottom margin keeps native DWM drop shadow on Win10/11 frameless windows
                var margins = new MARGINS { cxLeftWidth = 0, cxRightWidth = 0, cyTopHeight = 0, cyBottomHeight = 1 };
                DwmExtendFrameIntoClientArea(handle, ref margins);
            }
            catch { }
        }
    }

    internal static class JobObjectHelper
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr hJob, int infoType, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        private const int JobObjectExtendedLimitInformation = 9;
        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        private static IntPtr _jobHandle = IntPtr.Zero;

        public static void Attach(Process proc)
        {
            try
            {
                if (_jobHandle == IntPtr.Zero)
                {
                    _jobHandle = CreateJobObject(IntPtr.Zero, null);
                    if (_jobHandle == IntPtr.Zero) return;

                    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                    int len = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                    IntPtr ptr = Marshal.AllocHGlobal(len);
                    try
                    {
                        Marshal.StructureToPtr(info, ptr, false);
                        SetInformationJobObject(_jobHandle, JobObjectExtendedLimitInformation, ptr, (uint)len);
                    }
                    finally
                    {
                        Marshal.FreeHGlobal(ptr);
                    }
                }
                AssignProcessToJobObject(_jobHandle, proc.Handle);
            }
            catch { }
        }

        public static void Dispose()
        {
            if (_jobHandle != IntPtr.Zero)
            {
                CloseHandle(_jobHandle);
                _jobHandle = IntPtr.Zero;
            }
        }
    }

    internal static class BundleHelper
    {
        public static string LocalRoot
        {
            get
            {
                string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                return Path.Combine(localAppData, "CloudPan-Direct");
            }
        }

        public static string DataDir
        {
            get
            {
                string besideExe = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "data");
                if (Directory.Exists(besideExe) && File.Exists(Path.Combine(besideExe, "creds.json")))
                {
                    return besideExe;
                }
                string dir = Path.Combine(LocalRoot, "data");
                Directory.CreateDirectory(dir);
                try
                {
                    string targetCreds = Path.Combine(dir, "creds.json");
                    if (!File.Exists(targetCreds))
                    {
                        string oldData = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "YM-Pan-Local", "data");
                        string oldCreds = Path.Combine(oldData, "creds.json");
                        if (File.Exists(oldCreds)) File.Copy(oldCreds, targetCreds, false);
                        string oldHist = Path.Combine(oldData, "history.json");
                        if (File.Exists(oldHist) && !File.Exists(Path.Combine(dir, "history.json")))
                        {
                            File.Copy(oldHist, Path.Combine(dir, "history.json"), false);
                        }
                    }
                }
                catch { }
                return dir;
            }
        }

        public static string WebView2UserDataDir
        {
            get
            {
                string dir = Path.Combine(LocalRoot, "webview2_data");
                Directory.CreateDirectory(dir);
                return dir;
            }
        }

        private static string ReadEmbeddedText(string resourceName)
        {
            var asm = Assembly.GetExecutingAssembly();
            using (var stream = asm.GetManifestResourceStream(resourceName))
            {
                if (stream == null) return "";
                using (var reader = new StreamReader(stream, Encoding.UTF8))
                {
                    return reader.ReadToEnd().Trim();
                }
            }
        }

        public static string GetBuildId()
        {
            string id = ReadEmbeddedText("build_id.txt");
            return string.IsNullOrEmpty(id) ? "default" : id;
        }

        public static string EnsureAppExtracted()
        {
            string buildId = GetBuildId();
            string appDir = Path.Combine(LocalRoot, "app", buildId);
            string marker = Path.Combine(appDir, ".extracted");
            if (File.Exists(marker) && File.Exists(Path.Combine(appDir, "server.mjs")))
            {
                return appDir;
            }

            var asm = Assembly.GetExecutingAssembly();
            using (var stream = asm.GetManifestResourceStream("app.zip"))
            {
                if (stream == null)
                {
                    if (File.Exists(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "server.mjs")))
                    {
                        return AppDomain.CurrentDomain.BaseDirectory;
                    }
                    throw new InvalidOperationException("内置应用资源 app.zip 缺失");
                }

                string tmpDir = appDir + ".tmp." + Process.GetCurrentProcess().Id;
                if (Directory.Exists(tmpDir)) Directory.Delete(tmpDir, true);
                Directory.CreateDirectory(tmpDir);

                using (var archive = new ZipArchive(stream, ZipArchiveMode.Read))
                {
                    foreach (var entry in archive.Entries)
                    {
                        string rel = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                        if (string.IsNullOrEmpty(entry.Name))
                        {
                            Directory.CreateDirectory(Path.Combine(tmpDir, rel));
                            continue;
                        }
                        string destPath = Path.Combine(tmpDir, rel);
                        Directory.CreateDirectory(Path.GetDirectoryName(destPath));
                        using (var es = entry.Open())
                        using (var fs = File.Create(destPath))
                        {
                            es.CopyTo(fs);
                        }
                    }
                }
                File.WriteAllText(Path.Combine(tmpDir, ".extracted"), buildId, Encoding.UTF8);

                if (Directory.Exists(appDir))
                {
                    try { Directory.Delete(appDir, true); } catch { }
                }
                if (!Directory.Exists(appDir))
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(appDir));
                    Directory.Move(tmpDir, appDir);
                }
                else
                {
                    try { Directory.Delete(tmpDir, true); } catch { }
                }
            }

            try
            {
                string parent = Path.Combine(LocalRoot, "app");
                foreach (string d in Directory.GetDirectories(parent))
                {
                    if (!string.Equals(d, appDir, StringComparison.OrdinalIgnoreCase))
                    {
                        try { Directory.Delete(d, true); } catch { }
                    }
                }
            }
            catch { }

            return appDir;
        }

        public static void RegisterWebView2Resolver(string appDir)
        {
            string wvDir = Path.Combine(appDir, "webview2");
            if (!Directory.Exists(wvDir)) return;

            try { NativeWin32.SetDllDirectory(wvDir); } catch { }

            AppDomain.CurrentDomain.AssemblyResolve += (sender, args) =>
            {
                try
                {
                    string name = new AssemblyName(args.Name).Name + ".dll";
                    string candidate = Path.Combine(wvDir, name);
                    if (File.Exists(candidate))
                    {
                        return Assembly.LoadFrom(candidate);
                    }
                }
                catch { }
                return null;
            };
        }

        private static bool IsNodeVersionOk(string nodeExe)
        {
            if (string.IsNullOrEmpty(nodeExe) || !File.Exists(nodeExe)) return false;
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = nodeExe,
                    Arguments = "-v",
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                };
                using (var p = Process.Start(psi))
                {
                    if (p == null) return false;
                    string ver = p.StandardOutput.ReadToEnd().Trim();
                    p.WaitForExit(2000);
                    var m = Regex.Match(ver, @"^v(\d+)\.");
                    int major;
                    return m.Success && int.TryParse(m.Groups[1].Value, out major) && major >= 20;
                }
            }
            catch
            {
                return false;
            }
        }

        private static string FindSystemNode()
        {
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string part in pathEnv.Split(';'))
            {
                string dir = part.Trim().Trim('"');
                if (string.IsNullOrEmpty(dir)) continue;
                try
                {
                    string candidate = Path.Combine(dir, "node.exe");
                    if (IsNodeVersionOk(candidate)) return candidate;
                }
                catch { }
            }

            string pf = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
            if (IsNodeVersionOk(pf)) return pf;
            return null;
        }

        public static string ResolveOrExtractNode(NotifyIcon tray)
        {
            string sysNode = FindSystemNode();
            if (!string.IsNullOrEmpty(sysNode)) return sysNode;

            string nodeTag = ReadEmbeddedText("node_ver.txt");
            if (string.IsNullOrEmpty(nodeTag)) nodeTag = "bundled";

            string rtDir = Path.Combine(LocalRoot, "runtime", nodeTag);
            string targetNode = Path.Combine(rtDir, "node.exe");
            string readyFlag = Path.Combine(rtDir, ".ready");
            if (File.Exists(readyFlag) && File.Exists(targetNode))
            {
                return targetNode;
            }

            var asm = Assembly.GetExecutingAssembly();
            using (var res = asm.GetManifestResourceStream("node.exe.gz"))
            {
                if (res == null) return null;
                if (tray != null)
                {
                    tray.ShowBalloonTip(2500, "云盘直下盒", "首次运行正在初始化内置运行环境，请稍候 1-2 秒…", ToolTipIcon.Info);
                }

                Directory.CreateDirectory(rtDir);
                string tmpFile = targetNode + ".tmp." + Process.GetCurrentProcess().Id;
                using (var gz = new GZipStream(res, CompressionMode.Decompress))
                using (var fs = File.Create(tmpFile))
                {
                    gz.CopyTo(fs);
                }
                if (File.Exists(targetNode))
                {
                    try { File.Delete(targetNode); } catch { }
                }
                if (!File.Exists(targetNode))
                {
                    File.Move(tmpFile, targetNode);
                }
                else
                {
                    try { File.Delete(tmpFile); } catch { }
                }
                File.WriteAllText(readyFlag, nodeTag, Encoding.UTF8);
                return targetNode;
            }
        }
    }

    internal sealed class FramelessWebForm : Form
    {
        private readonly string _initialUrl;
        private readonly string _baseOrigin;
        private readonly bool _hideOnClose;
        private readonly Action<string> _onOpenSecondary;
        private readonly Action _onHiddenToTray;
        private WebView2 _webView;
        private bool _forceRealClose;

        public FramelessWebForm(
            string title,
            string url,
            string baseOrigin,
            Size initialSize,
            bool hideOnClose,
            Icon appIcon,
            Action<string> onOpenSecondary,
            Action onHiddenToTray)
        {
            _initialUrl = url;
            _baseOrigin = baseOrigin;
            _hideOnClose = hideOnClose;
            _onOpenSecondary = onOpenSecondary;
            _onHiddenToTray = onHiddenToTray;

            Text = title;
            Icon = appIcon;
            StartPosition = FormStartPosition.CenterScreen;
            Size = initialSize;
            MinimumSize = new Size(680, 520);
            BackColor = Color.FromArgb(10, 10, 10);
            FormBorderStyle = FormBorderStyle.Sizable;
            ControlBox = true;
            MinimizeBox = true;
            MaximizeBox = true;
            Padding = new Padding(1);

            _webView = new WebView2
            {
                Dock = DockStyle.Fill,
                DefaultBackgroundColor = Color.FromArgb(10, 10, 10)
            };
            Controls.Add(_webView);

            HandleCreated += (s, e) => NativeWin32.ApplyDarkFramelessDwm(Handle);
            Load += async (s, e) => await InitWebViewAsync();
            SizeChanged += (s, e) => PushWindowState();
            FormClosing += (s, e) =>
            {
                if (_hideOnClose && !_forceRealClose && e.CloseReason == CloseReason.UserClosing)
                {
                    e.Cancel = true;
                    Hide();
                    if (_onHiddenToTray != null) _onHiddenToTray();
                }
            };
        }

        public void ForceClose()
        {
            _forceRealClose = true;
            try { Close(); } catch { }
        }

        public void NavigateTo(string url)
        {
            try
            {
                if (_webView != null && _webView.CoreWebView2 != null)
                {
                    _webView.CoreWebView2.Navigate(url);
                }
            }
            catch { }
        }

        public void BringToFrontAndShow()
        {
            if (!Visible) Show();
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
            NativeWin32.SetForegroundWindow(Handle);
        }

        private async System.Threading.Tasks.Task InitWebViewAsync()
        {
            try
            {
                var env = await CoreWebView2Environment.CreateAsync(null, BundleHelper.WebView2UserDataDir);
                await _webView.EnsureCoreWebView2Async(env);
                var core = _webView.CoreWebView2;
                core.Settings.IsStatusBarEnabled = false;
                core.Settings.AreDefaultContextMenusEnabled = true;
                core.Settings.AreDevToolsEnabled = true;

                core.WebMessageReceived += OnWebMessageReceived;
                core.NewWindowRequested += OnNewWindowRequested;
                core.NavigationCompleted += (s, e) => PushWindowState();
                core.Navigate(_initialUrl);
            }
            catch
            {
                // Fallback to default browser if WebView2 runtime is missing
                try { Process.Start(new ProcessStartInfo { FileName = _initialUrl, UseShellExecute = true }); } catch { }
                ForceClose();
            }
        }

        private void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            string uri = e.Uri ?? "";
            e.Handled = true;
            if (uri.StartsWith(_baseOrigin + "/cookie", StringComparison.OrdinalIgnoreCase))
            {
                if (_onOpenSecondary != null) _onOpenSecondary(uri);
                return;
            }
            if (uri.StartsWith(_baseOrigin + "/api/creds/export", StringComparison.OrdinalIgnoreCase))
            {
                // Trigger native download inside current WebView2 cleanly
                try { _webView.CoreWebView2.Navigate(uri); } catch { }
                return;
            }
            try { Process.Start(new ProcessStartInfo { FileName = uri, UseShellExecute = true }); } catch { }
        }

        private void OnWebMessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            string raw = e.WebMessageAsJson ?? "";
            if (raw.Contains("\"drag\""))
            {
                NativeWin32.ReleaseCapture();
                NativeWin32.SendMessage(Handle, NativeWin32.WM_NCLBUTTONDOWN, (IntPtr)NativeWin32.HTCAPTION, IntPtr.Zero);
            }
            else if (raw.Contains("\"minimize\""))
            {
                WindowState = FormWindowState.Minimized;
            }
            else if (raw.Contains("\"toggle-maximize\""))
            {
                WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
                PushWindowState();
            }
            else if (raw.Contains("\"close\""))
            {
                Close();
            }
            else if (raw.Contains("\"resize\""))
            {
                var m = Regex.Match(raw, "\"edge\"\\s*:\\s*\"([a-z]+)\"");
                if (m.Success)
                {
                    int ht = MapEdgeToHitTest(m.Groups[1].Value);
                    if (ht != 0)
                    {
                        NativeWin32.ReleaseCapture();
                        NativeWin32.SendMessage(Handle, NativeWin32.WM_NCLBUTTONDOWN, (IntPtr)ht, IntPtr.Zero);
                    }
                }
            }
        }

        private static int MapEdgeToHitTest(string edge)
        {
            switch (edge)
            {
                case "n": return NativeWin32.HTTOP;
                case "s": return NativeWin32.HTBOTTOM;
                case "w": return NativeWin32.HTLEFT;
                case "e": return NativeWin32.HTRIGHT;
                case "nw": return NativeWin32.HTTOPLEFT;
                case "ne": return NativeWin32.HTTOPRIGHT;
                case "sw": return NativeWin32.HTBOTTOMLEFT;
                case "se": return NativeWin32.HTBOTTOMRIGHT;
                default: return 0;
            }
        }

        private void PushWindowState()
        {
            try
            {
                if (_webView != null && _webView.CoreWebView2 != null)
                {
                    bool isMax = WindowState == FormWindowState.Maximized;
                    Padding = isMax ? Padding.Empty : new Padding(1);
                    _webView.CoreWebView2.PostWebMessageAsJson(
                        "{\"type\":\"win-state\",\"maximized\":" + (isMax ? "true" : "false") + "}"
                    );
                }
            }
            catch { }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == NativeWin32.WM_NCCALCSIZE && m.WParam != IntPtr.Zero)
            {
                // Strip the standard white Windows titlebar completely while keeping Aero Snap,
                // native Win11 rounded corners, and DWM drop shadow!
                if (WindowState == FormWindowState.Maximized)
                {
                    var ncp = (NativeWin32.NCCALCSIZE_PARAMS)Marshal.PtrToStructure(m.LParam, typeof(NativeWin32.NCCALCSIZE_PARAMS));
                    int pad = NativeWin32.GetSystemMetrics(NativeWin32.SM_CXPADDEDBORDER);
                    int fx = NativeWin32.GetSystemMetrics(NativeWin32.SM_CXSIZEFRAME) + pad;
                    int fy = NativeWin32.GetSystemMetrics(NativeWin32.SM_CYSIZEFRAME) + pad;
                    ncp.rgrc0.Left += fx;
                    ncp.rgrc0.Right -= fx;
                    ncp.rgrc0.Top += fy;
                    ncp.rgrc0.Bottom -= fy;
                    Marshal.StructureToPtr(ncp, m.LParam, false);
                }
                m.Result = IntPtr.Zero;
                return;
            }
            base.WndProc(ref m);
        }
    }

    internal static class IpcHelper
    {
        public static string PipeNameForBuild(string buildId)
        {
            return "CloudPanDirect_IPC_" + buildId;
        }

        public static bool TrySignalExistingInstance(string buildId, string targetPath)
        {
            try
            {
                using (var client = new NamedPipeClientStream(".", PipeNameForBuild(buildId), PipeDirection.Out))
                {
                    client.Connect(450);
                    using (var sw = new StreamWriter(client, Encoding.UTF8))
                    {
                        sw.WriteLine("SHOW:" + targetPath);
                        sw.Flush();
                    }
                    return true;
                }
            }
            catch
            {
                return false;
            }
        }

        public static int FindFreePort(int preferredPort)
        {
            for (int p = preferredPort; p < preferredPort + 30; p++)
            {
                try
                {
                    var l = new TcpListener(IPAddress.Loopback, p);
                    l.Start();
                    l.Stop();
                    return p;
                }
                catch { }
            }
            return preferredPort;
        }
    }

    internal sealed class TrayAppContext : ApplicationContext
    {
        private readonly string _appDir;
        private readonly string _dataDir;
        private readonly int _port;
        private readonly string _defaultPath;
        private readonly bool _silent;
        private readonly string _appTitle;
        private readonly Icon _appIcon;
        private readonly NotifyIcon _tray;
        private readonly SynchronizationContext _uiSync;
        private string _nodeExe;
        private Process _nodeProc;
        private FramelessWebForm _mainWindow;
        private FramelessWebForm _cookieWindow;
        private bool _exiting;
        private bool _notifiedHide;

        public TrayAppContext(string appDir, int port, string defaultPath, bool silent)
        {
            _appDir = appDir;
            _port = port;
            _defaultPath = defaultPath;
            _silent = silent;
            _appTitle = "云盘直下盒 · CloudPan Direct";
            _dataDir = BundleHelper.DataDir;
            _appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath) ?? SystemIcons.Application;
            _uiSync = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();

            var menu = new ContextMenuStrip();
            var itemMain = new ToolStripMenuItem("打开云盘直下盒", null, (s, e) => OpenMainWindow("/"));
            itemMain.Font = new Font(itemMain.Font, FontStyle.Bold);
            var itemCookie = new ToolStripMenuItem("独立窗口：扫码取 Cookie 工具", null, (s, e) => OpenCookieWindow(BaseUrl + "/cookie"));
            var itemBrowser = new ToolStripMenuItem("在默认浏览器中打开", null, (s, e) => OpenExternalUrl(BaseUrl + _defaultPath));

            menu.Items.Add(itemMain);
            menu.Items.Add(itemCookie);
            menu.Items.Add(itemBrowser);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(new ToolStripMenuItem("打开下载目录", null, (s, e) => OpenDownloadDir()));
            menu.Items.Add(new ToolStripMenuItem("定位本地凭证文件 (creds.json)", null, (s, e) => OpenCredsFile()));
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(new ToolStripMenuItem("重启后台服务", null, (s, e) => RestartNodeServer()));
            menu.Items.Add(new ToolStripMenuItem("退出云盘直下盒", null, (s, e) => ExitGracefully()));

            _tray = new NotifyIcon
            {
                Icon = _appIcon,
                Text = _appTitle + " (127.0.0.1:" + _port + ")",
                ContextMenuStrip = menu,
                Visible = true
            };
            _tray.DoubleClick += (s, e) => OpenMainWindow(_defaultPath);

            try
            {
                _nodeExe = BundleHelper.ResolveOrExtractNode(_tray);
            }
            catch (Exception ex)
            {
                MessageBox.Show("初始化内置运行环境失败：" + ex.Message, _appTitle, MessageBoxButtons.OK, MessageBoxIcon.Error);
                _tray.Visible = false;
                Environment.Exit(1);
                return;
            }

            if (string.IsNullOrEmpty(_nodeExe) || !StartNodeServer())
            {
                _tray.Visible = false;
                Environment.Exit(1);
                return;
            }

            if (WaitForServerReady(10000))
            {
                WriteRuntimePort(_dataDir, _port);
                StartIpcListener();
                if (!_silent)
                {
                    if (_defaultPath == "/cookie") OpenCookieWindow(BaseUrl + "/cookie");
                    else OpenMainWindow("/");
                }
            }
            else
            {
                MessageBox.Show(
                    "后台服务启动超时，请查看日志：" + Path.Combine(_dataDir, "server.log"),
                    _appTitle,
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning);
            }
        }

        private string BaseUrl { get { return "http://127.0.0.1:" + _port; } }

        private void StartIpcListener()
        {
            string pipeName = IpcHelper.PipeNameForBuild(BundleHelper.GetBuildId());
            var t = new Thread(() =>
            {
                while (!_exiting)
                {
                    try
                    {
                        using (var server = new NamedPipeServerStream(pipeName, PipeDirection.In, 1))
                        {
                            server.WaitForConnection();
                            using (var sr = new StreamReader(server, Encoding.UTF8))
                            {
                                string cmd = (sr.ReadLine() ?? "").Trim();
                                if (!_exiting)
                                {
                                    _uiSync.Post(_ =>
                                    {
                                        if (cmd.Equals("SHOW:/cookie", StringComparison.OrdinalIgnoreCase))
                                        {
                                            OpenCookieWindow(BaseUrl + "/cookie");
                                        }
                                        else
                                        {
                                            OpenMainWindow("/");
                                        }
                                    }, null);
                                }
                            }
                        }
                    }
                    catch
                    {
                        Thread.Sleep(250);
                    }
                }
            });
            t.IsBackground = true;
            t.Start();
        }

        private void OpenMainWindow(string path)
        {
            if (_mainWindow == null || _mainWindow.IsDisposed)
            {
                _mainWindow = new FramelessWebForm(
                    _appTitle,
                    BaseUrl + path,
                    BaseUrl,
                    new Size(1220, 790),
                    true,
                    _appIcon,
                    uri => OpenCookieWindow(uri),
                    () =>
                    {
                        if (!_notifiedHide)
                        {
                            _notifiedHide = true;
                            _tray.ShowBalloonTip(2200, "云盘直下盒", "窗口已收起到系统托盘，后台下载继续运行；双击托盘图标可随时恢复。", ToolTipIcon.Info);
                        }
                    });
            }
            _mainWindow.BringToFrontAndShow();
        }

        private void OpenCookieWindow(string uri)
        {
            if (_cookieWindow == null || _cookieWindow.IsDisposed)
            {
                _cookieWindow = new FramelessWebForm(
                    "扫码取 Cookie 独立工具 · 云盘直下盒",
                    uri,
                    BaseUrl,
                    new Size(1020, 740),
                    false,
                    _appIcon,
                    null,
                    null);
            }
            else
            {
                _cookieWindow.NavigateTo(uri);
            }
            _cookieWindow.BringToFrontAndShow();
        }

        private static void OpenExternalUrl(string url)
        {
            try { Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true }); } catch { }
        }

        private bool StartNodeServer()
        {
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = _nodeExe,
                    Arguments = "\"server.mjs\" --no-open --strict-port --port=" + _port,
                    WorkingDirectory = _appDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8,
                    StandardErrorEncoding = Encoding.UTF8
                };
                psi.EnvironmentVariables["YMPAN_DATA_DIR"] = _dataDir;
                psi.EnvironmentVariables["CLOUDPAN_BUILD_ID"] = BundleHelper.GetBuildId();

                var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
                Directory.CreateDirectory(_dataDir);
                string logFile = Path.Combine(_dataDir, "server.log");
                object logLock = new object();

                proc.OutputDataReceived += (s, e) =>
                {
                    if (e.Data == null) return;
                    lock (logLock)
                    {
                        try { File.AppendAllText(logFile, e.Data + Environment.NewLine, Encoding.UTF8); } catch { }
                    }
                };
                proc.ErrorDataReceived += (s, e) =>
                {
                    if (e.Data == null) return;
                    lock (logLock)
                    {
                        try { File.AppendAllText(logFile, "[ERR] " + e.Data + Environment.NewLine, Encoding.UTF8); } catch { }
                    }
                };
                proc.Exited += (s, e) =>
                {
                    if (!_exiting && _nodeProc == proc)
                    {
                        _tray.ShowBalloonTip(3000, _appTitle, "后台服务已意外退出，可在托盘菜单点击「重启后台服务」。", ToolTipIcon.Warning);
                    }
                };

                File.WriteAllText(logFile, "=== CloudPan Direct (" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + ") ===" + Environment.NewLine, Encoding.UTF8);
                proc.Start();
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                JobObjectHelper.Attach(proc);
                _nodeProc = proc;
                return true;
            }
            catch (Exception ex)
            {
                MessageBox.Show("启动后台服务失败：" + ex.Message, _appTitle, MessageBoxButtons.OK, MessageBoxIcon.Error);
                return false;
            }
        }

        private void StopNodeServer()
        {
            var proc = _nodeProc;
            _nodeProc = null;
            if (proc == null) return;
            try
            {
                if (!proc.HasExited)
                {
                    proc.Kill();
                    proc.WaitForExit(1500);
                }
            }
            catch { }
            finally
            {
                try { proc.Dispose(); } catch { }
            }
        }

        private void RestartNodeServer()
        {
            StopNodeServer();
            if (StartNodeServer() && WaitForServerReady(8000))
            {
                if (_mainWindow != null && !_mainWindow.IsDisposed) _mainWindow.NavigateTo(BaseUrl + "/");
                _tray.ShowBalloonTip(2000, _appTitle, "后台服务已重启完成。", ToolTipIcon.Info);
            }
        }

        public static bool ProbeMatchingServer(int port, string expectedBuildId, int timeoutMs)
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/bootstrap");
                req.Method = "GET";
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.Proxy = null;
                using (var resp = (HttpWebResponse)req.GetResponse())
                {
                    if ((int)resp.StatusCode != 200) return false;
                    using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    {
                        string text = sr.ReadToEnd();
                        return text.Contains("\"appName\":\"cloudpan-direct\"")
                            && text.Contains("\"buildId\":\"" + expectedBuildId + "\"");
                    }
                }
            }
            catch
            {
                return false;
            }
        }

        public static int FindFreePort(int preferredPort)
        {
            for (int p = preferredPort; p < preferredPort + 30; p++)
            {
                try
                {
                    var l = new TcpListener(IPAddress.Loopback, p);
                    l.Start();
                    l.Stop();
                    return p;
                }
                catch { }
            }
            return preferredPort;
        }

        public static int ReadRuntimePort(string dataDir)
        {
            try
            {
                string f = Path.Combine(dataDir, "runtime.port");
                int p;
                if (File.Exists(f) && int.TryParse(File.ReadAllText(f).Trim(), out p) && p > 0 && p < 65536)
                {
                    return p;
                }
            }
            catch { }
            return 3721;
        }

        public static void WriteRuntimePort(string dataDir, int port)
        {
            try
            {
                Directory.CreateDirectory(dataDir);
                File.WriteAllText(Path.Combine(dataDir, "runtime.port"), port.ToString(), Encoding.UTF8);
            }
            catch { }
        }

        private bool WaitForServerReady(int maxWaitMs)
        {
            var sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < maxWaitMs)
            {
                if (_nodeProc != null && _nodeProc.HasExited) return false;
                if (ProbeMatchingServer(_port, BundleHelper.GetBuildId(), 400)) return true;
                Thread.Sleep(150);
            }
            return false;
        }

        private void OpenDownloadDir()
        {
            string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Downloads", "CloudPanDirect");
            try
            {
                string cfgFile = Path.Combine(_dataDir, "config.json");
                if (File.Exists(cfgFile))
                {
                    string json = File.ReadAllText(cfgFile, Encoding.UTF8);
                    var m = Regex.Match(json, "\"downloadDir\"\\s*:\\s*\"([^\"]+)\"");
                    if (m.Success)
                    {
                        string parsed = Regex.Unescape(m.Groups[1].Value);
                        if (!string.IsNullOrWhiteSpace(parsed)) dir = parsed;
                    }
                }
                Directory.CreateDirectory(dir);
                Process.Start("explorer.exe", "\"" + dir + "\"");
            }
            catch { }
        }

        private void OpenCredsFile()
        {
            try
            {
                string creds = Path.Combine(_dataDir, "creds.json");
                if (File.Exists(creds))
                {
                    Process.Start("explorer.exe", "/select,\"" + creds + "\"");
                }
                else
                {
                    Directory.CreateDirectory(_dataDir);
                    Process.Start("explorer.exe", "\"" + _dataDir + "\"");
                }
            }
            catch { }
        }

        private void ExitGracefully()
        {
            _exiting = true;
            if (_cookieWindow != null && !_cookieWindow.IsDisposed) _cookieWindow.ForceClose();
            if (_mainWindow != null && !_mainWindow.IsDisposed) _mainWindow.ForceClose();
            _tray.Visible = false;
            _tray.Dispose();
            StopNodeServer();
            JobObjectHelper.Dispose();
            try { File.Delete(Path.Combine(_dataDir, "runtime.port")); } catch { }
            ExitThread();
        }
    }

    internal static class Program
    {
        [STAThread]
        private static void Main(string[] args)
        {
            try { NativeWin32.SetProcessDPIAware(); } catch { }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            string defaultPath = "/";
            int requestedPort = 3721;
            bool explicitPort = false;
            bool silent = false;

            foreach (string a in args)
            {
                if (a.Equals("--cookie", StringComparison.OrdinalIgnoreCase)) defaultPath = "/cookie";
                else if (a.Equals("--silent", StringComparison.OrdinalIgnoreCase)) silent = true;
                else if (a.StartsWith("--port=", StringComparison.OrdinalIgnoreCase))
                {
                    int p;
                    if (int.TryParse(a.Substring(7), out p) && p > 0 && p < 65536)
                    {
                        requestedPort = p;
                        explicitPort = true;
                    }
                }
            }

            string currentBuildId = BundleHelper.GetBuildId();

            // If exact same build is already running, bring its native frameless window to front via IPC!
            if (!explicitPort && IpcHelper.TrySignalExistingInstance(currentBuildId, defaultPath))
            {
                return;
            }

            // Extract embedded app + WebView2 wrapper DLLs and wire AssemblyResolve BEFORE creating any Form!
            string appDir;
            try
            {
                appDir = BundleHelper.EnsureAppExtracted();
                BundleHelper.RegisterWebView2Resolver(appDir);
            }
            catch (Exception ex)
            {
                MessageBox.Show("初始化程序资源失败：" + ex.Message, "云盘直下盒", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            int finalPort = explicitPort ? requestedPort : IpcHelper.FindFreePort(3721);
            RunApp(appDir, finalPort, defaultPath, silent);
        }

        // Separate method ensures CLR JIT only loads WebView2 assemblies AFTER AssemblyResolve is registered!
        [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)]
        private static void RunApp(string appDir, int port, string defaultPath, bool silent)
        {
            Application.Run(new TrayAppContext(appDir, port, defaultPath, silent));
        }
    }
}
