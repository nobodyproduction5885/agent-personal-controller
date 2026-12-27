const http = require("node:http");

import { AgentAccessBridge } from "../platform/agentAccessBridge";
import { createBridge } from "../platform/createBridge";
import { MockBridge } from "../platform/mockBridge";
import { loadConfig } from "../core/config";
import { AppError } from "../shared/errors";
import type {
  AppConfig,
  AutomationElementSnapshot,
  BridgeActionResult,
  ScrollDirection,
  TargetWindow,
} from "../shared/types";
import { assert, test } from "./testHarness";

interface RequestHit {
  method: string;
  url: string;
  clientId?: string;
  clientSecret?: string;
  body?: any;
}


interface ObservationFixture {
  missingLatest: number;
  latestStatus: number;
  stopFailures: number;
  failRefresh: boolean;
  startHandle: number;
  startState: string;
  startId?: string;
  malformedLatest: boolean;
  malformedStart: boolean;
  onStart?: () => void;
  onLatest?: () => Promise<void>;
  latestRedirect?: string;
  live: Set<string>;
}

interface FakeAgentAccess {
  observation: ObservationFixture;
  url: string;
  hits: RequestHit[];
  mismatchSnapshot: boolean;
  denyWindows: boolean;
  responseStyle: "normal" | "invalid" | "stall";
  windows: unknown;
  snapshot: ReturnType<typeof snapshotPayload>;
  errorCode: string;
  redirectUrl: string | undefined;
  close(): Promise<void>;
}

const testClientId = "client_apc_readonly_test";
const testSecret = "apc-agentaccess-secret-must-not-leak";

function windowsPayload() {
  return [{
    nativeWindowHandle: 1001,
    processId: 4242,
    processName: "mock-planner-aido",
    title: "Mock Planner Aido",
    zOrder: 0,
  }];
}

function snapshotPayload(mismatch = false) {
  return {
    snapshot: {
      id: "snap_apc_contract_test",
      capturedAtUtc: "2026-09-08T00:00:00.000Z",
      window: {
        elementId: "ui_root",
        title: "Mock Planner Aido",
        processId: mismatch ? 9999 : 4242,
        processName: mismatch ? "replacement-process" : "mock-planner-aido",
        nativeWindowHandle: mismatch ? 2002 : 1001,
      },
      focusedElementId: null,
      elements: [
        {
          id: "ui_root",
          parentId: null,
          role: "Window",
          name: "Mock Planner Aido",
          value: null,
          automationId: "root",
          className: "MockWindow",
          frameworkId: "Mock",
          localizedControlType: "window",
          bounds: { x: 100, y: 100, width: 900, height: 650 },
          state: {
            enabled: true,
            offscreen: false,
            focused: false,
            keyboardFocusable: false,
            password: false,
            readOnly: false,
          },
          supportedPatterns: [],
          supportedActions: [],
          children: ["ui_title", "ui_secret"],
          depth: 0,
          processId: 4242,
          nativeWindowHandle: 1001,
          runtimeId: [42, 1],
          fingerprint: "root-fingerprint",
        },
        {
          id: "ui_title",
          parentId: "ui_root",
          role: "Edit",
          name: "Task title",
          value: "synthetic value",
          automationId: "task-title",
          className: "MockEdit",
          frameworkId: "Mock",
          localizedControlType: "edit",
          bounds: { x: 130, y: 255, width: 470, height: 42 },
          state: {
            enabled: true,
            offscreen: false,
            focused: false,
            keyboardFocusable: true,
            password: false,
            readOnly: false,
          },
          supportedPatterns: ["ValuePatternIdentifiers.Pattern"],
          supportedActions: ["setValue"],
          children: [],
          depth: 1,
          processId: 4242,
          nativeWindowHandle: 1001,
          runtimeId: [42, 2],
          fingerprint: "title-fingerprint",
        },
        {
          id: "ui_secret",
          parentId: "ui_root",
          role: "Edit",
          name: "Password",
          value: "provider-secret-value",
          automationId: "password",
          className: "MockEdit",
          frameworkId: "Mock",
          localizedControlType: "edit",
          bounds: { x: 130, y: 310, width: 470, height: 42 },
          state: {
            enabled: true,
            offscreen: false,
            focused: false,
            keyboardFocusable: true,
            password: true,
            readOnly: false,
          },
          supportedPatterns: ["ValuePatternIdentifiers.Pattern"],
          supportedActions: ["setValue"],
          children: [],
          depth: 1,
          processId: 4242,
          nativeWindowHandle: 1001,
          runtimeId: [42, 3],
          fingerprint: "secret-fingerprint",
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

async function startFakeAgentAccess(): Promise<FakeAgentAccess> {
  const hits: RequestHit[] = [];
  const state = { mismatchSnapshot: false, denyWindows: false, windows: windowsPayload() as unknown,
    responseStyle: "normal" as "normal" | "invalid" | "stall", snapshot: snapshotPayload(), errorCode: "AUTHORIZATION_DENIED", redirectUrl: undefined as string | undefined };
  const observation: ObservationFixture = { missingLatest: 0, latestStatus: 200, stopFailures: 0,
    failRefresh: false, startHandle: 1001, startState: "running", malformedLatest: false, malformedStart: false, live: new Set() };
  let nextSession = 0;
  const server = http.createServer(async (request: any, response: any) => {
    let bodyText = "";
    for await (const chunk of request) bodyText += chunk;
    const body = bodyText ? JSON.parse(bodyText) : undefined;
    hits.push({
      method: String(request.method ?? "GET"),
      url: String(request.url ?? "/"),
      clientId: request.headers["x-agentaccess-client-id"],
      clientSecret: request.headers["x-agentaccess-client-secret"],
      body,
    });
    response.setHeader("Content-Type", "application/json");
    if (state.responseStyle !== "normal") {
      response.write(testSecret);
      if (state.responseStyle === "invalid") response.end();
      return;
    }
    response.setHeader("Cache-Control", "no-store");
    if (request.method === "GET" && request.url === "/v1/windows") {
      if (state.redirectUrl) {
        response.writeHead(302, { Location: state.redirectUrl }); response.end(); return;
      }
      if (state.denyWindows) {
        response.statusCode = 403;
        response.end(JSON.stringify({
          errorCode: state.errorCode,
          error: `private upstream detail ${testSecret}`,
        }));
        return;
      }
      response.statusCode = 200;
      response.end(JSON.stringify(state.windows));
      return;
    }
    if (request.method === "POST" && request.url === "/v1/observations") {
      if (body?.nativeWindowHandle !== 1001 || body?.schemaVersion !== "1.1") {
        response.statusCode = 400; response.end(JSON.stringify({ error: "exact handle required" })); return;
      }
      const sessionId = observation.startId ?? ("obs_" + (++nextSession).toString(16).padStart(32, "0"));
      observation.live.add(sessionId);
      observation.onStart?.();
      response.statusCode = 201;
      response.setHeader("Location", "/v1/observations/" + sessionId);
      if (observation.malformedStart) { response.end(testSecret); return; }
      response.end(JSON.stringify({ sessionId, nativeWindowHandle: observation.startHandle,
        state: observation.startState, latestSnapshotId: "snap_apc_contract_test", schemaVersion: "1.1" }));
      return;
    }
    const sessionRoute = /^\/v1\/observations\/(obs_[a-f0-9]{32})(\/snapshots\/latest|\/refresh)?$/.exec(request.url ?? "");
    if (sessionRoute && observation.live.has(sessionRoute[1]!)) {
      const sessionId = sessionRoute[1]!;
      if (request.method === "DELETE" && !sessionRoute[2]) {
        if (observation.stopFailures > 0) {
          observation.stopFailures--; response.statusCode = 503;
          response.end(JSON.stringify({ error: testSecret })); return;
        }
        observation.live.delete(sessionId);
        response.end(JSON.stringify({ sessionId, nativeWindowHandle: 1001, state: "stopped", schemaVersion: "1.1" }));
        return;
      }
      if (request.method === "POST" && sessionRoute[2] === "/refresh") {
        response.statusCode = observation.failRefresh ? 409 : 202;
        response.end(JSON.stringify(observation.failRefresh ? { error: testSecret } : { sessionId, accepted: true }));
        return;
      }
      if (request.method === "GET" && sessionRoute[2] === "/snapshots/latest") {
        await observation.onLatest?.();
        if (observation.latestRedirect) {
          response.writeHead(302, { Location: observation.latestRedirect }); response.end(); return;
        }
        if (observation.latestStatus !== 200 || observation.missingLatest > 0) {
          response.statusCode = observation.latestStatus === 200 ? 404 : observation.latestStatus;
          observation.missingLatest--;
          response.end(JSON.stringify({ error: testSecret })); return;
        }
        response.end(JSON.stringify(observation.malformedLatest ? { error: testSecret } :
          (state.mismatchSnapshot ? snapshotPayload(true) : state.snapshot).snapshot));
        return;
      }
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ errorCode: "NOT_FOUND", error: "not found" }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fake AgentAccess server did not expose a TCP port.");
  return {
    url: `http://127.0.0.1:${address.port}`,
    hits,
    observation,
    get mismatchSnapshot() { return state.mismatchSnapshot; },
    set mismatchSnapshot(value: boolean) { state.mismatchSnapshot = value; },
    get denyWindows() { return state.denyWindows; },
    set denyWindows(value: boolean) { state.denyWindows = value; },
    get responseStyle() { return state.responseStyle; },
    set responseStyle(value: "normal" | "invalid" | "stall") { state.responseStyle = value; },
    get windows() { return state.windows; },
    set windows(value: unknown) { state.windows = value; },
    get snapshot() { return state.snapshot; },
    set snapshot(value: ReturnType<typeof snapshotPayload>) { state.snapshot = value; },
    get errorCode() { return state.errorCode; },
    set errorCode(value: string) { state.errorCode = value; },
    get redirectUrl() { return state.redirectUrl; },
    set redirectUrl(value: string | undefined) { state.redirectUrl = value; },
    close: async () => await new Promise<void>((resolve, reject) => server.close((error: Error | undefined) => error ? reject(error) : resolve())),
  };
}

class CountingCaptureBridge extends MockBridge {
  public mutationCount = 0;
  public captureCount = 0;
  public replacement: Partial<TargetWindow> | undefined;
  public replaceOnCapture = false;
  public override async listTargets(): Promise<TargetWindow[]> {
    return (await super.listTargets()).map((target) => ({ ...target, ...this.replacement }));
  }

  public override async capture(...args: Parameters<MockBridge["capture"]>) {
    this.captureCount += 1;
    if (this.replaceOnCapture) this.replacement = { processId: 9999 };
    return await super.capture(...args);
  }

  public override async activate(target: TargetWindow, element: AutomationElementSnapshot): Promise<BridgeActionResult> {
    this.mutationCount += 1;
    return await super.activate(target, element);
  }

  public override async setText(target: TargetWindow, element: AutomationElementSnapshot, text: string): Promise<BridgeActionResult> {
    this.mutationCount += 1;
    return await super.setText(target, element, text);
  }

  public override async scroll(
    target: TargetWindow,
    element: AutomationElementSnapshot,
    direction: ScrollDirection,
    amount: "small" | "large",
  ): Promise<BridgeActionResult> {
    this.mutationCount += 1;
    return await super.scroll(target, element, direction, amount);
  }
}

async function fixture(): Promise<{
  server: FakeAgentAccess;
  bridge: AgentAccessBridge;
  captureBridge: CountingCaptureBridge;
  config: AppConfig;
  cleanup(): Promise<void>;
}> {
  const server = await startFakeAgentAccess();
  const previous = {
    url: process.env.APC_AGENTACCESS_URL,
    id: process.env.APC_AGENTACCESS_CLIENT_ID,
    secret: process.env.APC_AGENTACCESS_CLIENT_SECRET,
  };
  process.env.APC_AGENTACCESS_URL = server.url;
  process.env.APC_AGENTACCESS_CLIENT_ID = testClientId;
  process.env.APC_AGENTACCESS_CLIENT_SECRET = testSecret;
  const config = loadConfig() as AppConfig;
  config.bridge.requestTimeoutMs = 2_000;
  const captureBridge = new CountingCaptureBridge();
  const bridge = new AgentAccessBridge(config.bridge, captureBridge);
  await bridge.start();
  return {
    server,
    bridge,
    captureBridge,
    config,
    cleanup: async () => {
      await bridge.stop();
      await server.close();
      assert.equal(server.hits.filter((hit) => /^\/v1\/(?:snapshots\/window|actions)/.test(hit.url)).length, 0);
      if (previous.url === undefined) delete process.env.APC_AGENTACCESS_URL; else process.env.APC_AGENTACCESS_URL = previous.url;
      if (previous.id === undefined) delete process.env.APC_AGENTACCESS_CLIENT_ID; else process.env.APC_AGENTACCESS_CLIENT_ID = previous.id;
      if (previous.secret === undefined) delete process.env.APC_AGENTACCESS_CLIENT_SECRET; else process.env.APC_AGENTACCESS_CLIENT_SECRET = previous.secret;
    },
  };
}

test("AgentAccess read-only bridge sends credentials only in headers and filters target scope", async () => {
  const app = await fixture();
  try {
    const targets = await app.bridge.listTargets();
    assert.equal(targets.length, 1);
    assert.equal(targets[0]?.hwnd, "1001");
    assert.equal(targets[0]?.processId, 4242);
    assert.equal(targets[0]?.bounds.width, 900);
    assert.ok(app.server.hits.length >= 2);
    for (const hit of app.server.hits) {
      assert.equal(hit.clientId, testClientId);
      assert.equal(hit.clientSecret, testSecret);
      assert.doesNotMatch(hit.url, new RegExp(testSecret));
      assert.doesNotMatch(hit.url, new RegExp(testClientId));
    }
  } finally { await app.cleanup(); }
});

test("AgentAccess snapshot maps into APC semantics without exposing password values", async () => {
  const app = await fixture();
  try {
    const target = (await app.bridge.listTargets())[0]!;
    const observation = await app.bridge.observe(target, 50);
    assert.equal(observation.target.hwnd, "1001");
    assert.equal(observation.target.processId, 4242);
    const title = observation.elements.find((element) => element.automationId === "task-title");
    assert.ok(title);
    assert.equal(title?.value, "synthetic value");
    assert.equal(title?.patterns.includes("Value"), true);
    assert.equal(title?.actionable, true);
    const secret = observation.elements.find((element) => element.automationId === "password");
    assert.equal(secret?.isPassword, true);
    assert.equal(secret?.value, undefined);
    assert.match(observation.warnings.join(" "), /mutations are blocked/i);
  } finally { await app.cleanup(); }
});

test("AgentAccess bridge uses APC local capture only for the exact authorized target", async () => {
  const app = await fixture();
  try {
    const target = (await app.bridge.listTargets())[0]!;
    const capture = await app.bridge.capture(target);
    assert.equal(app.captureBridge.captureCount, 1);
    assert.equal(capture.mimeType, "image/svg+xml");
    assert.match(capture.warnings.join(" "), /Semantic state came from AgentAccess/);
  } finally { await app.cleanup(); }
});

test("AgentAccess mutations fail closed and never fall back to APC physical or semantic mutation", async () => {
  const app = await fixture();
  try {
    const target = (await app.bridge.listTargets())[0]!;
    const observation = await app.bridge.observe(target, 50);
    const element = observation.elements.find((item) => item.automationId === "task-title")!;
    for (const run of [
      () => app.bridge.activate(target, element),
      () => app.bridge.setText(target, element, "blocked"),
      () => app.bridge.scroll(target, element, "down", "small"),
    ]) {
      await assert.rejects(run, (error: unknown) => error instanceof AppError && error.code === "AGENTACCESS_MUTATION_BLOCKED");
    }
    assert.equal(app.captureBridge.mutationCount, 0);
    assert.equal(app.server.hits.some((hit) => hit.url === "/v1/actions"), false);
  } finally { await app.cleanup(); }
});

test("AgentAccess snapshot identity mismatch fails closed before APC capture adoption", async () => {
  const app = await fixture();
  try {
    const target = (await app.bridge.listTargets())[0]!;
    app.server.mismatchSnapshot = true;
    await assert.rejects(
      () => app.bridge.observe(target, 50),
      (error: unknown) => error instanceof AppError && error.code === "TARGET_BINDING_LOST",
    );
  } finally { await app.cleanup(); }
});

test("AgentAccess upstream error details and credentials are not reflected to callers", async () => {
  const app = await fixture();
  try {
    app.server.denyWindows = true;
    await assert.rejects(() => app.bridge.listTargets(), (error: unknown) => {
      if (!(error instanceof AppError)) return false;
      assert.equal(error.code, "AGENTACCESS_HTTP_403");
      assert.doesNotMatch(error.message, new RegExp(testSecret));
      assert.doesNotMatch(JSON.stringify(error.details ?? {}), new RegExp(testSecret));
      assert.deepEqual(error.details, { status: 403 });
      return true;
    });
  } finally { await app.cleanup(); }
});

test("AgentAccess bridge selection is explicit and non-loopback endpoints are rejected", async () => {
  const previousMode = process.env.APC_AGENTACCESS_READONLY;
  const previousUrl = process.env.APC_AGENTACCESS_URL;
  try {
    process.env.APC_AGENTACCESS_READONLY = "1";
    process.env.APC_AGENTACCESS_URL = "http://127.0.0.1:8766";
    const selected = createBridge(loadConfig().bridge);
    assert.equal(selected.name, "agentaccess-secure-read-bridge");
    process.env.APC_AGENTACCESS_URL = "https://example.com";
    assert.throws(
      () => new AgentAccessBridge(loadConfig().bridge, new MockBridge()),
      (error: unknown) => error instanceof AppError && error.code === "AGENTACCESS_URL_NOT_LOOPBACK",
    );
  } finally {
    if (previousMode === undefined) delete process.env.APC_AGENTACCESS_READONLY; else process.env.APC_AGENTACCESS_READONLY = previousMode;
    if (previousUrl === undefined) delete process.env.APC_AGENTACCESS_URL; else process.env.APC_AGENTACCESS_URL = previousUrl;
  }
});

const rejectsCode = (code: string) => (error: unknown) => error instanceof AppError && error.code === code;

test("AgentAccess window intersection requires every exact identity field", async () => {
  const app = await fixture();
  try {
    for (const changed of [{ nativeWindowHandle: 2002 }, { processId: 9999 },
      { processName: "replacement" }, { processName: null }, { processName: "" }]) {
      app.server.windows = [{ ...windowsPayload()[0], ...changed }];
      assert.deepEqual(await app.bridge.listTargets(), [], JSON.stringify(changed));
    }
    app.server.windows = [{ ...windowsPayload()[0], processName: " MOCK-PLANNER-AIDO " }];
    assert.equal((await app.bridge.listTargets()).length, 1);
  } finally { await app.cleanup(); }
});

test("AgentAccess snapshots require exact HWND, PID and nonempty process identity independently", async () => {
  const app = await fixture();
  try {
    const target = (await app.bridge.listTargets())[0]!;
    for (const changed of [{ nativeWindowHandle: 2002 }, { processId: 9999 },
      { processName: "replacement" }, { processName: "" }, { processName: null }]) {
      app.server.snapshot = snapshotPayload();
      Object.assign(app.server.snapshot.snapshot.window, changed);
      await assert.rejects(() => app.bridge.observe(target, 50), rejectsCode("TARGET_BINDING_LOST"));
    }
  } finally { await app.cleanup(); }
});

test("AgentAccess capture rechecks secure scope and rejects an unlisted local target", async () => {
  const app = await fixture();
  try {
    const target = (await app.bridge.listTargets())[0]!;
    app.server.windows = [];
    await assert.rejects(() => app.bridge.capture(target), rejectsCode("TARGET_BINDING_LOST"));
    assert.equal(app.captureBridge.captureCount, 0);
  } finally { await app.cleanup(); }
});

test("AgentAccess capture requires an exact authorized semantic snapshot before local dispatch", async () => {
  const app = await fixture();
  try {
    const target = (await app.bridge.listTargets())[0]!;
    app.server.mismatchSnapshot = true;
    await assert.rejects(() => app.bridge.capture(target), rejectsCode("TARGET_BINDING_LOST"));
    assert.equal(app.captureBridge.captureCount, 0);
  } finally { await app.cleanup(); }
});

test("AgentAccess discards a local frame if target identity changed during capture", async () => {
  const app = await fixture();
  try {
    const target = (await app.bridge.listTargets())[0]!;
    app.captureBridge.replaceOnCapture = true;
    await assert.rejects(() => app.bridge.capture(target), rejectsCode("TARGET_BINDING_LOST"));
  } finally { await app.cleanup(); }
});

test("AgentAccess uses exact upstream string patterns and camelCase action enums", async () => {
  const app = await fixture();
  try {
    const target = (await app.bridge.listTargets())[0]!;
    const element = app.server.snapshot.snapshot.elements[1]!;
    const cases: Array<[string[], string[], string[]]> = [
      [["RangeValuePatternIdentifiers.Pattern"], ["setRangeValue"], ["RangeValue"]],
      [["SelectionPatternIdentifiers.Pattern", "ScrollItemPatternIdentifiers.Pattern"], ["focus"], []],
      [[], ["invoke", "setValue", "toggle", "select", "expand", "collapse", "scrollForward", "scrollBackward"],
        ["Invoke", "Value", "Toggle", "SelectionItem", "ExpandCollapse", "Scroll"]],
    ];
    for (const [supportedPatterns, supportedActions, expected] of cases) {
      element.supportedPatterns = supportedPatterns;
      element.supportedActions = supportedActions;
      assert.deepEqual((await app.bridge.observe(target, 50)).elements[1]!.patterns, expected);
    }
  } finally { await app.cleanup(); }
});

test("AgentAccess refuses redirects without forwarding credential headers", async () => {
  const app = await fixture();
  const redirected = await startFakeAgentAccess();
  try {
    app.server.redirectUrl = redirected.url + "/v1/windows";
    await assert.rejects(() => app.bridge.listTargets(), rejectsCode("AGENTACCESS_REDIRECT_BLOCKED"));
    assert.equal(redirected.hits.length, 0);
  } finally { await app.cleanup(); await redirected.close(); }
});

test("AgentAccess never reflects arbitrary provider error codes", async () => {
  const app = await fixture();
  try {
    app.server.denyWindows = true;
    app.server.errorCode = "PRIVATE_UPSTREAM_DETAIL";
    await assert.rejects(() => app.bridge.listTargets(), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal((error as AppError).code, "AGENTACCESS_HTTP_403");
      assert.doesNotMatch(JSON.stringify(error), /PRIVATE_UPSTREAM_DETAIL/);
      return true;
    });
  } finally { await app.cleanup(); }
});

test("AgentAccess validates window envelopes and password state before mapping values", async () => {
  const app = await fixture();
  try {
    const target = (await app.bridge.listTargets())[0]!;
    app.server.windows = { unexpected: testSecret };
    await assert.rejects(() => app.bridge.listTargets(), rejectsCode("AGENTACCESS_INVALID_RESPONSE"));
    app.server.windows = windowsPayload();
    delete (app.server.snapshot.snapshot.elements[2]!.state as Partial<{ password: boolean }>).password;
    await assert.rejects(() => app.bridge.observe(target, 50), rejectsCode("AGENTACCESS_INVALID_RESPONSE"));
  } finally { await app.cleanup(); }
});

test("AgentAccess rejects unsafe URL forms and preserves default bridge selection", () => {
  const mode = process.env.APC_AGENTACCESS_READONLY;
  const url = process.env.APC_AGENTACCESS_URL;
  try {
    delete process.env.APC_AGENTACCESS_READONLY;
    const config = loadConfig().bridge;
    assert.equal(createBridge({ ...config, platform: "mock" }).name, new MockBridge().name);
    assert.equal(createBridge({ ...config, platform: "windows" }).name, "windows-powershell-uia-bridge");
    for (const value of [
      "https://example.com", "http://127.0.0.1.example.com", "file:///tmp/target",
      "http://user:secret@127.0.0.1", "http://localhost/v1/windows",
      "http://localhost?secret=hidden", "http://localhost#hidden", "not-a-url",
    ]) {
      process.env.APC_AGENTACCESS_URL = value;
      assert.throws(() => new AgentAccessBridge(config, new MockBridge()), (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.doesNotMatch(JSON.stringify(error), /secret=hidden|user:secret|not-a-url/);
        return true;
      });
    }
    for (const value of ["http://localhost:8766", "http://127.0.0.1", "http://[::1]:8766"]) {
      process.env.APC_AGENTACCESS_URL = value;
      assert.equal(new AgentAccessBridge(config, new MockBridge()).name, "agentaccess-secure-read-bridge");
    }
  } finally {
    if (mode === undefined) delete process.env.APC_AGENTACCESS_READONLY; else process.env.APC_AGENTACCESS_READONLY = mode;
    if (url === undefined) delete process.env.APC_AGENTACCESS_URL; else process.env.APC_AGENTACCESS_URL = url;
  }
});

test("AgentAccess missing credentials fail before another request or local capture", async () => {
  const app = await fixture();
  try {
    const count = app.server.hits.length;
    delete process.env.APC_AGENTACCESS_CLIENT_SECRET;
    await assert.rejects(() => app.bridge.listTargets(), rejectsCode("AGENTACCESS_CREDENTIALS_REQUIRED"));
    assert.equal(app.server.hits.length, count);
    assert.equal(app.captureBridge.captureCount, 0);
  } finally { await app.cleanup(); }
});

test("AgentAccess rejects each local target mismatch before snapshot or frame dispatch", async () => {
  const app = await fixture();
  try {
    const target = (await app.bridge.listTargets())[0]!;
    for (const replacement of [{ hwnd: "2002" }, { processId: 9999 }, { processName: "replacement" }]) {
      app.captureBridge.replacement = replacement;
      await assert.rejects(() => app.bridge.observe(target, 50), rejectsCode("TARGET_BINDING_LOST"));
      await assert.rejects(() => app.bridge.capture(target), rejectsCode("TARGET_BINDING_LOST"));
    }
    assert.equal(app.captureBridge.captureCount, 0);
    assert.equal(app.server.hits.some((hit) => hit.url.startsWith("/v1/observations")), false);
  } finally { await app.cleanup(); }
});

test("AgentAccess sanitizes invalid response bodies", async () => {
  const app = await fixture();
  try {
    app.server.responseStyle = "invalid";
    await assert.rejects(() => app.bridge.listTargets(), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal((error as AppError).code, "AGENTACCESS_INVALID_RESPONSE");
      assert.doesNotMatch(JSON.stringify(error), new RegExp(testSecret));
      return true;
    });
  } finally { await app.cleanup(); }
});

test("AgentAccess response-body timeouts remain bounded and sanitized", async () => {
  const app = await fixture();
  try {
    app.config.bridge.requestTimeoutMs = 75;
    app.server.responseStyle = "stall";
    await assert.rejects(() => app.bridge.listTargets(), (error: unknown) => {
      assert.ok(error instanceof AppError);
      assert.equal((error as AppError).code, "AGENTACCESS_TIMEOUT");
      assert.doesNotMatch(JSON.stringify(error), new RegExp(testSecret));
      return true;
    });
  } finally { await app.cleanup(); }
});

test("AgentAccess starts exact-HWND observations, reads retained snapshots and stops normally", async () => {
  const app = await fixture();
  try {
    const target = (await app.bridge.listTargets())[0]!;
    await app.bridge.observe(target, 50);
    const hits = app.server.hits.filter((hit) => hit.url.startsWith("/v1/observations"));
    assert.equal(hits.length, 3);
    assert.equal(hits[0]!.method, "POST");
    assert.equal(hits[0]!.url, "/v1/observations");
    assert.equal(hits[0]!.body.nativeWindowHandle, 1001);
    assert.equal(hits[0]!.body.schemaVersion, "1.1");
    assert.equal(hits[1]!.method, "GET");
    assert.match(hits[1]!.url, /\/snapshots\/latest$/);
    assert.equal(hits[2]!.method, "DELETE");
    assert.equal(hits[1]!.url, hits[2]!.url + "/snapshots/latest");
    assert.equal(app.server.observation.live.size, 0);
    for (const hit of app.server.hits) {
      assert.equal(hit.clientId, testClientId); assert.equal(hit.clientSecret, testSecret);
      assert.doesNotMatch(hit.url + JSON.stringify(hit.body), new RegExp(testSecret + "|" + testClientId));
      assert.doesNotMatch(hit.url, /^\/v1\/(?:snapshots\/window|actions)/);
    }
  } finally { await app.cleanup(); }
});

test("AgentAccess refresh is bounded, needed only for a missing retained snapshot and exact-session scoped", async () => {
  const app = await fixture();
  try {
    const target = (await app.bridge.listTargets())[0]!;
    app.server.observation.missingLatest = 2;
    await app.bridge.observe(target, 50);
    const refreshes = app.server.hits.filter((hit) => hit.url.endsWith("/refresh"));
    assert.equal(refreshes.length, 1);
    const stop = app.server.hits.find((hit) => hit.method === "DELETE")!;
    assert.equal(refreshes[0]!.url, stop.url + "/refresh");
    assert.equal(app.server.hits.filter((hit) => hit.url.endsWith("/snapshots/latest")).length, 3);
    assert.equal(app.server.observation.live.size, 0);
  } finally { await app.cleanup(); }
});

test("AgentAccess always attempts observation cleanup on read, refresh, malformed and target failures", async () => {
  const app = await fixture();
  try {
    const target = (await app.bridge.listTargets())[0]!;
    for (const failure of ["read", "refresh", "malformed", "identity", "start-target"]) {
      Object.assign(app.server.observation, {
        latestStatus: failure === "read" ? 403 : 200,
        missingLatest: failure === "refresh" ? 1 : 0,
        failRefresh: failure === "refresh",
        malformedLatest: failure === "malformed",
        startHandle: failure === "start-target" ? 2002 : 1001,
      });
      app.server.mismatchSnapshot = failure === "identity";
      const before = app.server.hits.filter((hit) => hit.method === "DELETE").length;
      await assert.rejects(() => app.bridge.observe(target, 50), (error: unknown) => {
        assert.ok(error instanceof AppError);
        assert.doesNotMatch(JSON.stringify(error), new RegExp(testSecret));
        return true;
      });
      assert.equal(app.server.hits.filter((hit) => hit.method === "DELETE").length, before + 1);
      assert.equal(app.server.observation.live.size, 0);
    }
  } finally { await app.cleanup(); }
});

test("AgentAccess never polls indefinitely when a retained snapshot remains unavailable", async () => {
  const app = await fixture();
  try {
    app.server.observation.missingLatest = 100;
    const target = (await app.bridge.listTargets())[0]!;
    await assert.rejects(() => app.bridge.observe(target, 50), rejectsCode("AGENTACCESS_HTTP_404"));
    assert.equal(app.server.hits.filter((hit) => hit.url.endsWith("/refresh")).length, 1);
    assert.equal(app.server.hits.filter((hit) => hit.url.endsWith("/snapshots/latest")).length, 4);
    assert.equal(app.server.observation.live.size, 0);
  } finally { await app.cleanup(); }
});

test("AgentAccess retries uncertain DELETE and retains failed cleanup for bridge stop", async () => {
  const app = await fixture();
  try {
    const target = (await app.bridge.listTargets())[0]!;
    app.server.observation.stopFailures = 2;
    await assert.rejects(() => app.bridge.observe(target, 50), rejectsCode("AGENTACCESS_OBSERVATION_CLEANUP_FAILED"));
    const starts = app.server.hits.filter((hit) => hit.url === "/v1/observations").length;
    await assert.rejects(() => app.bridge.observe(target, 50), rejectsCode("AGENTACCESS_OBSERVATION_CLEANUP_FAILED"));
    assert.equal(app.server.hits.filter((hit) => hit.url === "/v1/observations").length, starts);
    await app.bridge.stop();
    assert.equal(app.server.observation.live.size, 0);
  } finally { await app.cleanup(); }
});

test("AgentAccess cleanup keeps the creating endpoint and credential context", async () => {
  const app = await fixture();
  try {
    const target = (await app.bridge.listTargets())[0]!;
    app.server.observation.onStart = () => {
      process.env.APC_AGENTACCESS_URL = "http://127.0.0.1:1";
      process.env.APC_AGENTACCESS_CLIENT_ID = "different-client";
      process.env.APC_AGENTACCESS_CLIENT_SECRET = "different-secret";
    };
    await app.bridge.observe(target, 50);
    assert.equal(app.server.observation.live.size, 0);
    for (const hit of app.server.hits) {
      assert.equal(hit.clientId, testClientId); assert.equal(hit.clientSecret, testSecret);
    }
  } finally { await app.cleanup(); }
});

test("AgentAccess serializes transient observation sessions and bridge stop drains active cleanup", async () => {
  const app = await fixture();
  try {
    const target = (await app.bridge.listTargets())[0]!;
    await Promise.all([app.bridge.observe(target, 50), app.bridge.observe(target, 50)]);
    const operations = app.server.hits.filter((hit) => hit.url === "/v1/observations" || hit.method === "DELETE");
    assert.deepEqual(operations.map((hit) => hit.method), ["POST", "DELETE", "POST", "DELETE"]);
    assert.equal(app.server.observation.live.size, 0);
    await app.bridge.stop();
    await assert.rejects(() => app.bridge.observe(target, 50), rejectsCode("AGENTACCESS_BRIDGE_STOPPED"));
  } finally { await app.cleanup(); }
});

test("AgentAccess cleans its observation after a blocked latest-snapshot redirect", async () => {
  const app = await fixture();
  try {
    app.server.observation.latestRedirect = app.server.url + "/v1/actions";
    const target = (await app.bridge.listTargets())[0]!;
    await assert.rejects(() => app.bridge.observe(target, 50), rejectsCode("AGENTACCESS_REDIRECT_BLOCKED"));
    assert.equal(app.server.observation.live.size, 0);
    assert.equal(app.server.hits.filter((hit) => hit.method === "DELETE").length, 1);
    assert.equal(app.server.hits.filter((hit) => hit.url.startsWith("/v1/actions")).length, 0);
  } finally { await app.cleanup(); }
});

test("AgentAccess confirms cleanup after a transient observation DELETE failure", async () => {
  const app = await fixture();
  try {
    app.server.observation.stopFailures = 1;
    await app.bridge.observe((await app.bridge.listTargets())[0]!, 50);
    assert.equal(app.server.hits.filter((hit) => hit.method === "DELETE").length, 2);
    assert.equal(app.server.observation.live.size, 0);
  } finally { await app.cleanup(); }
});

test("AgentAccess shutdown waits for an in-flight observation DELETE", async () => {
  const app = await fixture();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let arrived!: () => void;
  const latestArrived = new Promise<void>((resolve) => { arrived = resolve; });
  try {
    app.server.observation.onLatest = async () => { arrived(); await held; };
    const target = (await app.bridge.listTargets())[0]!;
    const read = app.bridge.observe(target, 50);
    await latestArrived;
    let stopped = false;
    const stopping = app.bridge.stop().then(() => { stopped = true; });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    assert.equal(stopped, false);
    assert.equal(app.server.observation.live.size, 1);
    release();
    await Promise.all([read, stopping]);
    assert.equal(app.server.observation.live.size, 0);
    assert.equal(app.server.hits.filter((hit) => hit.method === "DELETE").length, 1);
  } finally { release(); await app.cleanup(); }
});

test("AgentAccess uses Created Location to clean up after a malformed start response", async () => {
  const app = await fixture();
  try {
    app.server.observation.malformedStart = true;
    const target = (await app.bridge.listTargets())[0]!;
    await assert.rejects(() => app.bridge.observe(target, 50), (error: unknown) => {
      assert.ok(error instanceof AppError);
      if (!(error instanceof AppError)) return false;
      assert.equal(error.code, "AGENTACCESS_INVALID_RESPONSE");
      assert.doesNotMatch(JSON.stringify(error), new RegExp(testSecret));
      return true;
    });
    assert.equal(app.server.observation.live.size, 0);
    assert.equal(app.server.hits.filter((hit) => hit.method === "DELETE").length, 1);
    app.server.observation.malformedStart = false;
    await app.bridge.observe(target, 50);
  } finally { await app.cleanup(); }
});
