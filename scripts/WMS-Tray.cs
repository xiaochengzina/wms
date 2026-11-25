// 笔记本仓库管理系统 —— 托盘控制台（原生 Windows 程序）
//
// 为什么要编译成 exe：
//   用 vbs + powershell 启动时，Windows 会先给 powershell 创建一个控制台窗口，
//   -WindowStyle Hidden 只是在窗口出现后才隐藏它，所以偶尔会闪一下。
//   编译成 /target:winexe 的**窗口子系统**程序后，系统根本不会分配控制台，
//   从源头消灭黑窗口。
//
// 编译（Windows 自带 csc.exe，不需要装任何 SDK）：
//   csc /nologo /target:winexe /out:WMS-Tray.exe /r:System.Windows.Forms.dll /r:System.Drawing.dll scripts\WMS-Tray.cs
//
// 依赖：.NET Framework 4.x（Windows 10/11 自带），服务由 Node 运行。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace WMS
{
    internal static class Program
    {
        private static string root;
        private static string nodeExe;
        private static string logFile;
        private static int port = 80;
        private static string url;
        private static string lastUrl;
        private static NotifyIcon tray;
        private static Icon trayIcon;
        private static ToolStripMenuItem autoItem;
        private static ToolStripMenuItem statusItem;
        private static ToolStripMenuItem miStart;
        private static ToolStripMenuItem miStop;
        private static ToolStripMenuItem miRestart;
        private static ToolStripMenuItem miBackup;
        private static System.Windows.Forms.Timer statusTimer;
        private static string startupBat;

        // 托盘直接管理的服务子进程（不再转手调用脚本）
        private static Process serviceProc;
        private static readonly object procLock = new object();
        private static readonly object logLock = new object();

        [STAThread]
        private static void Main()
        {
            bool created;
            using (Mutex mtx = new Mutex(true, "Local\\WMS_Tray_App", out created))
            {
                if (!created)
                {
                    return; // 已经有一个托盘在跑了
                }

                root = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
                nodeExe = Path.Combine(root, "runtime\\node.exe");
                if (!File.Exists(nodeExe))
                {
                    nodeExe = "node.exe";
                }

                Directory.CreateDirectory(Path.Combine(root, "logs"));
                Directory.CreateDirectory(Path.Combine(root, "backups"));
                logFile = Path.Combine(root, "logs\\server.log");

                ReadPort();
                url = GetLanUrl();

                startupBat = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.Startup), "WMS-Tray.bat");

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                StartServer();
                BuildTray();

                statusTimer = new System.Windows.Forms.Timer();
                statusTimer.Interval = 3000;
                statusTimer.Tick += delegate { UpdateStatus(); };
                statusTimer.Start();

                Application.Run();

                if (tray != null)
                {
                    tray.Visible = false;
                    tray.Dispose();
                }
                if (trayIcon != null) trayIcon.Dispose();
                try { mtx.ReleaseMutex(); } catch { }
            }
        }

        // ------------------------------------------------------------ 基础设施

        private static void ReadPort()
        {
            try
            {
                string envFile = Path.Combine(root, ".env");
                if (File.Exists(envFile))
                {
                    Match m = Regex.Match(File.ReadAllText(envFile), @"(?m)^\s*PORT\s*=\s*(\d+)");
                    if (m.Success)
                    {
                        port = int.Parse(m.Groups[1].Value);
                    }
                }
            }
            catch { }
        }

        private static bool IsServerListening()
        {
            try
            {
                using (TcpClient c = new TcpClient())
                {
                    IAsyncResult ar = c.BeginConnect("127.0.0.1", port, null, null);
                    if (!ar.AsyncWaitHandle.WaitOne(400)) return false;
                    c.EndConnect(ar);
                    return true;
                }
            }
            catch { return false; }
        }

        /// <summary>
        /// 本机在局域网里的访问地址（优先挑真实内网 IP，不用 localhost）。
        ///
        /// 一台机器常有多个 192.168.*（虚拟机网卡、WSL、Hyper-V 的 host-only 适配器也是 192.168.x.1），
        /// 直接取第一个可能选中虚拟网卡，同事根本连不上。所以按分数挑最靠谱的：
        ///   - 排除虚拟网卡（描述含 VMware/VirtualBox/Hyper-V/vEthernet/TAP/WSL/Docker/Loopback 等）
        ///   - 有默认网关的优先（那才是真正连进局域网/外网的网卡）
        ///   - 再按网段偏好：192.168.* > 10.* > 172.16-31.*
        /// 都找不到才退回 localhost。
        /// </summary>
        private static string GetLanUrl()
        {
            string suffix = port == 80 ? "" : ":" + port;
            try
            {
                List<LanCandidate> candidates = new List<LanCandidate>();

                foreach (NetworkInterface ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.OperationalStatus != OperationalStatus.Up) continue;
                    if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;

                    string desc = ((ni.Description ?? "") + " " + (ni.Name ?? "")).ToLowerInvariant();
                    bool isVirtual =
                        ni.NetworkInterfaceType == NetworkInterfaceType.Tunnel ||
                        desc.Contains("vmware") || desc.Contains("virtual") || desc.Contains("vbox") ||
                        desc.Contains("hyper-v") || desc.Contains("vethernet") || desc.Contains("tap") ||
                        desc.Contains("wsl") || desc.Contains("docker") || desc.Contains("loopback") ||
                        desc.Contains("host-only") || desc.Contains("isatap");

                    bool hasGateway = false;
                    foreach (var g in ni.GetIPProperties().GatewayAddresses)
                    {
                        if (g.Address != null && g.Address.AddressFamily == AddressFamily.InterNetwork &&
                            !g.Address.Equals(IPAddress.None))
                        {
                            hasGateway = true;
                            break;
                        }
                    }

                    foreach (UnicastIPAddressInformation ua in ni.GetIPProperties().UnicastAddresses)
                    {
                        if (ua.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                        string s = ua.Address.ToString();
                        if (s.StartsWith("127.") || s.StartsWith("169.254.")) continue;
                        candidates.Add(new LanCandidate
                        {
                            ip = s,
                            virtualNic = isVirtual,
                            gateway = hasGateway,
                            rangeRank = RangeRank(s),
                        });
                    }
                }

                LanCandidate best = null;
                foreach (LanCandidate c in candidates)
                {
                    if (best == null || Better(c, best)) best = c;
                }

                if (best != null) return "http://" + best.ip + suffix;
            }
            catch { }
            return "http://localhost" + suffix;
        }

        private static int RangeRank(string ip)
        {
            if (ip.StartsWith("192.168.")) return 0;
            if (ip.StartsWith("10.")) return 1;
            string[] p = ip.Split('.');
            int second;
            if (p.Length == 4 && p[0] == "172" && int.TryParse(p[1], out second) && second >= 16 && second <= 31)
                return 2;
            return 3;
        }

        /// <summary>排序优先级：真实网卡 &gt; 虚拟网卡，有网关 &gt; 无网关，网段更常见 &gt; 更少见。</summary>
        private static bool Better(LanCandidate a, LanCandidate b)
        {
            if (a.virtualNic != b.virtualNic) return !a.virtualNic;   // 非虚拟优先
            if (a.gateway != b.gateway) return a.gateway;             // 有网关优先
            if (a.rangeRank != b.rangeRank) return a.rangeRank < b.rangeRank; // 网段偏好
            return false;
        }

        private class LanCandidate
        {
            public string ip;
            public bool virtualNic;
            public bool gateway;
            public int rangeRank;
        }

        /// <summary>用 GDI+ 现画一个仓库图标（斜顶库房 + 卷帘门 + 货箱），不依赖外部 .ico 文件。</summary>
        private static Icon CreateWarehouseIcon()
        {
            Bitmap bmp = new Bitmap(32, 32, PixelFormat.Format32bppArgb);
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);

                Color brand = Color.FromArgb(22, 104, 220);   // 与应用主色一致
                Color light = Color.FromArgb(214, 231, 255);
                using (SolidBrush brandBrush = new SolidBrush(brand))
                using (SolidBrush lightBrush = new SolidBrush(light))
                using (Pen brandPen = new Pen(brand, 2f))
                using (Pen lightPen = new Pen(light, 1f))
                {
                    // 屋顶（仓库斜顶，梯形）
                    Point[] roof = new Point[]
                    {
                        new Point(2, 12), new Point(16, 3), new Point(30, 12)
                    };
                    g.FillPolygon(brandBrush, roof);

                    // 墙体
                    g.FillRectangle(lightBrush, 5, 12, 22, 17);
                    g.DrawRectangle(brandPen, 5, 12, 22, 17);

                    // 卷帘大门
                    g.FillRectangle(brandBrush, 12, 18, 8, 11);
                    for (int y = 20; y < 29; y += 3)
                    {
                        g.DrawLine(lightPen, 12, y, 20, y);
                    }

                    // 两侧货箱
                    g.FillRectangle(brandBrush, 7, 15, 3, 3);
                    g.FillRectangle(brandBrush, 22, 15, 3, 3);
                }
            }

            // GetHicon 的句柄随程序生命周期存在，托盘图标只需一次，不做显式销毁
            return Icon.FromHandle(bmp.GetHicon());
        }

        /// <summary>向本机服务发一个 POST（无请求体），返回响应正文；ok 标记是否 2xx。</summary>
        private static string HttpPostLocal(string path, int timeoutMs, out bool ok)
        {
            ok = false;
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + path);
                req.Method = "POST";
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.ContentLength = 0;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    ok = (int)resp.StatusCode >= 200 && (int)resp.StatusCode < 300;
                    using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                        return sr.ReadToEnd();
                }
            }
            catch (WebException wex)
            {
                // 4xx/5xx 也读一下正文，好把服务给的原因显示出来
                if (wex.Response != null)
                {
                    try
                    {
                        using (StreamReader sr = new StreamReader(wex.Response.GetResponseStream(), Encoding.UTF8))
                            return sr.ReadToEnd();
                    }
                    catch { return ""; }
                }
                return "";
            }
            catch { return ""; }
        }

        private static void AppendLog(string line)
        {
            if (string.IsNullOrEmpty(line)) return;
            try
            {
                lock (logLock)
                {
                    File.AppendAllText(logFile, line + Environment.NewLine);
                }
            }
            catch { }
        }

        /// <summary>
        /// 启动服务：把 node 作为**自己的子进程**直接拉起，输出重定向到日志文件。
        /// 不经过任何 .bat/.vbs/.mjs —— 托盘就是服务的唯一管理者。
        /// </summary>
        private static bool StartServer()
        {
            if (IsServerListening()) return true;
            lock (procLock)
            {
                if (serviceProc != null && !serviceProc.HasExited) return false;
                try
                {
                    ProcessStartInfo psi = new ProcessStartInfo(nodeExe);
                    // 单进程方式（--import tsx），不再 fork 出会弹框的孙子进程
                    psi.Arguments = "--import tsx \"" + Path.Combine(root, "src", "server", "index.ts") + "\"";
                    psi.WorkingDirectory = root;
                    psi.UseShellExecute = false;
                    psi.CreateNoWindow = true;
                    psi.RedirectStandardOutput = true;
                    psi.RedirectStandardError = true;
                    psi.StandardOutputEncoding = Encoding.UTF8;
                    psi.StandardErrorEncoding = Encoding.UTF8;

                    serviceProc = new Process();
                    serviceProc.StartInfo = psi;
                    serviceProc.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { AppendLog(e.Data); };
                    serviceProc.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { AppendLog(e.Data); };
                    serviceProc.Start();
                    serviceProc.BeginOutputReadLine();
                    serviceProc.BeginErrorReadLine();

                    // 写 PID 文件，方便外部排查（托盘自己用的是内存里的句柄，不依赖它）
                    try
                    {
                        File.WriteAllText(Path.Combine(root, "data", "server.pid"), serviceProc.Id.ToString());
                    }
                    catch { }
                }
                catch (Exception ex)
                {
                    AppendLog("[tray] 启动失败：" + ex.Message);
                    return false;
                }
            }

            for (int i = 0; i < 30; i++)
            {
                if (IsServerListening()) return true;
                Thread.Sleep(500);
            }
            return IsServerListening();
        }

        /// <summary>
        /// 停止服务：先请服务自己优雅关闭（落盘），等它退出；
        /// 实在不退出才强杀自己持有的子进程。外部启动的服务只能走优雅关闭那条路。
        /// </summary>
        private static bool StopServer()
        {
            bool ok;
            HttpPostLocal("/api/system/shutdown", 4000, out ok);

            for (int i = 0; i < 20; i++)
            {
                if (!IsServerListening())
                {
                    CleanupChild();
                    return true;
                }
                Thread.Sleep(250);
            }

            // 兜底：只强杀自己拉起的子进程
            lock (procLock)
            {
                try
                {
                    if (serviceProc != null && !serviceProc.HasExited)
                    {
                        serviceProc.Kill();
                        serviceProc.WaitForExit(5000);
                    }
                }
                catch { }
            }

            for (int i = 0; i < 20; i++)
            {
                if (!IsServerListening())
                {
                    CleanupChild();
                    return true;
                }
                Thread.Sleep(250);
            }
            CleanupChild();
            return false;
        }

        private static void CleanupChild()
        {
            lock (procLock)
            {
                if (serviceProc != null)
                {
                    try { serviceProc.Dispose(); } catch { }
                    serviceProc = null;
                }
            }
            try { File.Delete(Path.Combine(root, "data", "server.pid")); } catch { }
        }

        private static void RestartServer()
        {
            StopServer();
            Thread.Sleep(500);
            StartServer();
        }

        /// <summary>从 JSON 文本里抠一个字段（只为托盘气泡提示用，够用即可）</summary>
        private static string ExtractJson(string json, string key)
        {
            Match m = Regex.Match(json, "\"" + key + "\"\\s*:\\s*\"?([^,\"}\\s]*)\"?");
            return m.Success ? m.Groups[1].Value : "";
        }

        // ------------------------------------------------------------ 托盘界面

        /// <summary>往菜单加一个可点击项，返回强类型引用（便于后面启用/禁用）。</summary>
        private static ToolStripMenuItem AddAction(ContextMenuStrip menu, string text, EventHandler handler)
        {
            ToolStripMenuItem item = new ToolStripMenuItem(text);
            item.Click += handler;
            menu.Items.Add(item);
            return (ToolStripMenuItem)item;
        }

        private static void BuildTray()
        {
            ContextMenuStrip menu = new ContextMenuStrip();

            statusItem = new ToolStripMenuItem("状态：检查中…");
            statusItem.Enabled = false;
            menu.Items.Add(statusItem);
            menu.Items.Add(new ToolStripSeparator());

            menu.Items.Add("打开系统（浏览器）", null, delegate { OpenBrowser(); });
            menu.Items.Add("查看运行日志", null, delegate
            {
                if (File.Exists(logFile)) Process.Start("notepad.exe", "\"" + logFile + "\"");
                else Balloon("还没有日志文件（服务可能没启动过）");
            });
            menu.Items.Add("打开备份目录", null, delegate
            {
                Process.Start("explorer.exe", "\"" + Path.Combine(root, "backups") + "\"");
            });
            menu.Items.Add(new ToolStripSeparator());

            miStart = AddAction(menu, "启动服务", delegate
            {
                if (IsServerListening()) { UpdateStatus(); return; }
                Balloon("正在启动服务…");
                if (StartServer())
                {
                    UpdateStatus();
                    Balloon(url, "服务已启动");
                }
                else
                {
                    Balloon("启动失败，请右键「查看运行日志」看原因", "错误", ToolTipIcon.Error);
                }
            });
            miRestart = AddAction(menu, "重启服务", delegate
            {
                Balloon("正在重启服务…");
                RestartServer();
                UpdateStatus();
                if (IsServerListening()) Balloon("服务已重启");
                else Balloon("重启后没有起来，请右键「查看运行日志」", "注意", ToolTipIcon.Warning);
            });
            miStop = AddAction(menu, "停止服务", delegate
            {
                if (StopServer()) Balloon("服务已停止。其它电脑将无法访问。");
                else Balloon("服务没能停止，可能被别的程序占用", "注意", ToolTipIcon.Warning);
                UpdateStatus();
            });
            miBackup = AddAction(menu, "立即备份数据", delegate
            {
                if (!IsServerListening())
                {
                    Balloon("服务没在运行，无法备份。请先「启动服务」。", "提示", ToolTipIcon.Warning);
                    return;
                }
                Balloon("正在备份，请稍候…");
                bool ok;
                string body = HttpPostLocal("/api/system/backups/run-local", 30000, out ok);
                if (ok)
                {
                    string name = ExtractJson(body, "name");
                    string sizeKb = "";
                    long bytes;
                    if (long.TryParse(ExtractJson(body, "size"), out bytes))
                    {
                        sizeKb = "（" + (bytes / 1024).ToString("0") + " KB）";
                    }
                    Balloon("已生成 " + name + sizeKb, "备份完成");
                }
                else
                {
                    string why = ExtractJson(body, "message");
                    Balloon("备份失败：" + (why.Length > 0 ? why : "服务无响应"), "错误", ToolTipIcon.Error);
                }
            });
            menu.Items.Add(new ToolStripSeparator());

            autoItem = new ToolStripMenuItem("开机自动启动");
            autoItem.CheckOnClick = false;
            autoItem.Checked = File.Exists(startupBat);
            autoItem.Click += delegate { ToggleAutostart(); };
            menu.Items.Add(autoItem);
            menu.Items.Add(new ToolStripSeparator());

            menu.Items.Add("退出（停止服务）", null, delegate
            {
                StopServer();
                Application.Exit();
            });

            tray = new NotifyIcon();
            trayIcon = CreateWarehouseIcon();
            tray.Icon = trayIcon;
            tray.Text = "笔记本仓库管理系统";
            tray.ContextMenuStrip = menu;
            tray.Visible = true;
            tray.DoubleClick += delegate { OpenBrowser(); };

            UpdateStatus();
            Balloon(IsServerListening() ? url + "\n右键图标可管理服务" : "服务没有启动成功，请右键「查看运行日志」");
        }

        private static void UpdateStatus()
        {
            bool up = IsServerListening();
            // 每次刷新都重新探测局域网地址，DHCP 换 IP 后菜单里的地址也会跟着更新
            url = GetLanUrl();
            // 选中地址写一份诊断文件，方便核对"同事该输哪个地址"（变化时才写）
            if (url != lastUrl)
            {
                lastUrl = url;
                try { File.WriteAllText(Path.Combine(root, "data", "tray-url.txt"), url); } catch { }
            }
            if (statusItem != null)
            {
                statusItem.Text = up ? "运行中  " + url : "已停止";
            }
            if (tray != null)
            {
                tray.Text = "笔记本仓库管理系统 - " + (up ? "运行中" : "已停止");
            }
            // 按状态启用/禁用菜单项，避免对没在跑的服务做停止/重启/备份
            if (miStart != null) miStart.Enabled = !up;
            if (miStop != null) miStop.Enabled = up;
            if (miRestart != null) miRestart.Enabled = up;
            if (miBackup != null) miBackup.Enabled = up;
        }

        private static void Balloon(string text)
        {
            Balloon(text, "仓库管理系统", ToolTipIcon.Info);
        }

        private static void Balloon(string text, string title)
        {
            Balloon(text, title, ToolTipIcon.Info);
        }

        private static void Balloon(string text, string title, ToolTipIcon icon)
        {
            if (tray == null) return;
            tray.BalloonTipTitle = title;
            tray.BalloonTipText = text;
            tray.BalloonTipIcon = icon;
            tray.ShowBalloonTip(3000);
        }

        private static void OpenBrowser()
        {
            try { Process.Start(url); }
            catch (Exception ex) { Balloon("打不开浏览器：" + ex.Message); }
        }

        // ------------------------------------------------------------ 开机自启

        private static void ToggleAutostart()
        {
            try
            {
                if (File.Exists(startupBat))
                {
                    File.Delete(startupBat);
                    autoItem.Checked = false;
                    Balloon("已取消开机自动启动");
                }
                else
                {
                    string exe = Path.Combine(root, "WMS-Tray.exe");
                    // 运行到这里说明 exe 就在，直接引用它（文件名纯英文，cmd 解析中文路径会出错）
                    string line = "start \"\" \"" + exe + "\"";
                    string content = "@echo off\r\nchcp 65001 >nul\r\ncd /d \"" + root + "\"\r\n" + line + "\r\n";
                    File.WriteAllText(startupBat, content, new UTF8Encoding(false));
                    autoItem.Checked = true;
                    Balloon("已设置：下次登录 Windows 自动启动（右下角会出现这个图标）");
                }
            }
            catch (Exception ex)
            {
                autoItem.Checked = File.Exists(startupBat);
                Balloon("设置失败：" + ex.Message, "错误", ToolTipIcon.Error);
            }
        }
    }
}
