using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows.Forms;

internal sealed class Launcher : Form
{
    private readonly string root = AppDomain.CurrentDomain.BaseDirectory;
    private readonly Label status = new Label();
    private readonly Button open = new Button();
    private readonly Timer timer = new Timer();
    private Process backend;
    private string latestLine = "";
    private bool checking;
    private bool closing;
    private const string ConsoleUrl = "http://127.0.0.1:8787/";

    [STAThread]
    private static void Main()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new Launcher());
    }

    internal Launcher()
    {
        Text = "DSH 远程控制台";
        StartPosition = FormStartPosition.CenterScreen;
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(440, 174);
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        Font = new Font("Microsoft YaHei UI", 10);
        status.SetBounds(20, 22, 400, 64);
        status.Text = "正在启动控制台和 DSH…";
        open.SetBounds(20, 108, 126, 36);
        open.Text = "打开控制台";
        open.Enabled = false;
        open.Click += delegate { Process.Start(ConsoleUrl); };
        var exit = new Button { Text = "退出" };
        exit.SetBounds(154, 108, 92, 36);
        exit.Click += delegate { Close(); };
        Controls.AddRange(new Control[] { status, open, exit });
        timer.Interval = 1100;
        timer.Tick += async delegate { await RefreshStatus(); };
        Shown += delegate { StartBackend(); };
        FormClosing += delegate { StopBackend(); };
    }

    private void StartBackend()
    {
        try
        {
            if (!CanListen(8787))
            {
                status.Text = "正在检查已运行的控制台…";
                timer.Start();
                return;
            }
            int dshPort = 3080;
            while (dshPort <= 3099 && !CanListen(dshPort)) dshPort++;
            if (dshPort > 3099)
            {
                status.Text = "3080–3099 没有空闲端口，无法启动 DSH。";
                return;
            }
            var app = Path.Combine(root, "app");
            var info = new ProcessStartInfo(Path.Combine(root, "runtime", "node.exe"), "server/backend.mjs --managed --launcher-stdin")
            {
                WorkingDirectory = app,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            info.EnvironmentVariables.Remove("PORT");
            info.EnvironmentVariables.Remove("PUBLIC_PORT");
            info.EnvironmentVariables["DSH_PORT"] = dshPort.ToString();
            backend = new Process { StartInfo = info };
            backend.OutputDataReceived += delegate(object sender, DataReceivedEventArgs args)
            {
                if (args.Data != null && args.Data.StartsWith("DSH stopped (")) latestLine = args.Data.Contains("EPERM") ? "DSH 启动权限不足。" : "DSH 启动后退出，正在重试（端口 " + dshPort + "）。";
            };
            backend.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs args)
            {
                if (args.Data == null) return;
                if (args.Data.Contains("EADDRINUSE")) latestLine = "8787 端口已被占用。请先退出旧的远程控制台。";
                if (args.Data.Contains("Cannot locate DSH CLI")) latestLine = "未找到 DSH。请先安装 DSH，或设置 DSH_CLI_JS。";
            };
            backend.Start();
            backend.BeginOutputReadLine();
            backend.BeginErrorReadLine();
            timer.Start();
        }
        catch (Exception error)
        {
            status.Text = "控制台启动失败。" + Environment.NewLine + error.Message;
        }
    }

    private static bool CanListen(int port)
    {
        var listener = new TcpListener(IPAddress.Loopback, port);
        try
        {
            listener.ExclusiveAddressUse = true;
            listener.Start();
            return true;
        }
        catch (SocketException error)
        {
            if (error.SocketErrorCode != SocketError.AddressAlreadyInUse && error.SocketErrorCode != SocketError.AccessDenied) throw;
            return false;
        }
        finally { listener.Stop(); }
    }

    private async Task RefreshStatus()
    {
        if (checking || closing) return;
        checking = true;
        try
        {
            if (backend != null && backend.HasExited)
            {
                backend.WaitForExit();
                timer.Stop();
                status.Text = latestLine.Length == 0 ? "控制台进程已退出，退出码 " + backend.ExitCode : latestLine;
                open.Enabled = false;
                return;
            }
            var request = WebRequest.CreateHttp(ConsoleUrl + (backend == null ? "api/bootstrap" : "api/ping"));
            request.Proxy = null;
            request.Timeout = 1000;
            using (var response = await Task.Run(() => request.GetResponse()))
            using (var reader = new StreamReader(response.GetResponseStream()))
            {
                var ping = await reader.ReadToEndAsync();
                if (closing) return;
                bool managed = ping.Contains("\"managedDshGeneration\"");
                bool ready = Regex.IsMatch(ping, "\"managedDshGeneration\"\\s*:\\s*\"");
                if (backend == null)
                {
                    bool knownConsole = ping.Contains("\"csrfToken\"") && ping.Contains("\"streamReplay\"") && ping.Contains("\"sessionStatus\"");
                    ready = knownConsole && (!managed || ready);
                    status.Text = ready ? "已连接正在运行的控制台。Android 可以连接。" : knownConsole ? "已找到控制台，正在等待 DSH…" : "8787 被其他服务占用，无法启动控制台。";
                }
                else
                    status.Text = ready ? "控制台已就绪。Android 可以连接。" : (latestLine.Length == 0 ? "控制台已启动，正在等待 DSH…" : latestLine);
                open.Enabled = ready;
            }
        }
        catch (WebException)
        {
            if (!closing)
            {
                open.Enabled = false;
                if (backend == null && CanListen(8787))
                {
                    timer.Stop();
                    StartBackend();
                }
                else if (backend == null) status.Text = "8787 正被占用，暂时无法连接控制台。";
            }
        }
        finally { checking = false; }
    }

    private void StopBackend()
    {
        closing = true;
        timer.Stop();
        if (backend == null) return;
        try
        {
            if (!backend.HasExited)
            {
                backend.StandardInput.Close();
                if (!backend.WaitForExit(3000)) backend.Kill();
            }
        }
        catch (InvalidOperationException) { }
        finally { backend.Dispose(); }
    }
}
