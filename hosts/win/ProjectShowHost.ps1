<#
.SYNOPSIS
  ProjectShow Windows 原生置顶悬浮条 + 系统托盘宿主（零第三方依赖）
.DESCRIPTION
  - 优先从 data/runtime.json 动态发现本机活跃回环端口并校验同机 PID，仅连接本机回环地址
  - 置顶悬浮条支持拖动、切换「悬浮条 / 圆点」与一键打开主控制台
  - 运行期自动检测端口热迁移并重连 SSE 任务流与全局快捷键会话
  - 关闭窗口弹出三语义确认（最小化到托盘 / 退出宿主（保留后台 AI 进程）/ 取消）
#>
param(
  [string]$BaseUrl = "",
  [string]$DataDir = "",
  [switch]$SmokeCheck
)

$script:RepoRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$script:ExplicitBaseUrl = -not [string]::IsNullOrWhiteSpace($BaseUrl)

function Test-LoopbackHost([string]$HostName) {
  if ([string]::IsNullOrWhiteSpace($HostName)) { return $false }
  return $HostName.Trim().ToLowerInvariant() -in @("127.0.0.1", "localhost", "::1", "[::1]")
}

function Get-RuntimeDataDir {
  if (-not [string]::IsNullOrWhiteSpace($DataDir)) { return $DataDir }
  if (-not [string]::IsNullOrWhiteSpace($env:PROJECTSHOW_DATA_DIR)) { return $env:PROJECTSHOW_DATA_DIR }
  return (Join-Path $script:RepoRoot "data")
}

function Get-ProjectShowRuntimeUrl {
  $runtimePath = Join-Path (Get-RuntimeDataDir) "runtime.json"
  if (-not (Test-Path $runtimePath)) { return $null }
  try {
    $raw = Get-Content -Path $runtimePath -Raw -Encoding UTF8 | ConvertFrom-Json
  } catch {
    return $null
  }
  if ($null -eq $raw) { return $null }
  if ($null -ne $raw.pid) {
    $pidNum = 0
    if (-not [int]::TryParse([string]$raw.pid, [ref]$pidNum) -or $pidNum -le 0) { return $null }
    if ($null -eq (Get-Process -Id $pidNum -ErrorAction SilentlyContinue)) { return $null }
  }

  $hostName = if ($raw.host) { [string]$raw.host } else { "127.0.0.1" }
  $portNum = 0
  if ($null -ne $raw.activePort) { [void][int]::TryParse([string]$raw.activePort, [ref]$portNum) }
  elseif ($null -ne $raw.port) { [void][int]::TryParse([string]$raw.port, [ref]$portNum) }

  if (-not [string]::IsNullOrWhiteSpace([string]$raw.url)) {
    try {
      $parsed = [System.Uri]([string]$raw.url)
      if ($parsed.Scheme -ne "http" -or -not (Test-LoopbackHost $parsed.Host)) { return $null }
      $hostName = $parsed.Host
      if ($portNum -le 0) { $portNum = $parsed.Port }
    } catch {
      return $null
    }
  }

  if (-not (Test-LoopbackHost $hostName) -or $portNum -lt 1 -or $portNum -gt 65535) { return $null }
  $urlHost = if ($hostName -eq "::1") { "[::1]" } else { $hostName }
  return "http://$urlHost`:$portNum"
}

if (-not $script:ExplicitBaseUrl) {
  $discoveredUrl = Get-ProjectShowRuntimeUrl
  if ($discoveredUrl) {
    $BaseUrl = $discoveredUrl
  } elseif (-not [string]::IsNullOrWhiteSpace($env:PROJECTSHOW_URL)) {
    $BaseUrl = $env:PROJECTSHOW_URL.Trim().TrimEnd('/')
  } else {
    $BaseUrl = "http://127.0.0.1:7899"
  }
} else {
  $BaseUrl = $BaseUrl.Trim().TrimEnd('/')
}

$uri = [System.Uri]$BaseUrl
if (-not (Test-LoopbackHost $uri.Host)) {
  Write-Error "Rejected non-loopback BaseUrl: $BaseUrl"
  exit 2
}

if ($SmokeCheck) {
  Write-Output "PROJECTSHOW_WIN_HOST_OK url=$BaseUrl"
  exit 0
}

# Win11 单实例互斥锁：防止重复启动多个悬浮条与系统托盘
$script:SingleInstanceCreated = $false
$script:SingleInstanceMutex = New-Object System.Threading.Mutex($true, "Local\ProjectShowWinHostSingleInstance", [ref]$script:SingleInstanceCreated)
if (-not $script:SingleInstanceCreated) {
  exit 0
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public static class Win11NativeWindow {
    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);
    public static void ApplyFluentChrome(IntPtr hwnd, bool darkMode) {
        if (hwnd == IntPtr.Zero) return;
        int dark = darkMode ? 1 : 0;
        DwmSetWindowAttribute(hwnd, 20, ref dark, sizeof(int)); // DWMWA_USE_IMMERSIVE_DARK_MODE
        int round = 2; // DWMWCP_ROUND (Win11 8px corners)
        DwmSetWindowAttribute(hwnd, 33, ref round, sizeof(int)); // DWMWA_WINDOW_CORNER_PREFERENCE
    }
}

public class ProjectShowFloatForm : Form {
    [DllImport("user32.dll", SetLastError=true)]
    static extern bool RegisterHotKey(IntPtr hwnd, int id, uint modifiers, uint key);
    [DllImport("user32.dll")]
    static extern bool UnregisterHotKey(IntPtr hwnd, int id);
    public event EventHandler QuickNote;
    private string current;
    public bool Bind(string combo) {
        if (current == combo) return true;
        Unbind();
        if (String.IsNullOrEmpty(combo)) return true;
        uint mods = 0, key = 0;
        foreach (string part in combo.ToLowerInvariant().Split('+')) {
            string word = part.Trim();
            switch (word) {
                case "alt": case "option": mods |= 1; break;
                case "command": case "cmd": case "ctrl": case "control": mods |= 2; break;
                case "shift": mods |= 4; break;
                default:
                    if (key != 0 || word.Length != 1) return false;
                    char c = Char.ToUpperInvariant(word[0]);
                    if (!(c >= 'A' && c <= 'Z') && !(c >= '0' && c <= '9')) return false;
                    key = c;
                    break;
            }
        }
        if (mods == 0 || key == 0 || !RegisterHotKey(Handle, 311, mods | 0x4000u, key)) return false;
        current = combo;
        return true;
    }
    public void Unbind() {
        if (current != null) UnregisterHotKey(Handle, 311);
        current = null;
    }
    protected override void OnHandleDestroyed(EventArgs e) { Unbind(); base.OnHandleDestroyed(e); }
    protected override void WndProc(ref Message m) {
        if (m.Msg == 0x0312 && m.WParam.ToInt32() == 311 && QuickNote != null)
            QuickNote(this, EventArgs.Empty);
        base.WndProc(ref m);
    }
}
'@

function Get-Win11ThemePalette {
  $isLight = $false
  try {
    $reg = Get-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize" -Name "AppsUseLightTheme" -ErrorAction Stop
    $isLight = ($reg.AppsUseLightTheme -eq 1)
  } catch {}
  if ($isLight) {
    return @{
      Dark = $false
      Bg = [System.Drawing.Color]::FromArgb(243, 243, 243)
      Surface = [System.Drawing.Color]::FromArgb(255, 255, 255)
      Text = [System.Drawing.Color]::FromArgb(27, 27, 27)
      Muted = [System.Drawing.Color]::FromArgb(92, 92, 92)
      Border = [System.Drawing.Color]::FromArgb(214, 214, 214)
      Accent = [System.Drawing.Color]::FromArgb(0, 95, 184)
      AccentText = [System.Drawing.Color]::FromArgb(255, 255, 255)
    }
  }
  return @{
    Dark = $true
    Bg = [System.Drawing.Color]::FromArgb(21, 23, 25)
    Surface = [System.Drawing.Color]::FromArgb(36, 39, 43)
    Text = [System.Drawing.Color]::FromArgb(229, 231, 233)
    Muted = [System.Drawing.Color]::FromArgb(174, 180, 186)
    Border = [System.Drawing.Color]::FromArgb(58, 63, 69)
    Accent = [System.Drawing.Color]::FromArgb(145, 168, 188)
    AccentText = [System.Drawing.Color]::FromArgb(21, 23, 25)
  }
}

function New-FluentFont([float]$Size = 9.5) {
  foreach ($family in @("Segoe UI Variable Text", "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI")) {
    try {
      $f = New-Object System.Drawing.Font($family, $Size)
      if ($f.Name -eq $family) { return $f }
      $f.Dispose()
    } catch {}
  }
  return New-Object System.Drawing.Font("Microsoft YaHei UI", $Size)
}

$script:Fluent = Get-Win11ThemePalette
$script:FluentFont = New-FluentFont 9.5

function Sync-InspirationHotkey {
  if (!$script:HostSession) {
    Invoke-WebRequest -UseBasicParsing -Uri "$BaseUrl/console" -SessionVariable newSession -TimeoutSec 2 -MaximumRedirection 0 | Out-Null
    $script:HostSession = $newSession
  }
  $config = (Invoke-RestMethod -Uri "$BaseUrl/api/inspirations/capture/config" -WebSession $script:HostSession -TimeoutSec 2 -MaximumRedirection 0).config
  $combo = if ($config.enabled) { $config.hotkey } else { "" }
  if (!$form.Bind($combo)) { $lbl.Text = "全局快捷键不可用，请在设置中更换" }
}

function Show-InspirationNote {
  if ($script:Note -and !$script:Note.IsDisposed) { $script:Note.Activate(); return }
  $script:Note = New-Object System.Windows.Forms.Form
  $script:Note.Text = "ProjectShow · 灵感速记"
  $script:Note.StartPosition = "CenterScreen"
  $script:Note.Size = New-Object System.Drawing.Size(500,260)
  $script:Note.TopMost = $true
  $script:Draft = New-Object System.Windows.Forms.TextBox
  $script:Draft.Multiline = $true
  $script:Draft.MaxLength = 4000
  $script:Draft.ScrollBars = "Vertical"
  $script:Draft.Dock = "Fill"
  $script:Draft.Font = New-FluentFont 10.5
  $script:Draft.BackColor = $script:Fluent.Surface
  $script:Draft.ForeColor = $script:Fluent.Text
  $script:Note.BackColor = $script:Fluent.Bg
  $script:Note.ForeColor = $script:Fluent.Text
  $script:Note.Add_Shown({ [Win11NativeWindow]::ApplyFluentChrome($script:Note.Handle, $script:Fluent.Dark) })
  try {
    if (![System.Windows.Forms.Clipboard]::ContainsData("ExcludeClipboardContentFromMonitorProcessing")) {
      $text = [System.Windows.Forms.Clipboard]::GetText()
      if ($text -and $text -notmatch 'PRIVATE KEY|(?:sk-|pk-|rk-|ps_|tf_|gh[pousr]_|github_pat_|AIza|AKIA|Bearer\s|eyJ)[\w.~-]{8,}|(?:api.?key|token|secret|password|passwd|pwd|密码)\s*[:=：]') {
        $script:Draft.Text = $text.Substring(0,[Math]::Min($text.Length,4000))
      }
    }
  } catch {}
  $save = New-Object System.Windows.Forms.Button
  $save.Dock = "Bottom"
  $save.Height = 36
  $save.Text = "保存灵感"
  $save.Add_Click({
    if (!$script:Draft.Text.Trim()) { return }
    try {
      $payload = ConvertTo-Json -Compress -InputObject @{rawContent=$script:Draft.Text}
      Invoke-RestMethod -Method Post -Uri "$BaseUrl/api/inspirations" -WebSession $script:HostSession -ContentType "application/json; charset=utf-8" -Body ([Text.Encoding]::UTF8.GetBytes($payload)) -TimeoutSec 4 -MaximumRedirection 0 -ErrorAction Stop | Out-Null
      $script:Note.Close()
    } catch { $script:Note.Text = "保存失败，请检查本机服务并重试" }
  })
  $script:Note.Controls.Add($script:Draft)
  $script:Note.Controls.Add($save)
  $script:Note.KeyPreview = $true
  $script:Note.Add_KeyDown({ param($s,$e) if ($e.KeyCode -eq "Escape") { $s.Close() } })
  $script:Note.Show()
  $script:Note.Activate()
  $script:Draft.Focus() | Out-Null
  $script:Draft.SelectionStart = $script:Draft.TextLength
}

$script:DotMode = $false
$script:ForceQuit = $false
$script:Dragging = $false
$script:DragOffset = [System.Drawing.Point]::Empty

$script:DockEdge = "top"

function Snap-FloatForm {
  param($f)
  $cur = [System.Windows.Forms.Cursor]::Position
  $wa = [System.Windows.Forms.Screen]::FromPoint($cur).WorkingArea
  $m = 6
  $prevEdge = $script:DockEdge

  # 有符号距离（允许过冲为负值），保证横条贴近左右沿可靠转为竖列
  $leftGap = $f.Left - $wa.Left
  $rightGap = $wa.Right - $f.Right
  $topGap = $f.Top - $wa.Top
  $bottomGap = $wa.Bottom - $f.Bottom

  $mL = [Math]::Max(0, $cur.X - $wa.Left)
  $mR = [Math]::Max(0, $wa.Right - $cur.X)
  $mT = [Math]::Max(0, $cur.Y - $wa.Top)
  $mB = [Math]::Max(0, $wa.Bottom - $cur.Y)

  $cands = @()
  if ($leftGap -le 44 -or $mL -le 56)   { $cands += [pscustomobject]@{ Name="left";   Gap=$leftGap;   Mouse=$mL } }
  if ($rightGap -le 44 -or $mR -le 56)  { $cands += [pscustomobject]@{ Name="right";  Gap=$rightGap;  Mouse=$mR } }
  if ($topGap -le 36 -or $mT -le 44)    { $cands += [pscustomobject]@{ Name="top";    Gap=$topGap;    Mouse=$mT } }
  if ($bottomGap -le 36 -or $mB -le 44) { $cands += [pscustomobject]@{ Name="bottom"; Gap=$bottomGap; Mouse=$mB } }

  $edge = "float"
  if ($cands.Count -eq 1) {
    $edge = $cands[0].Name
  } elseif ($cands.Count -gt 1) {
    $entered = @($cands | Where-Object { $_.Name -ne $prevEdge -and ($_.Gap -le 16 -or $_.Mouse -le 36) })
    $pool = if ($entered.Count -gt 0) { $entered } else { $cands }
    $edge = ($pool | Sort-Object { [Math]::Min($_.Gap, $_.Mouse) } | Select-Object -First 1).Name
  }
  $script:DockEdge = $edge

  if (-not $script:DotMode) {
    if ($edge -in @("left", "right")) {
      $f.Size = New-Object System.Drawing.Size(68, 280)
      $lbl.Location = New-Object System.Drawing.Point(6, 12)
      $btnOpen.Size = New-Object System.Drawing.Size(54, 34); $btnOpen.Location = New-Object System.Drawing.Point(7, 194)
      $btnMode.Size = New-Object System.Drawing.Size(54, 28); $btnMode.Location = New-Object System.Drawing.Point(7, 238)
    } else {
      $f.Size = New-Object System.Drawing.Size(460, 46)
      $lbl.Location = New-Object System.Drawing.Point(14, 15)
      $btnOpen.Size = New-Object System.Drawing.Size(88, 28); $btnOpen.Location = New-Object System.Drawing.Point(312, 9)
      $btnMode.Size = New-Object System.Drawing.Size(34, 28); $btnMode.Location = New-Object System.Drawing.Point(410, 9)
    }
  }
  $nx = $cur.X - [int]($f.Width / 2)
  $ny = $cur.Y - [int]($f.Height / 2)
  if ($edge -eq "left") { $nx = $wa.Left + $m }
  elseif ($edge -eq "right") { $nx = $wa.Right - $f.Width - $m }
  elseif ($edge -eq "top") { $ny = $wa.Top + $m }
  elseif ($edge -eq "bottom") { $ny = $wa.Bottom - $f.Height - $m }
  $nx = [Math]::Max($wa.Left + $m, [Math]::Min($nx, $wa.Right - $f.Width - $m))
  $ny = [Math]::Max($wa.Top + $m, [Math]::Min($ny, $wa.Bottom - $f.Height - $m))
  $f.Location = New-Object System.Drawing.Point($nx, $ny)
}

$form = New-Object ProjectShowFloatForm
$form.Add_QuickNote({ Show-InspirationNote })
$form.Text = "ProjectShow 悬浮指挥条"
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.TopMost = $true
$form.ShowInTaskbar = $false
$form.BackColor = $script:Fluent.Bg
$form.ForeColor = $script:Fluent.Text
$form.Font = $script:FluentFont
$form.Size = New-Object System.Drawing.Size(460, 46)
$form.StartPosition = "Manual"
$form.Location = New-Object System.Drawing.Point(80, 40)
$form.Add_Shown({ [Win11NativeWindow]::ApplyFluentChrome($form.Handle, $script:Fluent.Dark) })
$form.Add_Paint({
  param($s, $e)
  $pen = New-Object System.Drawing.Pen($script:Fluent.Border, 1)
  $e.Graphics.DrawRectangle($pen, 0, 0, $s.Width - 1, $s.Height - 1)
  $pen.Dispose()
})

$form.Add_MouseDown({ param($s,$e) if ($e.Button -eq "Left") { $script:Dragging = $true; $script:DragOffset = $e.Location } })
$form.Add_MouseMove({ param($s,$e) if ($script:Dragging) { $p = [System.Windows.Forms.Cursor]::Position; $form.Location = New-Object System.Drawing.Point(($p.X - $script:DragOffset.X), ($p.Y - $script:DragOffset.Y)) } })
$form.Add_MouseUp({ param($s,$e) if ($script:Dragging) { $script:Dragging = $false; Snap-FloatForm $form } })

$lbl = New-Object System.Windows.Forms.Label
$lbl.Text = "ProjectShow · 正在连接本地服务…"
$lbl.AutoSize = $true
$lbl.Font = $script:FluentFont
$lbl.ForeColor = $script:Fluent.Text
$lbl.Location = New-Object System.Drawing.Point(14, 15)
$form.Controls.Add($lbl)

$btnOpen = New-Object System.Windows.Forms.Button
$btnOpen.Text = "展开指挥台"
$btnOpen.FlatStyle = "Flat"
$btnOpen.FlatAppearance.BorderColor = $script:Fluent.Border
$btnOpen.FlatAppearance.BorderSize = 1
$btnOpen.BackColor = $script:Fluent.Surface
$btnOpen.ForeColor = $script:Fluent.Accent
$btnOpen.Font = $script:FluentFont
$btnOpen.Size = New-Object System.Drawing.Size(88, 28)
$btnOpen.Location = New-Object System.Drawing.Point(312, 9)
$btnOpen.Add_Click({ Start-Process "$BaseUrl/console?platform=win11" })
$form.Controls.Add($btnOpen)

$btnMode = New-Object System.Windows.Forms.Button
$btnMode.Text = "●"
$btnMode.FlatStyle = "Flat"
$btnMode.FlatAppearance.BorderColor = $script:Fluent.Border
$btnMode.FlatAppearance.BorderSize = 1
$btnMode.BackColor = $script:Fluent.Surface
$btnMode.ForeColor = $script:Fluent.Muted
$btnMode.Size = New-Object System.Drawing.Size(34, 28)
$btnMode.Location = New-Object System.Drawing.Point(410, 9)
$btnMode.Add_Click({
  $script:DotMode = -not $script:DotMode
  if ($script:DotMode) {
    $form.Size = New-Object System.Drawing.Size(52, 46)
    $lbl.Visible = $false; $btnOpen.Visible = $false
    $btnMode.Location = New-Object System.Drawing.Point(8, 9)
  } else {
    $form.Size = New-Object System.Drawing.Size(460, 46)
    $lbl.Visible = $true; $btnOpen.Visible = $true
    $btnMode.Location = New-Object System.Drawing.Point(410, 9)
  }
})
$form.Controls.Add($btnMode)

# 系统托盘图标与菜单（加载方案 F 玻璃拟态多维展窗 AppIcon.ico）
$brandIcoPath = Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) "design\brand\AppIcon.ico"
$brandIcon = if (Test-Path $brandIcoPath) { New-Object System.Drawing.Icon($brandIcoPath) } else { [System.Drawing.SystemIcons]::Application }
$form.Icon = $brandIcon
$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = $brandIcon
$tray.Text = "ProjectShow AI 任务指挥台"
$tray.Visible = $true
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$menu.Items.Add("打开主控制台", $null, { Start-Process "$BaseUrl/console?platform=win11" }) | Out-Null
$menu.Items.Add("显示 / 隐藏悬浮条", $null, { $form.Visible = -not $form.Visible }) | Out-Null
$menu.Items.Add("退出宿主（保留后台 AI 进程）", $null, {
  $script:ForceQuit = $true
  $tray.Visible = $false
  $form.Close()
}) | Out-Null
$tray.ContextMenuStrip = $menu
$tray.Add_DoubleClick({ Start-Process "$BaseUrl/console?platform=win11" })

function Get-TaskNoticeMeta([string]$Status) {
  switch ($Status) {
    "running" { return @{ Title = "任务正在执行"; Message = "开始执行或返工后重新执行"; Duration = 4000; Focus = "tasks" } }
    "pending_review" { return @{ Title = "任务待验收"; Message = "已提交成果，请审核"; Duration = 4000; Focus = "tasks" } }
    "waiting_user" { return @{ Title = "任务需要确认"; Message = "等待你的确认或补充信息"; Duration = 5000; Focus = "inbox" } }
    "failed" { return @{ Title = "任务执行失败"; Message = "执行失败，请查看详情"; Duration = 5000; Focus = "tasks" } }
    "verify_failed" { return @{ Title = "任务验证失败"; Message = "验证未通过，请查看日志"; Duration = 5000; Focus = "tasks" } }
    "merge_conflict" { return @{ Title = "任务合并冲突"; Message = "合并已中止，请处理冲突"; Duration = 5000; Focus = "tasks" } }
    "done" { return @{ Title = "任务已完成"; Message = "已通过审批并完成"; Duration = 3500; Focus = "tasks" } }
    default { return $null }
  }
}

function Set-TaskSurfaceLocation($Surface) {
  $wa = [System.Windows.Forms.Screen]::FromControl($form).WorkingArea
  $x = $form.Left
  $y = $form.Top
  if ($script:DockEdge -eq "left") { $x = $form.Right + 6 }
  elseif ($script:DockEdge -eq "right") { $x = $form.Left - $Surface.Width - 6 }
  elseif ($form.Top - $wa.Top -ge $Surface.Height + 12) { $y = $form.Top - $Surface.Height - 6 }
  else { $y = $form.Bottom + 6 }
  $x = [Math]::Max($wa.Left + 6, [Math]::Min($x, $wa.Right - $Surface.Width - 6))
  $y = [Math]::Max($wa.Top + 6, [Math]::Min($y, $wa.Bottom - $Surface.Height - 6))
  $Surface.Location = New-Object System.Drawing.Point($x, $y)
}

function Show-TaskProgressPopup {
  param([string]$Title, [string]$Message, [string]$Focus = "tasks", [int]$Duration = 4000)
  $script:OverviewPinned = $false
  $script:TaskOverview.Hide()
  $script:TaskPopupTitle.Text = $Title
  $script:TaskPopupMessage.Text = $Message
  $script:TaskPopup.Tag = $Focus
  Set-TaskSurfaceLocation $script:TaskPopup
  $taskProgressTimer.Stop()
  $taskProgressTimer.Interval = [Math]::Max(3000, [Math]::Min(5000, $Duration))
  if (!$script:TaskPopup.Visible) { $script:TaskPopup.Show() }
  $script:TaskPopup.TopMost = $true
  $taskProgressTimer.Start()
}

function Show-TaskOverview {
  $script:TaskOverviewList.Items.Clear()
  $script:TaskOverview.Text = "进行中任务速览 · $($script:TaskProjectName)"
  $active = @($script:QuickTasks | Where-Object { $_.status -in @("running", "waiting_user", "pending_review", "failed", "verify_failed", "merge_conflict", "disconnected") })
  if ($active.Count -eq 0) {
    $script:TaskOverviewList.Items.Add("当前暂无进行中或待处理任务") | Out-Null
  } else {
    foreach ($t in $active) {
      $script:TaskOverviewList.Items.Add("[$($t.status)] $($t.title)") | Out-Null
    }
  }
  Set-TaskSurfaceLocation $script:TaskOverview
  if (!$script:TaskOverview.Visible) { $script:TaskOverview.Show() }
  $script:TaskOverview.TopMost = $true
}

# T12 原生进度气泡：自动消退，悬停暂停，点击直达控制台。
$script:TaskPopup = New-Object System.Windows.Forms.Form
$script:TaskPopup.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedToolWindow
$script:TaskPopup.ShowInTaskbar = $false
$script:TaskPopup.TopMost = $true
$script:TaskPopup.StartPosition = "Manual"
$script:TaskPopup.ClientSize = New-Object System.Drawing.Size(380, 112)
$script:TaskPopup.BackColor = $script:Fluent.Bg
$script:TaskPopup.Font = $script:FluentFont
$script:TaskPopup.Add_Shown({ [Win11NativeWindow]::ApplyFluentChrome($script:TaskPopup.Handle, $script:Fluent.Dark) })
$script:TaskPopupTitle = New-Object System.Windows.Forms.Label
$script:TaskPopupTitle.ForeColor = $script:Fluent.Text
$script:TaskPopupTitle.AutoSize = $false
$script:TaskPopupTitle.Size = New-Object System.Drawing.Size(260, 22)
$script:TaskPopupTitle.Location = New-Object System.Drawing.Point(12, 10)
$script:TaskPopup.Controls.Add($script:TaskPopupTitle)
$script:TaskPopupMessage = New-Object System.Windows.Forms.Label
$script:TaskPopupMessage.ForeColor = $script:Fluent.Muted
$script:TaskPopupMessage.AutoSize = $false
$script:TaskPopupMessage.Size = New-Object System.Drawing.Size(350, 34)
$script:TaskPopupMessage.Location = New-Object System.Drawing.Point(12, 36)
$script:TaskPopup.Controls.Add($script:TaskPopupMessage)
$popupOpen = New-Object System.Windows.Forms.Button
$popupOpen.Text = "查看详情"
$popupOpen.Size = New-Object System.Drawing.Size(80, 26)
$popupOpen.Location = New-Object System.Drawing.Point(12, 74)
$popupOpen.Add_Click({
  if ($script:TaskPopup.Tag -eq "inbox") { Start-Process "$BaseUrl/console#inbox" }
  else { Start-Process "$BaseUrl/console#tasks" }
  $taskProgressTimer.Stop()
  $script:TaskPopup.Hide()
})
$script:TaskPopup.Controls.Add($popupOpen)
$popupClose = New-Object System.Windows.Forms.Button
$popupClose.Text = "关闭"
$popupClose.Size = New-Object System.Drawing.Size(64, 26)
$popupClose.Location = New-Object System.Drawing.Point(296, 74)
$popupClose.Add_Click({ $taskProgressTimer.Stop(); $script:TaskPopup.Hide() })
$script:TaskPopup.Controls.Add($popupClose)
$taskProgressTimer = New-Object System.Windows.Forms.Timer
$taskProgressTimer.Interval = 4000
$taskProgressTimer.Add_Tick({ $taskProgressTimer.Stop(); $script:TaskPopup.Hide() })
foreach ($control in @($script:TaskPopup, $script:TaskPopupTitle, $script:TaskPopupMessage, $popupOpen, $popupClose)) {
  $control.Add_MouseEnter({ $taskProgressTimer.Stop() })
  $control.Add_MouseLeave({
    if ($script:TaskPopup.Visible -and !$script:TaskPopup.Bounds.Contains([System.Windows.Forms.Cursor]::Position)) {
      $taskProgressTimer.Start()
    }
  })
}

# T12 悬停 / 右键速览：仅展示真实任务标题与状态，不读取敏感上下文。
$script:TaskOverview = New-Object System.Windows.Forms.Form
$script:TaskOverview.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedToolWindow
$script:TaskOverview.ShowInTaskbar = $false
$script:TaskOverview.TopMost = $true
$script:TaskOverview.StartPosition = "Manual"
$script:TaskOverview.Size = New-Object System.Drawing.Size(400, 280)
$script:TaskOverview.Text = "进行中任务速览"
$script:TaskOverview.BackColor = $script:Fluent.Bg
$script:TaskOverview.ForeColor = $script:Fluent.Text
$script:TaskOverview.Font = $script:FluentFont
$script:TaskOverview.Add_Shown({ [Win11NativeWindow]::ApplyFluentChrome($script:TaskOverview.Handle, $script:Fluent.Dark) })
$script:TaskOverviewList = New-Object System.Windows.Forms.ListBox
$script:TaskOverviewList.BackColor = $script:Fluent.Surface
$script:TaskOverviewList.ForeColor = $script:Fluent.Text
$script:TaskOverviewList.BorderStyle = "None"
$script:TaskOverviewList.Dock = [System.Windows.Forms.DockStyle]::Fill
$script:TaskOverviewList.Add_DoubleClick({ Start-Process "$BaseUrl/console#tasks" })
$script:TaskOverview.Controls.Add($script:TaskOverviewList)
$script:OverviewPinned = $false
$overviewHide = New-Object System.Windows.Forms.Timer
$overviewHide.Interval = 300
$overviewHide.Add_Tick({
  $overviewHide.Stop()
  $point = [System.Windows.Forms.Cursor]::Position
  if (!$script:OverviewPinned -and !$form.Bounds.Contains($point) -and !$script:TaskOverview.Bounds.Contains($point)) {
    $script:TaskOverview.Hide()
  }
})
foreach ($control in @($form, $lbl, $btnOpen, $btnMode)) {
  $control.Add_MouseEnter({
    $overviewHide.Stop()
    if (!$script:Dragging -and !$script:TaskPopup.Visible -and !$script:TaskOverview.Visible) { Show-TaskOverview }
  })
  $control.Add_MouseLeave({ $overviewHide.Start() })
  $control.Add_MouseDown({
    param($s, $e)
    if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Right) {
      $overviewHide.Stop()
      $script:OverviewPinned = !$script:OverviewPinned
      if ($script:OverviewPinned) {
        $script:TaskPopup.Hide()
        $taskProgressTimer.Stop()
        Show-TaskOverview
      } else { $script:TaskOverview.Hide() }
    }
  })
}
foreach ($control in @($script:TaskOverview, $script:TaskOverviewList)) {
  $control.Add_MouseEnter({ $overviewHide.Stop() })
  $control.Add_MouseLeave({ $overviewHide.Start() })
}
foreach ($surface in @($script:TaskPopup, $script:TaskOverview)) {
  $surface.Add_FormClosing({
    param($sender, $e)
    if ($e.CloseReason -eq "UserClosing" -and !$script:ForceQuit) {
      $e.Cancel = $true
      $sender.Hide()
      if ($sender -eq $script:TaskPopup) { $taskProgressTimer.Stop() }
      else { $script:OverviewPinned = $false }
    }
  })
}
. (Join-Path $PSScriptRoot "TaskStream.ps1")
Start-TaskStream
$form.Add_FormClosed({
  Stop-TaskStream
  $overviewHide.Dispose()
  $taskProgressTimer.Dispose()
  $script:TaskPopup.Dispose()
  $script:TaskOverview.Dispose()
})

# 关闭窗口三语义确认
$form.Add_FormClosing({
  param($s, $e)
  if ($script:ForceQuit) { return }
  $res = [System.Windows.Forms.MessageBox]::Show(
    "后台 AI 进程不会被停止。`n点击「是」最小化到托盘，「否」退出桌面宿主，「取消」返回。",
    "关闭 ProjectShow 宿主",
    [System.Windows.Forms.MessageBoxButtons]::YesNoCancel,
    [System.Windows.Forms.MessageBoxIcon]::Question
  )
  if ($res -eq [System.Windows.Forms.DialogResult]::Yes) {
    $e.Cancel = $true
    $form.Hide()
  } elseif ($res -eq [System.Windows.Forms.DialogResult]::Cancel) {
    $e.Cancel = $true
  } else {
    $tray.Visible = $false
  }
})

# 动态切换端口并重建会话与任务 SSE 流
function Sync-RuntimeBaseUrl {
  param([string]$TargetUrl = "")
  $nextUrl = if (-not [string]::IsNullOrWhiteSpace($TargetUrl)) { $TargetUrl.Trim().TrimEnd('/') } else { Get-ProjectShowRuntimeUrl }
  if ([string]::IsNullOrWhiteSpace($nextUrl) -or $nextUrl -eq $BaseUrl) { return $false }
  try {
    $nextUri = [System.Uri]$nextUrl
    if ($nextUri.Scheme -ne "http" -or -not (Test-LoopbackHost $nextUri.Host)) { return $false }
  } catch {
    return $false
  }
  $script:BaseUrl = $nextUrl
  $BaseUrl = $nextUrl
  $script:HostSession = $null
  try { Close-TaskStream } catch {}
  $lbl.Text = "ProjectShow · 已切换端口 ($($nextUri.Port))，重连中…"
  try { Show-TaskProgressPopup "服务端口已切换" "已自动切换至 $BaseUrl 并重连任务流" "tasks" 3500 } catch {}
  return $true
}

# 定时健康探测（不读缓存，支持热迁移端口重发现与自动重连）
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 3000
$timer.Add_Tick({
  if (-not $script:ExplicitBaseUrl) {
    [void](Sync-RuntimeBaseUrl)
  }
  try {
    $h = Invoke-RestMethod -Uri "$BaseUrl/health" -TimeoutSec 2
    if ($h.activePort) {
      $curUri = [System.Uri]$BaseUrl
      if ($curUri.Port -ne [int]$h.activePort) {
        $nextHost = if ($h.host -and (Test-LoopbackHost ([string]$h.host))) { [string]$h.host } else { $curUri.Host }
        $urlHost = if ($nextHost -eq "::1") { "[::1]" } else { $nextHost }
        [void](Sync-RuntimeBaseUrl -TargetUrl "http://$urlHost`:$([int]$h.activePort)")
      }
    }
    if ($h.ok) { $lbl.Text = "ProjectShow · 在线 (PID $($h.pid) :$(([System.Uri]$BaseUrl).Port))" }
    Sync-InspirationHotkey
  } catch {
    if (-not $script:ExplicitBaseUrl -and (Sync-RuntimeBaseUrl)) {
      try {
        $h2 = Invoke-RestMethod -Uri "$BaseUrl/health" -TimeoutSec 2
        if ($h2.ok) {
          $lbl.Text = "ProjectShow · 在线 (PID $($h2.pid) :$(([System.Uri]$BaseUrl).Port))"
          Sync-InspirationHotkey
          return
        }
      } catch {}
    }
    $script:HostSession = $null
    $form.Unbind()
    $lbl.Text = "ProjectShow · 本地服务未启动"
  }
})
$timer.Start()

try {
  [System.Windows.Forms.Application]::Run($form)
} finally {
  $form.Unbind()
  $timer.Dispose()
  $tray.Dispose()
  if ($script:FluentFont) { $script:FluentFont.Dispose() }
  if ($script:SingleInstanceMutex) {
    try { $script:SingleInstanceMutex.ReleaseMutex() } catch {}
    $script:SingleInstanceMutex.Dispose()
  }
}
