const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

import type {
  AppConfig,
  AutomationElementSnapshot,
  BridgeActionResult,
  BridgeObservation,
  TargetWindow,
} from "../shared/types";
import { loadConfig } from "../core/config";
import { ControllerService } from "../core/controllerService";
import { EvidenceLogger } from "../core/evidenceLogger";
import { PolicyEngine } from "../core/policyEngine";
import { AdapterRegistry } from "../core/adapterRegistry";
import { MockBridge } from "../platform/mockBridge";
import { AppError } from "../shared/errors";
import { assert, test } from "./testHarness";

interface Gate {
  entered: Promise<void>;
  release(): void;
}

class DelayedRevalidationBridge extends MockBridge {
  public mutationCount = 0;
  private listGate?: {
    entered(): void;
    released: Promise<void>;
  };

  public armListTargetsGate(): Gate {
    let enteredResolve!: () => void;
    let releaseResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    const released = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });
    this.listGate = { entered: enteredResolve, released };
    return { entered, release: releaseResolve };
  }

  public override async listTargets(): Promise<TargetWindow[]> {
    const gate = this.listGate;
    if (gate) {
      this.listGate = undefined;
      gate.entered();
      await gate.released;
    }
    return await super.listTargets();
  }

  public override async setText(
    target: TargetWindow,
    element: AutomationElementSnapshot,
    text: string,
  ): Promise<BridgeActionResult> {
    this.mutationCount += 1;
    return await super.setText(target, element, text);
  }
}

class ReplacementObservationBridge extends MockBridge {
  private replaceNext = false;

  public replaceNextObservation(): void {
    this.replaceNext = true;
  }

  public override async observe(target: TargetWindow, maxElements: number): Promise<BridgeObservation> {
    const observation = await super.observe(target, maxElements);
    if (!this.replaceNext) return observation;
    this.replaceNext = false;
    return {
      ...observation,
      target: {
        ...observation.target,
        processId: observation.target.processId + 9000,
        processName: "replacement-process",
      },
    };
  }
}

class SparseMappingBridge extends MockBridge {
  public activationCount = 0;

  public override async observe(target: TargetWindow, maxElements: number): Promise<BridgeObservation> {
    const observation = await super.observe(target, maxElements);
    return {
      ...observation,
      elements: observation.elements.filter((element) => element.id !== "mock-root"),
    };
  }

  public override async activate(
    target: TargetWindow,
    element: AutomationElementSnapshot,
  ): Promise<BridgeActionResult> {
    this.activationCount += 1;
    return await super.activate(target, element);
  }
}

class UncertainMutationBridge extends MockBridge {
  public override async setText(
    _target: TargetWindow,
    _element: AutomationElementSnapshot,
    _text: string,
  ): Promise<never> {
    throw new AppError(
      "UIA_ACTION_FAILED",
      "Synthetic provider failure after mutation dispatch.",
      500,
      {
        bridgeDetails: {
          actionClient: "synthetic-test",
          providerMutationDispatched: true,
          actionMayHaveCompleted: true,
          mutationOutcomeUncertain: true,
          pattern: "Value",
        },
      },
    );
  }
}

class ForegroundChangedBatchBridge extends MockBridge {
  public override async setText(
    _target: TargetWindow,
    _element: AutomationElementSnapshot,
    _text: string,
  ): Promise<never> {
    throw new AppError(
      "FOREGROUND_CHANGED",
      "Synthetic foreground safety fault.",
      409,
      {
        bridgeDetails: {
          foregroundBefore: "111",
          foregroundAfter: "222",
          targetHwnd: "1001",
          pattern: "Value",
          targetBecameForeground: true,
          providerMutationDispatched: true,
          actionMayHaveCompleted: true,
          mutationOutcomeUncertain: true,
        },
      },
    );
  }
}

async function fixture(bridge: MockBridge): Promise<{ controller: ControllerService; cleanup(): Promise<void> }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "apc-controller-safety-test-"));
  const config = loadConfig() as AppConfig;
  config.bridge.platform = "mock";
  config.evidence.directory = path.join(root, "evidence");
  config.adapters.socketDirectory = path.join(root, "adapters");
  config.policy.maxActionsPerMinute = 1000;
  const policy = new PolicyEngine(config.policy);
  const evidence = new EvidenceLogger(config.evidence);
  const adapters = new AdapterRegistry(config.adapters);
  const controller = new ControllerService(config, bridge, policy, evidence, adapters);
  await controller.initialize();
  return {
    controller,
    cleanup: async () => {
      await controller.shutdown();
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

async function start(controller: ControllerService): Promise<string> {
  const target = (await controller.listTargets()).find((candidate) => candidate.title === "Mock Planner Aido")!;
  const approval = await controller.approveTarget(target.id);
  const result = await controller.startSession(target.id, approval.token);
  assert.equal(result.ok, true);
  return result.session!.id;
}

async function selectTitle(controller: ControllerService, sessionId: string): Promise<void> {
  await controller.select(sessionId, { automationId: "task-title" }, { source: "test" });
}

async function expectSessionFaulted(run: () => Promise<unknown>): Promise<void> {
  await assert.rejects(run, (error: unknown) => {
    if (!(error instanceof AppError)) return false;
    assert.equal(error.code, "SESSION_FAULTED");
    return true;
  });
}

test("pause acknowledgement invalidates a mutation still waiting on target revalidation", async () => {
  const bridge = new DelayedRevalidationBridge();
  const app = await fixture(bridge);
  try {
    const sessionId = await start(app.controller);
    await selectTitle(app.controller, sessionId);
    const gate = bridge.armListTargetsGate();
    const pending = app.controller.setText(sessionId, "must-not-dispatch", { source: "test" });
    await gate.entered;

    const paused = await app.controller.pause(sessionId, "Safety regression pause.");
    assert.equal(paused.session?.status, "paused");
    assert.equal(bridge.mutationCount, 0);

    gate.release();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.session?.status, "paused");
    assert.equal(bridge.mutationCount, 0);
  } finally {
    await app.cleanup();
  }
});

test("end acknowledgement invalidates a mutation still waiting on target revalidation", async () => {
  const bridge = new DelayedRevalidationBridge();
  const app = await fixture(bridge);
  try {
    const sessionId = await start(app.controller);
    await selectTitle(app.controller, sessionId);
    const gate = bridge.armListTargetsGate();
    const pending = app.controller.setText(sessionId, "must-not-dispatch", { source: "test" });
    await gate.entered;

    const ended = await app.controller.endSession(sessionId, "Safety regression end.");
    assert.equal(ended.session?.status, "ended");
    assert.equal(bridge.mutationCount, 0);

    gate.release();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.session?.status, "ended");
    assert.equal(bridge.mutationCount, 0);
  } finally {
    await app.cleanup();
  }
});

test("pause and resume still invalidate a request that began before the pause generation", async () => {
  const bridge = new DelayedRevalidationBridge();
  const app = await fixture(bridge);
  try {
    const sessionId = await start(app.controller);
    await selectTitle(app.controller, sessionId);
    const gate = bridge.armListTargetsGate();
    const pending = app.controller.setText(sessionId, "stale-generation", { source: "test" });
    await gate.entered;

    await app.controller.pause(sessionId, "Invalidate pending request.");
    await app.controller.resume(sessionId);
    assert.equal(bridge.mutationCount, 0);

    gate.release();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(bridge.mutationCount, 0);
    assert.equal(app.controller.getSessionState(sessionId).status, "active");
  } finally {
    await app.cleanup();
  }
});

test("observation cannot replace the immutable approved process identity", async () => {
  const bridge = new ReplacementObservationBridge();
  const app = await fixture(bridge);
  try {
    const sessionId = await start(app.controller);
    const approved = app.controller.getSessionState(sessionId).target;
    bridge.replaceNextObservation();

    const result = await app.controller.observe(sessionId, { source: "test" });
    assert.equal(result.ok, false);
    assert.equal(result.session?.status, "faulted");
    assert.equal(result.session?.target.hwnd, approved.hwnd);
    assert.equal(result.session?.target.processId, approved.processId);
    assert.equal(result.session?.target.processName, approved.processName);
  } finally {
    await app.cleanup();
  }
});

test("unmapped Computer Use click cannot activate a previously selected element", async () => {
  const bridge = new SparseMappingBridge();
  const app = await fixture(bridge);
  try {
    const sessionId = await start(app.controller);
    await app.controller.select(sessionId, { automationId: "task-bucket" }, { source: "test" });

    const batch = await app.controller.executeComputerActions(sessionId, [
      { type: "click", x: 5, y: 5, button: "left" },
    ]);

    assert.equal(batch.ok, false);
    assert.equal(bridge.activationCount, 0);
    assert.equal(batch.results[0]?.requiresHuman, true);
    assert.match(batch.results[0]?.message ?? "", /No accessible control was mapped/i);
  } finally {
    await app.cleanup();
  }
});

test("uncertain dispatched mutation faults the session and blocks later authority", async () => {
  const bridge = new UncertainMutationBridge();
  const app = await fixture(bridge);
  try {
    const sessionId = await start(app.controller);
    await selectTitle(app.controller, sessionId);

    const failed = await app.controller.setText(sessionId, "uncertain", { source: "test" });
    assert.equal(failed.ok, false);
    assert.equal(failed.error?.code, "UIA_ACTION_FAILED");
    assert.equal(failed.error?.details?.actionMayHaveCompleted, true);
    assert.equal(failed.error?.details?.mutationOutcomeUncertain, true);
    assert.equal(failed.session?.status, "faulted");

    await expectSessionFaulted(() => app.controller.observe(sessionId, { source: "test" }));
    await expectSessionFaulted(() => app.controller.setText(sessionId, "blocked", { source: "test" }));
    await expectSessionFaulted(() => app.controller.resume(sessionId));

    const ended = await app.controller.endSession(sessionId, "Uncertain mutation acknowledged by operator.");
    assert.equal(ended.session?.status, "ended");
  } finally {
    await app.cleanup();
  }
});

test("Computer Use batch preserves the original foreground safety failure", async () => {
  const bridge = new ForegroundChangedBatchBridge();
  const app = await fixture(bridge);
  try {
    const sessionId = await start(app.controller);
    await selectTitle(app.controller, sessionId);

    const batch = await app.controller.executeComputerActions(sessionId, [
      { type: "type", text: "fault" },
    ]);

    assert.equal(batch.ok, false);
    assert.equal(batch.results.length, 1);
    assert.equal(batch.results[0]?.error?.code, "FOREGROUND_CHANGED");
    assert.equal(batch.results[0]?.session?.status, "faulted");
    assert.equal(batch.session.status, "faulted");
  } finally {
    await app.cleanup();
  }
});
