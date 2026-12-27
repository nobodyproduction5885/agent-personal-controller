[CmdletBinding()]
param()
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$DataPath = Join-Path $Root ".data"
New-Item -ItemType Directory -Force -Path $DataPath | Out-Null

if ($env:OS -eq "Windows_NT" -and (Get-Command icacls.exe -ErrorAction SilentlyContinue)) {
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    & icacls.exe $DataPath /inheritance:r /grant:r "${currentUser}:(OI)(CI)F" "SYSTEM:(OI)(CI)F" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Failed to harden .data ACLs." }
    Write-Host "Restricted $DataPath to $currentUser and SYSTEM."
}
else {
    Write-Host "Windows ACL hardening skipped on this platform."
}
