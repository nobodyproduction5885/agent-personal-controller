#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "apc-adapter-smoke-"));
const runtimePath = path.join(tempRoot, "runtime.json");
const evidenceDirectory = path.join(tempRoot, "evidence");
const socketDirectory = path.join(tempRoot, "adapters");
const registryPath = path.join(tempRoot, "adapters.json");
const configPath = path.join(tempRoot, "appsettings.json");
const endpoint = `apc-adapter-smoke-${randomUUID()}`;
const syntheticSecret = "synthetic-adapter-redaction-proof";
let adapter;
let controller;

function catalog() {
  return {
    version: 1,
    adapters: [
      {
        id: "synthetic-proof-adapter",
        name: "Synthetic proof adapter",
        endpoint,
        processPatterns: ["mock-planner-aido"],
        titlePatterns: ["Mock Planner Aido"],
        actions: [
          {
            id: "proof.record",
            title: "Record synthetic proof",
            description: "Returns deterministic synthetic state without external side effects.",
            destructive: false,
            readOnly: false,
            inputSchema: {
              type: "object",
              properties: {
                label: { type: "string", minLength: 1, maxLength: 80 },
                note: { type: "string", minLength: 1, maxLength: 120 },
              },
              required: ["label", "note"],
              additionalProperties: false,
            },
          },
          {
            id: "proof.timeout",
            title: "Exercise adapter timeout",
            description: "Synthetic delayed result used only by this local validation.",
            destructive: false,
            readOnly: true,
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
          },
        ],
      },
      {
        id: "wrong-scope-adapter",
        name: "Wrong scope adapter",
        endpoint: `${endpoint}-wrong-scope`,
        processPatterns: ["unrelated-process"],
        titlePatterns: ["Unrelated title"],
        actions: [{
          id: "wrong.action",
          title: "Wrong scope",
          description: "Must never be offered for the mock target.",
          destructive: false,
          readOnly: true,
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
        }],
      },
    ],
  };
}

async function api(runtime, apiPath, options = {}) {
  const response = await fetch(`${runtime.baseUrl}${apiPath}`, {
    method: options.body === undefined ? "GET" : "POST",
    headers: {
      authorization: `Bearer ${runtime.agentToken}`,
      "content-type": "application/json",
      "x-apc-source": "api",
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const payload = await response.json();
  return { status: response.status, payload };
}

async function main() {
  fs.writeFileSync(registryPath, JSON.stringify(catalog(), null, 2), "utf8");
  fs.writeFileSync(configPath, JSON.stringify({
    server: { host: "127.0.0.1", port: 0, openBrowserOnStart: false, runtimeFile: runtimePath },
    bridge: { platform: "mock" },
    policy: { allowProcesses: ["mock-planner-aido"] },
    evidence: { directory: evidenceDirectory, saveScreenshots: false },
    adapters: { enabled: true, registryFile: registryPath, requestTimeoutMs: 250, socketDirectory },
  }, null, 2), "utf8");
  process.env.APC_CONFIG = configPath;
  process.env.APC_PLATFORM = "mock";
  process.env.APC_OPEN_BROWSER = "0";

  const [{ createNodeAdapterServer }, { startServer }] = await Promise.all([
    import(pathToFileURL(path.join(root, "dist", "sdk", "nodeAdapterServer.js")).href),
    import(pathToFileURL(path.join(root, "dist", "server", "server.js")).href),
  ]);
  adapter = await createNodeAdapterServer({
    adapterId: "synthetic-proof-adapter",
    endpoint,
    socketDirectory,
    handlers: {
      "proof.record": async (input, context) => {
        assert.equal(context.session.target.processName, "mock-planner-aido");
        assert.equal(context.session.target.title, "Mock Planner Aido");
        return {
          message: "Recorded one synthetic proof value.",
          stateChanged: false,
          output: { requestId: context.requestId, label: input.label, accepted: true },
        };
      },
      "proof.timeout": async () => {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return { message: "Delayed synthetic response.", stateChanged: false };
      },
    },
  });
  controller = await startServer({ openBrowser: false });

  const targets = await api(controller.runtime, "/api/targets");
  assert.equal(targets.status, 200);
  const target = targets.payload.data.find((item) => item.processName === "mock-planner-aido");
  assert.ok(target);
  const started = await api(controller.runtime, "/api/sessions", { body: { targetId: target.id } });
  assert.equal(started.status, 201);
  const sessionId = started.payload.data.session.id;

  const available = await api(controller.runtime, `/api/sessions/${encodeURIComponent(sessionId)}/adapter-actions`);
  assert.equal(available.status, 200);
  assert.deepEqual(available.payload.data.map((item) => item.id).sort(), ["proof.record", "proof.timeout"]);

  const invalid = await api(controller.runtime, `/api/sessions/${encodeURIComponent(sessionId)}/adapter-action`, {
    body: { actionId: "proof.record", input: { label: "", note: syntheticSecret, extra: true } },
  });
  assert.equal(invalid.status, 200);
  assert.equal(invalid.payload.ok, false);
  assert.match(invalid.payload.data.message, /must contain at least 1 characters|is not allowed/);

  const invoked = await api(controller.runtime, `/api/sessions/${encodeURIComponent(sessionId)}/adapter-action`, {
    body: { actionId: "proof.record", input: { label: "synthetic", note: syntheticSecret } },
  });
  assert.equal(invoked.status, 200);
  assert.equal(invoked.payload.data.route, "app-adapter");
  assert.equal(invoked.payload.data.data.output.accepted, true);
  assert.match(invoked.payload.data.data.output.requestId, /^adapter_/);

  const timedOut = await api(controller.runtime, `/api/sessions/${encodeURIComponent(sessionId)}/adapter-action`, {
    body: { actionId: "proof.timeout", input: {} },
  });
  assert.equal(timedOut.status, 200);
  assert.equal(timedOut.payload.ok, false);
  assert.match(timedOut.payload.data.message, /timed out/i);

  const evidence = await api(controller.runtime, `/api/evidence?sessionId=${encodeURIComponent(sessionId)}&limit=100`);
  assert.equal(evidence.status, 200);
  const serializedEvidence = JSON.stringify(evidence.payload.data);
  assert.doesNotMatch(serializedEvidence, new RegExp(syntheticSecret));
  assert.match(serializedEvidence, /inputSha256/);
  assert.match(serializedEvidence, /inputKeys/);

  const ended = await api(controller.runtime, `/api/sessions/${encodeURIComponent(sessionId)}/end`, {
    body: { reason: "Synthetic adapter proof complete." },
  });
  assert.equal(ended.status, 200);

  process.stdout.write(JSON.stringify({
    status: "PASS",
    transport: process.platform === "win32" ? "Windows named pipe" : "Unix domain socket",
    processAndTitleScope: "PASS",
    wrongScopeExcluded: "PASS",
    actionSchemaValidation: "PASS",
    nonDestructiveHttpAction: "PASS",
    responseIdentity: "PASS",
    evidenceRedaction: "PASS",
    timeout: "PASS",
  }, null, 2) + "\n");
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
}).finally(async () => {
  if (controller) await controller.close().catch(() => {});
  if (adapter) await adapter.close().catch(() => {});
  fs.rmSync(tempRoot, { recursive: true, force: true });
  assert.equal(fs.existsSync(tempRoot), false, "Adapter smoke temporary directory was not removed.");
  delete process.env.APC_CONFIG;
  delete process.env.APC_PLATFORM;
  delete process.env.APC_OPEN_BROWSER;
});
