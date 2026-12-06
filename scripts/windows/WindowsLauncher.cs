using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows.Forms;

internal sealed class Launcher : Form
{
    private readonly string root = AppDomain.CurrentDomain.BaseDirectory;
    private readonly Label status = new Label();
    private readonly Button manage = new Button();
    private bool legacyConsole;
    private readonly Timer timer = new Timer();
    private readonly bool instancesOnly;
    private string installedBuild;
    private Process backend;
    private string latestLine = "";
    private bool checking;
    private bool closing;
    private const int DefaultPort = 8787;
    private const int LastManagementPort = 8799;
    private int consolePort = DefaultPort;
    private string ConsoleUrl { get { return "http://127.0.0.1:" + consolePort + "/"; } }

    [STAThread]
    private static void Main()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new Launcher(Array.IndexOf(Environment.GetCommandLineArgs(), "--instances-only") >= 0));
    }

    internal Launcher(bool instancesOnly)
    {
        this.instancesOnly = instancesOnly;
        Text = "DSH 远程控制台";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath) ?? SystemIcons.Application;
        StartPosition = FormStartPosition.CenterScreen;
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(440, 174);
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        Font = new Font("Microsoft YaHei UI", 10);
        status.SetBounds(20, 22, 400, 64);
        status.Text = instancesOnly ? "正在启动 DSH 实例管理…" : "正在启动控制台和 DSH…";
        manage.SetBounds(20, 108, 126, 36);
        manage.Text = "打开栖桥";
        manage.Enabled = false;
        manage.Click += delegate { Process.Start(ConsoleUrl + "instances/"); };
        var exit = new Button { Text = "退出" };
        exit.SetBounds(154, 108, 92, 36);
        exit.Click += delegate { Close(); };
        Controls.AddRange(new Control[] { status, manage, exit });
        timer.Interval = 1100;
        timer.Tick += async delegate { await RefreshStatus(); };
        Shown += delegate { StartBackend(); };
        FormClosing += delegate { StopBackend(); };
    }

    private void StartBackend()
    {
        try
        {
            if (installedBuild == null)
            {
                using (var sha = SHA256.Create())
                using (var source = File.OpenRead(Path.Combine(root, "app", "server", "backend.mjs")))
                    installedBuild = BitConverter.ToString(sha.ComputeHash(source)).Replace("-", "").ToLowerInvariant();
            }
            if (!CanListen(consolePort))
            {
                status.Text = "正在检查已运行的控制台…";
                timer.Start();
                return;
            }
            int dshPort = 3080;
            bool managementOnly = instancesOnly || consolePort != DefaultPort;
            while (!managementOnly && dshPort <= 3099 && !CanListen(dshPort)) dshPort++;
            var mode = managementOnly || dshPort > 3099 ? "--instances-only" : "--managed";
            if (!instancesOnly && mode == "--instances-only") mode += " --resume-only";
            var app = Path.Combine(root, "app");
            var info = new ProcessStartInfo(Path.Combine(root, "runtime", "node.exe"), "server/backend.mjs " + mode + " --launcher-stdin")
            {
                WorkingDirectory = app,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            info.EnvironmentVariables["PORT"] = consolePort.ToString();
            info.EnvironmentVariables["PUBLIC_PORT"] = consolePort.ToString();
            info.EnvironmentVariables["DSH_PORT"] = dshPort.ToString();
            info.EnvironmentVariables.Remove("QIBRIDGE_LEGACY_CONSOLE");
            if (legacyConsole) info.EnvironmentVariables["QIBRIDGE_LEGACY_CONSOLE"] = "1";
            backend = new Process { StartInfo = info };
            backend.OutputDataReceived += delegate(object sender, DataReceivedEventArgs args)
            {
                if (args.Data != null && args.Data.StartsWith("DSH stopped (")) latestLine = args.Data.Contains("EPERM") ? "DSH 启动权限不足。" : "DSH 启动后退出，正在重试（端口 " + dshPort + "）。";
            };
            backend.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs args)
            {
                if (args.Data == null) return;
                if (args.Data.Contains("EADDRINUSE")) latestLine = consolePort + " 端口已被占用。";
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

    private bool TryManagementPort()
    {
        if (backend != null || consolePort >= LastManagementPort) return false;
        consolePort++;
        timer.Stop();
        StartBackend();
        return true;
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
                manage.Enabled = false;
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
                manage.Enabled = Regex.IsMatch(ping, "\"buildId\"\\s*:\\s*\"" + installedBuild + "\"")
                    && Regex.IsMatch(ping, "\"dshInstances\"\\s*:\\s*true");
                if (!manage.Enabled)
                {
                    if (consolePort == DefaultPort)
                        legacyConsole = ping.Contains("\"csrfToken\"") && ping.Contains("\"streamReplay\"") && ping.Contains("\"sessionStatus\"");
                    if (TryManagementPort()) return;
                    status.Text = consolePort + " 端口上没有可用的栖桥服务。";
                    return;
                }
                if (managed && !ready)
                    status.Text = latestLine.Length == 0 ? "栖桥已就绪，默认 DSH 正在启动。" : latestLine;
                else
                    status.Text = "栖桥已就绪（端口 " + consolePort + "）。";
            }
        }
        catch (WebException)
        {
            if (!closing)
            {
                manage.Enabled = false;
                if (backend == null && CanListen(consolePort))
                {
                    timer.Stop();
                    StartBackend();
                }
                else if (backend == null && !TryManagementPort()) status.Text = consolePort + " 正被占用，暂时无法连接控制台。";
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
