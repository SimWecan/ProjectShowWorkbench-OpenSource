<#
.SYNOPSIS
  ProjectShow Windows 原生置顶悬浮条 + 系统托盘宿主（零第三方依赖）
.DESCRIPTION
  - 仅连接本机回环 http://127.0.0.1:7899
  - 置顶悬浮条支持拖动、切换「悬浮条 / 圆点」与一键打开主控制台
  - 关闭窗口弹出三语义确认（最小化到托盘 / 退出宿主（保留后台 AI 进程）/ 取消）
#>
param(
  [string]$BaseUrl = "http://127.0.0.1:7899",
  [switch]$SmokeCheck
)

$uri = [System.Uri]$BaseUrl
if ($uri.Host -notin @("127.0.0.1", "localhost", "::1")) {
  Write-Error "Rejected non-loopback BaseUrl: $BaseUrl"
  exit 2
}

if ($SmokeCheck) {
  Write-Output "PROJECTSHOW_WIN_HOST_OK url=$BaseUrl"
  exit 0
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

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

$form = New-Object System.Windows.Forms.Form
$form.Text = "ProjectShow 悬浮指挥条"
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.TopMost = $true
$form.ShowInTaskbar = $false
$form.BackColor = [System.Drawing.Color]::FromArgb(14, 24, 35)
$form.ForeColor = [System.Drawing.Color]::FromArgb(237, 245, 247)
$form.Size = New-Object System.Drawing.Size(460, 46)
$form.StartPosition = "Manual"
$form.Location = New-Object System.Drawing.Point(80, 40)

$form.Add_MouseDown({ param($s,$e) if ($e.Button -eq "Left") { $script:Dragging = $true; $script:DragOffset = $e.Location } })
$form.Add_MouseMove({ param($s,$e) if ($script:Dragging) { $p = [System.Windows.Forms.Cursor]::Position; $form.Location = New-Object System.Drawing.Point(($p.X - $script:DragOffset.X), ($p.Y - $script:DragOffset.Y)) } })
$form.Add_MouseUp({ param($s,$e) if ($script:Dragging) { $script:Dragging = $false; Snap-FloatForm $form } })

$lbl = New-Object System.Windows.Forms.Label
$lbl.Text = "ProjectShow · 正在连接本地服务…"
$lbl.AutoSize = $true
$lbl.Location = New-Object System.Drawing.Point(14, 15)
$form.Controls.Add($lbl)

$btnOpen = New-Object System.Windows.Forms.Button
$btnOpen.Text = "展开指挥台"
$btnOpen.FlatStyle = "Flat"
$btnOpen.BackColor = [System.Drawing.Color]::FromArgb(25, 44, 62)
$btnOpen.ForeColor = [System.Drawing.Color]::FromArgb(113, 228, 189)
$btnOpen.Size = New-Object System.Drawing.Size(88, 28)
$btnOpen.Location = New-Object System.Drawing.Point(312, 9)
$btnOpen.Add_Click({ Start-Process "$BaseUrl/console" })
$form.Controls.Add($btnOpen)

$btnMode = New-Object System.Windows.Forms.Button
$btnMode.Text = "●"
$btnMode.FlatStyle = "Flat"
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
$menu.Items.Add("打开主控制台", $null, { Start-Process "$BaseUrl/console" }) | Out-Null
$menu.Items.Add("显示 / 隐藏悬浮条", $null, { $form.Visible = -not $form.Visible }) | Out-Null
$menu.Items.Add("退出宿主（保留后台 AI 进程）", $null, {
  $script:ForceQuit = $true
  $tray.Visible = $false
  $form.Close()
}) | Out-Null
$tray.ContextMenuStrip = $menu
$tray.Add_DoubleClick({ Start-Process "$BaseUrl/console" })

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

# 定时健康探测（不读缓存）
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 3000
$timer.Add_Tick({
  try {
    $h = Invoke-RestMethod -Uri "$BaseUrl/health" -TimeoutSec 2
    if ($h.ok) { $lbl.Text = "ProjectShow · 在线 (PID $($h.pid))" }
  } catch {
    $lbl.Text = "ProjectShow · 本地服务未启动"
  }
})
$timer.Start()

[System.Windows.Forms.Application]::Run($form)
