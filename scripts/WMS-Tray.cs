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
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Net;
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

        // 开机自启的真相只有一份，且在 src/shared/autostart.ts（经 scripts/autostart-cli.mjs 取）。
        // 托盘不再自己写启动脚本、也不再自己碰注册表：两边各实现一遍就是这个仓库吃过的那类错
        // （旧版 install-autostart.ps1 写 WMS-Laptop.bat、服务与托盘写 WMS-Tray.bat，
        //  卸载脚本报"无需操作"而自启其实还生效）。
        private static bool autoEnabled;

        // 托盘直接管理的服务子进程（不再转手调用脚本）
        private static Process serviceProc;
        private static readonly object procLock = new object();

        // 开机自动拉起：登录后的头几十秒是"机器最忙"的一段时间 —— 杀软第一次扫 node.exe、
        // 磁盘 100%、上一个实例的数据库句柄还没放手。这些都会让"服务起来又死了"。
        // 原来这里只有一次机会：失败就把结果留在气泡上，之后 3 秒一次的轮询只负责显示"已停止"，
        // 永远不会再试 —— 于是现象就是"托盘自己开了，服务却没开，必须右键点一次启动服务"。
        // 所以启动失败要带退避地重试；但一旦服务真的跑起来过、或者人工动过服务，就交还给人。
        private static bool bootPending;
        private static bool bootAnnounced;
        private static bool serviceEverUp;
        private static bool userTouchedService;
        private static int bootAttempts;
        private static int bootTryBusy;
        private static long spawnTicks;
        private const int BootAttemptMax = 12;
        private const long BootStuckTicks = 60L * TimeSpan.TicksPerSecond;

        // 主线程同步上下文：状态检测（TCP + HTTP）挪到后台线程做，结果用它的 Post 送回主线程更新菜单。
        // WinForms.Timer 的 Tick 本来就在 UI 线程上，而 UpdateStatus 里的两次网络请求最坏能阻塞
        // 400ms + 2s —— 服务卡死时（正是最需要托盘的时候）右键菜单会跟着"未响应"。
        private static SynchronizationContext uiCtx;
        // 状态检测的重入保护：后台一次还没回来，下一次 Tick 直接跳过，不排队堆积
        private static int statusBusy;
        private static readonly object logLock = new object();

        [STAThread]
        private static void Main()
        {
            bool created;
            using (Mutex mtx = new Mutex(true, "Local\\WMS_Tray_App", out created))
            {
                if (!created)
                {
                    // 原来这里直接 return：第二个实例静默退出，双击的人看到的是"毫无反应"，
                    // 分不清"已经有一个在跑（正常）"和"托盘崩了/被安全软件拦了（异常）"。
                    MessageBox.Show(
                        "仓库管理托盘已经在运行了。\n\n请看任务栏右下角的仓库图标，右键就是全部管理菜单；\n双击图标可直接打开系统页面。",
                        "笔记本仓库管理系统",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Information);
                    return;
                }

                // 一律用"exe 自己在哪"而不是"当前目录在哪"：自启从注册表启动时，
                // Windows 不保证工作目录是安装目录 —— 以前那份启动脚本里的 cd /d 一直在替这件事兜底，
                // 换成注册表之后就没有那一步了，所以这里必须钉死 BaseDirectory（下面的 .env、logs、data 全靠它）
                root = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
                nodeExe = Path.Combine(root, "runtime\\node.exe");
                if (!File.Exists(nodeExe))
                {
                    nodeExe = "node.exe";
                }

                Directory.CreateDirectory(Path.Combine(root, "logs"));
                logFile = Path.Combine(root, "logs\\server.log");

                // 先算出备份目录再建它：顺序反过来时，设了 WMS_BACKUP_DIR 的部署
                // 会先被建出一个用不到的空 backups\，而真正该存在的目录没人建。
                ReadBackupDir();
                Directory.CreateDirectory(backupDir);

                ReadPort();
                url = port == 80 ? "http://localhost" : "http://localhost:" + port;

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                // 必须在创建任何控件之前抓主线程上下文（此时 Current 就是 WinForms 的同步上下文）
                uiCtx = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();
                RotateLogIfNeeded();
                BuildTray();
                // 勾选状态问一次本机（后台跑，别把启动拖慢半秒）：
                // 开机自启落在注册表里，托盘手里没有那份信息就没有"显示"的资格，只能现问
                RefreshAutostartState();

                statusTimer = new System.Windows.Forms.Timer();
                statusTimer.Interval = 3000;
                // 除了刷新状态，还顺带盯"开机自动拉起"这件事：登录时机器忙，
                // 第一次拉起失败是常态而不是异常，靠这个轮询补试，而不是等人来点一下
                statusTimer.Tick += delegate { UpdateStatus(); MaybeRetryBootStart(); };
                statusTimer.Start();

                // 放到消息循环起来之后再拉：StartServer 最坏要等 15 秒，
                // 这段时间图标还没出现、气泡也弹不出来 —— 登录高峰期反而让人以为"托盘没启动"
                QueueBootStart();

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

        // 备份目录：服务端读 WMS_BACKUP_DIR（见 src/server/services/backup.ts），
        // 托盘以前把 "<项目>\backups" 写死在两处，于是设了这个变量之后
        // 「打开备份目录」会打开一个空文件夹，而真正的备份在别的盘 —— 看着像备份没做成。
        private static string backupDir = "";

        private static void ReadBackupDir()
        {
            string raw = null;
            try
            {
                raw = Environment.GetEnvironmentVariable("WMS_BACKUP_DIR");
                if (string.IsNullOrEmpty(raw))
                {
                    string envFile = Path.Combine(root, ".env");
                    if (File.Exists(envFile))
                    {
                        Match m = Regex.Match(File.ReadAllText(envFile), @"(?m)^\s*WMS_BACKUP_DIR\s*=\s*(.+?)\s*$");
                        if (m.Success) raw = m.Groups[1].Value.Trim('"', '\'');
                    }
                }
            }
            catch { }

            string dir = string.IsNullOrEmpty(raw)
                ? Path.Combine(root, "backups")
                : (Path.IsPathRooted(raw) ? raw : Path.GetFullPath(Path.Combine(root, raw)));

            // 和服务端同一条护栏：指到项目根或其父目录等于把整棵树当备份目录，
            // 轮转删旧备份时会删到不该删的东西，所以退回默认值而不是照做。
            try
            {
                string full = Path.GetFullPath(dir);
                if (full.TrimEnd('\\') == root.TrimEnd('\\') ||
                    full.TrimEnd('\\') == Path.GetDirectoryName(root.TrimEnd('\\')))
                {
                    full = Path.Combine(root, "backups");
                }
                backupDir = full;
            }
            catch { backupDir = Path.Combine(root, "backups"); }
        }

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
        /// 局域网访问地址：直接问服务（/api/health 的 lanUrl）。
        /// 服务自己按路由表知道该走哪张网卡，托盘不再扫描网卡/网关/虚拟适配器 ——
        /// 单一来源，也更准。服务没在跑时退回 localhost（此时也没地址可给同事）。
        /// </summary>
        private static string QueryLanUrl()
        {
            string suffix = port == 80 ? "" : ":" + port;
            bool ok;
            string body = HttpGetLocal("/api/health", 2000, out ok);
            string lan = ok ? ExtractJson(body, "lanUrl") : "";
            if (lan.StartsWith("http")) return lan;
            return "http://localhost" + suffix;
        }

        private static string HttpGetLocal(string path, int timeoutMs, out bool ok)
        {
            ok = false;
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + path);
                req.Method = "GET";
                req.Timeout = timeoutMs;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    ok = resp.StatusCode == HttpStatusCode.OK;
                    using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                        return sr.ReadToEnd();
                }
            }
            catch { return ""; }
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
        /// 启动服务前轮转日志。
        ///
        /// 日志文件句柄在托盘手里（子进程 stdout 由这里重定向），所以轮转只能由持有句柄的一方做：
        /// 服务进程自己去改名/删除一个别的进程打开的文件，在 Windows 上会撞占用。
        /// 超过 16MB 就归档成 server-时间戳.log，只保留最近 5 份归档。
        /// </summary>
        private static void RotateLogIfNeeded()
        {
            try
            {
                if (string.IsNullOrEmpty(logFile) || !File.Exists(logFile)) return;
                FileInfo fi = new FileInfo(logFile);
                if (fi.Length < 16L * 1024 * 1024) return;

                string archived = Path.Combine(
                    Path.GetDirectoryName(logFile),
                    "server-" + DateTime.Now.ToString("yyyyMMdd-HHmmss") + ".log");
                File.Move(logFile, archived);
                AppendLog("[tray] 日志已轮转：" + Path.GetFileName(archived));

                // 只留最近 5 份归档，当前的 server.log 不参与计数
                string[] olds = Directory.GetFiles(Path.GetDirectoryName(logFile), "server-*.log");
                Array.Sort(olds, delegate(string a, string b) { return File.GetCreationTimeUtc(a).CompareTo(File.GetCreationTimeUtc(b)); });
                for (int i = 0; i < olds.Length - 5; i++)
                {
                    try { File.Delete(olds[i]); } catch { }
                }
            }
            catch { }
        }

        /// <summary>
        /// 启动服务：把 node 作为**自己的子进程**直接拉起，输出重定向到日志文件。
        /// 不经过任何 .bat/.vbs/.mjs —— 托盘就是服务的唯一管理者。
        ///
        /// 返回四态而不是 bool：冷启动要建 Prisma client、跑启动自检、可能还要生成证书，
        /// 1~3 秒很正常。原来"进程活着但还没监听"直接 return false，上层立刻报"启动失败"，
        /// 而服务其实正在起来 —— 运维看到这句话会去翻日志、甚至再点一次，反而把好的状态搅乱。
        /// </summary>
        private static string StartServer()
        {
            if (IsServerListening()) return "running";
            lock (procLock)
            {
                if (serviceProc != null && !serviceProc.HasExited)
                {
                    // 进程在、还没监听：这是"正在启动"，不是失败
                    return "starting";
                }
                try
                {
                    RotateLogIfNeeded();
                    ProcessStartInfo psi = new ProcessStartInfo(nodeExe);
                    // Node 22.18+ 自带类型剥离，直接跑 .ts —— 以前这里要挂 --import tsx，
                    // 而 tsx 还要一个按平台分的 esbuild 二进制（Linux 包上最容易出问题的一环）
                    psi.Arguments = "\"" + Path.Combine(root, "src", "server", "boot.mjs") + "\"";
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

                    // 子进程怎么死的必须留痕。原来只有"启动它时抛异常"才写日志，
                    // 而"起来了、报错退出"（库文件被占、端口被占、.env 写坏）在日志里一点看不出来 ——
                    // "开机后服务起不来"这种问题就完全没有线索。
                    Process spawned = serviceProc;
                    spawned.Exited += delegate
                    {
                        int code = -1;
                        try { code = spawned.ExitCode; } catch { }
                        AppendLog("[tray] 服务进程退出（PID " + spawned.Id + "，退出码 " + code + "）");
                    };

                    serviceProc.Start();
                    serviceProc.EnableRaisingEvents = true;
                    serviceProc.BeginOutputReadLine();
                    serviceProc.BeginErrorReadLine();
                    spawnTicks = DateTime.Now.Ticks;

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
                    return "failed";
                }
            }

            for (int i = 0; i < 30; i++)
            {
                if (IsServerListening()) return "started";
                // 进程已经死了就别再等满 15 秒 —— 那是"启动失败"，不是"还在启动"。
                // 等满的坏处不只是慢：开机重试窗口里，白等的这 15 秒挤掉了本该马上发起的下一次尝试。
                if (ChildExited()) return "failed";
                Thread.Sleep(500);
            }
            // 15 秒还没监听：进程若已退出就是失败，否则仍算"在启动"，交给状态检测后续确认
            if (ChildExited()) return "failed";
            return "starting";
        }

        /// <summary>子进程是否已经退出（没拉过进程、或对象已被停止流程释放时按"没在跑"算）。</summary>
        private static bool ChildExited()
        {
            try
            {
                Process p = serviceProc;
                return p == null || p.HasExited;
            }
            catch
            {
                return true;
            }
        }

        /// <summary>
        /// 开机/启动时的"把服务拉起来"这件事：后台执行，失败交给状态轮询补试。
        /// 放在后台是因为 StartServer 最坏占 15 秒，而这段时间托盘图标和菜单得是能用的
        /// —— 服务越是不好的时候，越要能马上右键点「重启服务」。
        /// </summary>
        private static void QueueBootStart()
        {
            bootPending = true;
            bootAnnounced = false;
            bootAttempts = 0;
            AppendLog("[tray] 托盘启动：目录=" + root + " node=" + nodeExe + " 端口=" + port);
            TryBootStart();
        }

        private static void TryBootStart()
        {
            if (!bootPending || serviceEverUp || userTouchedService) return;
            if (System.Threading.Interlocked.CompareExchange(ref bootTryBusy, 1, 0) != 0) return;
            bootAttempts++;

            WaitCallback work = delegate
            {
                string r = "failed";
                try
                {
                    // 进程活着却一直不监听（卡死、或在等一个永远不会来的资源）时，光重试没用：
                    // StartServer 只会回"正在启动"。超过宽限期就换一个新进程。
                    // 只在这个开机重试窗口里做，且给足 60 秒 —— 冷启动本来就慢，误杀更糟。
                    if (bootAttempts > 2 && !ChildExited() &&
                        DateTime.Now.Ticks - spawnTicks > BootStuckTicks)
                    {
                        AppendLog("[tray] 上一个服务进程活着但 60 秒没监听，当作卡死处理");
                        try
                        {
                            serviceProc.Kill();
                            serviceProc.WaitForExit(5000);
                        }
                        catch (Exception ex)
                        {
                            AppendLog("[tray] 结束卡死的进程失败：" + ex.Message);
                        }
                        CleanupChild();
                    }
                    r = StartServer();
                }
                catch (Exception ex)
                {
                    AppendLog("[tray] 拉起异常：" + ex.Message);
                }
                // 这把锁必须在这里放开：漏掉它，第一次之后的每一次重试都会被自己挡住，
                // 表现和"根本没有重试"一模一样 —— 这个错就是这么被实验抓出来的
                finally
                {
                    System.Threading.Interlocked.Exchange(ref bootTryBusy, 0);
                }
                ReportBootStartResult(r);
            };
            ThreadPool.QueueUserWorkItem(work);
        }

        /// <summary>一次自动拉起的结论：先记日志，再回主线程决定要不要说话。</summary>
        private static void ReportBootStartResult(string r)
        {
            AppendLog("[tray] 自动拉起第 " + bootAttempts + " 次：" + r);
            SynchronizationContext ctx = uiCtx;
            if (ctx == null) return;
            ctx.Post(new SendOrPostCallback(delegate { AnnounceBootStart(r); }), null);
        }

        /// <summary>结果回到主线程后怎么说 —— 成功那句话由状态检测说（它带的地址是服务自己报的），这里只管"试完了还是不行"。</summary>
        private static void AnnounceBootStart(string r)
        {
            if (!bootPending) return;
            if (r == "started" || r == "running")
            {
                // 已经确认在监听了，重试这件事到此为止；"服务已启动"由状态检测说，
                // 它带的地址是服务自己在 /api/health 里报的那个，比托盘猜的 localhost 有用
                bootPending = false;
                return;
            }
            if (bootAttempts < BootAttemptMax) return;

            bootPending = false;
            if (bootAnnounced) return;
            bootAnnounced = true;
            Balloon(
                "自动启动了 " + bootAttempts + " 次都没成功。\n\n日志：" + logFile +
                "\n\n可以先关掉别的服务副本，再右键「启动服务」。",
                "启动失败",
                ToolTipIcon.Error);
        }

        /// <summary>状态轮询顺带照看开机自动拉起：还没成功时再试一次（UI 线程上只做判断）。</summary>
        private static void MaybeRetryBootStart()
        {
            if (!bootPending || serviceEverUp || userTouchedService) return;
            if (bootAttempts >= BootAttemptMax) return;
            TryBootStart();
        }

        /// <summary>
        /// 停止服务：先请服务自己优雅关闭（落盘），等它退出；
        /// 实在不退出才强杀自己持有的子进程。外部启动的服务只能走优雅关闭那条路。
        /// </summary>
        private static bool StopServer()
        {
            // 人工按了停止/重启，就不再自动拉起 —— 否则"我想停一会儿"会变成"停不下来"
            userTouchedService = true;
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
                Process.Start("explorer.exe", "\"" + backupDir + "\"");
            });
            menu.Items.Add(new ToolStripSeparator());

            miStart = AddAction(menu, "启动服务", delegate
            {
                if (IsServerListening()) { UpdateStatus(); return; }
                Balloon("正在启动服务…");
                string r = StartServer();
                if (r == "started" || r == "running")
                {
                    UpdateStatus();
                    Balloon(url, "服务已启动");
                }
                else if (r == "starting")
                {
                    // 不把"还在起"说成"启动失败"：菜单会在下一次状态检测（3 秒内）自己变对
                    Balloon("服务正在启动，稍等几秒会自动确认；若一分钟后仍未运行，请右键「查看运行日志」",
                        "启动中", ToolTipIcon.Info);
                    UpdateStatus();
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
            // 初值由 RefreshAutostartState() 异步刷回来（本机启动项的真实状态），这里先按已知的来
            autoItem.Checked = autoEnabled;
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
            // 这句不能写成"服务没有启动成功"：拉起挪到后台之后，此刻只是"还没确认"。
            // 结论交给状态检测 —— 起来了说「服务已启动」，一直起不来才说「启动失败」。
            Balloon("右键图标可管理服务，双击打开系统页面");
        }

        private static void UpdateStatus()
        {
            // 网络探测放后台线程：TCP 连接最坏阻塞 400ms、向服务问地址最坏阻塞 2s，
            // 而 Tick 回调原本跑在 UI 线程上 —— 服务卡住的时候，右键菜单会跟着一起"未响应"，
            // 那恰好是最需要用它去重启服务的时刻。
            if (System.Threading.Interlocked.CompareExchange(ref statusBusy, 1, 0) != 0) return;

            WaitCallback work = delegate
            {
                bool up = false;
                string got = null;
                try
                {
                    up = IsServerListening();
                    // 地址问服务要（服务自己知道走哪张网卡）；服务没起来时用 localhost 兜底
                    got = up ? QueryLanUrl() : (port == 80 ? "http://localhost" : "http://localhost:" + port);
                }
                finally
                {
                    System.Threading.Interlocked.Exchange(ref statusBusy, 0);
                }
                SynchronizationContext ctx = uiCtx;
                if (ctx == null) return;
                ctx.Post(new SendOrPostCallback(delegate { ApplyStatus(up, got); }), null);
            };
            ThreadPool.QueueUserWorkItem(work);
        }

        /// <summary>把探测结果落到菜单与气泡上 —— 只在主线程调用。</summary>
        private static void ApplyStatus(bool up, string got)
        {
            if (string.IsNullOrEmpty(got)) return;
            url = got;
            if (up)
            {
                // 起来过就不再自动干预：之后它挂了要不要管是人的决定，
                // 无人监督地反复重启只会把"为什么起不来"变成"一直在重启"
                serviceEverUp = true;
                bootPending = false;
                if (!bootAnnounced)
                {
                    bootAnnounced = true;
                    Balloon(url, "服务已启动");
                }
            }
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

        /// <summary>
        /// 跑一次本机实现（scripts\autostart-cli.mjs）并拿回那一行 JSON。
        ///
        /// 为什么走命令行而不是在这里直接写注册表：判断口径只允许有一份，那份在
        /// src\shared\autostart.ts；而"注册表里那条现在到底是什么"只能由实现自己回答。
        /// 输出只有一行、几百字节，读满管道缓冲区是不可能的，所以先等退出再读不会卡住。
        /// </summary>
        private static string RunAutostartCli(string verb, out bool ok)
        {
            ok = false;
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(nodeExe);
                psi.Arguments = "\"" + Path.Combine(root, "scripts\\autostart-cli.mjs") + "\" " + verb;
                psi.WorkingDirectory = root;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.StandardOutputEncoding = Encoding.UTF8;
                psi.StandardErrorEncoding = Encoding.UTF8;
                using (Process p = Process.Start(psi))
                {
                    // 40 秒：开自启那一条路上，实现会等一次 UAC 授权（本机最多等 12 秒），
                    // 加上 powershell 与 node 自己的启动开销，这里要留出余量。
                    // 超时不代表失败 —— 启动项到底改没改，由下一次状态读取说。
                    if (!p.WaitForExit(40000))
                    {
                        try { p.Kill(); } catch { }
                        return "";
                    }
                    string so = p.StandardOutput.ReadToEnd();
                    ok = p.ExitCode == 0;
                    return so == null ? "" : so.Trim();
                }
            }
            catch (Exception ex)
            {
                return "{\"ok\":false,\"error\":\"调用本机实现失败：" + ex.Message.Replace("\"", "'") + "\"}";
            }
        }

        /// <summary>问一次本机启动项的真实状态，只用来更新菜单勾选（后台跑，不吊住 UI 线程）。</summary>
        private static void RefreshAutostartState()
        {
            WaitCallback work = delegate
            {
                bool ok;
                string json = RunAutostartCli("status", out ok);
                if (!ok || json.Length == 0) return;
                autoEnabled = ExtractJson(json, "enabled") == "true";
                SynchronizationContext ctx = uiCtx;
                if (ctx == null || autoItem == null) return;
                ctx.Post(new SendOrPostCallback(delegate { autoItem.Checked = autoEnabled; }), null);
            };
            ThreadPool.QueueUserWorkItem(work);
        }

        private static void ToggleAutostart()
        {
            bool want = !autoEnabled;
            Balloon(want
                ? "正在设置开机自动启动…（写本机启动项要管理员授权，屏幕上会弹一个授权窗口，点「是」）"
                : "正在取消开机自动启动…");

            bool ok;
            string json = RunAutostartCli(want ? "on" : "off", out ok);
            // 授权窗口有可能还挂在屏幕上等人点：那一次调用报不出结果，
            // 所以勾选状态一律"再读一次"，不拿这一次调用的话当结论。
            RefreshAutostartState();

            string msg = ExtractJson(json, "error");
            if (msg.Length == 0) msg = ExtractJson(json, "detail");
            if (msg.Length == 0) msg = "本机没能问出结果（检查 runtime\\node.exe 是否还在）";
            if (ok) Balloon(msg, want ? "已请求开启开机自动启动" : "已取消开机自动启动");
            else Balloon(msg, "开机自动启动没有改动", ToolTipIcon.Warning);
        }
    }
}
