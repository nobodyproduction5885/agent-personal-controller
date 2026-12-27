#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const root = path.resolve(import.meta.dirname, "..");
const serverPath = path.join(root, "dist", "mcp", "server.js");
const runtimePath = path.resolve(process.env.APC_RUNTIME || path.join(root, ".data", "runtime.json"));
const modernMeta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "local-proof", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

function request(id, method, params = {}) {
  return { jsonrpc: "2.0", id, method, params };
}

async function runServer(lines, overrideRuntime = runtimePath) {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverPath], {
      cwd: root,
      env: { ...process.env, APC_RUNTIME: overrideRuntime },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(`${lines.join("\n")}\n`);
  });
}

function parseProtocolLines(stdout) {
  return stdout.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

function byId(messages, id) {
  const message = messages.find((item) => item.id === id);
  assert.ok(message, `Missing MCP response '${id}'.`);
  return message;
}

async function main() {
  assert.ok(fs.existsSync(serverPath), `Build output is missing: ${serverPath}`);
  assert.ok(fs.existsSync(runtimePath), "Start the controller before running the MCP smoke test.");

  const modern = await runServer([
    JSON.stringify(request("discover-1", "server/discover", { _meta: modernMeta })),
    JSON.stringify(request("tools-1", "tools/list", { _meta: modernMeta })),
    JSON.stringify(request("targets-1", "tools/call", { name: "apc_list_targets", arguments: {}, _meta: modernMeta })),
    JSON.stringify(request("unknown-1", "tools/call", { name: "apc_not_a_tool", arguments: {}, _meta: modernMeta })),
    "{malformed-json",
  ]);
  assert.equal(modern.code, 0);
  const modernMessages = parseProtocolLines(modern.stdout);
  assert.ok(modernMessages.every((message) => message.jsonrpc === "2.0"), "stdout contained a non-protocol line.");
  assert.deepEqual(byId(modernMessages, "discover-1").result.supportedVersions, ["2026-07-28"]);
  const listedTools = byId(modernMessages, "tools-1").result.tools;
  assert.ok(Array.isArray(listedTools) && listedTools.length >= 1);
  const listTargets = listedTools.find((tool) => tool.name === "apc_list_targets");
  assert.equal(listTargets.annotations.readOnlyHint, true);
  assert.equal(listTargets.inputSchema.additionalProperties, false);
  assert.equal(byId(modernMessages, "targets-1").result.isError, false);
  assert.match(byId(modernMessages, "unknown-1").error.message, /Unknown MCP tool/);
  assert.equal(byId(modernMessages, null).error.code, -32700);
  assert.match(modern.stderr, /MCP stdio server/);
  assert.doesNotMatch(modern.stdout, /MCP stdio server/);

  const runtime = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "apc-mcp-smoke-"));
  try {
    const unauthorizedRuntime = path.join(tempRoot, "runtime.invalid.json");
    fs.writeFileSync(unauthorizedRuntime, JSON.stringify({
      baseUrl: runtime.baseUrl,
      agentToken: "synthetic-invalid-agent-token",
    }), { encoding: "utf8", mode: 0o600 });
    const unauthorized = await runServer([
      JSON.stringify(request("discover-unauthorized", "server/discover", { _meta: modernMeta })),
      JSON.stringify(request("targets-unauthorized", "tools/call", { name: "apc_list_targets", arguments: {}, _meta: modernMeta })),
    ], unauthorizedRuntime);
    assert.equal(unauthorized.code, 0);
    const denied = byId(parseProtocolLines(unauthorized.stdout), "targets-unauthorized");
    assert.ok(denied.error);
    assert.match(denied.error.message, /token|authorized|authorization/i);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  const legacy = await runServer([
    JSON.stringify(request("initialize-1", "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "legacy-local-proof", version: "1" },
    })),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
    JSON.stringify(request("legacy-tools-1", "tools/list", {})),
  ]);
  assert.equal(legacy.code, 0);
  const legacyMessages = parseProtocolLines(legacy.stdout);
  assert.equal(byId(legacyMessages, "initialize-1").result.protocolVersion, "2025-11-25");
  assert.ok(byId(legacyMessages, "legacy-tools-1").result.tools.some((tool) => tool.name === "apc_list_targets"));

  process.stdout.write(JSON.stringify({
    status: "PASS",
    modernProtocol: "2026-07-28",
    discovery: "PASS",
    toolCount: listedTools.length,
    safeToolCall: "apc_list_targets PASS",
    malformedRequest: "structured -32700 PASS",
    unauthorizedRequest: "structured error PASS",
    legacyProtocol: "2025-11-25 PASS",
    stdoutProtocolOnly: "PASS",
    diagnosticsOnStderr: "PASS",
  }, null, 2) + "\n");
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exit(1);
});
