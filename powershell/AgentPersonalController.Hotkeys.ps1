# Optional global supervision keys for Agent Personal Controller.
# F13 = pause all sessions
# F14 = resume all sessions
# F15 = open dashboard
# Ctrl+Shift+F16 = end all sessions
# F17 = observe the first active session
# F18 = print current session status

[CmdletBinding()]
param(
    [string]$RuntimePath = (Join-Path $PSScriptRoot "..\.data\runtime.json")
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = "Stop"

$source = @"
using System;
using System.Runtime.InteropServices;
public static class ApcHotKeyNative {
  [StructLayout(LayoutKind.Sequential)]
  public struct MSG { public IntPtr hwnd; public uint message; public UIntPtr wParam; public IntPtr lParam; public uint time; public int pt_x; public int pt_y; }
  [DllImport("user32.dll")] public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
  [DllImport("user32.dll")] public static extern bool UnregisterHotKey(IntPtr hWnd, int id);
  [DllImport("user32.dll")] public static extern int GetMessage(out MSG msg, IntPtr hWnd, uint min, uint max);
}
"@
if (-not ("ApcHotKeyNative" -as [type])) { Add-Type -TypeDefinition $source -Language CSharp }

if (-not (Test-Path $RuntimePath)) { throw "Controller runtime file not found: $RuntimePath" }
$runtime = Get-Content $RuntimePath -Raw | ConvertFrom-Json
$headers = @{ Authorization = "Bearer $($runtime.operatorToken)" }

function Invoke-ApcPost {
    param([string]$Path, $Body = @{})
    try {
        $json = $Body | ConvertTo-Json -Depth 10 -Compress
        $result = Invoke-RestMethod -Uri ($runtime.baseUrl + $Path) -Method Post -Headers $headers -ContentType "application/json" -Body $json
        Write-Host ("[APC] " + ($result | ConvertTo-Json -Depth 6 -Compress))
    }
    catch { Write-Warning $_.Exception.Message }
}

function Get-ApcSessions {
    try { return (Invoke-RestMethod -Uri ($runtime.baseUrl + "/api/sessions") -Headers $headers).data }
    catch { Write-Warning $_.Exception.Message; return @() }
}

$MOD_NOREPEAT = 0x4000
$MOD_CONTROL = 0x0002
$MOD_SHIFT = 0x0004
$VK_F13 = 0x7C
$VK_F14 = 0x7D
$VK_F15 = 0x7E
$VK_F16 = 0x7F
$VK_F17 = 0x80
$VK_F18 = 0x81
$bindings = @(
    @{ Id = 1; Mod = $MOD_NOREPEAT; Key = $VK_F13; Name = "Pause all" },
    @{ Id = 2; Mod = $MOD_NOREPEAT; Key = $VK_F14; Name = "Resume all" },
    @{ Id = 3; Mod = $MOD_NOREPEAT; Key = $VK_F15; Name = "Open dashboard" },
    @{ Id = 4; Mod = ($MOD_NOREPEAT -bor $MOD_CONTROL -bor $MOD_SHIFT); Key = $VK_F16; Name = "End all" },
    @{ Id = 5; Mod = $MOD_NOREPEAT; Key = $VK_F17; Name = "Observe active" },
    @{ Id = 6; Mod = $MOD_NOREPEAT; Key = $VK_F18; Name = "Print status" }
)

$registered = New-Object System.Collections.Generic.List[int]
try {
    foreach ($binding in $bindings) {
        if ([ApcHotKeyNative]::RegisterHotKey([IntPtr]::Zero, $binding.Id, $binding.Mod, $binding.Key)) {
            $registered.Add([int]$binding.Id)
        }
        else { Write-Warning "Could not register $($binding.Name). Another application may own that key." }
    }
    Write-Host "Agent Personal Controller hotkeys active. Press Ctrl+C to stop."
    Write-Host "F13 pause | F14 resume | F15 dashboard | Ctrl+Shift+F16 end all | F17 observe | F18 status"
    $message = New-Object ApcHotKeyNative+MSG
    while ([ApcHotKeyNative]::GetMessage([ref]$message, [IntPtr]::Zero, 0, 0) -gt 0) {
        if ($message.message -ne 0x0312) { continue }
        $id = [int]$message.wParam.ToUInt64()
        switch ($id) {
            1 { Invoke-ApcPost "/api/operator/pause-all" @{ reason = "F13 supervision hotkey" } }
            2 { Invoke-ApcPost "/api/operator/resume-all" @{} }
            3 { Start-Process $runtime.dashboardUrl }
            4 { Invoke-ApcPost "/api/operator/end-all" @{ reason = "Ctrl+Shift+F16 emergency end" } }
            5 {
                $session = @(Get-ApcSessions | Where-Object { $_.status -eq "active" }) | Select-Object -First 1
                if ($null -ne $session) { Invoke-ApcPost ("/api/sessions/" + $session.id + "/observe") @{} }
                else { Write-Host "[APC] No active session." }
            }
            6 { @(Get-ApcSessions) | Format-Table id, status, actionCount, @{Name="Target";Expression={$_.target.title}} -AutoSize }
        }
    }
}
finally {
    foreach ($id in $registered) { [void][ApcHotKeyNative]::UnregisterHotKey([IntPtr]::Zero, $id) }
}
