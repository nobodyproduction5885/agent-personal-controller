import type { ControllerSession, PolicyConfig, TargetWindow } from "../shared/types";
import { PolicyEngine } from "../core/policyEngine";
import { assert, test } from "./testHarness";

const config: PolicyConfig = {
  denyProcesses: ["secure"], denyTitlePatterns: ["password"], allowProcesses: ["notepad"], allowTitlePatterns: ["demo"],
  requireApprovalForUnlisted: true, approvalTtlSeconds: 60, blockPasswordFields: true,
  maxActionsPerMinute: 2, maxSessionMinutes: 60, allowDestructiveWorkflows: false, allowDoubleActivate: false,
};
const target = (processName: string, title: string): TargetWindow => ({
  id: `window:${processName}`, hwnd: "1", processId: 1, processName, title,
  bounds: { x: 0, y: 0, width: 100, height: 100 }, visible: true, minimized: false,
});

test("policy denies protected targets and allowlists configured targets", () => {
  const policy = new PolicyEngine(config);
  assert.equal(policy.evaluateTarget(target("secure-host", "Normal")).allowed, false);
  assert.equal(policy.evaluateTarget(target("app", "Enter Password")).allowed, false);
  assert.equal(policy.evaluateTarget(target("notepad", "Notes")).requiresApproval, false);
  assert.equal(policy.evaluateTarget(target("other", "Other")).requiresApproval, true);
});

test("approval token is target-scoped and single-use", () => {
  const policy = new PolicyEngine(config);
  const unlisted = target("other", "Other");
  const grant = policy.createApproval(unlisted);
  policy.assertTargetStartAllowed(unlisted, grant.token);
  assert.throws(() => policy.assertTargetStartAllowed(unlisted, grant.token), /already been used/);
});


test("approval is invalidated when the target identity changes", () => {
  const policy = new PolicyEngine(config);
  const original = target("other", "Original");
  const grant = policy.createApproval(original);
  const changed = { ...original, title: "Changed" };
  assert.throws(() => policy.assertTargetStartAllowed(changed, grant.token), /identity changed/);
});

test("policy rate limit applies without changing human input", () => {
  const policy = new PolicyEngine(config);
  const now = new Date().toISOString();
  const session: ControllerSession = {
    id: "s", target: target("notepad", "Notes"), status: "active", createdAt: now, updatedAt: now,
    authorityGeneration: 0, approvedTargetIdentity: target("notepad", "Notes"),
    virtualCursor: { x: 0, y: 0 }, actionTimestamps: [], actionCount: 0, textSelectAllPending: false,
  };
  policy.assertSessionCanAct(session);
  policy.recordAction(session);
  policy.recordAction(session);
  assert.throws(() => policy.assertSessionCanAct(session), /action rate/);
});
