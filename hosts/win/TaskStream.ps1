# Windows PowerShell 5.1. Only process completed HTTP reads on the WinForms thread.
Add-Type -AssemblyName System.Net.Http

function Select-TaskProject([string]$ProjectId) {
  $script:TaskProjectId = $ProjectId
  $script:TaskProjectName = ""
  foreach ($item in $script:TaskMenu.DropDownItems) {
    $item.Checked = $item.Tag -ceq $ProjectId
    if ($item.Checked) { $script:TaskProjectName = $item.Text }
  }
  $script:TaskStates = @{}
  $script:QuickTasks = @()
  $script:TaskSnapshot = $null
  $script:TaskPopup.Hide()
  $script:TaskOverview.Hide()
  $script:OverviewPinned = $false
  $taskProgressTimer.Stop()
  if ($ProjectId -and $script:TaskHttp) {
    $id = [Uri]::EscapeDataString($ProjectId)
    $script:TaskSnapshot = $script:TaskHttp.GetStringAsync("$BaseUrl/api/projects/$id/tasks")
  }
}

function Add-TaskProject($Project) {
  if (!$Project.id) { return }
  foreach ($item in $script:TaskMenu.DropDownItems) {
    if ($item.Tag -ceq $Project.id) { return }
  }
  $entry = $script:TaskMenu.DropDownItems.Add([string]$Project.name)
  $entry.Tag = $Project.id
  $entry.ToolTipText = $Project.rootPath
  $entry.Add_Click({ param($sender, $e) Select-TaskProject $sender.Tag })
}

function Update-TaskOverview {
  $script:QuickTasks = @($script:TaskStates.Values | Sort-Object updatedAt -Descending)
  if ($script:TaskOverview.Visible) { Show-TaskOverview }
}

function Receive-TaskEvent([string]$Name, $Payload) {
  if ($Name -eq "hello") {
    $script:TaskMenu.DropDownItems.Clear()
    foreach ($project in $Payload.projects) { Add-TaskProject $project }
    $selected = $script:TaskProjectId
    if (!($Payload.projects.id -ccontains $selected)) {
      $selected = if ($Payload.projects.Count) { $Payload.projects[0].id } else { "" }
    }
    Select-TaskProject $selected
    return
  }
  if ($Name -eq "project.registered") {
    Add-TaskProject $Payload
    if (!$script:TaskProjectId) { Select-TaskProject $Payload.id }
    return
  }
  $task = if ($Payload.task) { $Payload.task } else { $Payload }
  if (!$script:TaskProjectId -or $task.projectId -cne $script:TaskProjectId) { return }
  if ($Name -eq "interaction.created") {
    Show-TaskProgressPopup "有新的待确认事项" $Payload.title "inbox" 5000
    return
  }
  if ($Name -eq "task.deleted") {
    foreach ($id in $Payload.deletedIds) { $script:TaskStates.Remove($id) }
  } elseif ($null -ne $Payload.tasks) {
    $script:TaskSnapshot = $null
    $script:TaskStates = @{}
    foreach ($row in $Payload.tasks) { $script:TaskStates[$row.id] = $row }
  } elseif ($task.id) {
    $previous = $script:TaskStates[$task.id]
    $script:TaskStates[$task.id] = $task
    # Keep just the previous state. A return to a past state is a new event.
    if (!$previous -or $previous.status -ne $task.status -or $previous.activeRunId -ne $task.activeRunId -or
        $previous.reworkHistory.Count -ne $task.reworkHistory.Count) {
      $meta = Get-TaskNoticeMeta $task.status
      if ($meta) { Show-TaskProgressPopup $meta.Title "$($task.title) · $($meta.Message)" $meta.Focus $meta.Duration }
    }
  }
  Update-TaskOverview
}

function Close-TaskStream {
  if ($script:TaskReader) { $script:TaskReader.Dispose() }
  if ($script:TaskHttp) { $script:TaskHttp.Dispose() }
  $script:TaskReader = $script:TaskHttp = $script:TaskSnapshot = $script:TaskRead = $null
  $script:TaskEventName = ""
}

function Read-TaskStream {
  if (!$script:TaskHttp) {
    # Obtain the same loopback session cookie as the console, including after a service restart.
    $handler = New-Object System.Net.Http.HttpClientHandler
    $handler.AllowAutoRedirect = $false
    $handler.UseProxy = $false
    $script:TaskHttp = [System.Net.Http.HttpClient]::new($handler)
    $script:TaskHttp.Timeout = [TimeSpan]::FromSeconds(10)
    $script:TaskRead = $script:TaskHttp.GetAsync("$BaseUrl/console")
    $script:LastRead = [DateTime]::UtcNow
    $script:TaskStage = "session"
    $script:TaskTimer.Interval = 100
    return
  }
  if ($script:TaskSnapshot -and $script:TaskSnapshot.IsCompleted) {
    $rows = ($script:TaskSnapshot.GetAwaiter().GetResult() | ConvertFrom-Json).tasks
    $script:TaskSnapshot = $null
    foreach ($row in $rows) {
      if ($row.projectId -ceq $script:TaskProjectId -and !$script:TaskStates.ContainsKey($row.id)) {
        $script:TaskStates[$row.id] = $row
      }
    }
    Update-TaskOverview
  }
  # Server sends a heartbeat every 25s. Reconnect after two missed heartbeats.
  if (([DateTime]::UtcNow - $script:LastRead).TotalSeconds -gt 60) { throw "SSE timeout" }
  for ($n = 0; $n -lt 64 -and $script:TaskRead.IsCompleted; $n++) {
    $value = $script:TaskRead.GetAwaiter().GetResult()
    $script:LastRead = [DateTime]::UtcNow
    if ($script:TaskStage -eq "session") {
      try { $value.EnsureSuccessStatusCode() | Out-Null } finally { $value.Dispose() }
      $script:TaskStage = "stream"
      $script:TaskRead = $script:TaskHttp.GetStreamAsync("$BaseUrl/stream")
      continue
    }
    if ($script:TaskStage -eq "stream") {
      $script:TaskReader = [System.IO.StreamReader]::new($value, [Text.Encoding]::UTF8)
      $script:TaskStage = "line"
    } elseif ($null -eq $value) {
      throw "SSE closed"
    } elseif ($value.StartsWith("event:")) {
      $script:TaskEventName = $value.Substring(6).Trim()
    } elseif ($value.StartsWith("data:") -and $script:TaskEventName -in @(
        "hello","project.registered","task.created","task.dispatched","task.updated","task.deleted","interaction.created")) {
      # ProjectShow stream-hub emits one JSON data line per frame.
      Receive-TaskEvent $script:TaskEventName ($value.Substring(5) | ConvertFrom-Json)
    } elseif (!$value) {
      $script:TaskEventName = ""
    }
    $script:TaskRead = $script:TaskReader.ReadLineAsync()
  }
}

function Start-TaskStream {
  $script:TaskMenu = $menu.Items.Add("互动球关注工程")
  $script:TaskTimer = New-Object System.Windows.Forms.Timer
  $script:TaskTimer.Interval = 100
  $script:TaskTimer.Add_Tick({
    try { Read-TaskStream }
    catch {
      Close-TaskStream
      $script:TaskTimer.Interval = 3000
    }
  })
  $script:TaskTimer.Start()
}

function Stop-TaskStream {
  $script:TaskTimer.Dispose()
  Close-TaskStream
}
