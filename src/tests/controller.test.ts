const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

import type { AppConfig } from "../shared/types";
import { loadConfig } from "../core/config";
import { ControllerService } from "../core/controllerService";
import { EvidenceLogger } from "../core/evidenceLogger";
import { PolicyEngine } from "../core/policyEngine";
import { WorkflowEngine } from "../core/workflowEngine";
import { AdapterRegistry } from "../core/adapterRegistry";
import { MockBridge } from "../platform/mockBridge";
import { AppError } from "../shared/errors";
import { assert, test } from "./testHarness";

class ForegroundChangedBridge extends MockBridge {
  public override async setText(): Promise<never> {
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
          actionMayHaveCompleted: true,
        },
      },
    );
  }
}

async function fixture(bridge: MockBridge = new MockBridge()): Promise<{ controller: ControllerService; workflows: WorkflowEngine; cleanup(): Promise<void> }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "apc-controller-test-"));
  const config = loadConfig() as AppConfig;
  config.bridge.platform = "mock";
  config.evidence.directory = path.join(root, "evidence");
  config.adapters.socketDirectory = path.join(root, "adapters");
  config.policy.maxActionsPerMinute = 1000;
  const policy = new PolicyEngine(config.policy);
  const evidence = new EvidenceLogger(config.evidence);
  const adapters = new AdapterRegistry(config.adapters);
  const controller = new ControllerService(config, bridge, policy, evidence, adapters);
  const workflows = new WorkflowEngine(config.workflowsFile, controller, policy);
  workflows.load();
  await controller.initialize();
  return { controller, workflows, cleanup: async () => { await controller.shutdown(); await fs.rm(root, { recursive: true, force: true }); } };
}

async function start(controller: ControllerService): Promise<string> {
  const target = (await controller.listTargets()).find((candidate) => candidate.title === "Mock Planner Aido")!;
  const approval = await controller.approveTarget(target.id);
  const result = await controller.startSession(target.id, approval.token);
  assert.equal(result.ok, true);
  assert.equal(result.observation?.screenshotMimeType, "image/svg+xml");
  assert.ok(result.observation?.elements.some((element) => element.visualHint));
  const frame = Buffer.from(result.observation!.screenshotBase64!, "base64").toString("utf8");
  assert.match(frame, /Search tasks/);
  return result.session!.id;
}

async function assertSessionFaulted(run: () => Promise<unknown>): Promise<void> {
  await assert.rejects(run, (error: unknown) => {
    if (!(error instanceof AppError)) return false;
    assert.equal(error.code, "SESSION_FAULTED");
    return true;
  });
}

test("mock controller executes a complete semantic task journey", async () => {
  const app = await fixture();
  try {
    const sessionId = await start(app.controller);
    await app.controller.select(sessionId, { automationId: "task-title" }, { source: "test" });
    const typed = await app.controller.setText(sessionId, "Built by controller test", { source: "test" });
    assert.equal(typed.ok, true);
    await app.controller.select(sessionId, { automationId: "create-task" }, { source: "test" });
    const activated = await app.controller.activate(sessionId, { source: "test" });
    assert.equal(activated.ok, true);
    const observed = await app.controller.observe(sessionId, { source: "test" });
    assert.ok(observed.observation?.elements.some((element) => element.name.includes("Built by controller test")));
    assert.equal(app.controller.getSessionState(sessionId).target.processName, "mock-planner-aido");
  } finally { await app.cleanup(); }
});

test("registered workflow runs end to end against mock target", async () => {
  const app = await fixture();
  try {
    const sessionId = await start(app.controller);
    const result = await app.workflows.run("demo.create-task", sessionId, { title: "Workflow-created test task" });
    assert.equal(result.ok, true);
    const observed = await app.controller.observe(sessionId, { source: "test" });
    assert.ok(observed.observation?.elements.some((element) => element.name.includes("Workflow-created test task")));
  } finally { await app.cleanup(); }
});

test("OpenAI-style action batch uses virtual coordinates and fails closed on drag", async () => {
  const app = await fixture();
  try {
    const sessionId = await start(app.controller);
    const batch = await app.controller.executeComputerActions(sessionId, [
      { type: "move", x: 200, y: 176 },
      { type: "keypress", keys: ["CTRL", "A"] },
      { type: "type", text: "Computer action task" },
      { type: "move", x: 790, y: 176 },
      { type: "click", x: 790, y: 176, button: "left" },
    ]);
    assert.equal(batch.ok, true);
    assert.ok(batch.observation?.elements.some((element) => element.name.includes("Computer action task")));
    const screenshot = await app.controller.executeComputerActions(sessionId, [{ type: "screenshot" }]);
    assert.equal(screenshot.ok, true);
    await app.controller.select(sessionId, { automationId: "task-title" }, { source: "test" });
    await app.controller.setText(sessionId, "clear me", { source: "test" });
    const cleared = await app.controller.executeComputerActions(sessionId, [
      { type: "keypress", keys: ["CTRL", "A"] },
      { type: "keypress", keys: ["BACKSPACE"] },
    ]);
    assert.equal(cleared.ok, true);
    assert.equal(cleared.observation?.elements.find((element) => element.automationId === "task-title")?.value, "");
    const stopped = await app.controller.executeComputerActions(sessionId, [{ type: "drag", path: [[1, 1], [20, 20]] }]);
    assert.equal(stopped.ok, false);
    assert.equal(stopped.results[0]?.requiresHuman, true);
    assert.match(stopped.results[0]?.message ?? "", /Drag is not injected/);
  } finally { await app.cleanup(); }
});

test("paused and ended sessions reject further semantic activity", async () => {
  const app = await fixture();
  try {
    const sessionId = await start(app.controller);
    await app.controller.pause(sessionId, "test pause");
    await assert.rejects(() => app.controller.observe(sessionId), /paused/);
    await app.controller.resume(sessionId);
    await app.controller.endSession(sessionId);
    await assert.rejects(() => app.controller.observe(sessionId), /ended/);
  } finally { await app.cleanup(); }
});

test("foreground change faults the session, retains evidence, and requires a new approved session", async () => {
  const app = await fixture(new ForegroundChangedBridge());
  try {
    const sessionId = await start(app.controller);
    await app.controller.select(sessionId, { automationId: "task-title" }, { source: "test" });

    const syntheticText = "fault-payload-should-not-leak";
    const failed = await app.controller.setText(sessionId, syntheticText, { source: "test" });
    assert.equal(failed.ok, false);
    assert.equal(failed.requiresHuman, true);
    assert.equal(failed.error?.code, "FOREGROUND_CHANGED");
    assert.equal(failed.data?.foregroundBefore, "111");
    assert.equal(failed.data?.foregroundAfter, "222");
    assert.equal(failed.data?.targetHwnd, "1001");
    assert.equal(failed.data?.pattern, "Value");
    assert.equal(failed.data?.targetBecameForeground, true);
    assert.equal(failed.data?.actionMayHaveCompleted, true);
    assert.equal(failed.session?.status, "faulted");

    const events = await app.controller.evidence.readRecent(20, sessionId);
    const safetyFault = events.find((event) => event.type === "session.safety_fault");
    if (!safetyFault) throw new Error("Expected a dedicated session.safety_fault evidence event.");
    assert.equal(safetyFault.details?.errorCode, "FOREGROUND_CHANGED");
    assert.equal(safetyFault.details?.foregroundBefore, "111");
    assert.equal(safetyFault.details?.foregroundAfter, "222");
    assert.equal((safetyFault.details?.text as Record<string, unknown>)?.redacted, "<typed text redacted>");
    assert.doesNotMatch(JSON.stringify(safetyFault), new RegExp(syntheticText));

    await assertSessionFaulted(() => app.controller.observe(sessionId, { source: "test" }));
    await assertSessionFaulted(() => app.controller.activate(sessionId, { source: "test" }));
    await assertSessionFaulted(() => app.controller.setText(sessionId, "blocked", { source: "test" }));
    await assertSessionFaulted(() => app.controller.scroll(sessionId, "down", "small", { source: "test" }));
    await assertSessionFaulted(() => app.controller.runAdapterAction(sessionId, "synthetic.blocked", {}, { source: "test" }));

    const blockedWorkflow = await app.workflows.run("demo.create-task", sessionId, { title: "blocked" });
    assert.equal(blockedWorkflow.ok, false);
    assert.equal(blockedWorkflow.results.length, 0);
    assert.match(blockedWorkflow.error ?? "", /faulted/);

    await assertSessionFaulted(() => app.controller.resume(sessionId));
    const ended = await app.controller.endSession(sessionId, "Fault acknowledged and ended by operator.");
    assert.equal(ended.ok, true);
    assert.equal(ended.session?.status, "ended");
  } finally { await app.cleanup(); }
});
