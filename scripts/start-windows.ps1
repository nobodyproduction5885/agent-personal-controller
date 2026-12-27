[CmdletBinding()]
param(
    [ValidateSet("auto", "windows", "mock")][string]$Platform = "auto",
    [int]$Port = 3170,
    [switch]$NoBrowser
)
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

if (-not (Test-Path (Join-Path $Root "dist\server\server.js"))) {
    & (Join-Path $PSScriptRoot "build-windows.ps1")
}
& (Join-Path $PSScriptRoot "harden-runtime.ps1")
$env:APC_PLATFORM = $Platform
$env:APC_PORT = [string]$Port
$env:APC_OPEN_BROWSER = if ($NoBrowser) { "false" } else { "true" }
node .\dist\server\server.js
exit $LASTEXITCODE
