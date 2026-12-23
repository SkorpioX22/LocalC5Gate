// FPVGate C5MK Broadcast desktop launcher.
//
// A single Windows executable that unpacks the bundled Node.js companion into
// the user's local app data folder and drives it without a console window.
// Built with the .NET Framework C# 5 compiler so the stream PC needs no extra
// runtime beyond stock Windows 10/11. See build/build.ps1.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace FpvGateBroadcast
{
    // Applies the dark Windows title bar on Windows 10 2004+ and Windows 11.
    internal static class NativeTheme
    {
        [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

        public static void DarkTitleBar(Form form)
        {
            if (form.IsHandleCreated)
            {
                Apply(form.Handle);
            }
            else
            {
                form.HandleCreated += delegate { Apply(form.Handle); };
            }
        }

        private static void Apply(IntPtr hwnd)
        {
            try
            {
                int on = 1;
                if (DwmSetWindowAttribute(hwnd, 20, ref on, sizeof(int)) != 0)
                {
                    DwmSetWindowAttribute(hwnd, 19, ref on, sizeof(int));
                }
            }
            catch { }
        }
    }

    internal static class Program
    {
        [STAThread]
        internal static int Main(string[] args)
        {
            bool selfTest = false;
            string resultFile = null;
            int forcedPort = 0;
            bool startSim = false;
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (a == "--self-test") selfTest = true;
                else if (a == "--sim") startSim = true;
                else if (a == "--result-file" && i + 1 < args.Length) resultFile = args[++i];
                else if (a == "--port" && i + 1 < args.Length)
                {
                    int p;
                    if (int.TryParse(args[++i], out p)) forcedPort = p;
                }
            }

            if (selfTest) return SelfTest.Run(resultFile, forcedPort);

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool created;
            Mutex instanceMutex = new Mutex(true, "Local\\FPVGateBroadcastLauncher", out created);
            if (!created)
            {
                // Another copy is already running (possibly minimized to the
                // tray). Ask it to show its window, then exit quietly.
                bool signaled = false;
                try
                {
                    using (EventWaitHandle ev = EventWaitHandle.OpenExisting("Local\\FPVGateBroadcastShow"))
                    {
                        signaled = ev.Set();
                    }
                }
                catch { }
                if (!signaled)
                {
                    try
                    {
                        string portFile = Path.Combine(BaseDirectory(), "port.txt");
                        if (File.Exists(portFile))
                        {
                            string url = File.ReadAllText(portFile).Trim();
                            if (url.StartsWith("http://")) OpenUrl(url + "/config");
                        }
                    }
                    catch { }
                }
                instanceMutex.Dispose();
                return 0;
            }

            // Setup protects the new launcher without blocking installation
            // while an older portable build is open.
            using (Mutex setupGuard = new Mutex(false, "Local\\LocalC5GateInstalledLauncher"))
            try
            {
                Payload payload = new Payload(BaseDirectory());
                if (payload.NeedsExtract())
                {
                    SplashForm splash = new SplashForm();
                    splash.Show();
                    splash.Refresh();
                    Application.DoEvents();
                    try
                    {
                        payload.EnsureExtracted();
                    }
                    finally
                    {
                        splash.Close();
                        splash.Dispose();
                    }
                }
                MainForm form = new MainForm(payload, startSim);
                Application.Run(form);
                return 0;
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "LocalC5Gate could not start.\n\n" + ex.Message,
                    "LocalC5Gate",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
                return 1;
            }
            finally
            {
                try { instanceMutex.ReleaseMutex(); } catch { }
                instanceMutex.Dispose();
            }
        }

        internal static string BaseDirectory()
        {
            return Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "FPVGateBroadcast");
        }

        internal static void OpenUrl(string url)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(url);
                psi.UseShellExecute = true;
                Process.Start(psi);
            }
            catch { }
        }
    }

    // Resolves the installed copy of the bundled payload. Data lives outside the
    // extracted app folder so updates and re-extraction never touch settings.
    internal sealed class Payload
    {
        public readonly string BaseDir;
        public readonly string AppDir;
        public readonly string DataDir;

        public Payload(string baseDir)
        {
            BaseDir = baseDir;
            AppDir = Path.Combine(baseDir, "app");
            DataDir = Path.Combine(baseDir, "data");
        }

        public bool NeedsExtract()
        {
            try
            {
                string marker = Path.Combine(AppDir, ".payload-id");
                if (!File.Exists(marker)) return true;
                if (File.ReadAllText(marker).Trim() != LauncherInfo.PayloadId) return true;
                if (!File.Exists(Path.Combine(AppDir, "node.exe"))) return true;
                if (!File.Exists(Path.Combine(AppDir, "broadcast\\src\\server.js"))) return true;
                return false;
            }
            catch
            {
                return true;
            }
        }

        public void EnsureExtracted()
        {
            Directory.CreateDirectory(BaseDir);
            Directory.CreateDirectory(DataDir);
            if (!NeedsExtract()) return;

            if (Directory.Exists(AppDir))
            {
                try { Directory.Delete(AppDir, true); }
                catch { }
            }
            Directory.CreateDirectory(AppDir);

            Assembly asm = Assembly.GetExecutingAssembly();
            using (Stream res = asm.GetManifestResourceStream("payload.zip"))
            {
                if (res == null) throw new InvalidOperationException("Bundled companion payload is missing from this executable.");
                using (ZipArchive zip = new ZipArchive(res, ZipArchiveMode.Read))
                {
                    foreach (ZipArchiveEntry entry in zip.Entries)
                    {
                        string name = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                        string dest = Path.GetFullPath(Path.Combine(AppDir, name));
                        if (!dest.StartsWith(AppDir, StringComparison.OrdinalIgnoreCase)) continue;
                        if (entry.FullName.EndsWith("/"))
                        {
                            Directory.CreateDirectory(dest);
                            continue;
                        }
                        Directory.CreateDirectory(Path.GetDirectoryName(dest));
                        using (Stream input = entry.Open())
                        using (FileStream output = new FileStream(dest, FileMode.Create, FileAccess.Write, FileShare.None))
                        {
                            input.CopyTo(output);
                        }
                    }
                }
            }
            File.WriteAllText(Path.Combine(AppDir, ".payload-id"), LauncherInfo.PayloadId, new UTF8Encoding(false));
        }
    }

    internal static class PortUtil
    {
        public static int FindFreePort()
        {
            for (int port = 4173; port <= 4193; port++)
            {
                try
                {
                    TcpListener listener = new TcpListener(IPAddress.Loopback, port);
                    listener.Start();
                    listener.Stop();
                    return port;
                }
                catch
                {
                    // Port taken, try the next one.
                }
            }
            TcpListener any = new TcpListener(IPAddress.Loopback, 0);
            any.Start();
            int picked = ((IPEndPoint)any.LocalEndpoint).Port;
            any.Stop();
            return picked;
        }
    }

    // Keeps the Node child and any PowerShell audio workers in one job so a
    // launcher crash cannot leave an orphan server holding the port.
    internal static class JobObject
    {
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

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr hJob, int infoType, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint length);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        private const int JobObjectExtendedLimitInformation = 9;
        private const uint JobObjectLimitKillOnJobClose = 0x2000;

        public static IntPtr CreateKillOnClose()
        {
            IntPtr job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) return IntPtr.Zero;
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = JobObjectLimitKillOnJobClose;
            bool ok = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                ref info,
                (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION)));
            if (!ok)
            {
                CloseHandle(job);
                return IntPtr.Zero;
            }
            return job;
        }

        public static void Assign(IntPtr job, Process process)
        {
            if (job == IntPtr.Zero || process == null) return;
            try { AssignProcessToJobObject(job, process.Handle); }
            catch { }
        }

        public static void Close(IntPtr job)
        {
            if (job != IntPtr.Zero) CloseHandle(job);
        }
    }

    // Owns one Node.js server process and buffers its output for the log dialog.
    internal sealed class ServerProcess : IDisposable
    {
        private const int MaxLogLines = 600;
        private readonly string appDir;
        private readonly List<string> log = new List<string>();
        private readonly object gate = new object();
        private Process proc;
        private IntPtr job = IntPtr.Zero;

        public ServerProcess(string appDir)
        {
            this.appDir = appDir;
        }

        public bool HasExited
        {
            get
            {
                Process p = proc;
                if (p == null) return true;
                try { return p.HasExited; }
                catch { return true; }
            }
        }

        public int ExitCode
        {
            get
            {
                Process p = proc;
                if (p == null) return -1;
                try { return p.ExitCode; }
                catch { return -1; }
            }
        }

        public bool StartWithDataDir(int port, bool sim, bool audio, string dataDir)
        {
            string nodeExe = Path.Combine(appDir, "node.exe");
            string serverJs = Path.Combine(appDir, "broadcast\\src\\server.js");
            StringBuilder args = new StringBuilder();
            args.Append(Quote(serverJs));
            args.Append(" --host 127.0.0.1 --port ").Append(port);
            args.Append(" --data-dir ").Append(Quote(dataDir));
            if (sim) args.Append(" --sim");
            if (!audio) args.Append(" --no-audio");
            return StartWithArgs(nodeExe, args.ToString());
        }

        private bool StartWithArgs(string exe, string arguments)
        {
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = exe;
            psi.Arguments = arguments;
            psi.WorkingDirectory = appDir;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;

            Process p = new Process();
            p.StartInfo = psi;
            p.OutputDataReceived += OnOutput;
            p.ErrorDataReceived += OnOutput;
            try
            {
                if (!p.Start())
                {
                    AddLog("Could not start the bundled Node runtime.");
                    p.Dispose();
                    return false;
                }
            }
            catch (Exception ex)
            {
                AddLog("Could not start the bundled Node runtime: " + ex.Message);
                p.Dispose();
                return false;
            }
            proc = p;
            try
            {
                job = JobObject.CreateKillOnClose();
                if (job != IntPtr.Zero) JobObject.Assign(job, p);
            }
            catch { }
            p.BeginOutputReadLine();
            p.BeginErrorReadLine();
            return true;
        }

        private void OnOutput(object sender, DataReceivedEventArgs e)
        {
            if (e.Data != null) AddLog(e.Data);
        }

        private void AddLog(string line)
        {
            lock (gate)
            {
                log.Add(line);
                if (log.Count > MaxLogLines) log.RemoveAt(0);
            }
        }

        public string GetLog()
        {
            lock (gate)
            {
                return string.Join(Environment.NewLine, log.ToArray());
            }
        }

        public void Stop()
        {
            Process p = proc;
            proc = null;
            if (p != null)
            {
                try
                {
                    if (!p.HasExited)
                    {
                        // Kill the whole tree so speech and beep workers close
                        // with the server instead of lingering in the tray.
                        try
                        {
                            ProcessStartInfo tsi = new ProcessStartInfo("taskkill", "/PID " + p.Id + " /T /F");
                            tsi.UseShellExecute = false;
                            tsi.CreateNoWindow = true;
                            tsi.RedirectStandardOutput = true;
                            tsi.RedirectStandardError = true;
                            using (Process tk = Process.Start(tsi))
                            {
                                if (tk != null) tk.WaitForExit(3000);
                            }
                        }
                        catch { }
                        try { p.WaitForExit(1500); } catch { }
                        if (!p.HasExited)
                        {
                            try { p.Kill(); } catch { }
                        }
                    }
                }
                catch { }
                try { p.Dispose(); } catch { }
            }
            if (job != IntPtr.Zero)
            {
                JobObject.Close(job);
                job = IntPtr.Zero;
            }
        }

        public void Dispose()
        {
            Stop();
        }

        private static string Quote(string value)
        {
            return "\"" + value.Replace("\"", "\\\"") + "\"";
        }
    }

    internal static class HttpUtil
    {
        public static string Get(string url, int timeoutMs, out int status)
        {
            status = 0;
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                req.Proxy = null;
                req.Method = "GET";
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.KeepAlive = false;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                using (StreamReader reader = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    status = (int)resp.StatusCode;
                    return reader.ReadToEnd();
                }
            }
            catch (WebException ex)
            {
                HttpWebResponse resp = ex.Response as HttpWebResponse;
                if (resp != null)
                {
                    try
                    {
                        status = (int)resp.StatusCode;
                        using (StreamReader reader = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                        {
                            return reader.ReadToEnd();
                        }
                    }
                    catch { }
                }
                status = 0;
                return null;
            }
            catch
            {
                status = 0;
                return null;
            }
        }

        public static string Get(string url, int timeoutMs)
        {
            int status;
            return Get(url, timeoutMs, out status);
        }
    }

    internal sealed class StateInfo
    {
        public bool Ok;
        public string Error = "";
        public string ReceiverMode = "";
        public string ReceiverStatus = "";
        public bool ReceiverConnected;
        public string ReceiverPath = "";
        public string ReceiverFirmware = "";
        public string ReceiverError = "";
        public bool ReceiverRetrying;
        public bool ReceiverStreaming;
        public bool AudioDisabled;
        public bool SpeechReady;
        public string SpeechError = "";
        public string SpeechLastError = "";
        public string DefaultVoice = "";
        public int VoiceCount;
        public bool BeepsReady;
        public string BeepsError = "";
        public string BeepsLastError = "";

        public static StateInfo Fetch(string stateUrl)
        {
            StateInfo info = new StateInfo();
            int status;
            string body = HttpUtil.Get(stateUrl, 1200, out status);
            if (status != 200 || body == null)
            {
                info.Error = status == 0 ? "No response" : "HTTP " + status;
                return info;
            }
            try
            {
                JavaScriptSerializer js = new JavaScriptSerializer();
                Dictionary<string, object> root = js.DeserializeObject(body) as Dictionary<string, object>;
                if (root == null)
                {
                    info.Error = "Unexpected state response";
                    return info;
                }
                info.Ok = true;

                Dictionary<string, object> recv = Obj(Get(root, "receiver"));
                info.ReceiverMode = Str(recv, "mode");
                info.ReceiverStatus = Str(recv, "status");
                info.ReceiverConnected = Bool(recv, "connected");
                info.ReceiverPath = Str(recv, "path");
                info.ReceiverFirmware = Str(recv, "firmware");
                info.ReceiverError = Str(recv, "error");
                info.ReceiverRetrying = Bool(recv, "retrying");
                // Absent means an older companion; treat it as streaming so the
                // launcher does not warn on a version that predates the field.
                info.ReceiverStreaming = Get(recv, "streaming") == null ? true : Bool(recv, "streaming");

                Dictionary<string, object> audio = Obj(Get(root, "audio"));
                if (audio != null)
                {
                    info.AudioDisabled = Bool(audio, "disabled");
                    Dictionary<string, object> speech = Obj(Get(audio, "speech"));
                    info.SpeechReady = Bool(speech, "ready");
                    info.SpeechError = Str(speech, "error");
                    info.SpeechLastError = Str(speech, "lastError");
                    info.DefaultVoice = Str(speech, "defaultVoice");
                    object voicesObj = Get(speech, "voices");
                    ICollection voices = voicesObj as ICollection;
                    if (voices != null) info.VoiceCount = voices.Count;
                    Dictionary<string, object> beeps = Obj(Get(audio, "beeps"));
                    info.BeepsReady = Bool(beeps, "ready");
                    info.BeepsError = Str(beeps, "error");
                    info.BeepsLastError = Str(beeps, "lastError");
                }
                return info;
            }
            catch (Exception ex)
            {
                info.Ok = false;
                info.Error = ex.Message;
                return info;
            }
        }

        private static object Get(Dictionary<string, object> d, string key)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v)) return v;
            return null;
        }

        private static Dictionary<string, object> Obj(object o)
        {
            return o as Dictionary<string, object>;
        }

        private static string Str(Dictionary<string, object> d, string key)
        {
            object v = Get(d, key);
            if (v == null) return "";
            return Convert.ToString(v);
        }

        private static bool Bool(Dictionary<string, object> d, string key)
        {
            object v = Get(d, key);
            if (v is bool) return (bool)v;
            return false;
        }
    }

    internal static class SelfTest
    {
        // Exercises the packaged executable end to end: payload extraction,
        // bundled Node runtime, simulator auto-connect, API and both pages.
        // Used by build verification so the shipped exe is tested, not only the
        // Node source tree.
        public static int Run(string resultFile, int forcedPort)
        {
            List<string> lines = new List<string>();
            string tempBase = Path.Combine(Path.GetTempPath(), "fpvgate-broadcast-selftest-" + Process.GetCurrentProcess().Id);
            ServerProcess server = null;
            bool pass = false;
            try
            {
                DeleteDir(tempBase);
                Payload payload = new Payload(tempBase);
                payload.EnsureExtracted();
                if (!File.Exists(Path.Combine(payload.AppDir, "node.exe"))) throw new Exception("Extraction did not produce node.exe.");
                if (!File.Exists(Path.Combine(payload.AppDir, "broadcast\\node_modules\\serialport\\package.json"))) throw new Exception("Extraction did not produce the serialport dependency.");
                if (!File.Exists(Path.Combine(payload.AppDir, "multipilot\\web\\laps.js"))) throw new Exception("Extraction did not produce the shared lap detector.");
                if (!File.Exists(Path.Combine(payload.AppDir, "multipilot\\web\\c5mk-link.js"))) throw new Exception("Extraction did not produce the shared channel link helpers.");
                lines.Add("PASS payload extracted (" + payload.AppDir + ")");

                int port = forcedPort > 0 ? forcedPort : PortUtil.FindFreePort();
                server = new ServerProcess(payload.AppDir);
                if (!server.StartWithDataDir(port, true, false, payload.DataDir))
                {
                    throw new Exception("Companion process did not start.");
                }
                string baseUrl = "http://127.0.0.1:" + port;
                StateInfo state = null;
                Stopwatch watch = Stopwatch.StartNew();
                while (watch.ElapsedMilliseconds < 25000)
                {
                    if (server.HasExited) break;
                    StateInfo s = StateInfo.Fetch(baseUrl + "/api/state");
                    if (s.Ok && s.ReceiverConnected && s.ReceiverMode == "sim")
                    {
                        state = s;
                        break;
                    }
                    Thread.Sleep(200);
                }
                if (state == null)
                {
                    throw new Exception("Simulated receiver did not become ready. Log: " + server.GetLog());
                }
                lines.Add("PASS /api/state: simulated receiver connected");
                if (!state.ReceiverStreaming) throw new Exception("Simulated receiver reported connected but not streaming.");
                string log = server.GetLog();
                if (log.Contains("Broadcast companion listening on " + baseUrl)) lines.Add("PASS startup log reports " + baseUrl);
                else lines.Add("WARN startup log did not contain the listening URL");

                int status;
                string config = HttpUtil.Get(baseUrl + "/config", 3000, out status);
                if (status == 200 && config != null && config.Contains("FPVGate C5MK Broadcast Config")) lines.Add("PASS /config HTML 200");
                else throw new Exception("/config failed with status " + status);

                string overlay = HttpUtil.Get(baseUrl + "/overlay", 3000, out status);
                if (status == 200 && overlay != null && overlay.Contains("overlay.js")) lines.Add("PASS /overlay HTML 200");
                else throw new Exception("/overlay failed with status " + status);

                string apiConfig = HttpUtil.Get(baseUrl + "/api/config", 3000, out status);
                if (status == 200 && apiConfig != null && apiConfig.Contains("\"pilots\"")) lines.Add("PASS /api/config JSON 200");
                else throw new Exception("/api/config failed with status " + status);

                string css = HttpUtil.Get(baseUrl + "/css/overlay.css", 3000, out status);
                if (status == 200 && css != null && css.Length > 100) lines.Add("PASS static assets served");
                else throw new Exception("/css/overlay.css failed with status " + status);

                if (Directory.Exists(payload.DataDir)) lines.Add("PASS data directory created at " + payload.DataDir);
                else throw new Exception("Data directory was not created.");
                pass = true;
            }
            catch (Exception ex)
            {
                lines.Add("FAIL " + ex.Message);
                if (server != null)
                {
                    lines.Add("--- companion log ---");
                    lines.Add(server.GetLog());
                }
            }
            finally
            {
                if (server != null)
                {
                    server.Dispose();
                }
                try { DeleteDir(tempBase); } catch { }
            }
            lines.Add(pass ? "RESULT: PASS" : "RESULT: FAIL");
            if (resultFile != null)
            {
                try { File.WriteAllLines(resultFile, lines.ToArray(), new UTF8Encoding(false)); }
                catch { }
            }
            return pass ? 0 : 1;
        }

        private static void DeleteDir(string path)
        {
            if (Directory.Exists(path))
            {
                try { Directory.Delete(path, true); } catch { }
            }
        }
    }
}
