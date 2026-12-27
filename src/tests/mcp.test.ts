const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const childProcess = require("node:child_process");
const readline = require("node:readline");

import { startServer } from "../server/server";
import { assert, test } from "./testHarness";

async function readResponses(child: any, expected: number): Promise<any[]> {
  return await new Promise<any[]>((resolve, reject) => {
    const result: any[] = [];
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${expected} MCP responses; received ${result.length}.`)), 6000);
    const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line: string) => {
      result.push(JSON.parse(line));
      if (result.length >= expected) {
        clearTimeout(timer);
        lines.close();
        resolve(result);
      }
    });
    child.once("error", (error: Error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code: number) => {
      if (result.length < expected) { clearTimeout(timer); reject(new Error(`MCP server exited ${code} before all responses.`)); }
    });
  });
}

test("MCP stdio supports modern discovery metadata and complete results", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "apc-mcp-test-"));
  const configPath = path.join(root, "config.json");
  const runtimePath = path.join(root, "runtime.json");
  await fs.writeFile(configPath, JSON.stringify({
    server: { host: "127.0.0.1", port: 0, openBrowserOnStart: false, runtimeFile: runtimePath },
    bridge: { platform: "mock" }, evidence: { directory: path.join(root, "evidence") },
    adapters: { socketDirectory: path.join(root, "adapters") }, policy: { maxActionsPerMinute: 1000 },
  }));
  const previousConfig = process.env.APC_CONFIG;
  process.env.APC_CONFIG = configPath;
  const running = await startServer({ openBrowser: false });
  const mcpPath = path.resolve(__dirname, "..", "mcp", "server.js");
  const child = childProcess.spawn(process.execPath, [mcpPath], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, APC_RUNTIME: runtimePath },
  });
  try {
    const meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "apc-test", version: "1" },
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const pending = readResponses(child, 3);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: "discover", method: "server/discover", params: { _meta: meta } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: "tools", method: "tools/list", params: { _meta: meta } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: "targets", method: "tools/call", params: { _meta: meta, name: "apc_list_targets", arguments: {} } })}\n`);
    const responses = await pending;
    assert.equal(responses[0].result.resultType, "complete");
    assert.deepEqual(responses[0].result.supportedVersions, ["2026-07-28"]);
    assert.equal(responses[1].result.resultType, "complete");
    assert.ok(responses[1].result.tools.some((tool: any) => tool.name === "apc_observe"));
    assert.equal(responses[2].result.resultType, "complete");
    assert.equal(responses[2].result.isError, false);
    assert.ok(Array.isArray(responses[2].result.structuredContent));
  } finally {
    child.stdin.end();
    try { child.kill(); } catch {}
    await running.close();
    if (previousConfig === undefined) delete process.env.APC_CONFIG; else process.env.APC_CONFIG = previousConfig;
    await fs.rm(root, { recursive: true, force: true });
  }
});
