[CmdletBinding()]
param(
    [ValidateSet("auto", "windows", "mock")][string]$Platform = "auto",
    [int]$Port = 3170
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$RuntimePath = Join-Path $Root ".data\runtime.json"
$ServerPath = Join-Path $Root "dist\server\server.js"
$HardenScript = Join-Path $Root "scripts\harden-runtime.ps1"
if (Test-Path $HardenScript) { & $HardenScript }

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

function Test-ProcessAlive {
    param([int]$ProcessId)
    try { return $null -ne (Get-Process -Id $ProcessId -ErrorAction Stop) } catch { return $false }
}

if (Test-Path $RuntimePath) {
    try {
        $existing = Get-Content $RuntimePath -Raw | ConvertFrom-Json
        if (Test-ProcessAlive ([int]$existing.pid)) {
            Start-Process $existing.dashboardUrl
            [System.Windows.Forms.MessageBox]::Show(
                "Agent Personal Controller is already running. The existing dashboard was opened.",
                "Agent Personal Controller",
                [System.Windows.Forms.MessageBoxButtons]::OK,
                [System.Windows.Forms.MessageBoxIcon]::Information
            ) | Out-Null
            exit 0
        }
    }
    catch {}
    Remove-Item $RuntimePath -Force -ErrorAction SilentlyContinue
}

if (-not (Test-Path $ServerPath)) {
    [System.Windows.Forms.MessageBox]::Show(
        "The compiled server is missing. Run BUILD-AND-TEST.cmd first.",
        "Agent Personal Controller",
        [System.Windows.Forms.MessageBoxButtons]::OK,
        [System.Windows.Forms.MessageBoxIcon]::Error
    ) | Out-Null
    exit 1
}

New-Item -ItemType Directory -Force -Path (Split-Path -Parent $RuntimePath) | Out-Null
$env:APC_PLATFORM = $Platform
$env:APC_PORT = [string]$Port
$env:APC_OPEN_BROWSER = "false"
$script:ServerProcess = Start-Process -FilePath "node" -ArgumentList @($ServerPath) -WorkingDirectory $Root -WindowStyle Hidden -PassThru

for ($i = 0; $i -lt 120 -and -not (Test-Path $RuntimePath); $i += 1) {
    if ($script:ServerProcess.HasExited) { break }
    Start-Sleep -Milliseconds 100
}
if (-not (Test-Path $RuntimePath)) {
    try { if (-not $script:ServerProcess.HasExited) { Stop-Process -Id $script:ServerProcess.Id -Force } } catch {}
    [System.Windows.Forms.MessageBox]::Show(
        "The controller server failed to start. Run START-APC.cmd to view console diagnostics.",
        "Agent Personal Controller",
        [System.Windows.Forms.MessageBoxButtons]::OK,
        [System.Windows.Forms.MessageBoxIcon]::Error
    ) | Out-Null
    exit 1
}

$script:Runtime = Get-Content $RuntimePath -Raw | ConvertFrom-Json
$script:Headers = @{ Authorization = "Bearer $($script:Runtime.operatorToken)" }
$script:Exiting = $false

function Show-ApcBalloon {
    param([string]$Title, [string]$Text, [System.Windows.Forms.ToolTipIcon]$Icon = [System.Windows.Forms.ToolTipIcon]::Info)
    $script:NotifyIcon.BalloonTipTitle = $Title
    $script:NotifyIcon.BalloonTipText = $Text
    $script:NotifyIcon.BalloonTipIcon = $Icon
    $script:NotifyIcon.ShowBalloonTip(2500)
}

function Invoke-ApcOperator {
    param([string]$Path, $Body = @{})
    try {
        $response = Invoke-RestMethod -Uri ($script:Runtime.baseUrl + $Path) -Method Post -Headers $script:Headers -ContentType "application/json" -Body ($Body | ConvertTo-Json -Depth 8 -Compress)
        return $response.data
    }
    catch {
        Show-ApcBalloon "Controller command failed" $_.Exception.Message ([System.Windows.Forms.ToolTipIcon]::Error)
        return $null
    }
}

$script:NotifyIcon = New-Object System.Windows.Forms.NotifyIcon
$script:NotifyIcon.Icon = [System.Drawing.SystemIcons]::Application
$script:NotifyIcon.Text = "Agent Personal Controller"
$script:NotifyIcon.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$openItem = $menu.Items.Add("Open dashboard")
$pauseItem = $menu.Items.Add("Pause all sessions")
$resumeItem = $menu.Items.Add("Resume all sessions")
$endItem = $menu.Items.Add("End all sessions")
[void]$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
$exitItem = $menu.Items.Add("Exit controller")
$script:NotifyIcon.ContextMenuStrip = $menu

$openDashboard = {
    try { Start-Process $script:Runtime.dashboardUrl } catch { Show-ApcBalloon "Dashboard" $_.Exception.Message ([System.Windows.Forms.ToolTipIcon]::Error) }
}
$openItem.add_Click($openDashboard)
$script:NotifyIcon.add_DoubleClick($openDashboard)
$pauseItem.add_Click({
    $result = @(Invoke-ApcOperator "/api/operator/pause-all" @{ reason = "System tray operator pause" })
    if ($null -ne $result) { Show-ApcBalloon "Sessions paused" ("Paused " + $result.Count + " session(s).") }
})
$resumeItem.add_Click({
    $result = @(Invoke-ApcOperator "/api/operator/resume-all" @{})
    if ($null -ne $result) { Show-ApcBalloon "Sessions resumed" ("Resumed " + $result.Count + " session(s).") }
})
$endItem.add_Click({
    $choice = [System.Windows.Forms.MessageBox]::Show(
        "End every active or paused controller session?",
        "Agent Personal Controller",
        [System.Windows.Forms.MessageBoxButtons]::YesNo,
        [System.Windows.Forms.MessageBoxIcon]::Warning
    )
    if ($choice -eq [System.Windows.Forms.DialogResult]::Yes) {
        $result = @(Invoke-ApcOperator "/api/operator/end-all" @{ reason = "System tray operator end" })
        if ($null -ne $result) { Show-ApcBalloon "Sessions ended" ("Ended " + $result.Count + " session(s).") }
    }
})
$exitItem.add_Click({
    $script:Exiting = $true
    [void](Invoke-ApcOperator "/api/operator/end-all" @{ reason = "Controller tray exit" })
    [void](Invoke-ApcOperator "/api/operator/shutdown" @{})
    Start-Sleep -Milliseconds 600
    try { if (-not $script:ServerProcess.HasExited) { Stop-Process -Id $script:ServerProcess.Id -Force } } catch {}
    Remove-Item $RuntimePath -Force -ErrorAction SilentlyContinue
    $script:NotifyIcon.Visible = $false
    $script:NotifyIcon.Dispose()
    [System.Windows.Forms.Application]::ExitThread()
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 2000
$timer.add_Tick({
    if (-not $script:Exiting -and $script:ServerProcess.HasExited) {
        $timer.Stop()
        Show-ApcBalloon "Controller stopped" "The local server exited unexpectedly." ([System.Windows.Forms.ToolTipIcon]::Error)
        $script:NotifyIcon.Visible = $false
        $script:NotifyIcon.Dispose()
        [System.Windows.Forms.Application]::ExitThread()
    }
})
$timer.Start()

Show-ApcBalloon "Agent Personal Controller" "Local controller started. Double-click the tray icon to open the dashboard."
try {
    [System.Windows.Forms.Application]::Run()
}
finally {
    $timer.Stop()
    $timer.Dispose()
    if ($script:NotifyIcon) { $script:NotifyIcon.Visible = $false; $script:NotifyIcon.Dispose() }
    if (-not $script:Exiting) {
        try { [void](Invoke-ApcOperator "/api/operator/end-all" @{ reason = "Tray process closed" }) } catch {}
        try { [void](Invoke-ApcOperator "/api/operator/shutdown" @{}) } catch {}
        Start-Sleep -Milliseconds 300
        try { if (-not $script:ServerProcess.HasExited) { Stop-Process -Id $script:ServerProcess.Id -Force } } catch {}
    }
    Remove-Item $RuntimePath -Force -ErrorAction SilentlyContinue
}
