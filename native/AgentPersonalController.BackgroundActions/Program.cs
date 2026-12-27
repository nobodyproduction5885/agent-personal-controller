using System.Globalization;
using System.Runtime.InteropServices;
using System.Text.Json;
using UIA = Interop.UIAutomationClient;

namespace AgentPersonalController.BackgroundActions;

internal static class Program
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        PropertyNameCaseInsensitive = false,
        WriteIndented = false,
    };

    [MTAThread]
    public static int Main()
    {
        try
        {
            var input = Console.In.ReadLine();
            if (string.IsNullOrWhiteSpace(input))
            {
                Write(ActionEnvelope.Failure("INVALID_REQUEST", "One JSON request line is required."));
                return 0;
            }

            var request = JsonSerializer.Deserialize<ActionRequest>(input, JsonOptions)
                ?? throw new ActionFailureException("INVALID_REQUEST", "The JSON request was empty.");
            var result = new BackgroundActionExecutor().Execute(request);
            Write(ActionEnvelope.Success(result));
        }
        catch (ActionFailureException exception)
        {
            Write(ActionEnvelope.Failure(exception.Code, exception.Message, exception.Details));
        }
        catch (JsonException exception)
        {
            Write(ActionEnvelope.Failure("INVALID_REQUEST", "The action request was not valid JSON.", new Dictionary<string, object?>()
            {
                ["jsonPath"] = exception.Path,
                ["lineNumber"] = exception.LineNumber,
                ["bytePositionInLine"] = exception.BytePositionInLine,
            }));
        }
        catch (Exception exception)
        {
            Write(ActionEnvelope.Failure(
                "BACKGROUND_ACTION_FAILED",
                "The native background action helper failed unexpectedly.",
                SafeExceptionDetails(exception)));
        }

        return 0;
    }

    private static Dictionary<string, object?> SafeExceptionDetails(Exception exception) => new()
    {
        ["exceptionType"] = exception.GetType().FullName,
        ["hresult"] = exception.HResult,
    };

    private static void Write(ActionEnvelope envelope)
    {
        Console.Out.WriteLine(JsonSerializer.Serialize(envelope, JsonOptions));
        Console.Out.Flush();
    }
}

internal sealed class BackgroundActionExecutor
{
    private const int ForegroundObservationWindowMilliseconds = 250;
    private const int PostconditionObservationWindowMilliseconds = 500;
    private const int ObservationPollMilliseconds = 10;

    private const int InvokePatternId = 10000;
    private const int ValuePatternId = 10002;
    private const int ScrollPatternId = 10004;
    private const int ExpandCollapsePatternId = 10005;
    private const int SelectionItemPatternId = 10010;
    private const int TogglePatternId = 10015;
    private const int ScrollItemPatternId = 10017;

    private const int TreeScopeSubtree = 7;
    private const int MaxElementCount = 100_000;
    private const int MaxAncestorDepth = 32;
    private const double ScrollComparisonTolerance = 0.0001;

    public ActionResult Execute(ActionRequest request)
    {
        ValidateRequest(request);
        if (!OperatingSystem.IsWindows())
        {
            throw new ActionFailureException("WINDOWS_REQUIRED", "Background UI Automation actions require Windows.");
        }

        UIA.IUIAutomation automation = new UIA.CUIAutomation8();
        var automation2 = automation as UIA.IUIAutomation2
            ?? throw new ActionFailureException("UIA2_REQUIRED", "The installed UI Automation client does not expose IUIAutomation2.");

        // UI Automation action patterns set focus by default. APC must explicitly
        // disable that client behavior before resolving or invoking any pattern.
        automation2.AutoSetFocus = 0;
        if (automation2.AutoSetFocus != 0)
        {
            throw new ActionFailureException("AUTO_FOCUS_DISABLE_FAILED", "UI Automation automatic focus could not be disabled.");
        }

        var hwndValue = ParseHwnd(request.Hwnd);
        var hwnd = new IntPtr(hwndValue);
        if (!NativeMethods.IsWindow(hwnd))
        {
            throw new ActionFailureException("TARGET_NOT_FOUND", "The approved target HWND is not a live window.", new()
            {
                ["targetHwnd"] = request.Hwnd,
                ["expectedProcessId"] = request.ExpectedProcessId,
            });
        }

        _ = NativeMethods.GetWindowThreadProcessId(hwnd, out var windowProcessId);
        if (windowProcessId == 0 || windowProcessId != request.ExpectedProcessId)
        {
            throw new ActionFailureException("TARGET_IDENTITY_CHANGED", "The live target HWND no longer belongs to the approved process.", new()
            {
                ["targetHwnd"] = request.Hwnd,
                ["expectedProcessId"] = request.ExpectedProcessId,
                ["actualProcessId"] = windowProcessId,
            });
        }

        var root = automation.ElementFromHandle(hwnd)
            ?? throw new ActionFailureException("TARGET_NOT_FOUND", "The approved target window is no longer available.");
        var runtimeId = ParseRuntimeId(request.ElementId, request.Hwnd);
        var element = FindExactElement(automation, root, runtimeId)
            ?? throw new ActionFailureException("ELEMENT_NOT_FOUND", "The exact snapshot-bound UI Automation element is no longer available.");

        var rootProcessId = root.CurrentProcessId;
        var elementProcessId = element.CurrentProcessId;
        if (rootProcessId != request.ExpectedProcessId || elementProcessId != request.ExpectedProcessId)
        {
            throw new ActionFailureException("TARGET_IDENTITY_CHANGED", "The UI Automation root or resolved element no longer belongs to the approved process.", new()
            {
                ["targetHwnd"] = request.Hwnd,
                ["expectedProcessId"] = request.ExpectedProcessId,
                ["windowProcessId"] = windowProcessId,
                ["rootProcessId"] = rootProcessId,
                ["elementProcessId"] = elementProcessId,
            });
        }

        var foregroundBefore = NativeMethods.GetForegroundWindow().ToInt64();
        var attempt = new MutationAttempt();
        OperationResult? operation = null;
        Exception? operationError = null;
        try
        {
            operation = ExecuteCore(automation, root, element, request, attempt);
        }
        catch (Exception exception)
        {
            operationError = exception;
        }
        var foregroundAfter = ObserveForegroundAfterMutation(foregroundBefore);

        var details = new Dictionary<string, object?>
        {
            ["actionClient"] = "CUIAutomation8/IUIAutomation2",
            ["autoSetFocus"] = false,
            ["foregroundBefore"] = foregroundBefore,
            ["foregroundAfter"] = foregroundAfter,
            ["targetHwnd"] = request.Hwnd,
            ["expectedProcessId"] = request.ExpectedProcessId,
            ["foregroundChanged"] = foregroundBefore != foregroundAfter,
            ["targetBecameForeground"] = foregroundAfter == hwndValue && foregroundBefore != hwndValue,
            ["pattern"] = operation?.Pattern ?? attempt.Pattern,
            ["providerMutationDispatched"] = attempt.ProviderMutationDispatched,
            ["actionMayHaveCompleted"] = attempt.ProviderMutationDispatched,
            ["mutationOutcomeUncertain"] = operationError is not null && attempt.ProviderMutationDispatched,
            ["postconditionVerified"] = operation?.PostconditionVerified,
        };

        foreach (var item in attempt.Details)
        {
            details[item.Key] = item.Value;
        }

        if (foregroundBefore != foregroundAfter)
        {
            throw new ActionFailureException(
                "FOREGROUND_CHANGED",
                "The foreground window changed during a semantic action. The action outcome must be treated as unsafe and the controller session faulted.",
                details,
                operationError);
        }

        if (operationError is ActionFailureException knownFailure)
        {
            foreach (var item in details)
            {
                knownFailure.Details.TryAdd(item.Key, item.Value);
            }
            throw knownFailure;
        }

        if (operationError is not null)
        {
            details["exceptionType"] = operationError.GetType().FullName;
            details["hresult"] = operationError.HResult;
            throw new ActionFailureException(
                "UIA_ACTION_FAILED",
                "The UI Automation provider failed while executing the semantic action.",
                details,
                operationError);
        }

        foreach (var item in operation!.Details)
        {
            details[item.Key] = item.Value;
        }

        return new ActionResult(
            Success: true,
            Route: "ui-automation",
            Action: request.Action,
            ElementId: request.ElementId,
            Message: operation.Message,
            StateChanged: operation.StateChanged,
            Details: details);
    }

    private static long ObserveForegroundAfterMutation(long foregroundBefore)
    {
        var deadline = Environment.TickCount64 + ForegroundObservationWindowMilliseconds;
        var foregroundAfter = NativeMethods.GetForegroundWindow().ToInt64();

        while (foregroundAfter == foregroundBefore && Environment.TickCount64 < deadline)
        {
            Thread.Sleep(ObservationPollMilliseconds);
            foregroundAfter = NativeMethods.GetForegroundWindow().ToInt64();
        }

        return foregroundAfter;
    }

    private static bool WaitForPostcondition(Func<bool> predicate)
    {
        var deadline = Environment.TickCount64 + PostconditionObservationWindowMilliseconds;
        while (Environment.TickCount64 < deadline)
        {
            if (predicate())
            {
                return true;
            }
            Thread.Sleep(ObservationPollMilliseconds);
        }
        return predicate();
    }

    private static OperationResult ExecuteCore(
        UIA.IUIAutomation automation,
        UIA.IUIAutomationElement root,
        UIA.IUIAutomationElement element,
        ActionRequest request,
        MutationAttempt attempt)
    {
        return request.Action switch
        {
            "activate" => Activate(element, attempt),
            "setText" => SetText(element, request.Text ?? string.Empty, attempt),
            "scroll" => Scroll(
                automation,
                root,
                element,
                request.ExpectedProcessId,
                request.Direction!,
                request.Amount!,
                attempt),
            _ => throw new ActionFailureException("UNSUPPORTED_ACTION", $"Background action '{request.Action}' is not supported."),
        };
    }

    private static OperationResult Activate(UIA.IUIAutomationElement element, MutationAttempt attempt)
    {
        if (GetPattern<UIA.IUIAutomationInvokePattern>(element, InvokePatternId) is { } invoke)
        {
            attempt.MarkDispatched("Invoke");
            invoke.Invoke();
            var details = new Dictionary<string, object?>
            {
                ["postconditionVerified"] = false,
                ["postconditionSource"] = "external-observation",
                ["stateChanged"] = true,
            };
            attempt.RecordDetails(details);
            return new(
                "Invoke",
                "Invoked the selected element without requesting foreground focus; target state must be verified by a fresh observation.",
                true,
                false,
                details);
        }

        if (GetPattern<UIA.IUIAutomationTogglePattern>(element, TogglePatternId) is { } toggle)
        {
            var stateBefore = (int)toggle.CurrentToggleState;
            attempt.MarkDispatched("Toggle");
            toggle.Toggle();
            var verified = WaitForPostcondition(() => (int)toggle.CurrentToggleState != stateBefore);
            var stateAfter = (int)toggle.CurrentToggleState;
            var details = new Dictionary<string, object?>
            {
                ["stateBefore"] = ToggleStateName(stateBefore),
                ["stateAfter"] = ToggleStateName(stateAfter),
                ["postconditionVerified"] = verified,
                ["stateChanged"] = stateBefore != stateAfter,
            };
            attempt.RecordDetails(details);
            EnsurePostcondition(verified, "Toggle", details);
            return new("Toggle", "Toggled the selected element and verified its resulting state.", stateBefore != stateAfter, true, details);
        }

        if (GetPattern<UIA.IUIAutomationExpandCollapsePattern>(element, ExpandCollapsePatternId) is { } expandCollapse)
        {
            var stateBefore = (int)expandCollapse.CurrentExpandCollapseState;
            string requestedOperation;
            int expectedState;

            switch (stateBefore)
            {
                case 0:
                case 2:
                    requestedOperation = "expand";
                    expectedState = 1;
                    attempt.MarkDispatched("ExpandCollapse");
                    expandCollapse.Expand();
                    break;
                case 1:
                    requestedOperation = "collapse";
                    expectedState = 0;
                    attempt.MarkDispatched("ExpandCollapse");
                    expandCollapse.Collapse();
                    break;
                default:
                    throw new ActionFailureException("EXPAND_COLLAPSE_UNSUPPORTED", "The selected element is a leaf and cannot expand or collapse.");
            }

            var verified = WaitForPostcondition(() => (int)expandCollapse.CurrentExpandCollapseState == expectedState);
            var stateAfter = (int)expandCollapse.CurrentExpandCollapseState;
            var details = new Dictionary<string, object?>
            {
                ["stateBefore"] = ExpandCollapseStateName(stateBefore),
                ["stateAfter"] = ExpandCollapseStateName(stateAfter),
                ["requestedOperation"] = requestedOperation,
                ["postconditionVerified"] = verified,
                ["stateChanged"] = stateBefore != stateAfter,
            };
            attempt.RecordDetails(details);
            EnsurePostcondition(verified, "ExpandCollapse", details);
            var completedOperation = requestedOperation == "expand" ? "Expanded" : "Collapsed";
            return new(
                "ExpandCollapse",
                $"{completedOperation} the selected element and verified its resulting state.",
                stateBefore != stateAfter,
                true,
                details);
        }

        if (GetPattern<UIA.IUIAutomationSelectionItemPattern>(element, SelectionItemPatternId) is { } selectionItem)
        {
            var selectedBefore = selectionItem.CurrentIsSelected != 0;
            attempt.MarkDispatched("SelectionItem");
            selectionItem.Select();
            var verified = WaitForPostcondition(() => selectionItem.CurrentIsSelected != 0);
            var selectedAfter = selectionItem.CurrentIsSelected != 0;
            var details = new Dictionary<string, object?>
            {
                ["selectedBefore"] = selectedBefore,
                ["selectedAfter"] = selectedAfter,
                ["postconditionVerified"] = verified,
                ["stateChanged"] = selectedBefore != selectedAfter,
            };
            attempt.RecordDetails(details);
            EnsurePostcondition(verified, "SelectionItem", details);
            return new(
                "SelectionItem",
                "Selected the element and verified that it became selected.",
                selectedBefore != selectedAfter,
                true,
                details);
        }

        throw new ActionFailureException("ACTIVATION_UNSUPPORTED", "The selected element exposes no supported background-safe activation pattern.");
    }

    private static OperationResult SetText(
        UIA.IUIAutomationElement element,
        string text,
        MutationAttempt attempt)
    {
        var value = GetPattern<UIA.IUIAutomationValuePattern>(element, ValuePatternId)
            ?? throw new ActionFailureException("VALUE_PATTERN_UNAVAILABLE", "The selected element does not expose ValuePattern; no keystrokes were injected.");
        if (value.CurrentIsReadOnly != 0)
        {
            throw new ActionFailureException("VALUE_READ_ONLY", "The selected value is read-only.");
        }

        var valueBefore = value.CurrentValue ?? string.Empty;
        attempt.MarkDispatched("Value");
        value.SetValue(text);
        var verified = WaitForPostcondition(() => string.Equals(value.CurrentValue ?? string.Empty, text, StringComparison.Ordinal));
        var valueAfter = value.CurrentValue ?? string.Empty;
        var details = new Dictionary<string, object?>
        {
            ["requestedLength"] = text.Length,
            ["beforeLength"] = valueBefore.Length,
            ["afterLength"] = valueAfter.Length,
            ["valueMatched"] = verified,
            ["postconditionVerified"] = verified,
            ["stateChanged"] = !string.Equals(valueBefore, valueAfter, StringComparison.Ordinal),
        };
        attempt.RecordDetails(details);
        EnsurePostcondition(verified, "Value", details);
        return new(
            "Value",
            $"Set the selected value semantically ({text.Length} characters) and verified the resulting value.",
            !string.Equals(valueBefore, valueAfter, StringComparison.Ordinal),
            true,
            details);
    }

    private static OperationResult Scroll(
        UIA.IUIAutomation automation,
        UIA.IUIAutomationElement root,
        UIA.IUIAutomationElement element,
        uint expectedProcessId,
        string direction,
        string amount,
        MutationAttempt attempt)
    {
        var rootRuntimeId = GetRuntimeIdOrFail(root, "SCROLL_ROOT_ID_UNAVAILABLE", "The approved target root has no stable runtime identifier.");
        var boundedAncestors = new List<UIA.IUIAutomationElement>();
        var current = element;
        var reachedRoot = false;

        for (var depth = 0; depth < MaxAncestorDepth && current is not null; depth += 1)
        {
            if (current.CurrentProcessId != expectedProcessId)
            {
                throw new ActionFailureException("TARGET_IDENTITY_CHANGED", "A scroll ancestor escaped the approved target process.", new()
                {
                    ["expectedProcessId"] = expectedProcessId,
                    ["actualProcessId"] = current.CurrentProcessId,
                    ["ancestorDepth"] = depth,
                });
            }

            var currentRuntimeId = GetRuntimeIdOrFail(
                current,
                "SCROLL_ANCESTOR_ID_UNAVAILABLE",
                "A scroll ancestor has no stable runtime identifier.");
            boundedAncestors.Add(current);
            var isRoot = currentRuntimeId.AsSpan().SequenceEqual(rootRuntimeId);

            if (isRoot)
            {
                reachedRoot = true;
                break;
            }

            current = automation.ControlViewWalker.GetParentElement(current);
        }

        if (!reachedRoot)
        {
            throw new ActionFailureException(
                "SCROLL_ANCESTOR_BOUNDARY_UNRESOLVED",
                "The approved target root was not reached within the bounded scroll-ancestor traversal.");
        }

        for (var candidateIndex = 0; candidateIndex < boundedAncestors.Count; candidateIndex += 1)
        {
            var candidate = boundedAncestors[candidateIndex];
            if (candidate.CurrentProcessId != expectedProcessId)
            {
                throw new ActionFailureException(
                    "TARGET_IDENTITY_CHANGED",
                    "A previously bounded scroll ancestor no longer belongs to the approved target process.");
            }

            if (GetPattern<UIA.IUIAutomationScrollPattern>(candidate, ScrollPatternId) is { } scroll)
            {
                var operation = ExecuteScrollPattern(scroll, direction, amount, attempt);
                return WithScrollBoundaryDetails(
                    operation,
                    attempt,
                    root,
                    expectedProcessId,
                    boundedAncestors.Count,
                    candidateIndex,
                    "bounded-ancestor");
            }
        }

        if (GetPattern<UIA.IUIAutomationScrollItemPattern>(element, ScrollItemPatternId) is { } scrollItem)
        {
            var offscreenBefore = element.CurrentIsOffscreen != 0;
            attempt.MarkDispatched("ScrollItem");
            scrollItem.ScrollIntoView();
            var verified = WaitForPostcondition(() => element.CurrentIsOffscreen == 0);
            var offscreenAfter = element.CurrentIsOffscreen != 0;
            var details = new Dictionary<string, object?>
            {
                ["offscreenBefore"] = offscreenBefore,
                ["offscreenAfter"] = offscreenAfter,
                ["postconditionVerified"] = verified,
                ["stateChanged"] = offscreenBefore != offscreenAfter,
            };
            attempt.RecordDetails(details);
            EnsurePostcondition(verified, "ScrollItem", details);
            var operation = new OperationResult(
                "ScrollItem",
                "Scrolled the selected element into view and verified that it is no longer offscreen.",
                offscreenBefore != offscreenAfter,
                true,
                details);
            return WithScrollBoundaryDetails(
                operation,
                attempt,
                root,
                expectedProcessId,
                boundedAncestors.Count,
                0,
                "selected-element");
        }

        throw new ActionFailureException("SCROLL_TARGET_UNAVAILABLE", "No background-safe ScrollPattern exists on the selected element or its accessible ancestors.");
    }

    private static OperationResult WithScrollBoundaryDetails(
        OperationResult operation,
        MutationAttempt attempt,
        UIA.IUIAutomationElement root,
        uint expectedProcessId,
        int boundedAncestorCount,
        int selectedAncestorIndex,
        string selectedPatternTarget)
    {
        var boundaryDetails = new Dictionary<string, object?>
        {
            ["approvedRootReached"] = true,
            ["approvedRootProcessId"] = root.CurrentProcessId,
            ["expectedProcessId"] = expectedProcessId,
            ["processBoundaryVerified"] = root.CurrentProcessId == expectedProcessId,
            ["boundedAncestorCount"] = boundedAncestorCount,
            ["selectedAncestorIndex"] = selectedAncestorIndex,
            ["selectedPatternTarget"] = selectedPatternTarget,
            ["usedAncestorAboveApprovedRoot"] = false,
        };
        attempt.RecordDetails(boundaryDetails);
        var details = new Dictionary<string, object?>(operation.Details);
        foreach (var item in boundaryDetails)
        {
            details[item.Key] = item.Value;
        }
        return operation with { Details = details };
    }

    private static OperationResult ExecuteScrollPattern(
        UIA.IUIAutomationScrollPattern scroll,
        string direction,
        string amount,
        MutationAttempt attempt)
    {
        var none = (UIA.ScrollAmount)2;
        var increment = (UIA.ScrollAmount)(amount == "large" ? 3 : 4);
        var decrement = (UIA.ScrollAmount)(amount == "large" ? 0 : 1);
        var horizontal = none;
        var vertical = none;
        string axis;
        double percentBefore;

        switch (direction)
        {
            case "up":
                axis = "vertical";
                percentBefore = scroll.CurrentVerticalScrollPercent;
                vertical = decrement;
                break;
            case "down":
                axis = "vertical";
                percentBefore = scroll.CurrentVerticalScrollPercent;
                vertical = increment;
                break;
            case "left":
                axis = "horizontal";
                percentBefore = scroll.CurrentHorizontalScrollPercent;
                horizontal = decrement;
                break;
            case "right":
                axis = "horizontal";
                percentBefore = scroll.CurrentHorizontalScrollPercent;
                horizontal = increment;
                break;
            default:
                throw new ActionFailureException("INVALID_SCROLL_DIRECTION", $"Scroll direction '{direction}' is invalid.");
        }

        attempt.MarkDispatched("Scroll");
        scroll.Scroll(horizontal, vertical);
        var verified = WaitForPostcondition(() =>
            ScrollPercentChanged(direction, percentBefore, CurrentScrollPercent(scroll, axis)));
        var percentAfter = CurrentScrollPercent(scroll, axis);
        var details = new Dictionary<string, object?>
        {
            ["axis"] = axis,
            ["direction"] = direction,
            ["amount"] = amount,
            ["percentBefore"] = percentBefore,
            ["percentAfter"] = percentAfter,
            ["postconditionVerified"] = verified,
            ["stateChanged"] = Math.Abs(percentAfter - percentBefore) > ScrollComparisonTolerance,
        };
        attempt.RecordDetails(details);
        EnsurePostcondition(verified, "Scroll", details);
        return new(
            "Scroll",
            $"Scrolled {direction} ({amount}) and verified the resulting {axis} scroll percentage.",
            Math.Abs(percentAfter - percentBefore) > ScrollComparisonTolerance,
            true,
            details);
    }

    private static double CurrentScrollPercent(UIA.IUIAutomationScrollPattern scroll, string axis) =>
        axis == "vertical" ? scroll.CurrentVerticalScrollPercent : scroll.CurrentHorizontalScrollPercent;

    private static bool ScrollPercentChanged(string direction, double before, double after)
    {
        if (before < 0 || after < 0)
        {
            return false;
        }

        return direction is "up" or "left"
            ? after < before - ScrollComparisonTolerance
            : after > before + ScrollComparisonTolerance;
    }

    private static int[] GetRuntimeIdOrFail(
        UIA.IUIAutomationElement element,
        string code,
        string message)
    {
        try
        {
            return element.GetRuntimeId();
        }
        catch (COMException exception)
        {
            throw new ActionFailureException(code, message, new()
            {
                ["exceptionType"] = exception.GetType().FullName,
                ["hresult"] = exception.HResult,
            }, exception);
        }
    }

    private static void EnsurePostcondition(
        bool verified,
        string pattern,
        Dictionary<string, object?> details)
    {
        if (!verified)
        {
            throw new ActionFailureException(
                "POSTCONDITION_FAILED",
                $"The {pattern} provider returned without reaching its required semantic postcondition.",
                details);
        }
    }

    private static string ToggleStateName(int state) => state switch
    {
        0 => "Off",
        1 => "On",
        2 => "Indeterminate",
        _ => $"Unknown({state})",
    };

    private static string ExpandCollapseStateName(int state) => state switch
    {
        0 => "Collapsed",
        1 => "Expanded",
        2 => "PartiallyExpanded",
        3 => "LeafNode",
        _ => $"Unknown({state})",
    };

    private static T? GetPattern<T>(UIA.IUIAutomationElement element, int patternId)
        where T : class
    {
        try
        {
            return element.GetCurrentPattern(patternId) as T;
        }
        catch (COMException)
        {
            return null;
        }
    }

    private static UIA.IUIAutomationElement? FindExactElement(
        UIA.IUIAutomation automation,
        UIA.IUIAutomationElement root,
        IReadOnlyList<int> expectedRuntimeId)
    {
        var condition = automation.CreateTrueCondition();
        var elements = root.FindAll((UIA.TreeScope)TreeScopeSubtree, condition);
        if (elements.Length > MaxElementCount)
        {
            throw new ActionFailureException("ELEMENT_LIMIT_EXCEEDED", "The target accessibility tree exceeded the bounded element limit.");
        }

        for (var index = 0; index < elements.Length; index += 1)
        {
            var candidate = elements.GetElement(index);
            int[] candidateRuntimeId;
            try
            {
                candidateRuntimeId = candidate.GetRuntimeId();
            }
            catch (COMException)
            {
                continue;
            }

            if (candidateRuntimeId.AsSpan().SequenceEqual(expectedRuntimeId.ToArray()))
            {
                return candidate;
            }
        }

        return null;
    }

    private static long ParseHwnd(string hwnd)
    {
        if (string.IsNullOrWhiteSpace(hwnd) ||
            !long.TryParse(hwnd, NumberStyles.None, CultureInfo.InvariantCulture, out var value) ||
            value <= 0 ||
            (IntPtr.Size == 4 && value > int.MaxValue))
        {
            throw new ActionFailureException("INVALID_HWND", "HWND must be an exact positive signed 64-bit decimal string.");
        }
        return value;
    }

    private static int[] ParseRuntimeId(string elementId, string hwnd)
    {
        var separator = elementId.IndexOf('|');
        if (separator <= 0 || separator == elementId.Length - 1)
        {
            throw new ActionFailureException("INVALID_ELEMENT_ID", "The element identifier is not runtime-ID bound.");
        }

        if (!string.Equals(elementId[..separator], hwnd, StringComparison.Ordinal))
        {
            throw new ActionFailureException("TARGET_IDENTITY_CHANGED", "The element identifier is not bound to the approved target window.");
        }

        var runtimePart = elementId[(separator + 1)..];
        if (runtimePart.StartsWith("fallback|", StringComparison.Ordinal))
        {
            throw new ActionFailureException("UNSTABLE_ELEMENT_ID", "Fallback element identifiers cannot be used for mutating background actions.");
        }

        var pieces = runtimePart.Split('.', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        if (pieces.Length == 0 || pieces.Length > 128)
        {
            throw new ActionFailureException("INVALID_ELEMENT_ID", "The runtime identifier length is invalid.");
        }

        var runtimeId = new int[pieces.Length];
        for (var index = 0; index < pieces.Length; index += 1)
        {
            if (!int.TryParse(pieces[index], out runtimeId[index]))
            {
                throw new ActionFailureException("INVALID_ELEMENT_ID", "The runtime identifier contains a non-integer component.");
            }
        }
        return runtimeId;
    }

    private static void ValidateRequest(ActionRequest request)
    {
        if (string.IsNullOrWhiteSpace(request.Action))
        {
            throw new ActionFailureException("INVALID_REQUEST", "Action is required.");
        }
        _ = ParseHwnd(request.Hwnd);
        if (request.ExpectedProcessId <= 0)
        {
            throw new ActionFailureException("INVALID_PROCESS_ID", "A positive expected process ID is required.");
        }
        if (string.IsNullOrWhiteSpace(request.ElementId))
        {
            throw new ActionFailureException("INVALID_ELEMENT_ID", "ElementId is required.");
        }
        if (request.Action == "setText" && request.Text is null)
        {
            throw new ActionFailureException("INVALID_REQUEST", "Text is required for setText.");
        }
        if (request.Action == "scroll")
        {
            if (request.Direction is not ("up" or "down" or "left" or "right"))
            {
                throw new ActionFailureException("INVALID_SCROLL_DIRECTION", "Scroll direction must be up, down, left, or right.");
            }
            if (request.Amount is not ("small" or "large"))
            {
                throw new ActionFailureException("INVALID_SCROLL_AMOUNT", "Scroll amount must be small or large.");
            }
        }
    }
}

internal sealed class MutationAttempt
{
    private readonly Dictionary<string, object?> details = new();

    internal string? Pattern { get; private set; }
    internal bool ProviderMutationDispatched { get; private set; }
    internal IReadOnlyDictionary<string, object?> Details => details;

    internal void MarkDispatched(string pattern)
    {
        Pattern = pattern;
        ProviderMutationDispatched = true;
    }

    internal void RecordDetails(IReadOnlyDictionary<string, object?> values)
    {
        foreach (var item in values)
        {
            details[item.Key] = item.Value;
        }
    }
}

internal static class NativeMethods
{
    [DllImport("user32.dll")]
    internal static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool IsWindow(IntPtr hwnd);

    [DllImport("user32.dll")]
    internal static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
}

internal sealed record ActionRequest(
    string Action,
    string Hwnd,
    uint ExpectedProcessId,
    string ElementId,
    string? Text = null,
    string? Direction = null,
    string? Amount = null);

internal sealed record ActionResult(
    bool Success,
    string Route,
    string Action,
    string ElementId,
    string Message,
    bool StateChanged,
    IReadOnlyDictionary<string, object?> Details);

internal sealed record OperationResult(
    string Pattern,
    string Message,
    bool StateChanged,
    bool PostconditionVerified,
    IReadOnlyDictionary<string, object?> Details);

internal sealed record ActionError(string Code, string Message, IReadOnlyDictionary<string, object?>? Details = null);

internal sealed record ActionEnvelope(bool Ok, ActionResult? Result = null, ActionError? Error = null)
{
    internal static ActionEnvelope Success(ActionResult result) => new(true, result);

    internal static ActionEnvelope Failure(
        string code,
        string message,
        IReadOnlyDictionary<string, object?>? details = null) => new(false, Error: new(code, message, details));
}

internal sealed class ActionFailureException : Exception
{
    internal ActionFailureException(
        string code,
        string message,
        Dictionary<string, object?>? details = null,
        Exception? innerException = null)
        : base(message, innerException)
    {
        Code = code;
        Details = details ?? new Dictionary<string, object?>();
    }

    internal string Code { get; }
    internal Dictionary<string, object?> Details { get; }
}
