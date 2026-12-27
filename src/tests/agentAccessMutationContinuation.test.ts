const http = require("node:http");

import { AgentAccessBridge } from "../platform/agentAccessBridge";
import { AgentAccessMutationBridge } from "../platform/agentAccessMutationBridge";
import { MockBridge } from "../platform/mockBridge";
import { loadConfig } from "../core/config";
import { AppError } from "../shared/errors";
import type { AutomationElementSnapshot } from "../shared/types";
import { assert, test } from "./testHarness";

const readId = "client_read_continuation";
const readSecret = "synthetic-read-continuation";
const actionId = "client_action_continuation";
const actionSecret = "synthetic-action-continuation";

function selectedButton(): AutomationElementSnapshot {
  return {
    id: "mock-create",
    name: "Create task",
    automationId: "create-task",
    className: "MockButton",
    controlType: "Button",
    controlTypeId: 0,
    bounds: { x: 0, y: 0, width: 100, height: 30 },
    depth: 1,
    enabled: true,
    offscreen: false,
    keyboardFocusable: false,
    hasKeyboardFocus: false,
    isPassword: false,
    patterns: ["Invoke"],
    actionable: true,
  };
}

async function continuationFixture(mode: "approval" | "unknown") {
  const state = {
    mode,
    snapshotCaptures: 0,
    previewCalls: 0,
    actionCalls: 0,
    providerDispatches: 0,
    idempotencyKeys: [] as string[],
    approvalIds: [] as Array<string | undefined>,
    replayKey: undefined as string | undefined,
    failureStatus: 500,
    faultedDiscovery: false,
  };
  const server = http.createServer(async (request: any, response: any) => {
    let raw = "";
    for await (const chunk of request) raw += String(chunk);
    const body = raw ? JSON.parse(raw) : undefined;
    response.setHeader("Content-Type", "application/json");
    response.setHeader("Cache-Control", "no-store");

    if (request.method === "GET" && request.url === "/v1/windows") {
      if (state.faultedDiscovery && state.providerDispatches > 0) { response.statusCode = 500; response.end(JSON.stringify({ errorCode: "PROVIDER_FAULTED" })); return; }
      response.end(JSON.stringify([{ nativeWindowHandle: 1001, processId: 4242, processName: "mock-planner-aido", title: "Mock Planner Aido" }]));
      return;
    }
    if (request.method === "POST" && request.url === "/v1/snapshots/window/1001") {
      state.snapshotCaptures += 1;
      response.end(JSON.stringify({ snapshot: {
        id: `snap_continuation_${state.snapshotCaptures}`,
        capturedAtUtc: "2026-09-15T00:00:00.000Z",
        window: { elementId: "mock-root", title: "Mock Planner Aido", processId: 4242, processName: "mock-planner-aido", nativeWindowHandle: 1001 },
        focusedElementId: null,
        elements: [{
          id: "mock-create", role: "Button", name: "Create task", automationId: "create-task", className: "MockButton",
          processId: 4242, nativeWindowHandle: 1001, runtimeId: [42, 9], fingerprint: "continuation-fingerprint",
          state: { enabled: true, offscreen: false, focused: false, keyboardFocusable: false, password: false, readOnly: false },
          supportedActions: ["invoke", "setValue"],
        }],
        truncated: false, maxDepth: 12, maxElements: 1200, schemaVersion: "1.0",
      } }));
      return;
    }
    if (request.method === "POST" && request.url === "/v1/actions/preview") {
      state.previewCalls += 1;
      response.end(JSON.stringify({
        authorization: { decision: "allow" }, policy: { decision: "allow", risk: "mutating" },
        snapshotFound: true, elementFound: true, activeRegistrySnapshotId: body?.action?.snapshotId,
      }));
      return;
    }
    if (request.method === "POST" && request.url === "/v1/actions") {
      state.actionCalls += 1;
      const key = String(request.headers["idempotency-key"] ?? "");
      state.idempotencyKeys.push(key);
      state.approvalIds.push(body?.approvalId);

      if (state.mode === "approval" && !body?.approvalId) {
        response.statusCode = 202;
        response.end(JSON.stringify({ errorCode: "OPERATOR_APPROVAL_REQUIRED", approval: { approvalId: "approval_continuation" } }));
        return;
      }
      if (state.mode === "approval") {
        assert.equal(body.approvalId, "approval_continuation");
        state.providerDispatches += 1;
        const action = body.action;
        response.end(JSON.stringify({
          authorization: { decision: "allow" }, policy: { decision: "allow", risk: "mutating" },
          result: { succeeded: true, snapshotId: action.snapshotId, elementId: action.elementId, action: action.action, errorCode: null },
          postcondition: { evaluated: false, satisfied: true, failedFields: [], errorCode: null },
          verificationErrorCode: null, schemaVersion: "1.0",
        }));
        return;
      }

      if (!state.replayKey) {
        state.replayKey = key;
        state.providerDispatches += 1;
      } else if (key !== state.replayKey) {
        // A different key represents a blind redispatch attempt, not protected replay.
        state.providerDispatches += 1;
      }
      response.statusCode = state.failureStatus;
      response.end(JSON.stringify({ errorCode: state.failureStatus === 403 ? "AUTHORIZATION_DENIED" : "ACTION_OUTCOME_UNKNOWN" }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ errorCode: "NOT_FOUND" }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Continuation server did not bind TCP.");

  const previous = {
    url: process.env.APC_AGENTACCESS_URL,
    readId: process.env.APC_AGENTACCESS_CLIENT_ID,
    readSecret: process.env.APC_AGENTACCESS_CLIENT_SECRET,
    actionId: process.env.APC_AGENTACCESS_ACTION_CLIENT_ID,
    actionSecret: process.env.APC_AGENTACCESS_ACTION_CLIENT_SECRET,
  };
  process.env.APC_AGENTACCESS_URL = `http://127.0.0.1:${address.port}`;
  process.env.APC_AGENTACCESS_CLIENT_ID = readId;
  process.env.APC_AGENTACCESS_CLIENT_SECRET = readSecret;
  process.env.APC_AGENTACCESS_ACTION_CLIENT_ID = actionId;
  process.env.APC_AGENTACCESS_ACTION_CLIENT_SECRET = actionSecret;

  const config = loadConfig();
  const readBridge = new AgentAccessBridge(config.bridge, new MockBridge());
  const bridge = new AgentAccessMutationBridge(config.bridge, readBridge);
  await bridge.start();
  const target = (await bridge.listTargets())[0]!;
  return {
    state,
    bridge,
    target,
    cleanup: async () => {
      await bridge.stop();
      await new Promise<void>((resolve, reject) => server.close((error: Error | undefined) => error ? reject(error) : resolve()));
      const names: Record<string, string> = {
        url: "APC_AGENTACCESS_URL", readId: "APC_AGENTACCESS_CLIENT_ID", readSecret: "APC_AGENTACCESS_CLIENT_SECRET",
        actionId: "APC_AGENTACCESS_ACTION_CLIENT_ID", actionSecret: "APC_AGENTACCESS_ACTION_CLIENT_SECRET",
      };
      for (const [key, value] of Object.entries(previous)) {
        const name = names[key]!;
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    },
  };
}

test("AgentAccess operator approval retry reuses the original snapshot and idempotency identity", async () => {
  const app = await continuationFixture("approval");
  try {
    const button = selectedButton();
    await assert.rejects(() => app.bridge.activate(app.target, button), (error: unknown) => {
      assert.ok(error instanceof AppError);
      if (!(error instanceof AppError)) return false;
      assert.equal(error.code, "OPERATOR_APPROVAL_REQUIRED");
      assert.equal(error.details?.approvalId, "approval_continuation");
      return true;
    });
    const result = await app.bridge.activate(app.target, button);
    assert.equal(result.success, true);
    assert.equal(app.state.snapshotCaptures, 1);
    assert.equal(app.state.actionCalls, 2);
    assert.equal(app.state.idempotencyKeys[0], app.state.idempotencyKeys[1]);
    assert.deepEqual(app.state.approvalIds, [undefined, "approval_continuation"]);
    assert.equal(app.state.providerDispatches, 1);
    assert.equal(app.state.previewCalls, 2);
  } finally { await app.cleanup(); }
});

test("AgentAccess unknown-outcome reconciliation reuses the same key and never redispatches", async () => {
  const app = await continuationFixture("unknown");
  try {
    const button = selectedButton();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await assert.rejects(() => app.bridge.activate(app.target, button), (error: unknown) => {
        assert.ok(error instanceof AppError);
        return error instanceof AppError && error.code === "ACTION_OUTCOME_UNKNOWN";
      });
    }
    assert.equal(app.state.snapshotCaptures, 1);
    assert.equal(app.state.actionCalls, 2);
    assert.equal(app.state.idempotencyKeys[0], app.state.idempotencyKeys[1]);
    assert.equal(app.state.providerDispatches, 1);
    assert.equal(app.state.previewCalls, 1, "same-key reconciliation must skip stale action-registry preview");
  } finally { await app.cleanup(); }
});

test("AgentAccess unresolved reconciliation never ages into a fresh-key redispatch", async () => {
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  const app = await continuationFixture("unknown");
  try {
    const button = selectedButton();
    await assert.rejects(() => app.bridge.activate(app.target, button), (error: unknown) =>
      error instanceof AppError && error.code === "ACTION_OUTCOME_UNKNOWN");

    // Advance beyond the ordinary approval-continuation TTL. An unresolved
    // mutation outcome must remain pinned to its original idempotency identity.
    now += 10 * 60_000;
    await assert.rejects(() => app.bridge.activate(app.target, button), (error: unknown) =>
      error instanceof AppError && error.code === "ACTION_OUTCOME_UNKNOWN");

    assert.equal(app.state.snapshotCaptures, 1);
    assert.equal(app.state.idempotencyKeys[0], app.state.idempotencyKeys[1]);
    assert.equal(app.state.providerDispatches, 1);
    assert.equal(app.state.previewCalls, 1);
  } finally {
    Date.now = realNow;
    await app.cleanup();
  }
});


test("AgentAccess reconciliation remains pinned after a rejected replay", async () => {
  const app = await continuationFixture("unknown");
  try {
    const button = selectedButton();
    await assert.rejects(() => app.bridge.activate(app.target, button));
    app.state.failureStatus = 403;
    await assert.rejects(() => app.bridge.activate(app.target, button));
    app.state.failureStatus = 500;
    await assert.rejects(() => app.bridge.activate(app.target, button));
    assert.equal(app.state.snapshotCaptures, 1);
    assert.equal(new Set(app.state.idempotencyKeys).size, 1);
    assert.equal(app.state.providerDispatches, 1);
    assert.equal(app.state.previewCalls, 1);
  } finally { await app.cleanup(); }
});

test("AgentAccess pending capacity fails closed without evicting unknown outcomes", async () => {
  const app = await continuationFixture("unknown");
  try {
    const button = selectedButton();
    for (let index = 0; index < 64; index++) {
      await assert.rejects(() => app.bridge.setText(app.target, button, "synthetic-" + index));
    }
    assert.equal(app.state.snapshotCaptures, 64);
    assert.equal(new Set(app.state.idempotencyKeys).size, 64);
    await assert.rejects(() => app.bridge.setText(app.target, button, "synthetic-overflow"),
      (error: unknown) => error instanceof AppError && error.code === "AGENTACCESS_RECONCILIATION_CAPACITY_EXHAUSTED");
    assert.equal(app.state.snapshotCaptures, 64);
    const key = app.state.idempotencyKeys[0];
    await assert.rejects(() => app.bridge.setText(app.target, button, "synthetic-0"));
    assert.equal(app.state.idempotencyKeys.at(-1), key);
    assert.equal(app.state.providerDispatches, 64);
  } finally { await app.cleanup(); }
});


test("AgentAccess reconciliation cannot switch action credentials or downgrade into an approval wait", async () => {
  const app = await continuationFixture("unknown");
  try {
    const button = selectedButton();
    await assert.rejects(() => app.bridge.activate(app.target, button));
    const priorSecret = process.env.APC_AGENTACCESS_ACTION_CLIENT_SECRET;
    process.env.APC_AGENTACCESS_ACTION_CLIENT_SECRET = "synthetic-different-client-secret";
    await assert.rejects(() => app.bridge.activate(app.target, button), (error: unknown) =>
      error instanceof AppError && error.code === "AGENTACCESS_ACTION_CONNECTION_CHANGED");
    process.env.APC_AGENTACCESS_ACTION_CLIENT_SECRET = priorSecret;
    app.state.mode = "approval";
    await assert.rejects(() => app.bridge.activate(app.target, button), (error: unknown) =>
      error instanceof AppError && error.code === "ACTION_OUTCOME_UNKNOWN");
    app.state.mode = "unknown";
    await assert.rejects(() => app.bridge.activate(app.target, button));
    assert.equal(app.state.snapshotCaptures, 1);
    assert.equal(new Set(app.state.idempotencyKeys).size, 1);
    assert.equal(app.state.providerDispatches, 1);
    assert.equal(app.state.previewCalls, 1);
  } finally { await app.cleanup(); }
});


test("AgentAccess protected replay remains reachable when its provider discovery is faulted", async () => {
  const app = await continuationFixture("unknown");
  try {
    app.state.faultedDiscovery = true;
    for (let attempt = 0; attempt < 2; attempt++)
      await assert.rejects(() => app.bridge.activate(app.target, selectedButton()), (error: unknown) =>
        error instanceof AppError && error.code === "ACTION_OUTCOME_UNKNOWN");
    assert.equal(app.state.actionCalls, 2); assert.equal(app.state.snapshotCaptures, 1);
    assert.equal(app.state.previewCalls, 1); assert.equal(app.state.providerDispatches, 1);
    assert.equal(new Set(app.state.idempotencyKeys).size, 1);
  } finally { await app.cleanup(); }
});
