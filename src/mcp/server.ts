const readline = require("node:readline");

import { asError } from "../shared/errors";
import { loadRuntimeDescriptor, RuntimeClient } from "../shared/runtimeClient";

const SERVER_NAME = "agent-personal-controller";
const SERVER_VERSION = "0.1.0-pre-github";
const LATEST_PROTOCOL = "2026-07-28";
const MODERN_PROTOCOLS = ["2026-07-28"];
const LEGACY_PROTOCOLS = ["2025-11-25", "2025-06-18", "2024-11-05"];
const SUPPORTED_PROTOCOLS = [...MODERN_PROTOCOLS, ...LEGACY_PROTOCOLS];
let protocolMode: "unknown" | "modern" | "legacy" = "unknown";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, any>;
}

interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

const tools: ToolDefinition[] = [
  {
    name: "apc_list_targets",
    title: "List controllable windows",
    description: "List visible top-level windows and their allow/deny/approval status. This does not approve a target.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "apc_list_sessions",
    title: "List controller sessions",
    description: "List active or paused Agent Personal Controller sessions.",
    inputSchema: { type: "object", properties: { includeEnded: { type: "boolean", default: false } }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "apc_start_session",
    title: "Start approved target session",
    description: "Start a session for an allowlisted target or a target carrying a short-lived approval token issued by the human dashboard/CLI.",
    inputSchema: {
      type: "object",
      properties: { targetId: { type: "string" }, approvalToken: { type: "string" } },
      required: ["targetId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "apc_session_status",
    title: "Read session status",
    description: "Read target identity, status, virtual cursor, selected element, and action count.",
    inputSchema: sessionSchema(), annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "apc_observe",
    title: "Observe target",
    description: "Capture the approved target window and accessibility tree without moving the system pointer or typing globally.",
    inputSchema: sessionSchema(), annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "apc_inspect",
    title: "Inspect selected control",
    description: "Read the selected accessible control and available semantic operations.",
    inputSchema: sessionSchema(), annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "apc_select",
    title: "Select accessible control",
    description: "Select a control by id, automation id, name, partial name, type, or index.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        selector: {
          type: "object",
          properties: {
            id: { type: "string" }, automationId: { type: "string" }, name: { type: "string" },
            nameContains: { type: "string" }, controlType: { type: "string" }, index: { type: "integer", minimum: 0 },
          },
          additionalProperties: false,
        },
      },
      required: ["sessionId", "selector"], additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "apc_navigate",
    title: "Navigate virtual focus",
    description: "Move virtual focus next, previous, first, last, or spatially. No physical pointer movement occurs.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" }, direction: { enum: ["next", "previous", "first", "last", "up", "down", "left", "right"] } },
      required: ["sessionId", "direction"], additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "apc_move_virtual_cursor",
    title: "Move virtual cursor",
    description: "Move the controller-only cursor to target-local coordinates and map the point to an accessibility element.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" }, x: { type: "number" }, y: { type: "number" } },
      required: ["sessionId", "x", "y"], additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "apc_activate",
    title: "Activate selected control",
    description: "Invoke, toggle, select, or expand the selected element using UI Automation patterns. Unsupported controls fail closed.",
    inputSchema: sessionSchema(), annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "apc_set_text",
    title: "Set selected text field",
    description: "Set an accessible ValuePattern field directly. Global keystrokes are never injected and password fields are blocked.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" }, text: { type: "string" } },
      required: ["sessionId", "text"], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "apc_scroll",
    title: "Scroll selected container",
    description: "Scroll through ScrollPattern or ScrollItemPattern without wheel injection.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" }, direction: { enum: ["up", "down", "left", "right"] }, amount: { enum: ["small", "large"], default: "small" },
      },
      required: ["sessionId", "direction"], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "apc_list_adapter_actions",
    title: "List application adapter actions",
    description: "List deterministic app-native actions registered for the active target.",
    inputSchema: sessionSchema(),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "apc_run_adapter_action",
    title: "Run application adapter action",
    description: "Run a target-scoped app-native action over a local named pipe. Input is validated against the registered schema.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" }, actionId: { type: "string" }, input: { type: "object", additionalProperties: true } },
      required: ["sessionId", "actionId"], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "apc_list_workflows",
    title: "List registered workflows",
    description: "List versioned workflows and their input contracts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "apc_run_workflow",
    title: "Run registered workflow",
    description: "Run a bounded workflow against an active compatible session. Destructive workflows remain policy-gated.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" }, workflowId: { type: "string" }, inputs: { type: "object", additionalProperties: true } },
      required: ["sessionId", "workflowId"], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "apc_execute_computer_actions",
    title: "Execute computer-use action batch",
    description: "Translate OpenAI-style computer actions into virtual cursor and semantic accessibility operations. Drag and unsafe key chords fail closed.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" }, actions: { type: "array", items: { type: "object", additionalProperties: true }, minItems: 1 } },
      required: ["sessionId", "actions"], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "apc_end_session",
    title: "End controller session",
    description: "End a session and invalidate further actions for it.",
    inputSchema: sessionSchema(), annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "apc_read_evidence",
    title: "Read local evidence",
    description: "Read recent local action evidence for a session.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 1000, default: 100 } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

function sessionSchema(): Record<string, unknown> {
  return { type: "object", properties: { sessionId: { type: "string" } }, required: ["sessionId"], additionalProperties: false };
}

function client(): RuntimeClient {
  return new RuntimeClient(loadRuntimeDescriptor(), "agent", "mcp");
}

async function callTool(name: string, args: Record<string, any>): Promise<unknown> {
  const api = client();
  const sessionId = args.sessionId ? encodeURIComponent(String(args.sessionId)) : "";
  switch (name) {
    case "apc_list_targets": return await api.request("/api/targets");
    case "apc_list_sessions": return await api.request(`/api/sessions${args.includeEnded ? "?includeEnded=1" : ""}`);
    case "apc_start_session": return await api.request("/api/sessions", { body: { targetId: args.targetId, approvalToken: args.approvalToken } });
    case "apc_session_status": return await api.request(`/api/sessions/${sessionId}`);
    case "apc_observe": return await api.request(`/api/sessions/${sessionId}/observe`, { body: {} });
    case "apc_inspect": return await api.request(`/api/sessions/${sessionId}/inspect`, { body: {} });
    case "apc_select": return await api.request(`/api/sessions/${sessionId}/select`, { body: { selector: args.selector } });
    case "apc_navigate": return await api.request(`/api/sessions/${sessionId}/navigate`, { body: { direction: args.direction } });
    case "apc_move_virtual_cursor": return await api.request(`/api/sessions/${sessionId}/move`, { body: { x: args.x, y: args.y } });
    case "apc_activate": return await api.request(`/api/sessions/${sessionId}/activate`, { body: {} });
    case "apc_set_text": return await api.request(`/api/sessions/${sessionId}/set-text`, { body: { text: args.text } });
    case "apc_scroll": return await api.request(`/api/sessions/${sessionId}/scroll`, { body: { direction: args.direction, amount: args.amount ?? "small" } });
    case "apc_list_adapter_actions": return await api.request(`/api/sessions/${sessionId}/adapter-actions`);
    case "apc_run_adapter_action": return await api.request(`/api/sessions/${sessionId}/adapter-action`, { body: { actionId: args.actionId, input: args.input ?? {} } });
    case "apc_list_workflows": return await api.request("/api/workflows");
    case "apc_run_workflow": return await api.request(`/api/sessions/${sessionId}/workflow`, { body: { workflowId: args.workflowId, inputs: args.inputs ?? {} } });
    case "apc_execute_computer_actions": return await api.request(`/api/sessions/${sessionId}/computer-actions`, { body: { actions: args.actions } });
    case "apc_end_session": return await api.request(`/api/sessions/${sessionId}/end`, { body: { reason: "Ended through the MCP agent interface." } });
    case "apc_read_evidence": return await api.request(`/api/evidence?limit=${encodeURIComponent(String(args.limit ?? 100))}${args.sessionId ? `&sessionId=${sessionId}` : ""}`);
    default: throw new Error(`Unknown MCP tool '${name}'.`);
  }
}

function resultContent(value: unknown): Record<string, unknown> {
  const text = JSON.stringify(value, null, 2);
  return {
    resultType: "complete",
    content: [{ type: "text", text }],
    structuredContent: value && typeof value === "object" ? value : { value },
    isError: Boolean(value && typeof value === "object" && "ok" in value && (value as { ok: unknown }).ok === false),
  };
}

async function handle(request: JsonRpcRequest): Promise<unknown> {
  const method = request.method ?? "";
  const params = request.params ?? {};
  switch (method) {
    case "server/discover":
      protocolMode = "modern";
      return {
        resultType: "complete",
        supportedVersions: MODERN_PROTOCOLS,
        capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
        _meta: {
          "io.modelcontextprotocol/serverInfo": { name: SERVER_NAME, title: "Agent Personal Controller", version: SERVER_VERSION },
        },
        instructions: "Use a human-issued approval token to start unlisted targets. The server never injects global mouse or keyboard input.",
        ttlMs: 300000,
        cacheScope: "private",
      };
    case "initialize": {
      protocolMode = "legacy";
      const requested = String(params.protocolVersion ?? LEGACY_PROTOCOLS[0]);
      const protocolVersion = LEGACY_PROTOCOLS.includes(requested) ? requested : LEGACY_PROTOCOLS[0];
      return {
        protocolVersion,
        capabilities: { tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
        serverInfo: { name: SERVER_NAME, title: "Agent Personal Controller", version: SERVER_VERSION },
        instructions: "Use a human-issued approval token to start unlisted targets. The server never injects global mouse or keyboard input.",
      };
    }
    case "ping": return {};
    case "tools/list": return { resultType: "complete", tools, ttlMs: 300000, cacheScope: "private" };
    case "tools/call": return resultContent(await callTool(String(params.name), params.arguments ?? {}));
    case "resources/list":
      return { resultType: "complete", resources: [
        { uri: "apc://runtime", name: "Controller runtime", description: "Current sanitized runtime and bridge status", mimeType: "application/json" },
        { uri: "apc://adapters", name: "Adapter registry", description: "Registered target-scoped application adapters", mimeType: "application/json" },
        { uri: "apc://workflows", name: "Workflow catalog", description: "Registered deterministic controller workflows", mimeType: "application/json" },
        { uri: "apc://sessions", name: "Controller sessions", description: "Current agent controller sessions", mimeType: "application/json" },
      ] };
    case "resources/read": {
      const uri = String(params.uri ?? "");
      let value: unknown;
      if (uri === "apc://runtime") value = await client().request("/api/runtime");
      else if (uri === "apc://adapters") value = await client().request("/api/adapters");
      else if (uri === "apc://workflows") value = await client().request("/api/workflows");
      else if (uri === "apc://sessions") value = await client().request("/api/sessions");
      else throw new Error(`Unknown resource '${uri}'.`);
      return { resultType: "complete", contents: [{ uri, mimeType: "application/json", text: JSON.stringify(value, null, 2) }] };
    }
    case "prompts/list": return { resultType: "complete", prompts: [], ttlMs: 300000, cacheScope: "private" };
    default: throw new Error(`Method '${method}' is not supported.`);
  }
}

function send(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function processRequest(request: JsonRpcRequest): Promise<void> {
  const isNotification = request.id === undefined || request.id === null;
  try {
    const meta = request.params?._meta as Record<string, unknown> | undefined;
    const requestedVersion = meta?.["io.modelcontextprotocol/protocolVersion"];
    if (request.method === "server/discover" && !meta) {
      throw new Error("server/discover requires params._meta protocol metadata.");
    }
    if (requestedVersion && MODERN_PROTOCOLS.includes(String(requestedVersion))) protocolMode = "modern";
    if (protocolMode === "modern" && request.method !== "server/discover" && !meta) {
      throw new Error("Modern MCP requests must include params._meta with io.modelcontextprotocol protocol metadata.");
    }
    if (request.method === "notifications/initialized" || request.method === "initialized" || request.method === "notifications/cancelled") return;
    const result = await handle(request);
    if (!isNotification) send({ jsonrpc: "2.0", id: request.id, result });
  } catch (error) {
    if (!isNotification) {
      send({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: asError(error).message } });
    }
  }
}

async function main(): Promise<void> {
  process.stderr.write(`[${SERVER_NAME}] MCP stdio server ${SERVER_VERSION}; controller server must already be running.\n`);
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  for await (const line of lines) {
    if (!String(line).trim()) continue;
    try {
      const message = JSON.parse(String(line));
      if (Array.isArray(message)) {
        for (const item of message) await processRequest(item);
      } else {
        await processRequest(message);
      }
    } catch (error) {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: `Parse error: ${asError(error).message}` } });
    }
  }
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`[${SERVER_NAME}] Fatal: ${asError(error).stack ?? asError(error).message}\n`);
    process.exit(1);
  });
}
