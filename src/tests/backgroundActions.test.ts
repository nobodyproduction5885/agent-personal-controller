const fs = require("node:fs");
const path = require("node:path");

import { summarizeNativeHelperStderr } from "../platform/powershellBridge";
import { assert, test } from "./testHarness";

function readProjectFile(relativePath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relativePath), "utf8");
}

test("Windows mutations use a target-bounded focus-safe UI Automation client with verified postconditions", () => {
  const helper = readProjectFile("native/AgentPersonalController.BackgroundActions/Program.cs");
  const bridge = readProjectFile("src/platform/powershellBridge.ts");
  const controller = readProjectFile("src/core/controllerService.ts");
  const powershell = readProjectFile("powershell/AgentPersonalController.Bridge.ps1");
  const project = readProjectFile("native/AgentPersonalController.BackgroundActions/AgentPersonalController.BackgroundActions.csproj");
  const fixture = readProjectFile("native/AgentPersonalController.TestFixture/MainWindow.xaml.cs");
  const fixtureMarkup = readProjectFile("native/AgentPersonalController.TestFixture/MainWindow.xaml");
  const nativeValidation = readProjectFile("scripts/validate-windows-native.ps1");

  assert.match(helper, /new UIA\.CUIAutomation8\(\)/);
  assert.match(helper, /IUIAutomation2/);
  assert.match(helper, /AutoSetFocus\s*=\s*0/);
  assert.match(helper, /string Hwnd/);
  assert.match(helper, /ExpectedProcessId/);
  assert.match(helper, /GetWindowThreadProcessId/);
  assert.match(helper, /ObserveForegroundAfterMutation\(foregroundBefore\)/);
  assert.match(helper, /IsWindow/);
  assert.match(helper, /GetForegroundWindow/);
  assert.match(helper, /FOREGROUND_CHANGED/);
  assert.match(helper, /UNSTABLE_ELEMENT_ID/);

  assert.match(
    helper,
    /"scroll"\s*=>\s*Scroll\(\s*automation,\s*root,\s*element,\s*request\.ExpectedProcessId/s,
  );
  assert.match(helper, /current\.CurrentProcessId != expectedProcessId/);
  assert.match(helper, /SCROLL_ANCESTOR_BOUNDARY_UNRESOLVED/);
  assert.match(helper, /if \(isRoot\)\s*\{\s*reachedRoot = true;\s*break;/s);
  assert.match(helper, /var boundedAncestors = new List<UIA\.IUIAutomationElement>\(\)/);
  assert.match(helper, /if \(!reachedRoot\)[\s\S]*for \(var candidateIndex = 0; candidateIndex < boundedAncestors\.Count/);
  assert.match(helper, /GetRuntimeIdOrFail\(root/);
  assert.match(helper, /approvedRootReached/);
  assert.match(helper, /processBoundaryVerified/);
  assert.match(helper, /usedAncestorAboveApprovedRoot/);
  assert.match(helper, /providerMutationDispatched/);
  assert.match(helper, /mutationOutcomeUncertain/);
  assert.match(helper, /actionMayHaveCompleted.*attempt\.ProviderMutationDispatched/s);

  assert.match(helper, /CurrentToggleState/);
  assert.match(helper, /CurrentIsSelected/);
  assert.match(helper, /CurrentExpandCollapseState/);
  assert.match(helper, /CurrentVerticalScrollPercent/);
  assert.match(helper, /CurrentHorizontalScrollPercent/);
  assert.match(helper, /POSTCONDITION_FAILED/);
  assert.match(helper, /postconditionVerified/);
  assert.match(helper, /valueMatched/);
  assert.match(helper, /percentBefore/);
  assert.match(helper, /percentAfter/);

  assert.match(bridge, /runBackgroundAction\("activate"/);
  assert.match(bridge, /runBackgroundAction\("setText"/);
  assert.match(bridge, /runBackgroundAction\("scroll"/);
  assert.match(bridge, /hwnd:\s*target\.hwnd/);
  assert.match(bridge, /expectedProcessId:\s*target\.processId/);
  assert.match(bridge, /summarizeNativeHelperStderr/);
  assert.match(bridge, /stderrByteLength/);
  assert.match(bridge, /stderrSha256/);
  assert.doesNotMatch(bridge, /Number\(target\.hwnd\)/);
  assert.doesNotMatch(bridge, /return await this\.request\("setText"/);
  assert.doesNotMatch(bridge, /stderr\.trim\(\)\.slice/);
  assert.doesNotMatch(powershell, /\.SetValue\(|\.Invoke\(\)|\.Toggle\(\)|\.Select\(\)|\.Expand\(\)|\.Collapse\(\)|\.Pattern\.Scroll\(/);
  assert.doesNotMatch(fixture, /\b(?:Activate|Focus)\(\)/);
  assert.match(fixtureMarkup, /ShowActivated="False"/);
  assert.doesNotMatch(nativeValidation, /UnsafeForeground|foreground-changed-faults-session/);
  assert.match(fixture, /UpdatePatternState/);
  assert.match(fixtureMarkup, /AutomationProperties\.AutomationId="FixturePatternState"/);
  assert.match(nativeValidation, /apc\.windows-native-prevention\.v5/);
  assert.match(nativeValidation, /postconditionMetadataVerified/);
  assert.match(nativeValidation, /preDispatchWitnessValid/);
  assert.match(nativeValidation, /witnessForegroundStable/);
  assert.match(nativeValidation, /targetStayedBackground/);
  assert.match(nativeValidation, /mutationDispatched\s*=\s*\$false/);
  assert.match(nativeValidation, /approvedRootReached/);
  assert.match(nativeValidation, /processBoundaryVerified/);
  assert.match(nativeValidation, /usedAncestorAboveApprovedRoot/);
  assert.match(nativeValidation, /toggle-visible-postcondition/);
  assert.match(nativeValidation, /selection-visible-postcondition/);
  assert.match(nativeValidation, /expand-visible-postcondition/);
  assert.match(nativeValidation, /collapse-visible-postcondition/);
  assert.match(nativeValidation, /scroll-visible-postcondition/);
  assert.match(nativeValidation, /Get-OptionalPropertyValue/);
  assert.match(nativeValidation, /commandResult\s*=\s*\$result/);
  assert.doesNotMatch(nativeValidation, /\$result\.action\.details/);

  const immediateChecks = [...controller.matchAll(/await this\.refreshTargetBinding\(session\);/g)];
  assert.ok(immediateChecks.length >= 4, "native and adapter mutations must revalidate target binding immediately before dispatch");

  assert.match(project, /<TargetFramework>net10\.0-windows<\/TargetFramework>/);
  assert.match(project, /Interop\.UIAutomationClient/);
  assert.match(project, /Version="\[10\.19041\.0\]"/);
});

test("Phase B stateful family comparisons normalize the fixture baseline before each backend", () => {
  const phaseB = readProjectFile("scripts/validate-agentaccess-mutation-native.mjs");

  assert.match(phaseB, /async function prepareFamilyBaseline\(row, backend\)/);
  assert.match(phaseB, /row\.family === 'Expand' \? 'Collapsed' : 'Expanded'/);
  assert.match(phaseB, /ScrollForward must start from the top baseline/);
  assert.match(phaseB, /ScrollBackward must start above the top boundary/);
  assert.match(phaseB, /await prepareFamilyBaseline\(row, 'native'\);\s*await operate\(app, nativeRow, 'native'\);/s);
  assert.match(phaseB, /await prepareFamilyBaseline\(row, 'agentaccess'\);\s*await operate\(app, row, 'agentaccess'\);/s);
  assert.match(phaseB, /Fixture baseline preparation changed foreground\/pointer/);
});

test("native helper stderr is reduced to bounded metadata without exposing its contents", () => {
  const sentinel = "C:\\Samples\\Demo\\secrets\\api-key.txt::sk-do-not-expose";
  const summary = summarizeNativeHelperStderr(sentinel, 17);
  const serialized = JSON.stringify(summary);

  assert.equal(summary.exitCode, 17);
  assert.equal(summary.stderrPresent, true);
  assert.equal(summary.stderrByteLength, Buffer.byteLength(sentinel, "utf8"));
  assert.match(summary.stderrSha256 ?? "", /^[0-9a-f]{64}$/);
  assert.doesNotMatch(serialized, /private-owner|api-key|sk-do-not-expose/);

  const empty = summarizeNativeHelperStderr("", 0);
  assert.deepEqual(empty, {
    exitCode: 0,
    stderrPresent: false,
    stderrByteLength: 0,
    stderrSha256: null,
  });
});

test("dashboard brand has stable flex ownership and meaningful hyphen breaks", () => {
  const html = readProjectFile("web/index.html");
  const css = readProjectFile("web/styles.css");

  assert.equal((html.match(/rel="icon"/g) ?? []).length, 1);
  assert.match(html, /<div class="brand-text">/);
  assert.match(html, /agent<wbr>-personal<wbr>-controller/);
  assert.match(css, /\.brand-mark\s*\{[^}]*flex:\s*0 0 32px/s);
  assert.match(css, /\.brand-text\s*\{[^}]*flex:\s*1 1 auto;[^}]*min-width:\s*0/s);
  assert.match(css, /@media \(max-width:\s*860px\)[\s\S]*\.brand-text\s*\{\s*display:\s*none;/);
  assert.match(css, /@media \(max-width:\s*860px\)[\s\S]*\.nav-item\s*\{[^}]*justify-content:\s*center;[^}]*gap:\s*0;/);
});


test("owner-concurrency self-arming stays synthetic and preserves ordinary pointer enforcement", () => {
  const native = readProjectFile("scripts/validate-windows-native.ps1");
  const runner = readProjectFile("scripts/run-concurrent-use-acceptance.ps1");
  const verdict = readProjectFile("scripts/record-owner-concurrent-verdict.ps1");

  assert.match(native, /\[switch\]\$OwnerConcurrent/);
  assert.match(native, /GetLastInputInfo/);
  assert.match(native, /OWNER_WITNESS_NOT_ARMED/);
  assert.match(native, /NO_ELIGIBLE_FOREGROUND/);
  assert.match(native, /NO_POST_ARMING_INPUT_OBSERVED/);
  assert.match(native, /FOREGROUND_AND_INPUT_NOT_SIMULTANEOUS/);
  assert.match(native, /ELIGIBLE_FOREGROUND_NOT_STABLE/);
  assert.match(native, /eligibleForegroundSamples/);
  assert.match(native, /changedLastInputSamples/);
  assert.match(native, /longestEligibleStableMilliseconds/);
  assert.match(runner, /APC_OWNER_RETAINED_REPORT/);
  assert.match(runner, /APC_OWNER_RETAINED_CLEANUP/);
  assert.match(runner, /PSObject\.Properties\['armDiagnostics'\]/);
  assert.match(native, /\$pointerGate = \$cursorStable -or \[bool\]\$OwnerConcurrent/);
  assert.match(native, /\$targetStayedBackground -and \$pointerGate -and \$postconditionMetadataVerified/);
  assert.match(native, /OBJECTIVE_PASS_OWNER_PENDING/);
  assert.match(native, /INCONCLUSIVE_NO_CONCURRENT_INPUT_OBSERVED/);
  assert.match(native, /INCONCLUSIVE_WITNESS_CHANGED/);
  assert.match(native, /targetBecameForeground/);
  assert.match(native, /ownerVerdict = "NOT_RECORDED"/);
  assert.match(runner, /validate-windows-native\.ps1/);
  assert.match(runner, /-OwnerConcurrent/);
  assert.match(runner, /git status --porcelain/);
  assert.match(runner, /ls-remote --heads/);
  assert.match(runner, /build-windows\.ps1/);
  assert.match(native, /helperDllSha256/);
  assert.match(native, /fixtureDllSha256/);
  assert.match(native, /FAIL_CLEANUP_FOREIGN_RUNTIME/);
  assert.match(runner, /ExpectedHead/);
  assert.match(verdict, /Get-FileHash/);
  assert.match(verdict, /NOT_RECORDED|OwnerOutcome/);
  assert.doesNotMatch(runner + verdict, /SendInput\s*\(|SetCursorPos\s*\(|SetForegroundWindow\s*\(/);
});
