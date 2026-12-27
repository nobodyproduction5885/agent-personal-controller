const http = require("node:http");

import { AgentAccessBridge } from "../platform/agentAccessBridge";
import { AgentAccessMutationBridge } from "../platform/agentAccessMutationBridge";
import { createBridge } from "../platform/createBridge";
import { MockBridge } from "../platform/mockBridge";
import { loadConfig } from "../core/config";
import { AppError } from "../shared/errors";
import type { AppConfig, AutomationElementSnapshot, TargetWindow } from "../shared/types";
import { assert, test } from "./testHarness";

interface Hit {
  method: string;
  url: string;
  clientId?: string;
  clientSecret?: string;
  idempotencyKey?: string;
  body?: any;
}

interface FakeState {
  mode: "success" | "approval" | "foreground" | "unknown" | "redirect" | "privateError";
  snapshotElementIdsExact: boolean;
  previewDecision: "allow" | "requireConfirmation";
  hits: Hit[];
  snapshotTransform?: (snapshot: any) => void;
  beforePreview?: () => Promise<void>;
}

const readId = "client_apc_read";
const readSecret = "synthetic-read-secret";
const actionId = "client_apc_action";
const actionSecret = "synthetic-action-secret";

function windowsPayload() {
  return [{
    nativeWindowHandle: 1001,
    processId: 4242,
    processName: "mock-planner-aido",
    title: "Mock Planner Aido",
    zOrder: 0,
  }];
}

function actionSnapshot(exact = true) {
  return {
    snapshot: {
      id: "snap_action_exact",
      capturedAtUtc: "2026-09-15T00:00:00.000Z",
      window: {
        elementId: "mock-root",
        title: "Mock Planner Aido",
        processId: 4242,
        processName: "mock-planner-aido",
        nativeWindowHandle: 1001,
      },
      focusedElementId: null,
      elements: [
        {
          id: "mock-title",
          role: "Edit",
          name: "Task title",
          automationId: "task-title",
          className: "MockEdit",
          processId: 4242,
          nativeWindowHandle: 1001,
          runtimeId: [42, 2],
          fingerprint: "title-fingerprint",
          state: { enabled: true, offscreen: false, focused: false, keyboardFocusable: true, password: false, readOnly: false },
          supportedActions: ["setValue"],
        },
        {
          id: exact ? "mock-create" : "replacement-create",
          role: "Button",
          name: "Create task",
          automationId: "create-task",
          className: "MockButton",
          processId: 4242,
          nativeWindowHandle: 1001,
          runtimeId: [42, 3],
          fingerprint: "create-fingerprint",
          state: { enabled: true, offscreen: false, focused: false, keyboardFocusable: false, password: false, readOnly: false },
          supportedActions: ["invoke"],
        },
        {
          id: "mock-list",
          role: "List",
          name: "Tasks",
          automationId: "task-list",
          className: "MockList",
          processId: 4242,
          nativeWindowHandle: 1001,
          runtimeId: [42, 4],
          fingerprint: "list-fingerprint",
          state: { enabled: true, offscreen: false, focused: false, keyboardFocusable: false, password: false, readOnly: false },
          supportedActions: ["scrollForward", "scrollBackward"],
        },
        {
          id: "mock-toggle",
          role: "CheckBox",
          name: "Synthetic toggle",
          automationId: "synthetic-toggle",
          className: "MockCheckBox",
          processId: 4242,
          nativeWindowHandle: 1001,
          runtimeId: [42, 5],
          fingerprint: "toggle-fingerprint",
          state: { enabled: true, offscreen: false, focused: false, keyboardFocusable: true, password: false, readOnly: false, toggleState: "off" },
          supportedActions: ["toggle"],
        },
      ],
      truncated: false,
      maxDepth: 12,
      maxElements: 1200,
      schemaVersion: "1.0",
    },
    diff: null,
  };
}

async function startFake(): Promise<{ url: string; state: FakeState; close(): Promise<void> }> {
  const state: FakeState = { mode: "success", snapshotElementIdsExact: true, previewDecision: "allow", hits: [] };
  const server = http.createServer(async (request: any, response: any) => {
    let text = "";
    for await (const chunk of request) text += String(chunk);
    let body: any = undefined;
    if (text) body = JSON.parse(text);
    const hit: Hit = {
      method: String(request.method ?? "GET"),
      url: String(request.url ?? "/"),
      clientId: request.headers["x-agentaccess-client-id"],
      clientSecret: request.headers["x-agentaccess-client-secret"],
      idempotencyKey: request.headers["idempotency-key"],
      body,
    };
    state.hits.push(hit);
    response.setHeader("Content-Type", "application/json");
    response.setHeader("Cache-Control", "no-store");

    if (state.mode === "redirect" && request.url === "/v1/actions") {
      response.writeHead(302, { Location: `http://127.0.0.1:${(server.address() as any).port}/v1/actions/elsewhere` });
      response.end();
      return;
    }

    if (request.method === "GET" && request.url === "/v1/windows") {
      response.end(JSON.stringify(windowsPayload()));
      return;
    }
    if (request.method === "POST" && request.url === "/v1/snapshots/window/1001") {
      const snapshot = actionSnapshot(state.snapshotElementIdsExact);
      state.snapshotTransform?.(snapshot.snapshot);
      response.end(JSON.stringify(snapshot));
      return;
    }
    if (request.method === "POST" && request.url === "/v1/actions/preview") {
      await state.beforePreview?.();
      response.end(JSON.stringify({
        authorization: { decision: "allow", reasonCode: "GRANT_ALLOWED" },
        policy: { decision: state.previewDecision, risk: "mutating" },
        snapshotFound: true,
        elementFound: true,
        activeRegistrySnapshotId: "snap_action_exact",
      }));
      return;
    }
    if (request.method === "POST" && request.url === "/v1/actions") {
      if (state.mode === "privateError") {
        response.statusCode = 422; response.end(JSON.stringify({ errorCode: "SYNTHETIC_PROVIDER_SECRET", error: "synthetic-private-diagnostic", clientSecret: actionSecret, value: "synthetic-private-value" })); return;
      }
      if (state.mode === "approval") {
        response.statusCode = 202;
        response.end(JSON.stringify({
          errorCode: "OPERATOR_APPROVAL_REQUIRED",
          approval: { approvalId: "approval_synthetic_001" },
        }));
        return;
      }
      if (state.mode === "unknown") {
        response.statusCode = 500;
        response.end(JSON.stringify({ errorCode: "ACTION_OUTCOME_UNKNOWN" }));
        return;
      }
      const action = body?.action ?? {};
      if (state.mode === "foreground") {
        response.statusCode = 422;
        response.end(JSON.stringify({
          result: {
            succeeded: false,
            snapshotId: action.snapshotId,
            elementId: action.elementId,
            action: action.action,
            errorCode: "FOREGROUND_CHANGED",
          },
          postcondition: { evaluated: true, satisfied: false, failedFields: [], errorCode: null },
          verificationErrorCode: "POST_ACTION_CAPTURE_FAILED",
          schemaVersion: "1.0",
        }));
        return;
      }
      response.end(JSON.stringify({
        authorization: { decision: "allow", reasonCode: "GRANT_ALLOWED" },
        policy: { decision: "allow", risk: "mutating" },
        result: {
          succeeded: true,
          snapshotId: action.snapshotId,
          elementId: action.elementId,
          action: action.action,
          errorCode: null,
        },
        postcondition: body?.postcondition
          ? { evaluated: true, satisfied: true, failedFields: [], errorCode: null }
          : { evaluated: false, satisfied: true, failedFields: [], errorCode: null },
        verificationErrorCode: null,
        schemaVersion: "1.0",
      }));
      return;
    }

    response.statusCode = 404;
    response.end(JSON.stringify({ errorCode: "NOT_FOUND", error: "synthetic" }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fake server did not bind TCP.");
  return {
    url: `http://127.0.0.1:${address.port}`,
    state,
    close: async () => await new Promise<void>((resolve, reject) => server.close((error: Error | undefined) => error ? reject(error) : resolve())),
  };
}

function element(id: string, automationId: string, className: string, controlType: string): AutomationElementSnapshot {
  return {
    id,
    name: automationId,
    automationId,
    className,
    controlType,
    controlTypeId: 0,
    bounds: { x: 0, y: 0, width: 100, height: 30 },
    depth: 1,
    enabled: true,
    offscreen: false,
    keyboardFocusable: true,
    hasKeyboardFocus: false,
    isPassword: false,
    patterns: [],
    actionable: true,
  };
}

async function fixture() {
  const fake = await startFake();
  const previous = {
    url: process.env.APC_AGENTACCESS_URL,
    readId: process.env.APC_AGENTACCESS_CLIENT_ID,
    readSecret: process.env.APC_AGENTACCESS_CLIENT_SECRET,
    actionId: process.env.APC_AGENTACCESS_ACTION_CLIENT_ID,
    actionSecret: process.env.APC_AGENTACCESS_ACTION_CLIENT_SECRET,
    mutations: process.env.APC_AGENTACCESS_MUTATIONS,
    readonly: process.env.APC_AGENTACCESS_READONLY,
  };
  process.env.APC_AGENTACCESS_URL = fake.url;
  process.env.APC_AGENTACCESS_CLIENT_ID = readId;
  process.env.APC_AGENTACCESS_CLIENT_SECRET = readSecret;
  process.env.APC_AGENTACCESS_ACTION_CLIENT_ID = actionId;
  process.env.APC_AGENTACCESS_ACTION_CLIENT_SECRET = actionSecret;
  process.env.APC_AGENTACCESS_MUTATIONS = "1";
  delete process.env.APC_AGENTACCESS_READONLY;
  const config = loadConfig() as AppConfig;
  config.bridge.requestTimeoutMs = 1500;
  const readBridge = new AgentAccessBridge(config.bridge, new MockBridge());
  const bridge = new AgentAccessMutationBridge(config.bridge, readBridge);
  await bridge.start();
  const targets = await bridge.listTargets();
  assert.equal(targets.length, 1);
  const target = targets[0]!;
  return {
    fake,
    bridge,
    target,
    cleanup: async () => {
      await bridge.stop();
      await fake.close();
      for (const [key, value] of Object.entries(previous)) {
        const name = ({
          url: "APC_AGENTACCESS_URL",
          readId: "APC_AGENTACCESS_CLIENT_ID",
          readSecret: "APC_AGENTACCESS_CLIENT_SECRET",
          actionId: "APC_AGENTACCESS_ACTION_CLIENT_ID",
          actionSecret: "APC_AGENTACCESS_ACTION_CLIENT_SECRET",
          mutations: "APC_AGENTACCESS_MUTATIONS",
          readonly: "APC_AGENTACCESS_READONLY",
        } as Record<string, string>)[key]!;
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    },
  };
}

function assertError(code: string) {
  return (error: unknown) => error instanceof AppError && error.code === code;
}

test("AgentAccess mutation bridge is explicit and does not change default bridge selection", () => {
  const mutation = process.env.APC_AGENTACCESS_MUTATIONS;
  const readonly = process.env.APC_AGENTACCESS_READONLY;
  const url = process.env.APC_AGENTACCESS_URL;
  try {
    process.env.APC_AGENTACCESS_URL = "http://127.0.0.1:8766";
    delete process.env.APC_AGENTACCESS_MUTATIONS;
    delete process.env.APC_AGENTACCESS_READONLY;
    assert.equal(createBridge({ ...loadConfig().bridge, platform: "mock" }).name, "mock-accessibility-bridge");
    process.env.APC_AGENTACCESS_READONLY = "1";
    assert.equal(createBridge(loadConfig().bridge).name, "agentaccess-secure-read-bridge");
    process.env.APC_AGENTACCESS_MUTATIONS = "1";
    assert.equal(createBridge(loadConfig().bridge).name, "agentaccess-secure-mutation-bridge");
  } finally {
    if (mutation === undefined) delete process.env.APC_AGENTACCESS_MUTATIONS; else process.env.APC_AGENTACCESS_MUTATIONS = mutation;
    if (readonly === undefined) delete process.env.APC_AGENTACCESS_READONLY; else process.env.APC_AGENTACCESS_READONLY = readonly;
    if (url === undefined) delete process.env.APC_AGENTACCESS_URL; else process.env.APC_AGENTACCESS_URL = url;
  }
});

test("AgentAccess mutation bridge requires a separate action credential", async () => {
  const fake = await startFake();
  const previous = process.env.APC_AGENTACCESS_ACTION_CLIENT_SECRET;
  const oldUrl = process.env.APC_AGENTACCESS_URL;
  const oldReadId = process.env.APC_AGENTACCESS_CLIENT_ID;
  const oldReadSecret = process.env.APC_AGENTACCESS_CLIENT_SECRET;
  try {
    process.env.APC_AGENTACCESS_URL = fake.url;
    process.env.APC_AGENTACCESS_CLIENT_ID = readId;
    process.env.APC_AGENTACCESS_CLIENT_SECRET = readSecret;
    delete process.env.APC_AGENTACCESS_ACTION_CLIENT_SECRET;
    const bridge = new AgentAccessMutationBridge(loadConfig().bridge, new AgentAccessBridge(loadConfig().bridge, new MockBridge()));
    await assert.rejects(() => bridge.start(), assertError("AGENTACCESS_ACTION_CREDENTIALS_REQUIRED"));
    assert.equal(fake.state.hits.length, 0);
  } finally {
    if (previous === undefined) delete process.env.APC_AGENTACCESS_ACTION_CLIENT_SECRET; else process.env.APC_AGENTACCESS_ACTION_CLIENT_SECRET = previous;
    if (oldUrl === undefined) delete process.env.APC_AGENTACCESS_URL; else process.env.APC_AGENTACCESS_URL = oldUrl;
    if (oldReadId === undefined) delete process.env.APC_AGENTACCESS_CLIENT_ID; else process.env.APC_AGENTACCESS_CLIENT_ID = oldReadId;
    if (oldReadSecret === undefined) delete process.env.APC_AGENTACCESS_CLIENT_SECRET; else process.env.APC_AGENTACCESS_CLIENT_SECRET = oldReadSecret;
    await fake.close();
  }
});

test("AgentAccess setText uses fresh action snapshot, preview, idempotency and server postcondition", async () => {
  const app = await fixture();
  try {
    const result = await app.bridge.setText(app.target, element("mock-title", "task-title", "MockEdit", "Edit"), "synthetic mutation");
    assert.equal(result.success, true);
    const actionHits = app.fake.state.hits.filter((hit) => hit.url.startsWith("/v1/snapshots/window") || hit.url.startsWith("/v1/actions"));
    assert.deepEqual(actionHits.map((hit) => hit.url), ["/v1/snapshots/window/1001", "/v1/actions/preview", "/v1/actions"]);
    for (const hit of actionHits) {
      assert.equal(hit.clientId, actionId);
      assert.equal(hit.clientSecret, actionSecret);
    }
    const execute = actionHits[2]!;
    assert.match(execute.idempotencyKey ?? "", /^apc_[a-f0-9]{32}$/);
    assert.equal(execute.body.action.action, "setValue");
    assert.equal(execute.body.action.confirmed, true);
    assert.equal(execute.body.postcondition.expectedValue, "synthetic mutation");
    assert.equal(app.fake.state.hits.filter((hit) => hit.url === "/v1/actions").length, 1);
  } finally { await app.cleanup(); }
});

test("AgentAccess action routes use separate credentials from read-only target scope", async () => {
  const app = await fixture();
  try {
    await app.bridge.activate(app.target, element("mock-create", "create-task", "MockButton", "Button"));
    const windowsHits = app.fake.state.hits.filter((hit) => hit.url === "/v1/windows");
    const actionHits = app.fake.state.hits.filter((hit) => hit.url.startsWith("/v1/snapshots/window") || hit.url.startsWith("/v1/actions"));
    assert.ok(windowsHits.length > 0 && actionHits.length === 3);
    assert.ok(windowsHits.every((hit) => hit.clientId === readId && hit.clientSecret === readSecret));
    assert.ok(actionHits.every((hit) => hit.clientId === actionId && hit.clientSecret === actionSecret));
  } finally { await app.cleanup(); }
});

test("AgentAccess activate and scroll map only deterministic advertised semantic actions", async () => {
  const app = await fixture();
  try {
    await app.bridge.activate(app.target, element("mock-create", "create-task", "MockButton", "Button"));
    await app.bridge.scroll(app.target, element("mock-list", "task-list", "MockList", "List"), "up", "small");
    const actions = app.fake.state.hits.filter((hit) => hit.url === "/v1/actions").map((hit) => hit.body.action.action);
    assert.deepEqual(actions, ["invoke", "scrollBackward"]);
  } finally { await app.cleanup(); }
});

test("AgentAccess action capture fails closed when the selected element cannot be rebound exactly", async () => {
  const app = await fixture();
  try {
    app.fake.state.snapshotElementIdsExact = false;
    await assert.rejects(
      () => app.bridge.activate(app.target, element("mock-create", "create-task", "MockButton", "Button")),
      assertError("AGENTACCESS_ACTION_TARGET_STALE"),
    );
    assert.equal(app.fake.state.hits.some((hit) => hit.url === "/v1/actions/preview"), false);
    assert.equal(app.fake.state.hits.some((hit) => hit.url === "/v1/actions"), false);
  } finally { await app.cleanup(); }
});

test("AgentAccess preview rejection stops before action execution", async () => {
  const app = await fixture();
  try {
    app.fake.state.previewDecision = "requireConfirmation";
    await assert.rejects(
      () => app.bridge.activate(app.target, element("mock-create", "create-task", "MockButton", "Button")),
      assertError("AGENTACCESS_ACTION_PREVIEW_REJECTED"),
    );
    assert.equal(app.fake.state.hits.filter((hit) => hit.url === "/v1/actions").length, 0);
  } finally { await app.cleanup(); }
});

test("AgentAccess operator approval is surfaced and never self-decided by APC", async () => {
  const app = await fixture();
  try {
    app.fake.state.mode = "approval";
    await assert.rejects(
      () => app.bridge.activate(app.target, element("mock-create", "create-task", "MockButton", "Button")),
      (error: unknown) => {
        assert.ok(error instanceof AppError);
        if (!(error instanceof AppError)) return false;
        assert.equal(error.code, "OPERATOR_APPROVAL_REQUIRED");
        assert.equal(error.details?.approvalId, "approval_synthetic_001");
        assert.match(String(error.details?.idempotencyKeySha256 ?? ""), /^[a-f0-9]{64}$/);
        return true;
      },
    );
    assert.equal(app.fake.state.hits.filter((hit) => hit.url.includes("approvals") || hit.url.includes("decision")).length, 0);
  } finally { await app.cleanup(); }
});

test("AgentAccess foreground and unknown outcomes retain conservative safety fault metadata", async () => {
  for (const [mode, expected] of [["foreground", "FOREGROUND_CHANGED"], ["unknown", "ACTION_OUTCOME_UNKNOWN"]] as const) {
    const app = await fixture();
    try {
      app.fake.state.mode = mode;
      await assert.rejects(
        () => app.bridge.activate(app.target, element("mock-create", "create-task", "MockButton", "Button")),
        (error: unknown) => {
          assert.ok(error instanceof AppError);
          if (!(error instanceof AppError)) return false;
          assert.equal(error.code, expected);
          const bridge = error.details?.bridgeDetails as Record<string, unknown>;
          assert.equal(bridge.actionMayHaveCompleted, true);
          assert.equal(bridge.mutationOutcomeUncertain, true);
          return true;
        },
      );
    } finally { await app.cleanup(); }
  }
});

test("AgentAccess action redirect is blocked without following credentials", async () => {
  const app = await fixture();
  try {
    app.fake.state.mode = "redirect";
    await assert.rejects(
      () => app.bridge.activate(app.target, element("mock-create", "create-task", "MockButton", "Button")),
      assertError("ACTION_OUTCOME_UNKNOWN"),
    );
    assert.equal(app.fake.state.hits.filter((hit) => hit.url === "/v1/actions/elsewhere").length, 0);
  } finally { await app.cleanup(); }
});


test("AgentAccess activation covers Toggle, Select and ExpandCollapse before selectable tree activation", async () => {
  for (const row of [
    { actions: ["toggle"], state: { toggleState: "off" }, expected: "toggle", post: { expectedToggleState: "on" } },
    { actions: ["toggle"], state: { toggleState: "on" }, expected: "toggle", post: { expectedToggleState: "off" } },
    { actions: ["select"], state: { selected: false }, expected: "select", post: { expectedSelected: true } },
    { actions: ["select", "expand", "collapse"], state: { expandCollapseState: "collapsed" }, expected: "expand", post: { expectedExpandCollapseState: "expanded" } },
    { actions: ["select", "expand", "collapse"], state: { expandCollapseState: "expanded" }, expected: "collapse", post: { expectedExpandCollapseState: "collapsed" } },
  ]) {
    const app = await fixture();
    try {
      app.fake.state.snapshotTransform = snapshot => {
        const selected = snapshot.elements[1];
        selected.supportedActions = row.actions;
        Object.assign(selected.state, row.state);
      };
      await app.bridge.activate(app.target, element("mock-create", "create-task", "MockButton", "Button"));
      const hit = app.fake.state.hits.find(hit => hit.url === "/v1/actions")!;
      assert.equal(hit.body.action.action, row.expected);
      assert.deepEqual(hit.body.postcondition, row.post);
    } finally { await app.cleanup(); }
  }
});

test("AgentAccess rejects Focus and translates both scroll directions without native fallback", async () => {
  const app = await fixture();
  try {
    app.fake.state.snapshotTransform = snapshot => { snapshot.elements[1].supportedActions = ["focus"]; };
    await assert.rejects(() => app.bridge.activate(app.target, element("mock-create", "create-task", "MockButton", "Button")), assertError("AGENTACCESS_ACTION_UNSUPPORTED"));
    assert.equal(app.fake.state.hits.some(hit => hit.url.startsWith("/v1/actions")), false);
    await app.bridge.scroll(app.target, element("mock-list", "task-list", "MockList", "List"), "down", "small");
    await app.bridge.scroll(app.target, element("mock-list", "task-list", "MockList", "List"), "up", "small");
    assert.deepEqual(app.fake.state.hits.filter(hit => hit.url === "/v1/actions").map(hit => hit.body.action.action), ["scrollForward", "scrollBackward"]);
  } finally { await app.cleanup(); }
});

test("AgentAccess registry transactions are serialized and authority is checked after preview", async () => {
  const app = await fixture();
  try {
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    let active = true;
    app.fake.state.beforePreview = async () => { entered(); await gate; };
    const selected = element("mock-create", "create-task", "MockButton", "Button");
    const guard = () => { if (!active) throw new AppError("SESSION_AUTHORITY_CHANGED", "Synthetic authority changed.", 409); };
    const first = (app.bridge.activate as any)(app.target, selected, guard);
    await started;
    const second = (app.bridge.activate as any)(app.target, selected, guard);
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(app.fake.state.hits.filter(hit => hit.url.startsWith("/v1/snapshots/window")).length, 1);
    active = false; release();
    const results = await Promise.allSettled([first, second]);
    assert.ok(results.every(result => result.status === "rejected"));
    assert.equal(app.fake.state.hits.filter(hit => hit.url === "/v1/actions").length, 0);
  } finally { await app.cleanup(); }
});

test("AgentAccess does not accept read credentials as an action credential", async () => {
  const app = await fixture();
  try {
    process.env.APC_AGENTACCESS_ACTION_CLIENT_ID = readId;
    process.env.APC_AGENTACCESS_ACTION_CLIENT_SECRET = readSecret;
    const count = app.fake.state.hits.length;
    await assert.rejects(() => app.bridge.activate(app.target, element("mock-create", "create-task", "MockButton", "Button")), assertError("AGENTACCESS_ACTION_CREDENTIALS_REQUIRED"));
    assert.equal(app.fake.state.hits.length, count);
  } finally { await app.cleanup(); }
});

test("AgentAccess successful correlation never contains the raw idempotency key or action value", async () => {
  const app = await fixture();
  try {
    const result = await app.bridge.setText(app.target, element("mock-title", "task-title", "MockEdit", "Edit"), "private-synthetic-value");
    const hit = app.fake.state.hits.find(hit => hit.url === "/v1/actions")!;
    assert.ok(!JSON.stringify(result).includes(hit.idempotencyKey!));
    assert.ok(!JSON.stringify(result).includes("private-synthetic-value"));
    assert.match(result.details?.idempotencyKeySha256, /^[a-f0-9]{64}$/);
  } finally { await app.cleanup(); }
});


test("AgentAccess rejects every stale selected identity field before preview or execution", async () => {
  for (const patch of [{ processId: 9 }, { nativeWindowHandle: 9 }, { automationId: "replacement" }, { className: "replacement" },
    { role: "replacement" }, { runtimeId: [] }, { fingerprint: "" }, { supportedActions: null }]) {
    const app = await fixture();
    try {
      app.fake.state.snapshotTransform = snapshot => Object.assign(snapshot.elements[1], patch);
      await assert.rejects(() => app.bridge.activate(app.target, element("mock-create", "create-task", "MockButton", "Button")), assertError("AGENTACCESS_ACTION_TARGET_STALE"));
      assert.equal(app.fake.state.hits.some(hit => hit.url.startsWith("/v1/actions")), false);
    } finally { await app.cleanup(); }
  }
});

test("AgentAccess provider error payloads, values and secrets cannot escape mutation failures", async () => {
  const app = await fixture();
  try {
    app.fake.state.mode = "privateError";
    await assert.rejects(() => app.bridge.activate(app.target, element("mock-create", "create-task", "MockButton", "Button")), (error: unknown) => {
      assert.ok(error instanceof AppError); if (!(error instanceof AppError)) return false;
      assert.equal(error.code, "ACTION_OUTCOME_UNKNOWN");
      assert.doesNotMatch(error.message + JSON.stringify(error.details), /SYNTHETIC_PROVIDER_SECRET|synthetic-private|synthetic-action-secret/);
      return true;
    });
  } finally { await app.cleanup(); }
});
