# Agent Personal Controller - Windows UI Automation bridge
# Protocol: newline-delimited JSON requests on stdin and JSON responses on stdout.
# Safety invariant: this bridge never calls SendInput, mouse_event, keybd_event,
# SetCursorPos, SetForegroundWindow, or any virtual HID/input injection API.

Set-StrictMode -Version 2.0
$ErrorActionPreference = "Stop"

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing

$nativeSource = @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class ApcNativeWindow {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowTextLength(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint flags);
}
"@

if (-not ("ApcNativeWindow" -as [type])) {
    Add-Type -TypeDefinition $nativeSource -Language CSharp
}

$script:ElementCache = @{}
$script:ElementWindow = @{}
$script:LastObservedByWindow = @{}

function Write-Diagnostic {
    param([string]$Message)
    [Console]::Error.WriteLine("[apc-windows-bridge] " + $Message)
}

function New-BridgeError {
    param(
        [string]$Code,
        [string]$Message,
        $Details = $null
    )
    $exception = New-Object System.Exception($Message)
    $exception.Data["ApcCode"] = $Code
    if ($null -ne $Details) {
        $exception.Data["ApcDetails"] = $Details
    }
    return $exception
}

function ConvertTo-CompressedJson {
    param($Value)
    return ($Value | ConvertTo-Json -Depth 24 -Compress)
}

function Write-Response {
    param(
        [string]$Id,
        [bool]$Ok,
        $Result = $null,
        $ErrorValue = $null
    )
    $response = [ordered]@{ id = $Id; ok = $Ok }
    if ($Ok) {
        $response["result"] = $Result
    }
    else {
        $response["error"] = $ErrorValue
    }
    [Console]::Out.WriteLine((ConvertTo-CompressedJson $response))
    [Console]::Out.Flush()
}

function Convert-Hwnd {
    param($Value)
    if ($Value -is [IntPtr]) { return $Value }
    $text = [string]$Value
    $number = 0L
    if (-not [Int64]::TryParse($text, [ref]$number)) {
        throw (New-BridgeError "INVALID_HWND" "Window handle '$text' is invalid.")
    }
    return [IntPtr]$number
}

function Get-WindowTitle {
    param([IntPtr]$Hwnd)
    $length = [ApcNativeWindow]::GetWindowTextLength($Hwnd)
    if ($length -le 0) { return "" }
    $builder = New-Object System.Text.StringBuilder ($length + 1)
    [void][ApcNativeWindow]::GetWindowText($Hwnd, $builder, $builder.Capacity)
    return $builder.ToString()
}

function Get-WindowBounds {
    param([IntPtr]$Hwnd)
    $rect = New-Object ApcNativeWindow+RECT
    if (-not [ApcNativeWindow]::GetWindowRect($Hwnd, [ref]$rect)) {
        throw (New-BridgeError "WINDOW_BOUNDS_FAILED" "Unable to read window bounds for handle $Hwnd.")
    }
    return [ordered]@{
        x = [int]$rect.Left
        y = [int]$rect.Top
        width = [int][Math]::Max(0, $rect.Right - $rect.Left)
        height = [int][Math]::Max(0, $rect.Bottom - $rect.Top)
    }
}

function Get-TargetWindow {
    param([IntPtr]$Hwnd)
    $title = Get-WindowTitle $Hwnd
    $processId = [uint32]0
    [void][ApcNativeWindow]::GetWindowThreadProcessId($Hwnd, [ref]$processId)
    $processName = "unknown"
    try {
        $process = Get-Process -Id ([int]$processId) -ErrorAction Stop
        $processName = $process.ProcessName
    }
    catch {}
    return [ordered]@{
        id = "window:" + $Hwnd.ToInt64()
        hwnd = [string]$Hwnd.ToInt64()
        processId = [int]$processId
        processName = [string]$processName
        title = [string]$title
        bounds = Get-WindowBounds $Hwnd
        visible = [bool][ApcNativeWindow]::IsWindowVisible($Hwnd)
        minimized = [bool][ApcNativeWindow]::IsIconic($Hwnd)
    }
}

function Get-TopLevelWindows {
    $windows = New-Object System.Collections.Generic.List[object]
    $callback = [ApcNativeWindow+EnumWindowsProc]{
        param([IntPtr]$hWnd, [IntPtr]$lParam)
        try {
            if (-not [ApcNativeWindow]::IsWindowVisible($hWnd)) { return $true }
            $title = Get-WindowTitle $hWnd
            if ([string]::IsNullOrWhiteSpace($title)) { return $true }
            $target = Get-TargetWindow $hWnd
            if ($target.bounds.width -lt 80 -or $target.bounds.height -lt 50) { return $true }
            $windows.Add($target)
        }
        catch {
            Write-Diagnostic ("Skipped window: " + $_.Exception.Message)
        }
        return $true
    }
    [void][ApcNativeWindow]::EnumWindows($callback, [IntPtr]::Zero)
    return @($windows | Sort-Object -Property @{Expression = "processName"}, @{Expression = "title"})
}

function Get-SafeProperty {
    param(
        [scriptblock]$Getter,
        $Default
    )
    try { return (& $Getter) } catch { return $Default }
}

function Get-ControlTypeName {
    param([System.Windows.Automation.AutomationElement]$Element)
    $programmatic = Get-SafeProperty { $Element.Current.ControlType.ProgrammaticName } "ControlType.Custom"
    return ([string]$programmatic).Replace("ControlType.", "")
}

function Get-PatternObject {
    param(
        [System.Windows.Automation.AutomationElement]$Element,
        [System.Windows.Automation.AutomationPattern]$Pattern
    )
    $value = $null
    try {
        if ($Element.TryGetCurrentPattern($Pattern, [ref]$value)) {
            return $value
        }
    }
    catch {}
    return $null
}

function Get-PatternNames {
    param([System.Windows.Automation.AutomationElement]$Element)
    $definitions = @(
        @{ Name = "Invoke"; Pattern = [System.Windows.Automation.InvokePattern]::Pattern },
        @{ Name = "Value"; Pattern = [System.Windows.Automation.ValuePattern]::Pattern },
        @{ Name = "RangeValue"; Pattern = [System.Windows.Automation.RangeValuePattern]::Pattern },
        @{ Name = "Toggle"; Pattern = [System.Windows.Automation.TogglePattern]::Pattern },
        @{ Name = "SelectionItem"; Pattern = [System.Windows.Automation.SelectionItemPattern]::Pattern },
        @{ Name = "ExpandCollapse"; Pattern = [System.Windows.Automation.ExpandCollapsePattern]::Pattern },
        @{ Name = "Scroll"; Pattern = [System.Windows.Automation.ScrollPattern]::Pattern },
        @{ Name = "ScrollItem"; Pattern = [System.Windows.Automation.ScrollItemPattern]::Pattern },
        @{ Name = "Window"; Pattern = [System.Windows.Automation.WindowPattern]::Pattern },
        @{ Name = "Text"; Pattern = [System.Windows.Automation.TextPattern]::Pattern }
    )
    $names = New-Object System.Collections.Generic.List[string]
    foreach ($definition in $definitions) {
        if ($null -ne (Get-PatternObject $Element $definition.Pattern)) {
            $names.Add([string]$definition.Name)
        }
    }
    return $names.ToArray()
}

function Get-ElementRuntimeKey {
    param(
        [System.Windows.Automation.AutomationElement]$Element,
        [string]$HwndText,
        [int]$Index
    )
    $runtimeId = Get-SafeProperty { $Element.GetRuntimeId() } $null
    if ($null -ne $runtimeId -and $runtimeId.Count -gt 0) {
        return "$HwndText|" + (($runtimeId | ForEach-Object { [string]$_ }) -join ".")
    }
    return "$HwndText|fallback|$Index"
}

function Convert-ElementSnapshot {
    param(
        [System.Windows.Automation.AutomationElement]$Element,
        [string]$HwndText,
        [int]$Index,
        [int]$Depth,
        [string]$ParentId
    )
    $id = Get-ElementRuntimeKey $Element $HwndText $Index
    $rect = Get-SafeProperty { $Element.Current.BoundingRectangle } ([System.Windows.Rect]::Empty)
    $patterns = @(Get-PatternNames $Element)
    $value = $null
    $valuePattern = Get-PatternObject $Element ([System.Windows.Automation.ValuePattern]::Pattern)
    if ($null -ne $valuePattern) {
        $value = Get-SafeProperty { $valuePattern.Current.Value } $null
    }
    elseif ($patterns -contains "Text") {
        $textPattern = Get-PatternObject $Element ([System.Windows.Automation.TextPattern]::Pattern)
        if ($null -ne $textPattern) {
            $value = Get-SafeProperty { $textPattern.DocumentRange.GetText(-1) } $null
        }
    }
    $controlType = Get-ControlTypeName $Element
    $isPassword = [bool](Get-SafeProperty { $Element.Current.IsPassword } $false)
    if ($isPassword) { $value = $null }
    $actionableNames = @("Invoke", "Value", "RangeValue", "Toggle", "SelectionItem", "ExpandCollapse", "Scroll", "ScrollItem")
    $actionable = $false
    foreach ($patternName in $patterns) {
        if ($actionableNames -contains $patternName) { $actionable = $true; break }
    }

    $snapshot = [ordered]@{
        id = $id
        name = [string](Get-SafeProperty { $Element.Current.Name } "")
        automationId = [string](Get-SafeProperty { $Element.Current.AutomationId } "")
        className = [string](Get-SafeProperty { $Element.Current.ClassName } "")
        controlType = [string]$controlType
        controlTypeId = [int](Get-SafeProperty { $Element.Current.ControlType.Id } 0)
        bounds = [ordered]@{
            x = [int][Math]::Round($rect.X)
            y = [int][Math]::Round($rect.Y)
            width = [int][Math]::Max(0, [Math]::Round($rect.Width))
            height = [int][Math]::Max(0, [Math]::Round($rect.Height))
        }
        depth = $Depth
        enabled = [bool](Get-SafeProperty { $Element.Current.IsEnabled } $false)
        offscreen = [bool](Get-SafeProperty { $Element.Current.IsOffscreen } $true)
        keyboardFocusable = [bool](Get-SafeProperty { $Element.Current.IsKeyboardFocusable } $false)
        hasKeyboardFocus = [bool](Get-SafeProperty { $Element.Current.HasKeyboardFocus } $false)
        isPassword = $isPassword
        helpText = [string](Get-SafeProperty { $Element.Current.HelpText } "")
        patterns = @($patterns)
        actionable = [bool]$actionable
    }
    if (-not [string]::IsNullOrEmpty([string]$value) -and -not $isPassword) {
        $snapshot["value"] = [string]$value
    }
    if (-not [string]::IsNullOrWhiteSpace($ParentId)) {
        $snapshot["parentId"] = $ParentId
    }

    $script:ElementCache[$id] = $Element
    $script:ElementWindow[$id] = $HwndText
    return $snapshot
}

function Get-AutomationObservation {
    param(
        [IntPtr]$Hwnd,
        [int]$MaxElements
    )
    if ($MaxElements -le 0) { $MaxElements = 1500 }
    $target = Get-TargetWindow $Hwnd
    $hwndText = [string]$Hwnd.ToInt64()
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($Hwnd)
    if ($null -eq $root) {
        throw (New-BridgeError "AUTOMATION_ROOT_UNAVAILABLE" "UI Automation could not create a root for '$($target.title)'.")
    }

    # Invalidate the prior cache for this window only.
    foreach ($key in @($script:ElementWindow.Keys)) {
        if ($script:ElementWindow[$key] -eq $hwndText) {
            $script:ElementWindow.Remove($key)
            $script:ElementCache.Remove($key)
        }
    }

    $elements = New-Object System.Collections.Generic.List[object]
    $queue = New-Object System.Collections.Queue
    $queue.Enqueue([pscustomobject]@{ Element = $root; Depth = 0; ParentId = "" })
    $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
    $index = 0
    $warnings = New-Object System.Collections.Generic.List[string]

    while ($queue.Count -gt 0 -and $elements.Count -lt $MaxElements) {
        $item = $queue.Dequeue()
        $element = $item.Element
        try {
            $snapshot = Convert-ElementSnapshot $element $hwndText $index ([int]$item.Depth) ([string]$item.ParentId)
            $elements.Add($snapshot)
            $currentId = [string]$snapshot.id
            $index += 1

            if ($item.Depth -lt 64) {
                $child = $walker.GetFirstChild($element)
                while ($null -ne $child) {
                    $queue.Enqueue([pscustomobject]@{ Element = $child; Depth = ([int]$item.Depth + 1); ParentId = $currentId })
                    $child = $walker.GetNextSibling($child)
                    if (($queue.Count + $elements.Count) -ge ($MaxElements * 2)) { break }
                }
            }
        }
        catch {
            $warnings.Add("An accessibility node could not be read: " + $_.Exception.Message)
        }
    }

    if ($queue.Count -gt 0) {
        $warnings.Add("Accessibility tree was truncated at $MaxElements elements.")
    }
    if ($target.minimized) {
        $warnings.Add("The target is minimized; capture and accessibility state may be incomplete.")
    }

    $observation = [ordered]@{
        target = $target
        capturedAt = [DateTime]::UtcNow.ToString("o")
        elements = $elements.ToArray()
        warnings = $warnings.ToArray()
    }
    $script:LastObservedByWindow[$hwndText] = $observation
    return $observation
}

function Capture-WindowImage {
    param(
        [IntPtr]$Hwnd,
        $Overlay,
        [long]$MaxScreenshotPixels = 33177600
    )
    $bounds = Get-WindowBounds $Hwnd
    $width = [int]$bounds.width
    $height = [int]$bounds.height
    if ($width -le 0 -or $height -le 0) {
        throw (New-BridgeError "INVALID_WINDOW_SIZE" "Target window has invalid dimensions ($width x $height).")
    }
    if (([long]$width * [long]$height) -gt $MaxScreenshotPixels) {
        throw (New-BridgeError "SCREENSHOT_TOO_LARGE" "Target frame $width x $height exceeds the configured $MaxScreenshotPixels pixel limit.")
    }

    $bitmap = New-Object System.Drawing.Bitmap $width, $height, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.Clear([System.Drawing.Color]::FromArgb(255, 20, 24, 32))
    $hdc = $graphics.GetHdc()
    $printed = $false
    try {
        $printed = [ApcNativeWindow]::PrintWindow($Hwnd, $hdc, 2)
        if (-not $printed) {
            $printed = [ApcNativeWindow]::PrintWindow($Hwnd, $hdc, 0)
        }
    }
    finally {
        $graphics.ReleaseHdc($hdc)
    }

    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    if ($null -ne $Overlay) {
        $overlayHints = Get-SafeProperty { $Overlay.hints } $null
        $overlaySelectedRect = Get-SafeProperty { $Overlay.selectedRect } $null
        $overlayCursor = Get-SafeProperty { $Overlay.cursor } $null
        if ($null -ne $overlayHints) {
            $hintPen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(190, 69, 174, 255)), 1.5
            $hintFont = New-Object System.Drawing.Font "Segoe UI", 8, ([System.Drawing.FontStyle]::Regular), ([System.Drawing.GraphicsUnit]::Point)
            $hintTextBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 225, 240, 255))
            $hintBackgroundBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(225, 8, 15, 25))
            try {
                foreach ($hint in @($overlayHints)) {
                    if ($null -eq $hint -or $null -eq $hint.rect) { continue }
                    $rect = $hint.rect
                    $rx = [int]$rect.x
                    $ry = [int]$rect.y
                    $rw = [int][Math]::Max(1, $rect.width)
                    $rh = [int][Math]::Max(1, $rect.height)
                    $graphics.DrawRectangle($hintPen, $rx, $ry, $rw, $rh)
                    $label = [string]$hint.label
                    if ($label.Length -gt 48) { $label = $label.Substring(0, 48) }
                    $size = $graphics.MeasureString($label, $hintFont)
                    $labelWidth = [int][Math]::Min($rw, [Math]::Ceiling($size.Width) + 7)
                    $labelHeight = [int][Math]::Ceiling($size.Height) + 2
                    $labelY = [int][Math]::Max(0, $ry)
                    if ($labelWidth -gt 0) {
                        $graphics.FillRectangle($hintBackgroundBrush, $rx, $labelY, $labelWidth, $labelHeight)
                        $graphics.DrawRectangle($hintPen, $rx, $labelY, $labelWidth, $labelHeight)
                        $graphics.DrawString($label, $hintFont, $hintTextBrush, [float]($rx + 3), [float]($labelY + 1))
                    }
                }
            }
            finally {
                $hintPen.Dispose()
                $hintFont.Dispose()
                $hintTextBrush.Dispose()
                $hintBackgroundBrush.Dispose()
            }
        }
        if ($null -ne $overlaySelectedRect) {
            $rect = $overlaySelectedRect
            $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(255, 55, 215, 118)), 4
            try {
                $graphics.DrawRectangle($pen, [int]$rect.x, [int]$rect.y, [int][Math]::Max(1, $rect.width), [int][Math]::Max(1, $rect.height))
            }
            finally { $pen.Dispose() }
        }
        if ($null -ne $overlayCursor) {
            $x = [int]$overlayCursor.x
            $y = [int]$overlayCursor.y
            $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(255, 45, 174, 255)), 3
            try {
                $graphics.DrawEllipse($pen, $x - 9, $y - 9, 18, 18)
                $graphics.DrawLine($pen, $x - 15, $y, $x + 15, $y)
                $graphics.DrawLine($pen, $x, $y - 15, $x, $y + 15)
            }
            finally { $pen.Dispose() }
        }
    }

    $stream = New-Object System.IO.MemoryStream
    try {
        $bitmap.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
        $base64 = [Convert]::ToBase64String($stream.ToArray())
    }
    finally {
        $stream.Dispose()
        $graphics.Dispose()
        $bitmap.Dispose()
    }

    $warnings = New-Object System.Collections.Generic.List[string]
    if (-not $printed) {
        $warnings.Add("PrintWindow reported failure; the returned frame may be blank. No screen-copy or foreground-input fallback was used.")
    }
    if ([ApcNativeWindow]::IsIconic($Hwnd)) {
        $warnings.Add("Target window is minimized; Windows may return an incomplete frame.")
    }
    return [ordered]@{
        screenshotBase64 = $base64
        mimeType = "image/png"
        width = $width
        height = $height
        warnings = $warnings.ToArray()
    }
}

function Invoke-BridgeMethod {
    param(
        [string]$Method,
        $Params
    )
    switch ($Method) {
        "ping" {
            return [ordered]@{
                name = "windows-powershell-uia-bridge"
                version = "0.1.0"
                capabilities = @("listTargets", "observe", "capture", "native-helper-actions", "no-global-input")
            }
        }
        "listTargets" {
            return ,@(Get-TopLevelWindows)
        }
        "observe" {
            $hwnd = Convert-Hwnd $Params.hwnd
            $maxElements = if ($null -ne $Params.maxElements) { [int]$Params.maxElements } else { 1500 }
            return Get-AutomationObservation $hwnd $maxElements
        }
        "capture" {
            $hwnd = Convert-Hwnd $Params.hwnd
            $maxPixels = if ($null -ne $Params.maxScreenshotPixels) { [long]$Params.maxScreenshotPixels } else { 33177600 }
            return Capture-WindowImage $hwnd $Params.overlay $maxPixels
        }
        default {
            throw (New-BridgeError "METHOD_NOT_FOUND" "Bridge method '$Method' is not supported.")
        }
    }
}

Write-Diagnostic "Bridge ready. Global input injection APIs are not used."

while (($line = [Console]::In.ReadLine()) -ne $null) {
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    $requestId = "unknown"
    try {
        $request = $line | ConvertFrom-Json
        $requestId = [string]$request.id
        if ([string]::IsNullOrWhiteSpace($requestId)) {
            throw (New-BridgeError "INVALID_REQUEST" "Request id is required.")
        }
        if ([string]::IsNullOrWhiteSpace([string]$request.method)) {
            throw (New-BridgeError "INVALID_REQUEST" "Request method is required.")
        }
        $params = $request.params
        if ($null -eq $params) { $params = [pscustomobject]@{} }
        $result = Invoke-BridgeMethod ([string]$request.method) $params
        Write-Response $requestId $true $result $null
    }
    catch {
        $code = "BRIDGE_ERROR"
        $details = $null
        try {
            if ($_.Exception.Data.Contains("ApcCode")) { $code = [string]$_.Exception.Data["ApcCode"] }
            if ($_.Exception.Data.Contains("ApcDetails")) { $details = $_.Exception.Data["ApcDetails"] }
        }
        catch {}
        $errorValue = [ordered]@{
            code = $code
            message = [string]$_.Exception.Message
        }
        if ($null -ne $details) { $errorValue["details"] = $details }
        Write-Response $requestId $false $null $errorValue
    }
}

Write-Diagnostic "Bridge input closed; exiting."
