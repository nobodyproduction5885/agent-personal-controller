# NW-ScriptId: ps-20261013-1210-4f2c
# NW-Revision: 5
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-f]{40}$')][string]$ExpectedHead,
    [Parameter(Mandatory)][string]$EvidenceRoot,
    [ValidateRange(30,600)][int]$ArmTimeoutSeconds = 180,
    [ValidateRange(1,10)][int]$StableWitnessSeconds = 2
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

$Repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..')).TrimEnd('\')
Set-Location -LiteralPath $Repo
if ($env:OS -ne 'Windows_NT') { throw 'Owner concurrency requires Windows.' }
if ((& git branch --show-current).Trim() -ne 'main') {
    throw 'Owner concurrency must use the reviewed main branch.'
}
if ((& git rev-parse HEAD).Trim() -ne $ExpectedHead) {
    throw 'Exact candidate identity mismatch.'
}
$RemoteHeads = @(& git ls-remote --heads origin refs/heads/main)
if ($LASTEXITCODE -ne 0 -or $RemoteHeads.Count -ne 1 -or
    $RemoteHeads[0] -notmatch '^([0-9a-f]{40})\s+refs/heads/main$' -or
    $Matches[1] -ne $ExpectedHead) {
    throw 'The remote main identity does not match the exact reviewed candidate.'
}
if (& git status --porcelain) { throw 'Dirty worktree. Stop.' }
$CurrentTree = (& git rev-parse 'HEAD^{tree}').Trim()
if ($LASTEXITCODE -ne 0 -or $CurrentTree -notmatch '^[0-9a-f]{40}$') {
    throw 'Exact Git tree identity unavailable.'
}
$Node = (& node --version).Trim()
if ($LASTEXITCODE -ne 0 -or $Node -notmatch '^v24\.') {
    throw 'Node.js 24 is required.'
}
$EvidenceFull = [IO.Path]::GetFullPath($EvidenceRoot).TrimEnd('\')
if (-not [IO.Path]::IsPathRooted($EvidenceRoot) -or
    $EvidenceFull.Equals($Repo, [StringComparison]::OrdinalIgnoreCase) -or
    $EvidenceFull.StartsWith(($Repo + '\'), [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Evidence root must be an absolute directory outside the repository.'
}
if (-not (Test-Path -LiteralPath $EvidenceFull -PathType Container)) {
    throw 'Create and review the external evidence directory first.'
}
$rootItem = Get-Item -LiteralPath $EvidenceFull
if (($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw 'A reparse-point evidence root is not accepted.'
}
if ((Test-Path -LiteralPath (Join-Path $Repo '.data/runtime.json')) -or
    (Test-Path -LiteralPath (Join-Path $Repo '.data/runtime.json.lock'))) {
    throw 'An APC runtime already exists. Preserve it; stop.'
}
# The installed dependency/toolchain may be reused, but executable outputs
# must be built from this exact clean source before the owner witness starts.
Write-Host "APC_OWNER_NATIVE_BUILD_START head=$ExpectedHead"
& (Join-Path $Repo 'scripts/build-windows.ps1') -SkipInstall
if (-not $?) { throw 'Exact-source APC native build did not complete.' }
foreach ($needed in @(
    'dist/server/server.js',
    'dist/native-actions/AgentPersonalController.BackgroundActions.dll',
    'native/AgentPersonalController.TestFixture/bin/Release/net10.0-windows/AgentPersonalController.TestFixture.dll'
)) {
    if (-not (Test-Path -LiteralPath (Join-Path $Repo $needed))) {
        throw "Required prebuilt APC native artifact is missing: $needed"
    }
}
if ((& git rev-parse HEAD).Trim() -ne $ExpectedHead -or
    ( & git rev-parse 'HEAD^{tree}' ).Trim() -ne $CurrentTree -or
    (& git status --porcelain)) {
    throw 'Source identity changed during native build. Stop.'
}
$RunDir = Join-Path $EvidenceFull ('apc-owner-concurrency-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $RunDir -ErrorAction Stop | Out-Null
$ReportPath = Join-Path $RunDir 'native-report.json'
Write-Host "APC_OWNER_RUN_START head=$ExpectedHead tree=$CurrentTree node=$Node"
try {
    & (Join-Path $Repo 'scripts/validate-windows-native.ps1') `
        -SkipBuild `
        -OwnerConcurrent `
        -ArmTimeoutSeconds $ArmTimeoutSeconds `
        -StableWitnessSeconds $StableWitnessSeconds `
        -OutputPath $ReportPath
    if (-not (Test-Path -LiteralPath $ReportPath)) {
        throw 'Native owner report is missing.'
    }
    $report = Get-Content -LiteralPath $ReportPath -Raw | ConvertFrom-Json
    if ($report.source.testedCodeCommit -ne $ExpectedHead -or
        $report.source.testedCodeTree -ne $CurrentTree -or
        $report.status -ne 'OBJECTIVE_PASS_OWNER_PENDING') {
        throw "Owner recorder did not establish its objective gate: $($report.status)"
    }
    if ((& git status --porcelain)) { throw 'Tracked/untracked state changed. Stop.' }
    $ReportHash = (Get-FileHash -LiteralPath $ReportPath -Algorithm SHA256).Hash
    Write-Host "APC_OWNER_OBJECTIVE_PASS_OWNER_PENDING SHA256=$ReportHash"
    Write-Host "REPORT=$ReportPath"
    Write-Host 'Owner experience is NOT RECORDED. Use record-owner-concurrent-verdict.ps1 separately.'
}
catch {
    # Report only bounded local classifications and integrity information.
    # Never print target/window identity or raw input/event records.
    if (Test-Path -LiteralPath $ReportPath -PathType Leaf) {
        try {
            $retained = Get-Content -LiteralPath $ReportPath -Raw | ConvertFrom-Json
            $digest = (Get-FileHash -LiteralPath $ReportPath -Algorithm SHA256).Hash
            Write-Host "APC_OWNER_RETAINED_REPORT status=$($retained.status) sha256=$digest"
            $cleanupField = $retained.PSObject.Properties['cleanup']
            if ($null -ne $cleanupField) {
                $cleanup = $cleanupField.Value
                Write-Host "APC_OWNER_RETAINED_CLEANUP serverStopped=$($cleanup.serverStopped) fixturesStopped=$($cleanup.fixtureProcessesStopped) runtimeRemoved=$($cleanup.runtimeFilesRemoved)"
            }
            $ownerField = $retained.PSObject.Properties['ownerConcurrent']
            if ($null -ne $ownerField) {
                $diagField = $ownerField.Value.PSObject.Properties['armDiagnostics']
                if ($null -ne $diagField) {
                    $diag = $diagField.Value
                    Write-Host "APC_OWNER_ARM_DIAGNOSTIC reason=$($diag.reasonCode) eligible=$($diag.eligibleForegroundSamples) inputChanged=$($diag.changedLastInputSamples) longestStableMs=$($diag.longestEligibleStableMilliseconds)"
                }
            }
        }
        catch {
            Write-Host 'APC_OWNER_RETAINED_REPORT_UNREADABLE'
        }
    }
    Write-Host "APC_OWNER_RUN_NOT_ACCEPTED REPORT=$ReportPath"
    throw
}
