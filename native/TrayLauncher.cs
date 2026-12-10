using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace YmPanLocal
{
    internal static class JobObjectHelper
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(
            IntPtr hJob,
            int infoType,
            IntPtr lpJobObjectInfo,
            uint cbJobObjectInfoLength);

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
            catch
            {
                // Best-effort process cleanup safeguard
            }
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
                // Portable override: if a "data" folder with creds.json already exists next to the EXE, honor it.
                string besideExe = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "data");
                if (Directory.Exists(besideExe) && File.Exists(Path.Combine(besideExe, "creds.json")))
                {
                    return besideExe;
                }
                string dir = Path.Combine(LocalRoot, "data");
                Directory.CreateDirectory(dir);
                // Seamless migration from previous YM-Pan-Local folder so user keeps already-scanned Cookies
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
                    // Fallback to running directly from exe folder if unpacked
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

            // Clean up older app versions silently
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
            // 1. Prefer already-installed system Node >= 20 for instant zero-extract launch!
            string sysNode = FindSystemNode();
            if (!string.IsNullOrEmpty(sysNode)) return sysNode;

            // 2. Otherwise use / unpack the bundled Node runtime embedded inside this single EXE!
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

    internal static class BrowserLauncher
    {
        private static string FindAppCapableBrowser()
        {
            string[] candidates =
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Google\Chrome\Application\chrome.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Google\Chrome\Application\chrome.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Google\Chrome\Application\chrome.exe")
            };
            foreach (string c in candidates)
            {
                if (File.Exists(c)) return c;
            }
            return null;
        }

        public static void OpenAppWindow(string url)
        {
            try
            {
                string browser = FindAppCapableBrowser();
                if (!string.IsNullOrEmpty(browser))
                {
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = browser,
                        Arguments = "--app=\"" + url + "\" --window-size=1180,820",
                        UseShellExecute = false
                    });
                    return;
                }
            }
            catch { }
            OpenInDefaultBrowser(url);
        }

        public static void OpenInDefaultBrowser(string url)
        {
            try
            {
                Process.Start(new ProcessStartInfo
                {
                    FileName = url,
                    UseShellExecute = true
                });
            }
            catch { }
        }
    }

    internal sealed class TrayAppContext : ApplicationContext
    {
        private readonly string _dataDir;
        private readonly int _port;
        private readonly string _defaultPath;
        private readonly bool _silent;
        private readonly string _appTitle;
        private readonly NotifyIcon _tray;
        private string _appDir;
        private string _nodeExe;
        private Process _nodeProc;
        private bool _exiting;

        public TrayAppContext(int port, string defaultPath, bool silent)
        {
            _port = port;
            _defaultPath = defaultPath;
            _silent = silent;
            _appTitle = "云盘直下盒 · CloudPan Direct";
            _dataDir = BundleHelper.DataDir;

            Icon appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath) ?? SystemIcons.Application;

            var menu = new ContextMenuStrip();
            var itemMain = new ToolStripMenuItem("打开云盘直下盒", null, (s, e) => BrowserLauncher.OpenAppWindow(BaseUrl + "/"));
            itemMain.Font = new Font(itemMain.Font, FontStyle.Bold);
            var itemCookie = new ToolStripMenuItem("独立窗口：扫码取 Cookie 工具", null, (s, e) => BrowserLauncher.OpenAppWindow(BaseUrl + "/cookie"));
            var itemBrowser = new ToolStripMenuItem("在默认浏览器中打开", null, (s, e) => BrowserLauncher.OpenInDefaultBrowser(BaseUrl + _defaultPath));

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
                Icon = appIcon,
                Text = _appTitle + " (127.0.0.1:" + _port + ")",
                ContextMenuStrip = menu,
                Visible = true
            };
            _tray.DoubleClick += (s, e) => BrowserLauncher.OpenAppWindow(BaseUrl + _defaultPath);

            try
            {
                _appDir = BundleHelper.EnsureAppExtracted();
                _nodeExe = BundleHelper.ResolveOrExtractNode(_tray);
            }
            catch (Exception ex)
            {
                MessageBox.Show("初始化程序资源失败：" + ex.Message, _appTitle, MessageBoxButtons.OK, MessageBoxIcon.Error);
                _tray.Visible = false;
                Environment.Exit(1);
                return;
            }

            if (string.IsNullOrEmpty(_nodeExe))
            {
                MessageBox.Show("未找到可用的 Node.js 运行时。", _appTitle, MessageBoxButtons.OK, MessageBoxIcon.Error);
                _tray.Visible = false;
                Environment.Exit(1);
                return;
            }

            if (!StartNodeServer())
            {
                _tray.Visible = false;
                Environment.Exit(1);
                return;
            }

            if (WaitForServerReady(10000))
            {
                WriteRuntimePort(_dataDir, _port);
                if (!_silent)
                {
                    BrowserLauncher.OpenAppWindow(BaseUrl + _defaultPath);
                    _tray.ShowBalloonTip(
                        2400,
                        _appTitle,
                        "已启动并在系统托盘运行，右键托盘图标可切换独立 Cookie 窗口或退出。",
                        ToolTipIcon.Info);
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

            string dataDir = BundleHelper.DataDir;
            string currentBuildId = BundleHelper.GetBuildId();

            // Only reuse an existing server if it is the EXACT same CloudPan Direct buildId!
            // If an older version (e.g. old YM-Pan工具箱.exe) is occupying 3721, skip it and bind a fresh free port!
            int checkPort = explicitPort ? requestedPort : TrayAppContext.ReadRuntimePort(dataDir);
            if (TrayAppContext.ProbeMatchingServer(checkPort, currentBuildId, 450))
            {
                BrowserLauncher.OpenAppWindow("http://127.0.0.1:" + checkPort + defaultPath);
                return;
            }
            if (checkPort != 3721 && !explicitPort && TrayAppContext.ProbeMatchingServer(3721, currentBuildId, 450))
            {
                BrowserLauncher.OpenAppWindow("http://127.0.0.1:3721" + defaultPath);
                return;
            }

            int finalPort = explicitPort ? requestedPort : TrayAppContext.FindFreePort(3721);
            Application.Run(new TrayAppContext(finalPort, defaultPath, silent));
        }
    }
}
