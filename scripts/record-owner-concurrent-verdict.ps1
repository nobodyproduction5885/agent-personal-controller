# NW-ScriptId: ps-20261013-1211-649b
# NW-Revision: 1
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$ReportPath,
    [Parameter(Mandatory)]
    [ValidateSet('NoInterference','Interference','Unsure')]
    [string]$OwnerOutcome,
    [ValidateLength(0,300)][string]$OwnerNotes = ''
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$Report = Get-Item -LiteralPath $ReportPath -ErrorAction Stop
if ($Report.PSIsContainer -or $Report.Name -ne 'native-report.json') {
    throw 'Expected a recorded APC owner-concurrency native-report.json file.'
}
$Evidence = Get-Content -LiteralPath $Report.FullName -Raw | ConvertFrom-Json
if ($Evidence.schema -ne 'apc.windows-native-prevention.v5' -or
    -not $Evidence.ownerConcurrent.enabled -or
    $Evidence.ownerConcurrent.ownerVerdict -ne 'NOT_RECORDED') {
    throw 'This is not an unclassified owner-concurrency report.'
}
if ($OwnerOutcome -eq 'NoInterference' -and $Evidence.status -ne 'OBJECTIVE_PASS_OWNER_PENDING') {
    throw 'NoInterference cannot be recorded as positive evidence without the objective owner-witness gate.'
}
$Out = Join-Path $Report.DirectoryName 'owner-verdict.json'
if (Test-Path -LiteralPath $Out) {
    throw 'The existing owner verdict is immutable. Stop without overwriting.'
}
$Digest = (Get-FileHash -LiteralPath $Report.FullName -Algorithm SHA256).Hash
$Receipt = [ordered]@{
    schema = 'apc.owner-concurrency-verdict.v1'
    reportSha256 = $Digest
    testedCodeCommit = $Evidence.source.testedCodeCommit
    objectiveStatus = $Evidence.status
    ownerOutcome = $OwnerOutcome
    ownerNotes = $OwnerNotes
    recordedAtUtc = [DateTime]::UtcNow.ToString('o')
    physicalInputAttribution = 'UNPROVEN_WITH_PASSIVE_COORDINATE_SAMPLES'
}
$Json = $Receipt | ConvertTo-Json -Depth 8
$created = $false
try {
    $Stream = [IO.File]::Open($Out, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    $created = $true
    try {
        $Writer = [IO.StreamWriter]::new($Stream, [Text.UTF8Encoding]::new($false))
        try { $Writer.Write($Json + [Environment]::NewLine) }
        finally { $Writer.Dispose() }
    }
    finally { $Stream.Dispose() }
}
catch {
    if ($created -and (Test-Path -LiteralPath $Out)) { Remove-Item -LiteralPath $Out -Force }
    throw
}
Write-Host "OWNER_VERDICT_RECORDED outcome=$OwnerOutcome reportSha256=$Digest"
Write-Host "VERDICT=$Out"
