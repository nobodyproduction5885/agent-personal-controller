const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

import { ControllerService } from "../core/controllerService";
import { loadConfig } from "../core/config";
import { EvidenceLogger } from "../core/evidenceLogger";
import { PolicyEngine } from "../core/policyEngine";
import { AdapterRegistry } from "../core/adapterRegistry";
import { MockBridge } from "../platform/mockBridge";
import { AppError } from "../shared/errors";
import type { AppConfig, AutomationElementSnapshot, BridgeActionResult, TargetWindow } from "../shared/types";
import { assert, test } from "./testHarness";

const correlationHash = "a".repeat(64);

class AgentAccessCorrelationBridge extends MockBridge {
  public mode: "success" | "uncertain" = "uncertain";
  public unsafeCorrelation = false;
  public beforeDispatch?: () => Promise<void>;
  public dispatches = 0;

  public override async setText(
    target: TargetWindow,
    element: AutomationElementSnapshot,
    text: string,
    assertAuthority?: () => void,
  ): Promise<BridgeActionResult> {
    await this.beforeDispatch?.();
    assertAuthority?.();
    this.dispatches++;
    if (this.mode === "success") {
      return {
        success: true,
        route: "ui-automation",
        action: "setValue",
        elementId: element.id,
        message: "Synthetic AgentAccess mutation succeeded.",
        stateChanged: true,
        details: {
          backend: "agentaccess-secure-api",
          pattern: "Value",
          postconditionVerified: true,
          idempotencyKeySha256: correlationHash,
          actionSnapshotId: "snap_synthetic_correlation",
          actionElementId: element.id,
          rawPayload: "must-not-escape",
          clientSecret: "must-not-escape",
          ...(this.unsafeCorrelation ? { backend: "provider secret text", pattern: "provider secret text",
            idempotencyKeySha256: "provider secret text", actionSnapshotId: "provider secret text",
            actionElementId: "provider secret text", agentAccessAction: "provider secret text", approvalId: "provider secret text" } : {}),
        },
      };
    }

    throw new AppError(
      "ACTION_OUTCOME_UNKNOWN",
      "Synthetic AgentAccess outcome requires reconciliation.",
      500,
      {
        bridgeDetails: {
          backend: "agentaccess-secure-api",
          pattern: "Value",
          providerMutationDispatched: true,
          actionMayHaveCompleted: true,
          mutationOutcomeUncertain: true,
          errorCode: "ACTION_OUTCOME_UNKNOWN",
          idempotencyKeySha256: correlationHash,
          actionSnapshotId: "snap_synthetic_correlation",
          actionElementId: "mock-title",
          rawPayload: "must-not-escape",
          clientSecret: "must-not-escape",
          ...(this.unsafeCorrelation ? { backend: "provider secret text", pattern: "provider secret text",
            idempotencyKeySha256: "provider secret text", actionSnapshotId: "provider secret text",
            actionElementId: "provider secret text", agentAccessAction: "provider secret text", approvalId: "provider secret text" } : {}),
        },
      },
    );
  }
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "apc-agentaccess-correlation-"));
  const config = loadConfig() as AppConfig;
  config.bridge.platform = "mock";
  config.evidence.directory = path.join(root, "evidence");
  config.evidence.saveScreenshots = false;
  config.adapters.registryFile = path.join(root, "adapters.json");
  config.adapters.socketDirectory = path.join(root, "sockets");
  config.workflowsFile = path.join(root, "workflows.json");
  config.policy.maxActionsPerMinute = 1000;
  const bridge = new AgentAccessCorrelationBridge();
  const evidence = new EvidenceLogger(config.evidence);
  const controller = new ControllerService(
    config,
    bridge,
    new PolicyEngine(config.policy),
    evidence,
    new AdapterRegistry(config.adapters),
  );
  await controller.initialize();
  const target = (await controller.listTargets()).find((candidate) => candidate.title === "Mock Planner Aido")!;
  const approval = await controller.approveTarget(target.id);
  const started = await controller.startSession(target.id, approval.token);
  assert.equal(started.ok, true);
  const sessionId = started.session!.id;
  await controller.select(sessionId, { automationId: "task-title" }, { source: "test" });
  return {
    controller,
    bridge,
    evidence,
    sessionId,
    cleanup: async () => {
      await controller.shutdown();
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

test("AgentAccess safety failure preserves bounded correlation metadata and drops raw payloads", async () => {
  const app = await fixture();
  try {
    const result = await app.controller.setText(app.sessionId, "synthetic", { source: "test" });
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "ACTION_OUTCOME_UNKNOWN");
    assert.equal(result.session?.status, "faulted");
    const details = result.error?.details ?? {};
    assert.equal(details.backend, "agentaccess-secure-api");
    assert.equal(details.idempotencyKeySha256, correlationHash);
    assert.equal(details.actionSnapshotId, "snap_synthetic_correlation");
    assert.equal(details.actionElementId, "mock-title");
    assert.equal(details.pattern, "Value");
    assert.equal(details.actionMayHaveCompleted, true);
    assert.equal(details.mutationOutcomeUncertain, true);
    assert.doesNotMatch(JSON.stringify(result), /must-not-escape|rawPayload|clientSecret/);
  } finally {
    await app.cleanup();
  }
});

test("AgentAccess successful mutation writes only bounded correlation fields to APC evidence", async () => {
  const app = await fixture();
  try {
    app.bridge.mode = "success";
    const result = await app.controller.setText(app.sessionId, "synthetic", { source: "test" });
    assert.equal(result.ok, true);
    assert.equal(result.action?.details?.idempotencyKeySha256, correlationHash);
    assert.doesNotMatch(JSON.stringify(result.action), /must-not-escape|rawPayload|clientSecret/);

    const events = await app.evidence.readRecent(100, app.sessionId);
    const executed = events.find((event) => event.type === "action.executed" && event.command === "set_text");
    assert.ok(executed);
    const details = executed?.details ?? {};
    assert.equal(details.backend, "agentaccess-secure-api");
    assert.equal(details.idempotencyKeySha256, correlationHash);
    assert.equal(details.actionSnapshotId, "snap_synthetic_correlation");
    assert.equal(details.actionElementId, "mock-title");
    assert.equal(details.pattern, "Value");
    assert.equal(details.postconditionVerified, true);
    assert.doesNotMatch(JSON.stringify(executed), /must-not-escape|rawPayload|clientSecret/);
  } finally {
    await app.cleanup();
  }
});


test("AgentAccess controller filters invalid values even under allowed correlation keys", async () => {
  const app = await fixture();
  try {
    app.bridge.unsafeCorrelation = true;
    const result = await app.controller.setText(app.sessionId, "synthetic");
    assert.equal(result.session?.status, "faulted");
    assert.doesNotMatch(JSON.stringify(result.error), /provider secret text/);
    const events = await app.evidence.readRecent(100, app.sessionId);
    assert.doesNotMatch(JSON.stringify(events), /provider secret text/);
  } finally { await app.cleanup(); }
});

for (const transition of ["pause", "end", "pause-resume"] as const) {
  test("AgentAccess controller passes its generation guard through asynchronous bridge work: " + transition, async () => {
    const app = await fixture();
    try {
      let entered!: () => void, release!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const held = new Promise<void>(resolve => { release = resolve; });
      app.bridge.beforeDispatch = async () => { entered(); await held; };
      const pending = app.controller.setText(app.sessionId, "synthetic");
      await started;
      if (transition === "end") await app.controller.endSession(app.sessionId);
      else { await app.controller.pause(app.sessionId); if (transition === "pause-resume") await app.controller.resume(app.sessionId); }
      release();
      const result = await pending;
      assert.equal(result.ok, false); assert.equal(app.bridge.dispatches, 0);
    } finally { await app.cleanup(); }
  });
}
