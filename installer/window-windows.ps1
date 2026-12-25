# Frameless WebView2 window for installer/window.mjs. Exits 0 when the person closes it, anything else when it could not run.
param([Parameter(Mandatory)][string]$Lib, [Parameter(Mandatory)][string]$Data)
$ErrorActionPreference = 'Stop'
$url = $env:MODEL_TOOLS_WINDOW_URL
$dlls = 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll' | ForEach-Object { Join-Path $Lib $_ }
Add-Type -Path $dlls
Add-Type -ReferencedAssemblies (@('System.Windows.Forms', 'System.Drawing') + $dlls) -TypeDefinition @'
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

public class InstallerWindow : Form {
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] static extern int GetSystemMetricsForDpi(int index, uint dpi);
  [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int t, uint flags);
  [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr h, int attr, ref int value, int size);

  readonly WebView2 view = new WebView2();
  readonly string url, data;
  public int Code = 0;

  public static int Open(string url, string lib, string data) {
    SetProcessDpiAwarenessContext(new IntPtr(-4));
    Application.EnableVisualStyles();
    CoreWebView2Environment.SetLoaderDllFolderPath(lib);
    var form = new InstallerWindow(url, data);
    Application.Run(form);
    return form.Code;
  }

  InstallerWindow(string url, string data) {
    this.url = url;
    this.data = data;
    Text = "model-tools installer";
    BackColor = Color.Black;
    AutoScaleMode = AutoScaleMode.None;
    StartPosition = FormStartPosition.Manual;
    view.Dock = DockStyle.Fill;
    view.DefaultBackgroundColor = Color.Black;
    Controls.Add(view);
  }

  protected override void OnHandleCreated(EventArgs e) {
    base.OnHandleCreated(e);
    int dark = 1;
    DwmSetWindowAttribute(Handle, 20, ref dark, 4);
    double scale = GetDpiForWindow(Handle) / 96.0;
    var area = Screen.FromHandle(Handle).WorkingArea;
    MinimumSize = new Size(Math.Min((int)(420 * scale), area.Width), Math.Min((int)(420 * scale), area.Height));
    int w = Math.Min((int)(900 * scale), area.Width), h = Math.Min((int)(680 * scale), area.Height);
    Bounds = new Rectangle(area.X + (area.Width - w) / 2, area.Y + (area.Height - h) / 2, w, h);
    SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0, 0x37);
  }

  // Drop only the caption. The system keeps the sizing borders, shadow and snapping.
  protected override void WndProc(ref Message m) {
    if (m.Msg == 0x83 && m.WParam != IntPtr.Zero) {
      int top = Marshal.ReadInt32(m.LParam, 4);
      base.WndProc(ref m);
      if (IsZoomed(Handle)) {
        uint dpi = GetDpiForWindow(Handle);
        top += GetSystemMetricsForDpi(33, dpi) + GetSystemMetricsForDpi(92, dpi);
      }
      Marshal.WriteInt32(m.LParam, 4, top);
      return;
    }
    base.WndProc(ref m);
  }

  void Fail(string why) {
    Console.Error.WriteLine("Installer window: " + why);
    Code = 1;
    Close();
  }

  protected override async void OnShown(EventArgs e) {
    base.OnShown(e);
    // Node hides the PowerShell console, and Windows applies that to the first window too.
    ShowWindow(Handle, 1);
    SetForegroundWindow(Handle);
    try {
      var env = await CoreWebView2Environment.CreateAsync(null, data, null);
      await view.EnsureCoreWebView2Async(env);
      var core = view.CoreWebView2;
      var s = core.Settings;
      s.AreDevToolsEnabled = false;
      s.IsStatusBarEnabled = false;
      s.IsGeneralAutofillEnabled = false;
      s.IsPasswordAutosaveEnabled = false;
      s.IsNonClientRegionSupportEnabled = true;
      string origin = new Uri(url).GetLeftPart(UriPartial.Authority) + "/";
      core.NavigationStarting += (o, a) => { if (!a.Uri.StartsWith(origin, StringComparison.Ordinal)) a.Cancel = true; };
      core.NewWindowRequested += (o, a) => { a.Handled = true; };
      core.NavigationCompleted += (o, a) => { if (!a.IsSuccess && a.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled) Fail(a.WebErrorStatus.ToString()); };
      core.ProcessFailed += (o, a) => { if (a.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited) Fail("WebView2 stopped"); };
      core.WebMessageReceived += (o, a) => {
        if (!a.Source.StartsWith(origin, StringComparison.Ordinal)) return;
        switch (a.TryGetWebMessageAsString()) {
          case "minimize": WindowState = FormWindowState.Minimized; break;
          case "maximize": WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized; break;
          case "close": Close(); break;
        }
      };
      core.Navigate(url);
      view.Focus();
    } catch (Exception x) { Fail(x.Message); }
  }
}
'@
exit [InstallerWindow]::Open($url, $Lib, $Data)
