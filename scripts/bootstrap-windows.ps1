[CmdletBinding()]
param(
    [switch]$SkipInstall
)
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$NativeProject = Join-Path $Root "native\AgentPersonalController.BackgroundActions\AgentPersonalController.BackgroundActions.csproj"
$NativeLock = Join-Path $Root "native\AgentPersonalController.BackgroundActions\packages.lock.json"
Set-Location $Root

if ($env:OS -ne "Windows_NT") { throw "This bootstrap is intended for Windows." }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw "Node.js 24.x LTS is required." }
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { throw "npm is required." }
if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) { throw ".NET SDK 10.x is required for the background-safe UI Automation action helper." }
$nodeVersion = (& node -p "process.versions.node").Trim()
$major = [int]($nodeVersion.Split('.')[0])
if ($major -ne 24) { throw "Node.js 24.x LTS is required for the canonical build; found $nodeVersion." }
$dotnetVersion = (& dotnet --version).Trim()
$dotnetMajor = [int]($dotnetVersion.Split('.')[0])
if ($dotnetMajor -ne 10) { throw ".NET SDK 10.x is required for the canonical Windows action helper; found $dotnetVersion." }

Write-Host "Node $nodeVersion"
Write-Host "npm $((& npm --version).Trim())"
Write-Host ".NET SDK $dotnetVersion"
Write-Host "PowerShell $($PSVersionTable.PSVersion)"

if (-not $SkipInstall) {
    if (Test-Path (Join-Path $Root "package-lock.json")) { npm ci --no-audit --no-fund }
    else { npm install --no-audit --no-fund }
    if ($LASTEXITCODE -ne 0) { throw "Dependency installation failed." }

    if (Test-Path $NativeLock) {
        dotnet restore $NativeProject --locked-mode
    }
    else {
        dotnet restore $NativeProject --use-lock-file
    }
    if ($LASTEXITCODE -ne 0) { throw "Native background-action helper restore failed." }
}

New-Item -ItemType Directory -Force -Path (Join-Path $Root ".data") | Out-Null
& (Join-Path $PSScriptRoot "harden-runtime.ps1")
Write-Host "Bootstrap complete. Run .\scripts\build-windows.ps1 next."
