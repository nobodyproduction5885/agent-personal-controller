# NW-ScriptId: ps-20261013-1212-93e5
# NW-Revision: 5
[CmdletBinding()]
param(
    [switch]$SkipBuild,
    [int]$Port = 3179,
    [string]$OutputPath = (Join-Path $env:TEMP "apc-pr9-windows-native-validation.json"),
    [ValidateRange(0, 30)][int]$ForegroundStagingSeconds = 0,
    [switch]$OwnerConcurrent,
    [ValidateRange(30, 600)][int]$ArmTimeoutSeconds = 180,
    [ValidateRange(1, 10)][int]$StableWitnessSeconds = 2
)
Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$FixtureProject = Join-Path $Root "native\AgentPersonalController.TestFixture\AgentPersonalController.TestFixture.csproj"
$FixtureDll = Join-Path $Root "native\AgentPersonalController.TestFixture\bin\Release\net10.0-windows\AgentPersonalController.TestFixture.dll"
$HelperDll = Join-Path $Root "dist\native-actions\AgentPersonalController.BackgroundActions.dll"
$script:FixtureTitle = "APC Demo Target - Native Pattern Fixture $([Guid]::NewGuid().ToString('N').Substring(0, 8))"
$script:TargetHwnd = $null
$script:WitnessHwnd = $null
Set-Location $Root
if ($env:OS -ne "Windows_NT") { throw "Native validation requires Windows." }
if ($OwnerConcurrent -and $ForegroundStagingSeconds -ne 0) {
    throw "OwnerConcurrent self-arming cannot use timed foreground staging."
}
if ($OwnerConcurrent -and ((Test-Path -LiteralPath (Join-Path $Root ".data/runtime.json")) -or
    (Test-Path -LiteralPath (Join-Path $Root ".data/runtime.json.lock")))) {
    throw "OwnerConcurrent requires an unoccupied APC runtime. No existing runtime is modified."
}

$script:CandidateCommit = (& git rev-parse HEAD).Trim()
$script:CandidateTree = (& git show -s --format=%T HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $script:CandidateCommit -notmatch '^[0-9a-f]{40}$' -or $script:CandidateTree -notmatch '^[0-9a-f]{40}$') {
    throw "Native validation requires an exact Git commit and tree."
}
$trackedStatus = (& git status --porcelain --untracked-files=no)
if ($LASTEXITCODE -ne 0 -or @($trackedStatus).Count -gt 0) {
    throw "Native validation must start from a clean tracked source state."
}

if (-not $SkipBuild) { & (Join-Path $PSScriptRoot "build-windows.ps1") }
if (-not (Test-Path -LiteralPath $HelperDll)) { throw "The background action helper is not built." }

dotnet build $FixtureProject -c Release --nologo -warnaserror
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $FixtureDll)) { throw "The deterministic native fixture failed to build." }

Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class ApcValidationNative {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT point);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO lastInput);
}
"@

function Get-InputSnapshot {
    $point = New-Object ApcValidationNative+POINT
    [void][ApcValidationNative]::GetCursorPos([ref]$point)
    $lastInputTick = $null
    if ($OwnerConcurrent) {
        $lastInput = [ApcValidationNative+LASTINPUTINFO]::new()
        $lastInput.cbSize = 8
        if (-not [ApcValidationNative]::GetLastInputInfo([ref]$lastInput)) {
            throw "Passive GetLastInputInfo sampling failed."
        }
        $lastInputTick = [long]$lastInput.dwTime
    }
    [ordered]@{
        cursor = @{ x = $point.X; y = $point.Y }
        foregroundHwnd = [string][ApcValidationNative]::GetForegroundWindow().ToInt64()
        lastInputTick = $lastInputTick
    }
}

function Invoke-CliJson {
    param([Parameter(ValueFromRemainingArguments=$true)][string[]]$Arguments)
    $text = & node .\dist\cli\client.js @Arguments --compact
    $exitCode = $LASTEXITCODE
    $json = $null
    try { $json = ($text | ConvertFrom-Json) } catch {}
    if ($null -eq $json) { throw "CLI failed without a structured JSON result (exit=$exitCode): $($Arguments -join ' ')" }
    if ($exitCode -ne 0) { $json | Add-Member -NotePropertyName cliExitCode -NotePropertyValue $exitCode -Force }
    return $json
}

function Invoke-NativeHelper {
    param([hashtable]$Request)
    $text = ($Request | ConvertTo-Json -Compress -Depth 8) | dotnet $HelperDll
    if ($LASTEXITCODE -ne 0) { throw "Native helper process failed without protocol success." }
    return ($text | ConvertFrom-Json)
}

function Wait-ForFixtureTarget {
    param([int]$ExcludedProcessId = 0)
    for ($attempt = 0; $attempt -lt 100; $attempt += 1) {
        $match = @(Invoke-CliJson targets) | Where-Object {
            $_.title -eq $script:FixtureTitle -and [int]$_.processId -ne $ExcludedProcessId
        } | Select-Object -First 1
        if ($null -ne $match) { return $match }
        Start-Sleep -Milliseconds 100
    }
    throw "The deterministic native fixture target was not discovered."
}

function Get-ElementByAutomationId {
    param($Observation, [string]$AutomationId)
    $element = @($Observation.observation.elements | Where-Object { $_.automationId -eq $AutomationId }) | Select-Object -First 1
    if ($null -eq $element) { throw "Fixture element '$AutomationId' was not observed." }
    return $element
}

function Get-FixturePatternState {
    $observation = Invoke-CliJson observe $script:SessionId --agent
    return [string](Get-ElementByAutomationId $observation "FixturePatternState").name
}

function Get-OptionalPropertyValue {
    param($InputObject, [string]$Name)
    if ($null -eq $InputObject) { return $null }
    $property = $InputObject.PSObject.Properties[$Name]
    if ($null -eq $property) { return $null }
    return $property.Value
}

function Test-PostconditionMetadata {
    param($Result, [string]$ExpectedPattern)

    $action = Get-OptionalPropertyValue $Result "action"
    $details = Get-OptionalPropertyValue $action "details"
    if ($null -eq $details) { return $false }
    switch ($ExpectedPattern) {
        "Invoke" {
            return $details.postconditionSource -eq "external-observation" -and $details.postconditionVerified -eq $false
        }
        "Value" {
            return $details.postconditionVerified -eq $true -and
                $details.valueMatched -eq $true -and
                [int]$details.requestedLength -eq [int]$details.afterLength
        }
        "Toggle" {
            return $details.postconditionVerified -eq $true -and
                [string]$details.stateBefore -ne [string]$details.stateAfter -and
                $details.stateChanged -eq $true
        }
        "SelectionItem" {
            return $details.postconditionVerified -eq $true -and
                $details.selectedAfter -eq $true
        }
        "ExpandCollapse" {
            $requested = [string]$details.requestedOperation
            $expectedState = if ($requested -eq "expand") { "Expanded" } elseif ($requested -eq "collapse") { "Collapsed" } else { "" }
            return $details.postconditionVerified -eq $true -and
                $expectedState.Length -gt 0 -and
                [string]$details.stateAfter -eq $expectedState
        }
        "Scroll" {
            $before = [double]$details.percentBefore
            $after = [double]$details.percentAfter
            $direction = [string]$details.direction
            $movedCorrectly = if ($direction -in @("up", "left")) { $after -lt $before } else { $after -gt $before }
            return $details.postconditionVerified -eq $true -and
                $details.stateChanged -eq $true -and
                $movedCorrectly -and
                (Get-OptionalPropertyValue $details "approvedRootReached") -eq $true -and
                (Get-OptionalPropertyValue $details "processBoundaryVerified") -eq $true -and
                (Get-OptionalPropertyValue $details "usedAncestorAboveApprovedRoot") -eq $false -and
                [int](Get-OptionalPropertyValue $details "approvedRootProcessId") -eq
                    [int](Get-OptionalPropertyValue $details "expectedProcessId")
        }
        default { return $false }
    }
}

function Add-MutationCheck {
    param(
        [string]$Name,
        [string]$AutomationId,
        [string]$ExpectedPattern,
        [string]$Command,
        [string[]]$CommandArguments = @()
    )
    $observation = Invoke-CliJson observe $script:SessionId --agent
    $element = Get-ElementByAutomationId $observation $AutomationId
    $selector = @{ id = $element.id } | ConvertTo-Json -Compress
    [void](Invoke-CliJson select $script:SessionId $selector --agent)
    $before = Get-InputSnapshot
    $expectedWitnessHwnd = [string]$script:WitnessHwnd
    $targetHwnd = [string]$script:TargetHwnd
    $preDispatchWitnessValid = $before.foregroundHwnd -eq $expectedWitnessHwnd -and
        $before.foregroundHwnd -ne $targetHwnd
    if (-not $preDispatchWitnessValid) {
        $script:Report.checks += [ordered]@{
            name = $Name
            ok = $false
            automationId = $AutomationId
            expectedPattern = $ExpectedPattern
            expectedWitnessHwnd = $expectedWitnessHwnd
            targetHwnd = $targetHwnd
            foregroundBefore = $before.foregroundHwnd
            pointerBefore = $before.cursor
            preDispatchWitnessValid = $false
            mutationDispatched = $false
        }
        if ($OwnerConcurrent) {
            $script:Report.ownerConcurrent.arming = "INCONCLUSIVE_WITNESS_CHANGED"
            throw "OWNER_WITNESS_MOVED_BEFORE_DISPATCH: The unrelated witness changed before semantic execution."
        }
        throw "Native mutation '$Name' was blocked before dispatch because the staged unrelated witness HWND was no longer foreground."
    }
    $arguments = @($Command, $script:SessionId) + $CommandArguments + @("--agent")
    $result = Invoke-CliJson @arguments
    $after = Get-InputSnapshot
    $foregroundStable = $before.foregroundHwnd -eq $after.foregroundHwnd
    $witnessForegroundStable = $before.foregroundHwnd -eq $expectedWitnessHwnd -and
        $after.foregroundHwnd -eq $expectedWitnessHwnd
    $targetStayedBackground = $before.foregroundHwnd -ne $targetHwnd -and
        $after.foregroundHwnd -ne $targetHwnd
    $cursorStable = $before.cursor.x -eq $after.cursor.x -and $before.cursor.y -eq $after.cursor.y
    # Owner concurrency intentionally permits human pointer movement. The ordinary
    # objective native mode still requires cursor equality with no exception.
    $pointerGate = $cursorStable -or [bool]$OwnerConcurrent
    $resultOk = (Get-OptionalPropertyValue $result "ok") -eq $true
    $action = Get-OptionalPropertyValue $result "action"
    $actionDetails = Get-OptionalPropertyValue $action "details"
    $pattern = Get-OptionalPropertyValue $actionDetails "pattern"
    $error = Get-OptionalPropertyValue $result "error"
    $errorCode = Get-OptionalPropertyValue $error "code"
    $patternMatches = $pattern -eq $ExpectedPattern
    $postconditionMetadataVerified = Test-PostconditionMetadata $result $ExpectedPattern
    $ok = $resultOk -and $patternMatches -and $foregroundStable -and $witnessForegroundStable -and
        $targetStayedBackground -and $pointerGate -and $postconditionMetadataVerified
    $script:Report.checks += [ordered]@{
        name = $Name
        ok = $ok
        automationId = $AutomationId
        expectedPattern = $ExpectedPattern
        pattern = $pattern
        expectedWitnessHwnd = $expectedWitnessHwnd
        targetHwnd = $targetHwnd
        foregroundBefore = $before.foregroundHwnd
        foregroundAfter = $after.foregroundHwnd
        pointerBefore = $before.cursor
        pointerAfter = $after.cursor
        patternMatches = $patternMatches
        postconditionMetadataVerified = $postconditionMetadataVerified
        preDispatchWitnessValid = $preDispatchWitnessValid
        foregroundStable = $foregroundStable
        witnessForegroundStable = $witnessForegroundStable
        targetStayedBackground = $targetStayedBackground
        pointerStable = $cursorStable
        pointerGate = $pointerGate
        pointerAssessment = if ($OwnerConcurrent) { "HUMAN_MOVEMENT_POSSIBLE_NOT_ATTRIBUTED" } else { "OBJECTIVE_EQUALITY_REQUIRED" }
        lastInputTickChanged = [bool]$OwnerConcurrent -and ($before.lastInputTick -ne $after.lastInputTick)
        targetBecameForeground = $after.foregroundHwnd -eq $targetHwnd
        errorCode = $errorCode
        requiresHuman = Get-OptionalPropertyValue $result "requiresHuman"
        actionDetails = $actionDetails
        commandResult = $result
    }
    if (-not $ok) {
        $resultDescription = if ($null -ne $errorCode) { "error=$errorCode" } else { "commandOk=$resultOk" }
        throw "Native mutation '$Name' failed its pattern, postcondition, staged-witness, background-target, or pointer invariant ($resultDescription)."
    }
    return $result
}

function Add-VisibleStateCheck {
    param([string]$Name, [scriptblock]$Predicate, [string]$Expected)
    $actual = Get-FixturePatternState
    $ok = & $Predicate $actual
    $script:Report.checks += [ordered]@{ name = $Name; ok = [bool]$ok; expected = $Expected; actual = $actual }
    if (-not $ok) { throw "Fixture visible-state check '$Name' failed." }
}

function Start-Fixture {
    $previousTitle = $env:APC_TEST_FIXTURE_TITLE
    try {
        $env:APC_TEST_FIXTURE_TITLE = $script:FixtureTitle
        $process = Start-Process dotnet -ArgumentList @($FixtureDll) -PassThru
    }
    finally {
        if ($null -eq $previousTitle) { Remove-Item Env:APC_TEST_FIXTURE_TITLE -ErrorAction SilentlyContinue }
        else { $env:APC_TEST_FIXTURE_TITLE = $previousTitle }
    }
    Start-Sleep -Milliseconds 500
    return $process
}

$server = $null
$fixtureProcesses = [System.Collections.Generic.List[System.Diagnostics.Process]]::new()
$script:SessionId = $null
$reportPath = if ([IO.Path]::IsPathRooted($OutputPath)) { [IO.Path]::GetFullPath($OutputPath) } else { Join-Path $Root $OutputPath }
$script:Report = [ordered]@{
    schema = "apc.windows-native-prevention.v5"
    status = "UNVERIFIED"
    startedAt = [DateTime]::UtcNow.ToString("o")
    source = @{
        testedCodeCommit = $script:CandidateCommit
        testedCodeTree = $script:CandidateTree
        helperDllSha256 = (Get-FileHash -LiteralPath $HelperDll -Algorithm SHA256).Hash
        fixtureDllSha256 = (Get-FileHash -LiteralPath $FixtureDll -Algorithm SHA256).Hash
        controllerJsSha256 = (Get-FileHash -LiteralPath (Join-Path $Root "dist/server/server.js") -Algorithm SHA256).Hash
    }
    port = $Port
    backend = "windows-powershell-uia-bridge/native-CUIAutomation8-IUIAutomation2"
    checks = @()
    limitations = @()
    proofModel = @{
        foregroundPrevention = "real Windows measurements bound to one staged unrelated witness HWND"
        patternPostconditions = "provider before/after state plus independent synthetic-fixture visible state"
        foregroundFaultResponse = "deterministic fault-injecting PlatformBridge test"
        pointer = if ($OwnerConcurrent) { "human pointer movement allowed; never interpreted as APC pointer-preservation proof" } else { "before/after pointer equality required for each mutation" }
    }
    ownerConcurrent = [ordered]@{
        enabled = [bool]$OwnerConcurrent
        arming = if ($OwnerConcurrent) { "PENDING" } else { "NOT_APPLICABLE" }
        ownerVerdict = "NOT_RECORDED"
        ownerActivityAttribution = "NOT_ESTABLISHED_BY_LAST_INPUT_OR_POINTER_SAMPLES"
    }
}

try {
    if ($OwnerConcurrent) {
        if ((Test-Path -LiteralPath '.\.data\runtime.json') -or
            (Test-Path -LiteralPath '.\.data\runtime.json.lock')) {
            throw "Existing runtime appeared during owner-mode preflight. Preserve it and stop."
        }
    }
    else {
        Remove-Item .\.data\runtime.json, .\.data\runtime.json.lock -Force -ErrorAction SilentlyContinue
    }
    $fixture = Start-Fixture
    $fixtureProcesses.Add($fixture)
    $env:APC_PLATFORM = "windows"
    $env:APC_PORT = [string]$Port
    $env:APC_OPEN_BROWSER = "false"
    $server = Start-Process node -ArgumentList ".\dist\server\server.js" -WorkingDirectory $Root -PassThru -WindowStyle Hidden
    for ($attempt = 0; $attempt -lt 100 -and -not (Test-Path .\.data\runtime.json); $attempt += 1) { Start-Sleep -Milliseconds 100 }
    if (-not (Test-Path .\.data\runtime.json)) { throw "Controller server did not create runtime.json." }

    $target = Wait-ForFixtureTarget
    $started = Invoke-CliJson start $target.id
    $script:SessionId = $started.session.id
    $script:TargetHwnd = [string]$target.hwnd
    $script:Report.target = @{
        processName = $target.processName
        processId = $target.processId
        hwnd = [string]$target.hwnd
        title = $target.title
    }
    $script:Report.checks += @{ name = "session-start"; ok = $started.ok -eq $true; target = $started.session.target }
    if (-not $started.ok) { throw "Fixture session did not start." }

    if ($OwnerConcurrent) {
        # The fixture and session are already established before self-arming.
        # A stable unrelated foreground plus a changed last-input tick arms the
        # run automatically; the owner never needs to send a chat response.
        Write-Host "OWNER_SELF_ARMED_WAIT: Use an unrelated application normally. Keep that application foreground during the test."
        $armStartUtc = [DateTime]::UtcNow
        $deadline = $armStartUtc.AddSeconds($ArmTimeoutSeconds)
        $initialInput = (Get-InputSnapshot).lastInputTick
        $lastForeground = $null
        $stableSince = [DateTime]::UtcNow
        $staged = $null
        # Passive counters only: no HWND, target title, typed text, cursor
        # coordinates, or input timestamp is persisted in arm diagnostics.
        $armDiagnostics = [ordered]@{
            sampleCount = 0
            eligibleForegroundSamples = 0
            targetForegroundSamples = 0
            unavailableForegroundSamples = 0
            changedLastInputSamples = 0
            eligibleWithChangedInputSamples = 0
            eligibleForegroundTransitions = 0
            longestEligibleStableMilliseconds = 0
            elapsedMilliseconds = 0
            reasonCode = "PENDING"
        }
        $script:Report.ownerConcurrent.armDiagnostics = $armDiagnostics
        while ([DateTime]::UtcNow -lt $deadline) {
            $candidate = Get-InputSnapshot
            $eligible = $candidate.foregroundHwnd -ne "0" -and
                $candidate.foregroundHwnd -ne [string]$target.hwnd
            $inputChanged = $candidate.lastInputTick -ne $initialInput
            $armDiagnostics.sampleCount += 1
            if ($eligible) { $armDiagnostics.eligibleForegroundSamples += 1 }
            if ($candidate.foregroundHwnd -eq [string]$target.hwnd) {
                $armDiagnostics.targetForegroundSamples += 1
            }
            if ($candidate.foregroundHwnd -eq "0") {
                $armDiagnostics.unavailableForegroundSamples += 1
            }
            if ($inputChanged) { $armDiagnostics.changedLastInputSamples += 1 }
            if ($eligible -and $inputChanged) {
                $armDiagnostics.eligibleWithChangedInputSamples += 1
            }
            if (-not $eligible) {
                $lastForeground = $null
                $stableSince = [DateTime]::UtcNow
            }
            elseif ($candidate.foregroundHwnd -ne $lastForeground) {
                $armDiagnostics.eligibleForegroundTransitions += 1
                $lastForeground = $candidate.foregroundHwnd
                $stableSince = [DateTime]::UtcNow
            }
            else {
                $stableMs = [int]([DateTime]::UtcNow - $stableSince).TotalMilliseconds
                if ($stableMs -gt $armDiagnostics.longestEligibleStableMilliseconds) {
                    $armDiagnostics.longestEligibleStableMilliseconds = $stableMs
                }
                if ($inputChanged -and $stableMs -ge ($StableWitnessSeconds * 1000)) {
                    $staged = $candidate
                    break
                }
            }
            Start-Sleep -Milliseconds 100
        }
        $armDiagnostics.elapsedMilliseconds = [int]([DateTime]::UtcNow - $armStartUtc).TotalMilliseconds
        if ($null -eq $staged) {
            $armDiagnostics.reasonCode = if ($armDiagnostics.eligibleForegroundSamples -eq 0) {
                "NO_ELIGIBLE_FOREGROUND"
            }
            elseif ($armDiagnostics.changedLastInputSamples -eq 0) {
                "NO_POST_ARMING_INPUT_OBSERVED"
            }
            elseif ($armDiagnostics.eligibleWithChangedInputSamples -eq 0) {
                "FOREGROUND_AND_INPUT_NOT_SIMULTANEOUS"
            }
            elseif ($armDiagnostics.longestEligibleStableMilliseconds -lt ($StableWitnessSeconds * 1000)) {
                "ELIGIBLE_FOREGROUND_NOT_STABLE"
            }
            else {
                "ARMING_CONDITIONS_NOT_OBSERVED_TOGETHER"
            }
            $script:Report.ownerConcurrent.arming = "NOT_RUN_WITNESS_UNAVAILABLE"
            Write-Host "OWNER_ARM_NOT_RUN reason=$($armDiagnostics.reasonCode) samples=$($armDiagnostics.sampleCount) eligible=$($armDiagnostics.eligibleForegroundSamples) inputChanged=$($armDiagnostics.changedLastInputSamples) longestStableMs=$($armDiagnostics.longestEligibleStableMilliseconds)"
            throw "OWNER_WITNESS_NOT_ARMED: No stable unrelated foreground with observed input activity inside the bounded wait."
        }
        $armDiagnostics.reasonCode = "ARMED"
        $script:Report.ownerConcurrent.arming = "ARMED"
        $script:Report.ownerConcurrent.inputChangedBeforeArm = $staged.lastInputTick -ne $initialInput
        $script:Report.ownerConcurrent.stableWitnessSeconds = $StableWitnessSeconds
        Write-Host "OWNER_SELF_ARMED: Witness conditions met; executing APC-native synthetic actions."
    }
    else {
        if ($ForegroundStagingSeconds -gt 0) {
            Write-Host "Focus Windows Terminal or another unrelated witness now. Do not move the pointer during each measured mutation."
            Start-Sleep -Seconds $ForegroundStagingSeconds
        }
        $staged = Get-InputSnapshot
    }
    if ($staged.foregroundHwnd -eq [string]$target.hwnd) { throw "The fixture is foreground after staging; an unrelated witness must remain foreground." }
    $script:WitnessHwnd = [string]$staged.foregroundHwnd
    $script:Report.witness = [ordered]@{
        foregroundHwnd = $script:WitnessHwnd
        pointerAtStaging = $staged.cursor
        targetHwnd = $script:TargetHwnd
        targetWasBackground = $script:WitnessHwnd -ne $script:TargetHwnd
    }

    $textValue = "APC deterministic native value $([DateTime]::UtcNow.ToString('o'))"
    [void](Add-MutationCheck "set-value" "FixtureText" "Value" "set-text" @($textValue))
    $afterText = Invoke-CliJson observe $script:SessionId --agent
    $textMatches = [string](Get-ElementByAutomationId $afterText "FixtureText").value -eq $textValue
    $script:Report.checks += @{ name = "set-value-visible-postcondition"; ok = $textMatches }
    if (-not $textMatches) { throw "SetValue did not produce the expected fixture value." }

    [void](Add-MutationCheck "safe-invoke" "SafeInvoke" "Invoke" "activate")
    $afterInvoke = Invoke-CliJson observe $script:SessionId --agent
    $invokeState = @($afterInvoke.observation.elements | Where-Object { $_.name -eq "Safe invoke count: 1" }).Count -gt 0
    $script:Report.checks += @{ name = "safe-invoke-visible-postcondition"; ok = $invokeState }
    if (-not $invokeState) { throw "Safe Invoke did not update visible fixture state." }

    [void](Add-MutationCheck "toggle" "FixtureToggle" "Toggle" "activate")
    Add-VisibleStateCheck "toggle-visible-postcondition" { param($state) $state -match '(?:^|; )Toggle=On(?:;|$)' } "Toggle=On"

    [void](Add-MutationCheck "selection-item" "FixtureListItemB" "SelectionItem" "activate")
    Add-VisibleStateCheck "selection-visible-postcondition" { param($state) $state -match '(?:^|; )Selection=Fixture item B(?:;|$)' } "Selection=Fixture item B"

    [void](Add-MutationCheck "expand" "FixtureTreeParent" "ExpandCollapse" "activate")
    Add-VisibleStateCheck "expand-visible-postcondition" { param($state) $state -match '(?:^|; )Tree=Expanded(?:;|$)' } "Tree=Expanded"

    [void](Add-MutationCheck "collapse" "FixtureTreeParent" "ExpandCollapse" "activate")
    Add-VisibleStateCheck "collapse-visible-postcondition" { param($state) $state -match '(?:^|; )Tree=Collapsed(?:;|$)' } "Tree=Collapsed"

    [void](Add-MutationCheck "scroll" "FixtureScroll" "Scroll" "scroll" @("down", "small"))
    Add-VisibleStateCheck "scroll-visible-postcondition" {
        param($state)
        if ($state -notmatch '(?:^|; )Scroll=([0-9]+(?:\.[0-9]+)?)(?:;|$)') { return $false }
        return [double]$Matches[1] -gt 0
    } "Scroll offset greater than zero"

    $identityObservation = Invoke-CliJson observe $script:SessionId --agent
    $identityElement = Get-ElementByAutomationId $identityObservation "SafeInvoke"
    $baseRequest = @{
        action = "activate"
        hwnd = [string]$target.hwnd
        expectedProcessId = [int]$target.processId
        elementId = [string]$identityElement.id
    }
    $processMismatchRequest = $baseRequest.Clone()
    $processMismatchRequest.expectedProcessId = [int]$target.processId + 1
    $processMismatch = Invoke-NativeHelper $processMismatchRequest
    $script:Report.checks += @{
        name = "expected-process-mismatch-fails-closed"
        ok = -not $processMismatch.ok -and $processMismatch.error.code -eq "TARGET_IDENTITY_CHANGED"
        result = $processMismatch
    }

    $hwndMismatchRequest = $baseRequest.Clone()
    $hwndMismatchRequest.hwnd = "0"
    $hwndMismatch = Invoke-NativeHelper $hwndMismatchRequest
    $script:Report.checks += @{
        name = "hwnd-mismatch-fails-closed"
        ok = -not $hwndMismatch.ok -and $hwndMismatch.error.code -eq "INVALID_HWND"
        result = $hwndMismatch
    }

    $separator = ([string]$identityElement.id).IndexOf('|')
    $wrongPrefixId = "1$(([string]$identityElement.id).Substring($separator))"
    $prefixMismatchRequest = $baseRequest.Clone()
    $prefixMismatchRequest.elementId = $wrongPrefixId
    $prefixMismatch = Invoke-NativeHelper $prefixMismatchRequest
    $script:Report.checks += @{
        name = "runtime-id-hwnd-prefix-mismatch-fails-closed"
        ok = -not $prefixMismatch.ok -and $prefixMismatch.error.code -eq "TARGET_IDENTITY_CHANGED"
        result = $prefixMismatch
    }

    $runtimePieces = ([string]$identityElement.id) -split '\|', 2
    $wrongRuntimeId = "$($runtimePieces[0])|$($runtimePieces[1]).2147483647"
    $runtimeMismatchRequest = $baseRequest.Clone()
    $runtimeMismatchRequest.elementId = $wrongRuntimeId
    $runtimeMismatch = Invoke-NativeHelper $runtimeMismatchRequest
    $script:Report.checks += @{
        name = "runtime-id-mismatch-fails-closed"
        ok = -not $runtimeMismatch.ok -and $runtimeMismatch.error.code -eq "ELEMENT_NOT_FOUND"
        result = $runtimeMismatch
    }

    $textSelector = @{ id = (Get-ElementByAutomationId $identityObservation "FixtureText").id } | ConvertTo-Json -Compress
    [void](Invoke-CliJson select $script:SessionId $textSelector --agent)
    Stop-Process -Id $fixture.Id -Force
    Wait-Process -Id $fixture.Id -Timeout 5 -ErrorAction SilentlyContinue
    $replacement = Start-Fixture
    $fixtureProcesses.Add($replacement)
    $replacementTarget = Wait-ForFixtureTarget -ExcludedProcessId ([int]$target.processId)
    $replacementResult = Invoke-CliJson set-text $script:SessionId "must not retarget" --agent
    $replacementRejected = $replacementResult.ok -eq $false -and
        $replacementResult.error.code -eq "TARGET_BINDING_LOST" -and
        $replacementResult.session.status -eq "faulted"
    $script:Report.checks += @{
        name = "target-replacement-invalidates-authority"
        ok = $replacementRejected
        oldTarget = $target
        replacementTarget = $replacementTarget
        result = $replacementResult
    }
    if (-not $replacementRejected) { throw "Target replacement did not fault the old session." }
    [void](Invoke-CliJson end $script:SessionId --agent)
    $script:SessionId = $null

    $failedChecks = @($script:Report.checks | Where-Object { $_.ok -ne $true })
    $script:Report.status = if ($failedChecks.Count -eq 0) { "PASS" } else { "FAIL" }
    if ($script:Report.status -ne "PASS") { throw "$($failedChecks.Count) native validation check(s) failed." }
    if ($OwnerConcurrent) {
        # This is not a human-concurrency PASS until separate owner attestation.
        $script:Report.ownerConcurrent.ownerVerdict = "NOT_RECORDED"
        $script:Report.ownerConcurrent.observedInputChangesDuringRows =
            @($script:Report.checks | Where-Object { $_.Contains("lastInputTickChanged") -and $_.lastInputTickChanged }).Count
        if ($script:Report.ownerConcurrent.observedInputChangesDuringRows -eq 0) {
            $script:Report.status = "INCONCLUSIVE_NO_CONCURRENT_INPUT_OBSERVED"
        }
        else {
            $script:Report.status = "OBJECTIVE_PASS_OWNER_PENDING"
        }
    }
}
catch {
    if ($OwnerConcurrent -and $script:Report.ownerConcurrent.arming -eq "NOT_RUN_WITNESS_UNAVAILABLE") {
        $script:Report.status = "NOT_RUN_WITNESS_UNAVAILABLE"
    }
    elseif ($OwnerConcurrent -and $script:Report.ownerConcurrent.arming -eq "INCONCLUSIVE_WITNESS_CHANGED") {
        $script:Report.status = "INCONCLUSIVE_WITNESS_CHANGED"
    }
    else {
        $script:Report.status = "FAIL"
    }
    $script:Report.error = $_.Exception.Message
    throw
}
finally {
    if ($script:SessionId) { try { [void](Invoke-CliJson end $script:SessionId --agent) } catch {} }
    if ($server -and -not $server.HasExited) {
        try { [void](Invoke-CliJson shutdown) } catch {}
        try { Wait-Process -Id $server.Id -Timeout 5 -ErrorAction SilentlyContinue } catch {}
    }
    if ($server -and -not $server.HasExited) { Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue }
    foreach ($fixtureProcess in $fixtureProcesses) {
        if ($fixtureProcess -and -not $fixtureProcess.HasExited) {
            Stop-Process -Id $fixtureProcess.Id -Force -ErrorAction SilentlyContinue
        }
    }
    $mayRemoveRuntimeFiles = $true
    if ($OwnerConcurrent) {
        foreach ($runtimeFile in @('.\.data\runtime.json', '.\.data\runtime.json.lock')) {
            if (Test-Path -LiteralPath $runtimeFile) {
                try {
                    $runtimeOwner = Get-Content -LiteralPath $runtimeFile -Raw | ConvertFrom-Json
                    if ($null -eq $server -or [int]$runtimeOwner.pid -ne [int]$server.Id) {
                        $mayRemoveRuntimeFiles = $false
                    }
                }
                catch {
                    $mayRemoveRuntimeFiles = $false
                }
            }
        }
    }
    if ($mayRemoveRuntimeFiles) {
        Remove-Item .\.data\runtime.json, .\.data\runtime.json.lock -Force -ErrorAction SilentlyContinue
    }
    else {
        $script:Report.status = "FAIL_CLEANUP_FOREIGN_RUNTIME"
    }
    $script:Report.cleanup = [ordered]@{
        runtimeFilesRemoved = $mayRemoveRuntimeFiles -and -not (Test-Path .\.data\runtime.json) -and -not (Test-Path .\.data\runtime.json.lock)
        serverStopped = $null -eq $server -or $server.HasExited
        fixtureProcessesStopped = @($fixtureProcesses | Where-Object { -not $_.HasExited }).Count -eq 0
    }
    $script:Report.completedAt = [DateTime]::UtcNow.ToString("o")
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $reportPath) | Out-Null
    $script:Report | ConvertTo-Json -Depth 24 | Set-Content -LiteralPath $reportPath -Encoding UTF8
    Write-Host "Native validation report: $reportPath"
    Write-Host "Verdict: $($script:Report.status)"
}
