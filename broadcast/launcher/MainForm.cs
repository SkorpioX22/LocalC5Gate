// Desktop window for the FPVGate C5MK broadcast companion.
//
// The window answers three questions in order: is the receiver streaming, what
// URL goes into OBS, and how do I open the control panel. It uses the same
// language as the web surfaces: one accent colour, ruled groups instead of
// floating cards, and monospaced values for anything with digits.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;

namespace FpvGateBroadcast
{
    internal sealed class MainForm : Form
    {
        private static readonly Color Bg = Color.FromArgb(11, 14, 18);
        private static readonly Color Panel = Color.FromArgb(17, 21, 26);
        private static readonly Color Field = Color.FromArgb(13, 17, 22);
        private static readonly Color Line = Color.FromArgb(35, 42, 51);
        private static readonly Color Line2 = Color.FromArgb(48, 57, 69);
        private static readonly Color Ink = Color.FromArgb(238, 241, 245);
        private static readonly Color Ink2 = Color.FromArgb(167, 176, 188);
        private static readonly Color Ink3 = Color.FromArgb(109, 118, 131);
        private static readonly Color Accent = Color.FromArgb(77, 155, 245);
        private static readonly Color AccentHover = Color.FromArgb(106, 171, 248);
        private static readonly Color AccentDown = Color.FromArgb(56, 122, 200);
        private static readonly Color AccentInk = Color.FromArgb(6, 16, 28);
        private static readonly Color Good = Color.FromArgb(95, 191, 139);
        private static readonly Color Warn = Color.FromArgb(217, 169, 74);
        private static readonly Color Bad = Color.FromArgb(232, 121, 106);

        private const int LabelWidth = 88;
        private const int RowHeight = 46;
        private const int PadX = 24;

        private readonly Payload payload;
        private readonly System.Windows.Forms.Timer pollTimer;
        private readonly NotifyIcon tray;
        private readonly EventWaitHandle showEvent;
        private readonly Icon appIcon;
        private readonly Image logoImage;

        private ServerProcess serverProc;
        private ServerProcess stoppedShown;
        private bool polling;
        private int pollGeneration;
        private bool suppressSimEvent;
        private bool quitting;
        private bool cleanedUp;
        private string stateKind = "";
        private string footerKind = "";
        private int failedPolls;
        private readonly Stopwatch sinceStart = new Stopwatch();
        private string baseUrl = "";

        private Label headerState;
        private Label receiverValue;
        private Label receiverDetail;
        private Label audioValue;
        private Label audioDetail;
        private TextBox urlBox;
        private Label footerMessage;
        private FlatCheckBox simCheck;

        public MainForm(Payload payload, bool startSim)
        {
            this.payload = payload;
            appIcon = LoadIcon();
            logoImage = LoadLogo();

            Text = "LocalC5Gate";
            Font = new Font("Segoe UI", 9.5f, FontStyle.Regular, GraphicsUnit.Point);
            BackColor = Bg;
            ForeColor = Ink;
            ClientSize = new Size(640, 448);
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            AutoScaleMode = AutoScaleMode.Dpi;
            AutoScaleDimensions = new SizeF(96F, 96F);
            DoubleBuffered = true;
            if (appIcon != null) Icon = appIcon;
            NativeTheme.DarkTitleBar(this);

            BuildUi();
            suppressSimEvent = true;
            simCheck.Checked = startSim;
            suppressSimEvent = false;

            pollTimer = new System.Windows.Forms.Timer();
            pollTimer.Interval = 750;
            pollTimer.Tick += OnPollTick;

            tray = BuildTray();

            showEvent = new EventWaitHandle(false, EventResetMode.AutoReset, "Local\\FPVGateBroadcastShow");
            Thread waiter = new Thread(ShowWaiterLoop);
            waiter.IsBackground = true;
            waiter.Name = "FPVGate show waiter";
            waiter.Start();

            Shown += delegate { pollTimer.Start(); StartServer(); };
            FormClosing += OnFormClosing;
            FormClosed += delegate { Cleanup(); };
        }

        private Icon LoadIcon()
        {
            try
            {
                using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("app.ico"))
                {
                    if (s != null) return new Icon(s);
                }
            }
            catch { }
            return null;
        }

        private Image LoadLogo()
        {
            try
            {
                using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("logo.png"))
                {
                    if (s != null)
                    {
                        // Copy into memory so the image survives disposing the stream.
                        using (Image raw = Image.FromStream(s))
                        {
                            return new Bitmap(raw);
                        }
                    }
                }
            }
            catch { }
            return null;
        }

        // ---- layout ---------------------------------------------------------

        private void BuildUi()
        {
            Panel header = new Panel();
            header.Location = new Point(0, 0);
            header.Size = new Size(640, 66);
            header.BackColor = Panel;
            Controls.Add(header);
            AddRule(header, 65, 640, Line);

            PictureBox logo = new PictureBox();
            logo.Location = new Point(PadX, 18);
            logo.Size = new Size(74, 30);
            logo.BackColor = Panel;
            logo.SizeMode = PictureBoxSizeMode.Zoom;
            if (logoImage != null) logo.Image = logoImage;
            header.Controls.Add(logo);

            AddLabel(header, "LocalC5Gate", 110, 12, 300, 24, 14f, Ink, true);
            AddLabel(header, "Broadcast companion", 111, 37, 300, 20, 9f, Ink3, false);
            headerState = AddLabel(header, "Starting", 350, 21, 266, 24, 10f, Warn, true);
            headerState.TextAlign = ContentAlignment.MiddleRight;

            // Connection rows: label, value, then the detail that explains it.
            int y = 82;
            AddLabel(this, "Receiver", PadX, y + 12, LabelWidth, 22, 9f, Ink3, false);
            receiverValue = AddLabel(this, "Waiting", PadX + LabelWidth, y + 10, 528, 24, 10.5f, Ink, true);
            receiverDetail = AddLabel(this, "", PadX + LabelWidth, y + 30, 528, 18, 8.5f, Ink3, false);
            receiverDetail.AutoEllipsis = true;
            y += RowHeight;
            AddRule(this, y - 2, 640 - PadX * 2, Line);

            AddLabel(this, "Audio", PadX, y + 12, LabelWidth, 22, 9f, Ink3, false);
            audioValue = AddLabel(this, "Starting", PadX + LabelWidth, y + 10, 528, 24, 10.5f, Ink, true);
            audioDetail = AddLabel(this, "", PadX + LabelWidth, y + 30, 528, 18, 8.5f, Ink3, false);
            audioDetail.AutoEllipsis = true;
            y += RowHeight;
            AddRule(this, y - 2, 640 - PadX * 2, Line);

            AddLabel(this, "Overlay", PadX, y + 14, LabelWidth, 22, 9f, Ink3, false);
            urlBox = new TextBox();
            urlBox.Location = new Point(PadX + LabelWidth, y + 10);
            urlBox.Size = new Size(398, 26);
            urlBox.ReadOnly = true;
            urlBox.BackColor = Field;
            urlBox.ForeColor = Ink;
            urlBox.BorderStyle = BorderStyle.FixedSingle;
            urlBox.Font = new Font("Consolas", 9.5f, FontStyle.Regular, GraphicsUnit.Point);
            urlBox.TabStop = true;
            urlBox.Click += delegate { urlBox.SelectAll(); };
            Controls.Add(urlBox);
            Button btnCopy = AddButton("Copy", 640 - PadX - 98, y + 9, 98, 28, false, 9f);
            btnCopy.Click += delegate { CopyOverlayUrl(); };
            y += RowHeight;

            // Actions.
            AddRule(this, 230, 640, Line);
            Button btnPanel = AddButton("Open control panel", PadX, 244, 176, 40, true, 10f);
            btnPanel.Click += delegate { OpenControlPanel(); };
            Button btnOverlay = AddButton("Overlay preview", PadX + 186, 244, 148, 40, false, 10f);
            btnOverlay.Click += delegate { OpenOverlayPreview(); };
            Button btnObs = AddButton("OBS setup steps", PadX + 344, 244, 148, 40, false, 10f);
            btnObs.Click += delegate { ShowObsHelp(); };

            simCheck = new FlatCheckBox();
            simCheck.Text = "Simulation mode (generated test data, no receiver needed)";
            simCheck.Location = new Point(PadX + 2, 298);
            simCheck.Size = new Size(592, 24);
            simCheck.CheckedChanged += delegate
            {
                if (suppressSimEvent) return;
                RestartCompanion();
            };
            Controls.Add(simCheck);

            // Footer.
            AddRule(this, 338, 640, Line);
            footerMessage = AddLabel(this, "Starting the local companion...", PadX, 344, 592, 20, 8.5f, Ink3, false);
            footerMessage.AutoEllipsis = true;

            Button btnData = AddButton("Data folder", PadX, 376, 104, 30, false, 9f);
            btnData.Click += delegate { OpenDataFolder(); };
            Button btnLog = AddButton("View log", PadX + 112, 376, 96, 30, false, 9f);
            btnLog.Click += delegate { ShowLog(); };
            Button btnRestart = AddButton("Restart", PadX + 216, 376, 96, 30, false, 9f);
            btnRestart.Click += delegate { RestartCompanion(); };
            Button btnQuit = AddButton("Quit", 640 - PadX - 84, 376, 84, 30, false, 9f);
            btnQuit.Click += delegate { ExitApp(); };
        }

        private static void AddRule(Control parent, int y, int width, Color color)
        {
            Panel rule = new Panel();
            rule.Location = new Point(parent is Form ? PadX : 0, y);
            rule.Size = new Size(width, 1);
            rule.BackColor = color;
            parent.Controls.Add(rule);
        }

        private Label AddLabel(Control parent, string text, int x, int y, int w, int h, float size, Color color, bool bold)
        {
            Label lbl = new Label();
            lbl.Text = text;
            lbl.Location = new Point(x, y);
            lbl.Size = new Size(w, h);
            lbl.Font = new Font("Segoe UI", size, bold ? FontStyle.Bold : FontStyle.Regular, GraphicsUnit.Point);
            lbl.ForeColor = color;
            lbl.BackColor = Color.Transparent;
            lbl.AutoSize = false;
            lbl.UseMnemonic = false;
            lbl.TextAlign = ContentAlignment.MiddleLeft;
            parent.Controls.Add(lbl);
            return lbl;
        }

        private Button AddButton(string text, int x, int y, int w, int h, bool primary, float fontSize)
        {
            Button btn = new Button();
            btn.Text = text;
            btn.Location = new Point(x, y);
            btn.Size = new Size(w, h);
            btn.Font = new Font("Segoe UI", fontSize, primary ? FontStyle.Bold : FontStyle.Regular, GraphicsUnit.Point);
            btn.FlatStyle = FlatStyle.Flat;
            btn.UseVisualStyleBackColor = false;
            btn.Cursor = Cursors.Hand;
            btn.FlatAppearance.BorderSize = 1;
            if (primary)
            {
                btn.BackColor = Accent;
                btn.ForeColor = AccentInk;
                btn.FlatAppearance.BorderColor = Accent;
                btn.FlatAppearance.MouseOverBackColor = AccentHover;
                btn.FlatAppearance.MouseDownBackColor = AccentDown;
            }
            else
            {
                btn.BackColor = Panel;
                btn.ForeColor = Ink;
                btn.FlatAppearance.BorderColor = Line2;
                btn.FlatAppearance.MouseOverBackColor = Color.FromArgb(26, 32, 39);
                btn.FlatAppearance.MouseDownBackColor = Color.FromArgb(21, 26, 32);
            }
            Controls.Add(btn);
            return btn;
        }

        private NotifyIcon BuildTray()
        {
            NotifyIcon icon = new NotifyIcon();
            icon.Icon = appIcon != null ? appIcon : SystemIcons.Application;
            icon.Text = "LocalC5Gate";
            ContextMenuStrip menu = new ContextMenuStrip();
            menu.Items.Add("Show window", null, delegate { ShowFromTray(); });
            menu.Items.Add("Open control panel", null, delegate { ShowFromTray(); OpenControlPanel(); });
            menu.Items.Add("Overlay preview", null, delegate { OpenOverlayPreview(); });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Quit", null, delegate { ExitApp(); });
            icon.ContextMenuStrip = menu;
            icon.DoubleClick += delegate { ShowFromTray(); };
            icon.Visible = true;
            return icon;
        }

        // ---- server lifecycle ----------------------------------------------

        private void StartServer()
        {
            StopServerOnly();
            stoppedShown = null;
            failedPolls = 0;
            bool sim = simCheck.Checked;
            int port = PortUtil.FindFreePort();
            baseUrl = "http://127.0.0.1:" + port;
            Directory.CreateDirectory(payload.DataDir);
            try { File.WriteAllText(Path.Combine(payload.BaseDir, "port.txt"), baseUrl, new System.Text.UTF8Encoding(false)); }
            catch { }

            serverProc = new ServerProcess(payload.AppDir);
            sinceStart.Restart();
            bool started = serverProc.StartWithDataDir(port, sim, true, payload.DataDir);

            urlBox.Text = baseUrl + "/overlay";
            SetHeader("Starting", Warn);
            receiverValue.Text = "Starting";
            receiverValue.ForeColor = Ink2;
            receiverDetail.Text = sim ? "Simulation mode selected" : "Looking for the receiver over USB";
            audioValue.Text = "Starting";
            audioValue.ForeColor = Ink2;
            audioDetail.Text = "Preparing Windows speech and tones";
            footerKind = "";
            stateKind = "";
            SetFooter("Starting the local companion...", Ink3);

            if (!started)
            {
                stoppedShown = serverProc;
                SetHeader("Stopped", Bad);
                receiverValue.Text = "Companion did not start";
                receiverValue.ForeColor = Bad;
                receiverDetail.Text = "Open View log for the reason.";
                SetFooter("The bundled server could not be started. See View log.", Bad);
            }
        }

        private void StopServerOnly()
        {
            pollGeneration++;
            polling = false;
            ServerProcess p = serverProc;
            serverProc = null;
            if (p != null)
            {
                try { p.Stop(); } catch { }
                try { p.Dispose(); } catch { }
            }
        }

        private void RestartCompanion()
        {
            StartServer();
        }

        private void ExitApp()
        {
            quitting = true;
            Close();
        }

        private void Cleanup()
        {
            if (cleanedUp) return;
            cleanedUp = true;
            try { pollTimer.Stop(); } catch { }
            StopServerOnly();
            try { showEvent.Set(); } catch { }
            try { showEvent.Close(); } catch { }
            try { File.Delete(Path.Combine(payload.BaseDir, "port.txt")); } catch { }
            if (tray != null)
            {
                try { tray.Visible = false; tray.Dispose(); } catch { }
            }
        }

        private void OnFormClosing(object sender, FormClosingEventArgs e)
        {
            // Everything except our own Quit action and a Windows shutdown hides
            // to the tray, so the overlay and announcements keep running.
            if (!quitting && e.CloseReason != CloseReason.WindowsShutDown && e.CloseReason != CloseReason.TaskManagerClosing)
            {
                e.Cancel = true;
                HideToTray();
                return;
            }
            Cleanup();
        }

        private void HideToTray()
        {
            if (!Visible) return;
            Hide();
            try
            {
                tray.BalloonTipTitle = "LocalC5Gate is still running";
                tray.BalloonTipText = "The overlay and announcements stay active. Double-click the tray icon to reopen, or right-click to quit.";
                tray.ShowBalloonTip(3000);
            }
            catch { }
        }

        private void ShowFromTray()
        {
            if (InvokeRequired)
            {
                try { BeginInvoke(new Action(ShowFromTray)); } catch { }
                return;
            }
            if (IsDisposed) return;
            Show();
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
            BringToFront();
        }

        private void ShowWaiterLoop()
        {
            while (true)
            {
                try { showEvent.WaitOne(); }
                catch { break; }
                if (quitting || IsDisposed) break;
                try { if (IsHandleCreated) BeginInvoke(new Action(ShowFromTray)); }
                catch { break; }
            }
        }

        // ---- status polling -------------------------------------------------

        private void OnPollTick(object sender, EventArgs e)
        {
            ServerProcess sp = serverProc;
            if (sp == null) return;
            if (sp.HasExited)
            {
                ShowStopped(sp);
                return;
            }
            if (polling) return;
            polling = true;
            int gen = ++pollGeneration;
            string url = baseUrl + "/api/state";
            ThreadPool.QueueUserWorkItem(delegate
            {
                StateInfo info = StateInfo.Fetch(url);
                try
                {
                    if (IsHandleCreated && !IsDisposed)
                    {
                        BeginInvoke(new Action(delegate
                        {
                            if (gen == pollGeneration) polling = false;
                            if (sp == serverProc) ApplyState(sp, info);
                        }));
                    }
                    else if (gen == pollGeneration)
                    {
                        polling = false;
                    }
                }
                catch
                {
                    if (gen == pollGeneration) polling = false;
                }
            });
        }

        private void ApplyState(ServerProcess sp, StateInfo info)
        {
            if (sp != serverProc) return;
            if (!info.Ok)
            {
                failedPolls++;
                if (sinceStart.ElapsedMilliseconds < 12000 && failedPolls < 24) return;
                if (sp.HasExited)
                {
                    ShowStopped(sp);
                    return;
                }
                SetHeader("No response", Bad);
                receiverValue.Text = "Companion not responding";
                receiverValue.ForeColor = Bad;
                receiverDetail.Text = "The local server did not answer. Restart it, or read View log.";
                SetFooter("Companion not responding. Click Restart or check View log.", Bad);
                stateKind = "no-response";
                footerKind = stateKind;
                return;
            }
            failedPolls = 0;

            bool sim = info.ReceiverMode == "sim";
            SetHeader(sim ? "Simulation" : "Streaming", sim ? Warn : Good);

            if (simCheck.Checked != sim)
            {
                suppressSimEvent = true;
                simCheck.Checked = sim;
                suppressSimEvent = false;
            }

            urlBox.Text = baseUrl + "/overlay";

            if (sim)
            {
                receiverValue.Text = "Simulation mode";
                receiverValue.ForeColor = Warn;
                receiverDetail.Text = "Generated test data. No receiver hardware is in use.";
            }
            else if (info.ReceiverConnected && !info.ReceiverStreaming)
            {
                receiverValue.Text = "Port open, no data" + (info.ReceiverPath.Length > 0 ? " - " + info.ReceiverPath : "");
                receiverValue.ForeColor = Warn;
                receiverDetail.Text = "No data received. Check the C5MK firmware is running and scanning.";
            }
            else if (info.ReceiverConnected)
            {
                string line = info.ReceiverPath.Length > 0 ? info.ReceiverPath : "Connected";
                if (info.ReceiverFirmware.Length > 0) line += " - firmware " + info.ReceiverFirmware;
                receiverValue.Text = line;
                receiverValue.ForeColor = Ink;
                receiverDetail.Text = "Streaming. " + baseUrl + "/config";
            }
            else if (info.ReceiverStatus == "connecting")
            {
                receiverValue.Text = "Connecting" + (info.ReceiverPath.Length > 0 ? " - " + info.ReceiverPath : "");
                receiverValue.ForeColor = Warn;
                receiverDetail.Text = "Opening the serial port.";
            }
            else if (info.ReceiverStatus == "error")
            {
                receiverValue.Text = "Receiver not connected";
                receiverValue.ForeColor = Bad;
                string detail = info.ReceiverError.Length > 0 ? info.ReceiverError : "Open the control panel to choose a serial port.";
                if (info.ReceiverRetrying) detail += " Retrying automatically.";
                receiverDetail.Text = detail;
            }
            else
            {
                receiverValue.Text = "Receiver not connected";
                receiverValue.ForeColor = Ink2;
                receiverDetail.Text = info.ReceiverRetrying
                    ? "Reconnecting automatically..."
                    : "Plug in the C5MK, then connect from the control panel.";
            }

            if (info.AudioDisabled)
            {
                audioValue.Text = "Audio disabled";
                audioValue.ForeColor = Ink2;
                audioDetail.Text = "Timing and the overlay still work.";
            }
            else if (info.SpeechReady && info.BeepsReady)
            {
                audioValue.Text = "Speech and beeps ready";
                audioValue.ForeColor = Ink;
                audioDetail.Text = info.DefaultVoice.Length > 0
                    ? "Windows voice: " + info.DefaultVoice + (info.VoiceCount > 1 ? " (+" + (info.VoiceCount - 1) + " more)" : "")
                    : "Windows speech and tones are ready.";
            }
            else
            {
                string err = FirstNonEmpty(info.SpeechError, info.SpeechLastError, info.BeepsError, info.BeepsLastError);
                if (err.Length > 0)
                {
                    audioValue.ForeColor = Bad;
                    if (!info.SpeechReady && !info.BeepsReady) audioValue.Text = "Audio unavailable";
                    else if (!info.SpeechReady) audioValue.Text = "Speech unavailable";
                    else audioValue.Text = "Beeps unavailable";
                    audioDetail.Text = err;
                }
                else
                {
                    audioValue.Text = "Starting audio";
                    audioValue.ForeColor = Warn;
                    audioDetail.Text = "Preparing Windows speech and tones.";
                }
            }

            // The footer states what to do next for the current link state, and
            // follows the state instead of freezing on the first message.
            string kind = sim ? "sim"
                : info.ReceiverConnected && !info.ReceiverStreaming ? "silent"
                : info.ReceiverConnected ? "streaming" : "waiting";
            stateKind = kind;
            if (footerKind != kind)
            {
                footerKind = kind;
                if (sim) SetFooter("Simulation ready. Open the control panel or overlay preview to try it.", Ink3);
                else if (kind == "silent") SetFooter("The receiver port is open but no data has arrived. Check the firmware, then reconnect.", Warn);
                else if (kind == "streaming") SetFooter("Receiver streaming. Copy the overlay URL into OBS, then run the race from the control panel.", Ink3);
                else SetFooter("Waiting for a receiver. Open the control panel to connect one.", Ink3);
            }
        }

        private void ShowStopped(ServerProcess sp)
        {
            if (sp != serverProc) return;
            if (stoppedShown == sp) return;
            stoppedShown = sp;
            int code = sp.ExitCode;
            SetHeader("Stopped", Bad);
            receiverValue.Text = "Companion stopped";
            receiverValue.ForeColor = Bad;
            receiverDetail.Text = "Exit code " + code + ". Click Restart, or read View log.";
            audioValue.Text = "Unavailable";
            audioValue.ForeColor = Ink2;
            audioDetail.Text = "Start the companion to use speech and beeps.";
            SetFooter("Companion stopped unexpectedly. Click View log for details.", Bad);
            footerKind = stateKind;
        }

        private void SetHeader(string text, Color color)
        {
            headerState.Text = text;
            headerState.ForeColor = color;
        }

        private void SetFooter(string text, Color color)
        {
            footerMessage.Text = text;
            footerMessage.ForeColor = color;
        }

        private static string FirstNonEmpty(params string[] values)
        {
            foreach (string v in values)
            {
                if (!string.IsNullOrEmpty(v)) return v;
            }
            return "";
        }

        // ---- actions --------------------------------------------------------

        private bool EnsureRunning()
        {
            if (serverProc == null || serverProc.HasExited)
            {
                SetFooter("Companion is not running. Click Restart first.", Bad);
                footerKind = stateKind;
                return false;
            }
            return true;
        }

        private void OpenControlPanel()
        {
            if (!EnsureRunning()) return;
            Program.OpenUrl(baseUrl + "/config");
        }

        private void OpenOverlayPreview()
        {
            if (!EnsureRunning()) return;
            Program.OpenUrl(baseUrl + "/overlay");
        }

        private void CopyOverlayUrl()
        {
            if (!EnsureRunning()) return;
            string url = baseUrl + "/overlay";
            try
            {
                Clipboard.SetDataObject(url, true, 5, 100);
                SetFooter("Overlay URL copied: " + url, Good);
                footerKind = stateKind;
            }
            catch
            {
                SetFooter("Could not copy to the clipboard. The URL is " + url, Bad);
                footerKind = stateKind;
            }
        }

        private void OpenDataFolder()
        {
            try
            {
                Directory.CreateDirectory(payload.DataDir);
                ProcessStartInfo psi = new ProcessStartInfo("explorer.exe", "\"" + payload.DataDir + "\"");
                psi.UseShellExecute = true;
                Process.Start(psi);
            }
            catch (Exception ex)
            {
                SetFooter("Could not open the data folder: " + ex.Message, Bad);
                footerKind = stateKind;
            }
        }

        private void ShowObsHelp()
        {
            if (!EnsureRunning()) return;
            using (ObsHelpForm dlg = new ObsHelpForm(baseUrl))
            {
                dlg.ShowDialog(this);
            }
        }

        private void ShowLog()
        {
            string text = "";
            ServerProcess sp = serverProc;
            if (sp != null) text = sp.GetLog();
            if (text.Length == 0) text = "No companion output yet.";
            using (LogForm dlg = new LogForm(text))
            {
                dlg.ShowDialog(this);
            }
        }
    }

    // First-run splash shown while the bundled payload is unpacked.
    internal sealed class SplashForm : Form
    {
        public SplashForm()
        {
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(400, 84);
            BackColor = Color.FromArgb(17, 21, 26);
            ShowInTaskbar = false;
            TopMost = true;
            Paint += delegate(object s, PaintEventArgs e)
            {
                using (Pen pen = new Pen(Color.FromArgb(48, 57, 69))) e.Graphics.DrawRectangle(pen, 0, 0, Width - 1, Height - 1);
            };
            Label title = new Label();
            title.Text = "LocalC5Gate";
            title.Location = new Point(22, 18);
            title.Size = new Size(356, 24);
            title.Font = new Font("Segoe UI", 12f, FontStyle.Bold, GraphicsUnit.Point);
            title.ForeColor = Color.FromArgb(238, 241, 245);
            title.BackColor = Color.Transparent;
            Controls.Add(title);
            Label detail = new Label();
            detail.Text = "Preparing the companion for first run...";
            detail.Location = new Point(22, 46);
            detail.Size = new Size(356, 20);
            detail.Font = new Font("Segoe UI", 9f, FontStyle.Regular, GraphicsUnit.Point);
            detail.ForeColor = Color.FromArgb(167, 176, 188);
            detail.BackColor = Color.Transparent;
            Controls.Add(detail);
        }
    }

    // Check box drawn by hand so the dark palette stays consistent across
    // Windows versions instead of falling back to the light system theme.
    internal sealed class FlatCheckBox : Control
    {
        private static readonly Color Ink = Color.FromArgb(238, 241, 245);
        private static readonly Color Surface = Color.FromArgb(17, 21, 26);
        private static readonly Color SurfaceHover = Color.FromArgb(26, 32, 39);
        private static readonly Color Line2 = Color.FromArgb(48, 57, 69);
        private static readonly Color Accent = Color.FromArgb(77, 155, 245);
        private static readonly Color AccentHover = Color.FromArgb(106, 171, 248);

        private bool isChecked;
        private bool hover;

        public event EventHandler CheckedChanged;

        public bool Checked
        {
            get { return isChecked; }
            set
            {
                if (isChecked == value) return;
                isChecked = value;
                Invalidate();
                EventHandler handler = CheckedChanged;
                if (handler != null) handler(this, EventArgs.Empty);
            }
        }

        public FlatCheckBox()
        {
            SetStyle(
                ControlStyles.AllPaintingInWmPaint
                | ControlStyles.UserPaint
                | ControlStyles.OptimizedDoubleBuffer
                | ControlStyles.SupportsTransparentBackColor
                | ControlStyles.Selectable,
                true);
            BackColor = Color.Transparent;
            ForeColor = Ink;
            Font = new Font("Segoe UI", 9.5f, FontStyle.Regular, GraphicsUnit.Point);
            Cursor = Cursors.Hand;
            TabStop = true;
            AccessibleRole = AccessibleRole.CheckButton;
        }

        protected override void OnTextChanged(EventArgs e)
        {
            AccessibleName = Text;
            base.OnTextChanged(e);
        }

        protected override void OnMouseEnter(EventArgs e)
        {
            hover = true;
            Invalidate();
            base.OnMouseEnter(e);
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            hover = false;
            Invalidate();
            base.OnMouseLeave(e);
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            if (e.Button == MouseButtons.Left)
            {
                Focus();
                Checked = !Checked;
            }
            base.OnMouseDown(e);
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            if (e.KeyCode == Keys.Space)
            {
                Checked = !Checked;
                e.Handled = true;
                return;
            }
            base.OnKeyDown(e);
        }

        protected override void OnGotFocus(EventArgs e)
        {
            Invalidate();
            base.OnGotFocus(e);
        }

        protected override void OnLostFocus(EventArgs e)
        {
            Invalidate();
            base.OnLostFocus(e);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            int boxTop = (Height - 15) / 2;
            Rectangle box = new Rectangle(1, boxTop, 15, 15);
            bool focused = Focused;

            Color fill = isChecked ? (hover ? AccentHover : Accent) : (hover ? SurfaceHover : Surface);
            Color border = isChecked ? fill : (hover || focused ? Accent : Line2);
            using (SolidBrush brush = new SolidBrush(fill))
            using (Pen pen = new Pen(border, focused ? 2f : 1f))
            {
                g.FillRectangle(brush, box);
                g.DrawRectangle(pen, box);
            }
            if (isChecked)
            {
                using (Pen tick = new Pen(Color.White, 2f))
                {
                    tick.StartCap = System.Drawing.Drawing2D.LineCap.Round;
                    tick.EndCap = System.Drawing.Drawing2D.LineCap.Round;
                    g.DrawLines(tick, new Point[]
                    {
                        new Point(4, boxTop + 7),
                        new Point(7, boxTop + 10),
                        new Point(12, boxTop + 4)
                    });
                }
            }

            Rectangle textRect = new Rectangle(24, 0, Math.Max(0, Width - 24), Height);
            TextRenderer.DrawText(
                g,
                Text,
                Font,
                textRect,
                ForeColor,
                TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPrefix | TextFormatFlags.EndEllipsis);
        }
    }

    // Guided OBS Browser Source instructions with a one-click URL copy.
    internal sealed class ObsHelpForm : Form
    {
        private static readonly Color Bg = Color.FromArgb(11, 14, 18);
        private static readonly Color Panel = Color.FromArgb(17, 21, 26);
        private static readonly Color Field = Color.FromArgb(13, 17, 22);
        private static readonly Color Line = Color.FromArgb(35, 42, 51);
        private static readonly Color Line2 = Color.FromArgb(48, 57, 69);
        private static readonly Color Ink = Color.FromArgb(238, 241, 245);
        private static readonly Color Ink2 = Color.FromArgb(167, 176, 188);
        private static readonly Color Ink3 = Color.FromArgb(109, 118, 131);
        private static readonly Color Accent = Color.FromArgb(77, 155, 245);
        private static readonly Color AccentHover = Color.FromArgb(106, 171, 248);
        private static readonly Color AccentInk = Color.FromArgb(6, 16, 28);
        private static readonly Color Good = Color.FromArgb(95, 191, 139);
        private static readonly Color Bad = Color.FromArgb(232, 121, 106);

        private readonly string baseUrl;

        public ObsHelpForm(string baseUrl)
        {
            this.baseUrl = baseUrl;
            Text = "OBS setup";
            Font = new Font("Segoe UI", 9.5f, FontStyle.Regular, GraphicsUnit.Point);
            BackColor = Bg;
            ForeColor = Ink;
            ClientSize = new Size(600, 400);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            StartPosition = FormStartPosition.CenterParent;
            ShowInTaskbar = false;
            MaximizeBox = false;
            MinimizeBox = false;
            AutoScaleMode = AutoScaleMode.Dpi;
            AutoScaleDimensions = new SizeF(96F, 96F);
            NativeTheme.DarkTitleBar(this);
            BuildUi();
        }

        private void BuildUi()
        {
            AddLabel(this, "Add the overlay to OBS", 24, 18, 540, 26, 13f, Ink, true);
            AddLabel(this, "Keep this window running while you stream.", 24, 42, 540, 18, 9f, Ink3, false);

            AddLabel(this, "Overlay URL", 24, 74, 540, 18, 8.5f, Ink3, false);
            TextBox urlBox = new TextBox();
            urlBox.Text = baseUrl + "/overlay";
            urlBox.Location = new Point(24, 94);
            urlBox.Size = new Size(440, 26);
            urlBox.ReadOnly = true;
            urlBox.BackColor = Field;
            urlBox.ForeColor = Ink;
            urlBox.BorderStyle = BorderStyle.FixedSingle;
            urlBox.Font = new Font("Consolas", 9.5f, FontStyle.Regular, GraphicsUnit.Point);
            urlBox.Click += delegate { urlBox.SelectAll(); };
            Controls.Add(urlBox);

            Button copyBtn = AddButton("Copy", 472, 93, 104, 28, false, 9f);
            Label copyNote = AddLabel(this, "", 24, 124, 552, 18, 8.5f, Good, false);
            System.Windows.Forms.Timer copyTimer = new System.Windows.Forms.Timer();
            copyTimer.Interval = 1600;
            copyBtn.Click += delegate
            {
                try
                {
                    Clipboard.SetDataObject(urlBox.Text, true, 5, 100);
                    copyBtn.Text = "Copied";
                    copyNote.ForeColor = Good;
                    copyNote.Text = "Overlay URL copied to the clipboard.";
                    copyTimer.Stop();
                    copyTimer.Start();
                }
                catch
                {
                    copyNote.ForeColor = Bad;
                    copyNote.Text = "Could not copy. Select the URL and press Ctrl+C.";
                }
            };
            copyTimer.Tick += delegate
            {
                copyTimer.Stop();
                copyBtn.Text = "Copy";
            };

            Panel rule = new Panel();
            rule.Location = new Point(24, 152);
            rule.Size = new Size(552, 1);
            rule.BackColor = Line;
            Controls.Add(rule);

            int y = 166;
            AddStep("1", "In OBS, add a Browser source from the Sources panel.", ref y);
            AddStep("2", "Paste the overlay URL above.", ref y);
            AddStep("3", "Set the width and height to your canvas size, for example 1920 by 1080.", ref y);
            AddStep("4", "Leave Local file off and Custom CSS empty. The page is already transparent.", ref y);
            AddStep("5", "Leave Shutdown source when not visible off so the overlay stays ready for scene changes.", ref y);
            AddStep("6", "Capture desktop audio in OBS if you want the speech and beeps on stream.", ref y);

            Panel footerRule = new Panel();
            footerRule.Location = new Point(0, 330);
            footerRule.Size = new Size(600, 1);
            footerRule.BackColor = Line;
            Controls.Add(footerRule);

            Button openPanel = AddButton("Open control panel", 24, 346, 168, 36, true, 9.5f);
            openPanel.Click += delegate
            {
                Program.OpenUrl(baseUrl + "/config");
                Close();
            };

            Button closeBtn = AddButton("Close", 496, 346, 80, 36, false, 9.5f);
            closeBtn.Click += delegate { Close(); };
            AcceptButton = closeBtn;
            CancelButton = closeBtn;
        }

        private void AddStep(string number, string text, ref int y)
        {
            Label num = AddLabel(this, number + ".", 24, y, 20, 18, 9f, Ink3, false);
            num.TextAlign = ContentAlignment.MiddleLeft;
            AddLabel(this, text, 46, y, 530, 18, 9f, Ink2, false);
            y += 26;
        }

        private Label AddLabel(Control parent, string text, int x, int y, int w, int h, float size, Color color, bool bold)
        {
            Label lbl = new Label();
            lbl.Text = text;
            lbl.Location = new Point(x, y);
            lbl.Size = new Size(w, h);
            lbl.Font = new Font("Segoe UI", size, bold ? FontStyle.Bold : FontStyle.Regular, GraphicsUnit.Point);
            lbl.ForeColor = color;
            lbl.BackColor = Color.Transparent;
            lbl.AutoSize = false;
            lbl.UseMnemonic = false;
            lbl.TextAlign = ContentAlignment.MiddleLeft;
            parent.Controls.Add(lbl);
            return lbl;
        }

        private Button AddButton(string text, int x, int y, int w, int h, bool primary, float size)
        {
            Button btn = new Button();
            btn.Text = text;
            btn.Location = new Point(x, y);
            btn.Size = new Size(w, h);
            btn.Font = new Font("Segoe UI", size, primary ? FontStyle.Bold : FontStyle.Regular, GraphicsUnit.Point);
            btn.FlatStyle = FlatStyle.Flat;
            btn.UseVisualStyleBackColor = false;
            btn.Cursor = Cursors.Hand;
            btn.FlatAppearance.BorderSize = 1;
            if (primary)
            {
                btn.BackColor = Accent;
                btn.ForeColor = AccentInk;
                btn.FlatAppearance.BorderColor = Accent;
                btn.FlatAppearance.MouseOverBackColor = AccentHover;
            }
            else
            {
                btn.BackColor = Panel;
                btn.ForeColor = Ink;
                btn.FlatAppearance.BorderColor = Line2;
                btn.FlatAppearance.MouseOverBackColor = Color.FromArgb(26, 32, 39);
            }
            Controls.Add(btn);
            return btn;
        }
    }

    // Read-only view of the in-memory companion log for troubleshooting.
    internal sealed class LogForm : Form
    {
        private static readonly Color Bg = Color.FromArgb(11, 14, 18);
        private static readonly Color Panel = Color.FromArgb(17, 21, 26);
        private static readonly Color Field = Color.FromArgb(13, 17, 22);
        private static readonly Color Line2 = Color.FromArgb(48, 57, 69);
        private static readonly Color Ink = Color.FromArgb(238, 241, 245);

        public LogForm(string logText)
        {
            Text = "Companion log";
            Font = new Font("Segoe UI", 9.5f, FontStyle.Regular, GraphicsUnit.Point);
            BackColor = Bg;
            ForeColor = Ink;
            ClientSize = new Size(760, 500);
            MinimumSize = new Size(560, 360);
            StartPosition = FormStartPosition.CenterParent;
            ShowInTaskbar = false;
            MinimizeBox = false;
            AutoScaleMode = AutoScaleMode.Dpi;
            AutoScaleDimensions = new SizeF(96F, 96F);
            NativeTheme.DarkTitleBar(this);

            TextBox box = new TextBox();
            box.Multiline = true;
            box.ReadOnly = true;
            box.ScrollBars = ScrollBars.Both;
            box.WordWrap = false;
            box.BorderStyle = BorderStyle.FixedSingle;
            box.BackColor = Field;
            box.ForeColor = Color.FromArgb(215, 220, 227);
            box.Font = new Font("Consolas", 9f, FontStyle.Regular, GraphicsUnit.Point);
            box.Location = new Point(16, 16);
            box.Size = new Size(728, 412);
            box.Anchor = AnchorStyles.Top | AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right;
            box.Text = logText;
            Controls.Add(box);

            Button copyBtn = MakeButton("Copy log", 16, 444, 110, 36);
            copyBtn.Anchor = AnchorStyles.Bottom | AnchorStyles.Left;
            copyBtn.Click += delegate
            {
                try
                {
                    Clipboard.SetDataObject(box.Text, true, 5, 100);
                    copyBtn.Text = "Copied";
                }
                catch { }
            };
            Controls.Add(copyBtn);

            Button closeBtn = MakeButton("Close", 634, 444, 110, 36);
            closeBtn.Anchor = AnchorStyles.Bottom | AnchorStyles.Right;
            closeBtn.Click += delegate { Close(); };
            Controls.Add(closeBtn);
            AcceptButton = closeBtn;
            CancelButton = closeBtn;

            box.SelectionStart = box.TextLength;
            box.ScrollToCaret();
            box.SelectionStart = 0;
            box.ScrollToCaret();
        }

        private static Button MakeButton(string text, int x, int y, int w, int h)
        {
            Button btn = new Button();
            btn.Text = text;
            btn.Location = new Point(x, y);
            btn.Size = new Size(w, h);
            btn.Font = new Font("Segoe UI", 9f, FontStyle.Regular, GraphicsUnit.Point);
            btn.FlatStyle = FlatStyle.Flat;
            btn.UseVisualStyleBackColor = false;
            btn.BackColor = Panel;
            btn.ForeColor = Ink;
            btn.FlatAppearance.BorderColor = Line2;
            btn.FlatAppearance.BorderSize = 1;
            btn.FlatAppearance.MouseOverBackColor = Color.FromArgb(26, 32, 39);
            btn.Cursor = Cursors.Hand;
            return btn;
        }
    }
}
