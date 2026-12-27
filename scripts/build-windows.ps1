[CmdletBinding()]
param(
    [switch]$SkipInstall
)
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$NativeProject = Join-Path $Root "native\AgentPersonalController.BackgroundActions\AgentPersonalController.BackgroundActions.csproj"
$NativeOutput = Join-Path $Root "dist\native-actions"
Set-Location $Root

if (-not $SkipInstall -and (-not (Test-Path (Join-Path $Root "node_modules\typescript")) -or -not (Test-Path (Join-Path $Root "native\AgentPersonalController.BackgroundActions\obj\project.assets.json")))) {
    & (Join-Path $PSScriptRoot "bootstrap-windows.ps1")
}

npm run validate
if ($LASTEXITCODE -ne 0) { throw "Portable validation failed." }

dotnet publish $NativeProject -c Release --no-restore -o $NativeOutput -p:UseAppHost=false
if ($LASTEXITCODE -ne 0) { throw "Background-safe UI Automation action helper build failed." }
if (-not (Test-Path (Join-Path $NativeOutput "AgentPersonalController.BackgroundActions.dll"))) {
    throw "Background action helper output is missing."
}

Write-Host "Build, portable tests, and native action-helper publish passed."
Write-Host "For native Windows proof, run .\scripts\validate-windows-native.ps1 -SkipBuild"
