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
using System.IO;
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
        private static NotifyIcon tray;
        private static ToolStripMenuItem autoItem;
        private static ToolStripMenuItem statusItem;
        private static System.Windows.Forms.Timer statusTimer;
        private static string startupBat;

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
                url = port == 80 ? "http://localhost" : "http://localhost:" + port;

                startupBat = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.Startup), "WMS-Tray.bat");

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                BuildTray();
                StartServer();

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

        /// <summary>运行一个 node 脚本；返回标准输出（失败时返回错误信息）</summary>
        private static string RunNode(string scriptRelativePath, bool wait)
        {
            string script = Path.Combine(root, scriptRelativePath.Replace('/', '\\'));
            ProcessStartInfo psi = new ProcessStartInfo(nodeExe);
            psi.Arguments = "\"" + script + "\"";
            psi.WorkingDirectory = root;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;

            Process p = Process.Start(psi);
            if (!wait) return "";
            string output = p.StandardOutput.ReadToEnd();
            string error = p.StandardError.ReadToEnd();
            p.WaitForExit(60000);
            return output + error;
        }

        private static void StartServer()
        {
            if (IsServerListening()) return;
            try
            {
                RunNode("scripts/launch-hidden.mjs", false);
            }
            catch (Exception ex)
            {
                Balloon("启动失败：" + ex.Message, "仓库管理系统", ToolTipIcon.Error);
                return;
            }

            for (int i = 0; i < 30; i++)
            {
                Thread.Sleep(500);
                if (IsServerListening()) return;
            }
        }

        private static void StopServer()
        {
            try { RunNode("scripts/stop-server.mjs", true); } catch { }

            for (int i = 0; i < 20; i++)
            {
                if (!IsServerListening()) return;
                Thread.Sleep(250);
            }
        }

        private static void RestartServer()
        {
            StopServer();
            Thread.Sleep(600);
            StartServer();
        }

        // ------------------------------------------------------------ 托盘界面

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

            menu.Items.Add("重启服务", null, delegate
            {
                Balloon("正在重启服务…");
                RestartServer();
                UpdateStatus();
                if (IsServerListening()) Balloon("服务已重启");
                else Balloon("重启后没有起来，请右键「查看运行日志」", "注意", ToolTipIcon.Warning);
            });
            menu.Items.Add("停止服务", null, delegate
            {
                StopServer();
                UpdateStatus();
                if (IsServerListening()) Balloon("服务还在运行，可能被别的程序占用", "注意", ToolTipIcon.Warning);
                else Balloon("服务已停止。其它电脑将无法访问。");
            });
            menu.Items.Add("立即备份数据", null, delegate
            {
                Balloon("正在备份，请稍候…");
                string output = RunNode("scripts/backup.mjs", true);
                string lastName = "";
                string[] lines = output.Split('\n');
                for (int i = 0; i < lines.Length; i++)
                {
                    if (lines[i].IndexOf("备份完成", StringComparison.Ordinal) >= 0)
                    {
                        lastName = lines[i].Trim();
                    }
                }
                if (lastName.Length > 0) Balloon(lastName, "备份完成");
                else Balloon("备份失败：" + output.Trim(), "错误", ToolTipIcon.Error);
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
            tray.Icon = SystemIcons.Application;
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
            if (statusItem != null)
            {
                statusItem.Text = up ? "状态：运行中（" + url + "）" : "状态：已停止";
            }
            if (tray != null)
            {
                tray.Text = "笔记本仓库管理系统 - " + (up ? "运行中" : "已停止");
            }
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
                    string line;
                    if (File.Exists(exe))
                    {
                        line = "start \"\" \"" + exe + "\"";
                    }
                    else
                    {
                        // 没有 exe 时退回 vbs 方案（文件名必须是英文，cmd 解析中文路径会出错）
                        line = "wscript.exe \"" + Path.Combine(root, "start-hidden.vbs") + "\"";
                    }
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
