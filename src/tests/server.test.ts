const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

import { startServer } from "../server/server";
import { assert, test } from "./testHarness";

test("HTTP server enforces operator/agent scopes and serves the dashboard", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "apc-server-test-"));
  const configPath = path.join(root, "config.json");
  const runtimePath = path.join(root, "runtime.json");
  const evidencePath = path.join(root, "evidence");
  await fs.writeFile(configPath, JSON.stringify({
    server: { host: "127.0.0.1", port: 0, openBrowserOnStart: false, runtimeFile: runtimePath },
    bridge: { platform: "mock" },
    evidence: { directory: evidencePath },
    adapters: { socketDirectory: path.join(root, "adapters") },
    policy: { maxActionsPerMinute: 1000 },
  }));
  const previousConfig = process.env.APC_CONFIG;
  const previousOpen = process.env.APC_OPEN_BROWSER;
  process.env.APC_CONFIG = configPath;
  process.env.APC_OPEN_BROWSER = "false";
  const running = await startServer({ openBrowser: false });
  try {
    await assert.rejects(() => startServer({ openBrowser: false }), /already running/);
    const dashboard = await fetch(`${running.runtime.baseUrl}/dashboard`);
    assert.equal(dashboard.status, 200);
    assert.match(await dashboard.text(), /Agent Personal Controller/);

    const agentHeaders = { authorization: `Bearer ${running.runtime.agentToken}`, "content-type": "application/json" };
    const operatorHeaders = { authorization: `Bearer ${running.runtime.operatorToken}`, "content-type": "application/json" };
    const targetsResponse = await fetch(`${running.runtime.baseUrl}/api/targets`, { headers: agentHeaders });
    assert.equal(targetsResponse.status, 200);
    const targetsPayload: any = await targetsResponse.json();
    const target = targetsPayload.data.find((candidate: any) => candidate.title === "Mock Planner Aido");
    assert.ok(target);

    const agentApproval = await fetch(`${running.runtime.baseUrl}/api/targets/approve`, {
      method: "POST", headers: agentHeaders, body: JSON.stringify({ targetId: target.id }),
    });
    assert.equal(agentApproval.status, 403);

    const operatorApproval = await fetch(`${running.runtime.baseUrl}/api/targets/approve`, {
      method: "POST", headers: operatorHeaders, body: JSON.stringify({ targetId: target.id }),
    });
    assert.equal(operatorApproval.status, 200);
    const approvalPayload: any = await operatorApproval.json();

    const startResponse = await fetch(`${running.runtime.baseUrl}/api/sessions`, {
      method: "POST", headers: agentHeaders,
      body: JSON.stringify({ targetId: target.id, approvalToken: approvalPayload.data.token }),
    });
    assert.equal(startResponse.status, 201);
    const startPayload: any = await startResponse.json();
    assert.equal(startPayload.data.ok, true);

    const sessionId = startPayload.data.session.id;
    const navigateRequest = () => fetch(`${running.runtime.baseUrl}/api/sessions/${sessionId}/navigate`, {
      method: "POST", headers: agentHeaders, body: JSON.stringify({ direction: "next" }),
    });
    const navigationResponses = await Promise.all([navigateRequest(), navigateRequest()]);
    assert.ok(navigationResponses.every((item) => item.status === 200));
    const sessionAfterQueue: any = await (await fetch(`${running.runtime.baseUrl}/api/sessions/${sessionId}`, { headers: agentHeaders })).json();
    assert.equal(sessionAfterQueue.data.selectedElement.automationId, "task-bucket");

    const pauseAsAgent = await fetch(`${running.runtime.baseUrl}/api/sessions/${startPayload.data.session.id}/pause`, {
      method: "POST", headers: agentHeaders, body: "{}",
    });
    assert.equal(pauseAsAgent.status, 403);
  } finally {
    await running.close();
    if (previousConfig === undefined) delete process.env.APC_CONFIG; else process.env.APC_CONFIG = previousConfig;
    if (previousOpen === undefined) delete process.env.APC_OPEN_BROWSER; else process.env.APC_OPEN_BROWSER = previousOpen;
    await fs.rm(root, { recursive: true, force: true });
  }
});
