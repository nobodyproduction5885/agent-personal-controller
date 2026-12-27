[CmdletBinding()]
param(
    [string]$OutputPath = "..\agent-personal-controller.zip",
    [switch]$IncludeNodeModules
)
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$resolvedOutput = [System.IO.Path]::GetFullPath((Join-Path $Root $OutputPath))
$temp = Join-Path ([System.IO.Path]::GetTempPath()) ("apc-package-" + [Guid]::NewGuid().ToString("N"))
$stage = Join-Path $temp "agent-personal-controller"
New-Item -ItemType Directory -Force -Path $stage | Out-Null
try {
    $exclude = @(".git", ".data", "node_modules")
    Get-ChildItem $Root -Force | Where-Object { $exclude -notcontains $_.Name -and $_.FullName -ne $resolvedOutput } | ForEach-Object {
        Copy-Item $_.FullName -Destination $stage -Recurse -Force
    }
    New-Item -ItemType Directory -Force -Path (Join-Path $stage ".data") | Out-Null
    New-Item -ItemType File -Force -Path (Join-Path $stage ".data\.gitkeep") | Out-Null
    if ($IncludeNodeModules -and (Test-Path (Join-Path $Root "node_modules"))) { Copy-Item (Join-Path $Root "node_modules") $stage -Recurse -Force }
    Remove-Item $resolvedOutput -Force -ErrorAction SilentlyContinue
    Compress-Archive -Path $stage -DestinationPath $resolvedOutput -CompressionLevel Optimal
    Write-Host "Created $resolvedOutput"
}
finally { Remove-Item $temp -Recurse -Force -ErrorAction SilentlyContinue }
