const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

import { AdapterRegistry } from "../core/adapterRegistry";
import { createNodeAdapterServer } from "../sdk/nodeAdapterServer";
import type { AdapterConfig, PublicSessionState } from "../shared/types";
import { assert, test } from "./testHarness";

test("named-pipe adapter SDK validates and executes target-scoped actions", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "apc-adapter-test-"));
  const registryPath = path.join(root, "adapters.json");
  const socketDirectory = path.join(root, "sockets");
  await fs.writeFile(registryPath, JSON.stringify({
    version: 1,
    adapters: [{
      id: "test-adapter", name: "Test adapter", endpoint: "apc-test-adapter",
      processPatterns: ["mock-planner"],
      actions: [{
        id: "task.create", title: "Create task", description: "Test action", destructive: false, readOnly: false,
        inputSchema: {
          type: "object", properties: { title: { type: "string", minLength: 1 } },
          required: ["title"], additionalProperties: false,
        },
      }],
    }],
  }));
  const server = await createNodeAdapterServer({
    adapterId: "test-adapter", endpoint: "apc-test-adapter", socketDirectory,
    handlers: {
      "task.create": async (input, context) => ({
        message: `Created ${input.title} for ${context.session.target.title}.`,
        stateChanged: true,
        output: { id: "created-1", title: input.title },
      }),
    },
  });
  const config: AdapterConfig = { enabled: true, registryFile: registryPath, requestTimeoutMs: 3000, socketDirectory };
  const registry = new AdapterRegistry(config);
  await registry.initialize();
  const session: PublicSessionState = {
    id: "session-test", status: "active", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    actionCount: 0, virtualCursor: { x: 0, y: 0 },
    target: {
      id: "window:test", hwnd: "1", processId: 10, processName: "mock-planner-aido", title: "Mock Planner Aido",
      bounds: { x: 0, y: 0, width: 100, height: 100 }, visible: true, minimized: false,
    },
  };
  try {
    assert.equal(registry.actionsForTarget(session.target).length, 1);
    const result = await registry.invoke(session, "task.create", { title: "Adapter test" });
    assert.equal(result.success, true);
    assert.equal(result.stateChanged, true);
    assert.deepEqual(result.output, { id: "created-1", title: "Adapter test" });
    await assert.rejects(() => registry.invoke(session, "task.create", { title: "", extra: true }), /must contain at least 1 characters|is not allowed/);
  } finally {
    await server.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
