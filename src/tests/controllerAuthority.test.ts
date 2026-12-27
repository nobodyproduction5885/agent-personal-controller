const fs = require("node:fs/promises");
const path = require("node:path");
import type { AppConfig, TargetWindow, AutomationElementSnapshot, BridgeObservation, BridgeActionResult, ScrollDirection } from "../shared/types";
import { ControllerService } from "../core/controllerService";
import { loadConfig } from "../core/config";
import { PolicyEngine } from "../core/policyEngine";
import { EvidenceLogger } from "../core/evidenceLogger";
import { AdapterRegistry } from "../core/adapterRegistry";
import { WorkflowEngine } from "../core/workflowEngine";
import { createNodeAdapterServer } from "../sdk/nodeAdapterServer";
import { MockBridge } from "../platform/mockBridge";
import { AppError } from "../shared/errors";
import { assert, test } from "./testHarness";

function gate() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { entered, release, wait: async () => { enter(); await released; } };
}
class ControlledBridge extends MockBridge {
  mutations = 0;
  observations = 0;
  captures = 0;
  beforeList?: () => Promise<void>;
  afterObservation?: (observation: BridgeObservation) => void;
  beforeMutation?: () => Promise<void>;
  failure?: AppError;
  failedResult?: BridgeActionResult;
  listedTarget?: (target: TargetWindow) => TargetWindow;
  override async listTargets() {
    const hook = this.beforeList; this.beforeList = undefined;
    await hook?.();
    return (await super.listTargets()).map((target) => this.listedTarget?.(target) ?? target);
  }
  override async observe(target: TargetWindow, maximum: number) {
    this.observations++;
    const observed = await super.observe(target, maximum);
    this.afterObservation?.(observed);
    return observed;
  }
  override async capture(...args: Parameters<MockBridge["capture"]>) {
    this.captures++;
    return await super.capture(...args);
  }
  private async dispatch(): Promise<void> {
    this.mutations++;
    await this.beforeMutation?.();
    if (this.failure) throw this.failure;
  }
  override async activate(target: TargetWindow, element: AutomationElementSnapshot) {
    await this.dispatch();
    return this.failedResult ?? await super.activate(target, element);
  }
  override async setText(target: TargetWindow, element: AutomationElementSnapshot, text: string) {
    await this.dispatch();
    return this.failedResult ?? await super.setText(target, element, text);
  }
  override async scroll(target: TargetWindow, element: AutomationElementSnapshot, direction: ScrollDirection, amount: "small" | "large") {
    await this.dispatch();
    return this.failedResult ?? await super.scroll(target, element, direction, amount);
  }
}

async function fixture() {
  const data = path.resolve(".data");
  await fs.mkdir(data, { recursive: true });
  const root = await fs.mkdtemp(path.join(data, "authority-test-"));
  const config = loadConfig() as AppConfig;
  config.bridge.platform = "mock";
  config.evidence.directory = path.join(root, "evidence");
  config.evidence.saveScreenshots = false;
  config.adapters.socketDirectory = path.join(root, "sockets");
  config.adapters.registryFile = path.join(root, "adapters.json");
  config.workflowsFile = path.join(root, "workflows.json");
  config.policy.maxActionsPerMinute = 10000;
  const bridge = new ControlledBridge();
  const policy = new PolicyEngine(config.policy);
  const controller = new ControllerService(config, bridge, policy, new EvidenceLogger(config.evidence), new AdapterRegistry(config.adapters));
  await controller.initialize();
  const target = (await controller.listTargets()).find((item) => item.title === "Mock Planner Aido")!;
  const approval = await controller.approveTarget(target.id);
  const started = await controller.startSession(target.id, approval.token);
  assert.equal(started.ok, true);
  const sessionId = started.session!.id;
  await controller.select(sessionId, { automationId: "task-title" });
  return { bridge, controller, sessionId, root, config, policy, async cleanup() {
    await controller.shutdown();
    assert.equal(path.dirname(root), data);
    await fs.rm(root, { recursive: true, force: true });
  } };
}

for (const action of ["activate", "setText", "scroll"] as const) {
  for (const transition of ["pause", "end", "pause-resume"] as const) {
    test(action + " cannot dispatch across " + transition + " during revalidation", async () => {
      const app = await fixture(); const hold = gate();
      try {
        app.bridge.beforeList = hold.wait;
        const pending = action === "activate" ? app.controller.activate(app.sessionId) :
          action === "setText" ? app.controller.setText(app.sessionId, "stale") :
            app.controller.scroll(app.sessionId, "down");
        await hold.entered;
        if (transition === "end") await app.controller.endSession(app.sessionId);
        else {
          await app.controller.pause(app.sessionId);
          if (transition === "pause-resume") await app.controller.resume(app.sessionId);
        }
        hold.release();
        const result = await pending;
        assert.equal(result.ok, false);
        assert.equal(app.bridge.mutations, 0);
        assert.equal(result.error?.code, transition === "end" ? "SESSION_ENDED" :
          transition === "pause" ? "SESSION_PAUSED" : "SESSION_AUTHORITY_CHANGED");
      } finally { hold.release(); await app.cleanup(); }
    });
  }
}

for (const field of ["id", "hwnd", "processId", "processName"] as const) {
  test("returned observation cannot change approved " + field, async () => {
    const app = await fixture();
    try {
      const approved = app.controller.getSessionState(app.sessionId).target;
      const beforeCapture = app.bridge.captures;
      app.bridge.afterObservation = (observation) => {
        observation.target = { ...observation.target, [field]: field === "processId" ? 99999 : "replacement" };
      };
      const observed = await app.controller.observe(app.sessionId);
      assert.equal(observed.error?.code, "TARGET_BINDING_LOST");
      assert.equal(observed.session?.status, "faulted");
      assert.deepEqual(observed.session?.target, approved);
      assert.equal(app.bridge.captures, beforeCapture);
      assert.equal(app.bridge.mutations, 0);
    } finally { await app.cleanup(); }
  });
}

test("title, bounds, and normalized process spelling remain mutable metadata", async () => {
  const app = await fixture();
  try {
    app.bridge.listedTarget = (target) => ({ ...target, title: "Ordinary renamed window", bounds: { ...target.bounds, x: 40 },
      processName: " " + target.processName.toUpperCase() + " " });
    const result = await app.controller.observe(app.sessionId);
    assert.equal(result.ok, true);
    assert.equal(result.session?.status, "active");
    assert.equal(result.session?.target.title, "Ordinary renamed window");
    assert.equal(result.session?.target.bounds.x, 40);
  } finally { await app.cleanup(); }
});

test("replacement before observation or capture never reaches the affected provider read", async () => {
  for (const phase of ["observation", "capture"]) {
    const app = await fixture();
    try {
      const observedBefore = app.bridge.observations, capturedBefore = app.bridge.captures;
      const replace = () => { app.bridge.listedTarget = (target) => ({ ...target, hwnd: "reused" }); };
      if (phase === "observation") replace(); else app.bridge.afterObservation = replace;
      const result = await app.controller.observe(app.sessionId);
      assert.equal(result.error?.code, "TARGET_BINDING_LOST");
      assert.equal(app.bridge.observations, observedBefore + (phase === "capture" ? 1 : 0));
      assert.equal(app.bridge.captures, capturedBefore);
    } finally { await app.cleanup(); }
  }
});

test("definite pre-dispatch failure stays active and filters private bridge payloads", async () => {
  const app = await fixture();
  try {
    app.bridge.failure = new AppError("ELEMENT_NOT_FOUND", "Synthetic pre-dispatch rejection", 409,
      { bridgeDetails: { providerMutationDispatched: false, actionMayHaveCompleted: true,
        mutationOutcomeUncertain: true, pattern: "Value", rawText: "private-payload", localPath: "private-path" } });
    const result = await app.controller.setText(app.sessionId, "synthetic");
    assert.equal(result.error?.code, "ELEMENT_NOT_FOUND");
    assert.equal(result.session?.status, "active");
    assert.equal(result.error?.details?.providerMutationDispatched, false);
    assert.equal(result.error?.details?.pattern, "Value");
    assert.doesNotMatch(JSON.stringify(result.error), /private-payload|private-path|rawText|localPath/);
    app.bridge.failure = undefined;
    assert.equal((await app.controller.observe(app.sessionId)).ok, true);
  } finally { await app.cleanup(); }
});

test("returned uncertain failure and dispatch-only failure lock every authority route", async () => {
  for (const details of [
    { providerMutationDispatched: true, mutationOutcomeUncertain: true },
    { providerMutationDispatched: true },
    { actionMayHaveCompleted: true },
  ]) {
    const app = await fixture();
    try {
      app.bridge.failedResult = { success: false, route: "mock", action: "setText", message: "Synthetic uncertainty",
        details: { ...details, errorCode: "UIA_ACTION_FAILED" } };
      const batch = await app.controller.executeComputerActions(app.sessionId, [{ type: "type", text: "uncertain" }]);
      assert.equal(batch.results[0]?.error?.code, "UIA_ACTION_FAILED");
      assert.equal(batch.session.status, "faulted");
      assert.equal(batch.observationFreshness, "prior");
      for (const run of [
        () => app.controller.observe(app.sessionId),
        () => app.controller.activate(app.sessionId),
        () => app.controller.scroll(app.sessionId, "down"),
        () => app.controller.setText(app.sessionId, "blocked"),
        () => app.controller.runAdapterAction(app.sessionId, "blocked"),
        () => app.controller.resume(app.sessionId),
      ]) await assert.rejects(run, (error: AppError) => error.code === "SESSION_FAULTED");
      await fs.writeFile(app.config.workflowsFile, JSON.stringify({ version: 1, workflows: [{
        id: "wait.only", name: "Wait", description: "Synthetic", destructive: false, steps: [{ command: "wait", milliseconds: 0 }],
      }] }));
      const workflow = new WorkflowEngine(app.config.workflowsFile, app.controller, app.policy); workflow.load();
      const blocked = await workflow.run("wait.only", app.sessionId);
      assert.equal(blocked.ok, false); assert.equal(blocked.results.length, 0);
      assert.match(blocked.error ?? "", /faulted/);
      assert.equal((await app.controller.endSession(app.sessionId)).session?.status, "ended");
    } finally { await app.cleanup(); }
  }
});

test("batch retains completed actions and its prior frame after an operator end", async () => {
  const app = await fixture(); const hold = gate();
  try {
    app.bridge.beforeList = hold.wait;
    const pending = app.controller.executeComputerActions(app.sessionId, [
      { type: "move", x: 200, y: 176 }, { type: "type", text: "stale" }, { type: "wait" },
    ]);
    await hold.entered;
    const observations = app.bridge.observations;
    await app.controller.endSession(app.sessionId);
    hold.release();
    const batch = await pending;
    assert.equal(batch.ok, false); assert.equal(batch.results.length, 2);
    assert.equal(batch.results[0]?.ok, true);
    assert.equal(batch.results[1]?.error?.code, "SESSION_ENDED");
    assert.equal(batch.observationFreshness, "prior");
    assert.ok(batch.observation?.screenshotBase64);
    assert.equal(app.bridge.observations, observations);
    assert.equal(app.bridge.mutations, 0);
  } finally { hold.release(); await app.cleanup(); }
});

test("an already dispatched action may complete after end without reviving authority", async () => {
  const app = await fixture(); const hold = gate();
  try {
    app.bridge.beforeMutation = hold.wait;
    const pending = app.controller.setText(app.sessionId, "already dispatched");
    await hold.entered;
    const observations = app.bridge.observations;
    await app.controller.endSession(app.sessionId);
    hold.release();
    const result = await pending;
    assert.equal(result.ok, true);
    assert.equal(result.session?.status, "ended");
    assert.equal(app.bridge.mutations, 1);
    assert.equal(app.bridge.observations, observations);
  } finally { hold.release(); await app.cleanup(); }
});

test("workflow wait retains its generation across a pause and resume", async () => {
  const app = await fixture();
  try {
    await fs.writeFile(app.config.workflowsFile, JSON.stringify({ version: 1, workflows: [{
      id: "wait.mutate", name: "Wait then mutate", description: "Synthetic", destructive: false,
      steps: [{ command: "wait", milliseconds: 40 }, { command: "set_text", text: "stale workflow" }],
    }] }));
    const workflow = new WorkflowEngine(app.config.workflowsFile, app.controller, app.policy); workflow.load();
    const running = workflow.run("wait.mutate", app.sessionId);
    // Both synchronous transitions happen before timers can run, independent of log I/O latency.
    const paused = app.controller.pause(app.sessionId);
    const resumed = app.controller.resume(app.sessionId);
    await Promise.all([paused, resumed]);
    const result = await running;
    assert.equal(result.ok, false); assert.equal(app.bridge.mutations, 0);
    assert.match(result.error ?? "", /authority changed/);
  } finally { await app.cleanup(); }
});

test("adapter connection rechecks authority before sending any request bytes", async () => {
  const app = await fixture();
  let received = 0;
  const endpoint = "apc-authority-" + path.basename(app.root);
  let server: Awaited<ReturnType<typeof createNodeAdapterServer>> | undefined;
  try {
    await fs.writeFile(app.config.adapters.registryFile, JSON.stringify({ version: 1, adapters: [{
      id: "test", name: "Test", endpoint, processPatterns: ["mock-planner"], actions: [{
        id: "mutate", title: "Mutate", description: "Synthetic", destructive: false, readOnly: false,
        inputSchema: { type: "object", additionalProperties: false },
      }],
    }] }));
    app.controller.adapters.load();
    server = await createNodeAdapterServer({ adapterId: "test", endpoint, socketDirectory: app.config.adapters.socketDirectory,
      handlers: { mutate: async () => { received++; return { message: "mutated", stateChanged: true }; } } });
    const assertAuthority = app.controller.captureAuthority(app.sessionId);
    const pending = app.controller.adapters.invoke(app.controller.getSessionState(app.sessionId), "mutate", {}, assertAuthority);
    // Prevent unhandled rejection while the operator transition logs asynchronously.
    const outcome = pending.then(() => undefined, (error: AppError) => error);
    await app.controller.pause(app.sessionId); await app.controller.resume(app.sessionId);
    const error = await outcome;
    assert.ok(error instanceof AppError);
    assert.match(error?.code ?? "", /SESSION_PAUSED|SESSION_AUTHORITY_CHANGED/);
    assert.equal(received, 0);
  } finally { await server?.close(); await app.cleanup(); }
});

test("click stays bound to its own mapping when another command changes selection", async () => {
  const app = await fixture();
  try {
    const move = app.controller.moveVirtualCursor.bind(app.controller);
    app.controller.moveVirtualCursor = async (...args) => {
      const mapped = await move(...args);
      await app.controller.select(app.sessionId, { automationId: "create-task" });
      return mapped;
    };
    const batch = await app.controller.executeComputerActions(app.sessionId, [{ type: "click", x: 610, y: 176 }]);
    assert.equal(batch.ok, true);
    assert.equal(batch.results[0]?.action?.elementId, "mock-bucket");
    assert.equal(app.bridge.mutations, 1);
    const nonLeft = await app.controller.executeComputerActions(app.sessionId, [{ type: "click", x: 610, y: 176, button: "right" }]);
    assert.equal(nonLeft.ok, false);
    assert.equal(app.bridge.mutations, 1);
  } finally { await app.cleanup(); }
});

test("batch without a prior observation returns its original error and no invented frame", async () => {
  const app = await fixture();
  try {
    app.bridge.observe = async () => { throw new AppError("SYNTHETIC_OBSERVATION_FAILED", "Synthetic observation failure", 500); };
    const target = (await app.controller.listTargets()).find((item) => item.title === "Mock Planner Aido")!;
    const approval = await app.controller.approveTarget(target.id);
    const started = await app.controller.startSession(target.id, approval.token);
    assert.equal(started.ok, false);
    const batch = await app.controller.executeComputerActions(started.session!.id, [{ type: "screenshot" }]);
    assert.equal(batch.ok, false);
    assert.equal(batch.results[0]?.error?.code, "SYNTHETIC_OBSERVATION_FAILED");
    assert.equal(batch.observationFreshness, "unavailable");
    assert.equal(batch.observation, undefined);
    assert.equal(batch.screenshotBase64, undefined);
  } finally { await app.cleanup(); }
});
