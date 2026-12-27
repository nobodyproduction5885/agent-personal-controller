import { AppError } from "../shared/errors";
import type { ComputerAction, ElementSelector, JsonPrimitive, NavigationDirection, ScrollDirection } from "../shared/types";
import type { ControllerApplication } from "../core/factory";
import { parseRequestUrl, readJsonBody, requireOperator, requireToken, routeSessionPath, sendJson } from "./httpUtils";


const sessionQueues = new WeakMap<object, Map<string, Promise<void>>>();

async function acquireSessionQueue(application: object, sessionId: string): Promise<() => void> {
  let queues = sessionQueues.get(application);
  if (!queues) {
    queues = new Map();
    sessionQueues.set(application, queues);
  }
  const previous = queues.get(sessionId) ?? Promise.resolve();
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  const tail = previous.then(() => gate);
  queues.set(sessionId, tail);
  await previous;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseGate();
    void tail.then(() => {
      if (queues?.get(sessionId) === tail) queues.delete(sessionId);
    });
  };
}

function requestSource(request: any): "dashboard" | "api" | "cli" | "mcp" | "computer-use" {
  const value = String(request.headers["x-apc-source"] ?? "api").toLowerCase();
  if (["dashboard", "api", "cli", "mcp", "computer-use"].includes(value)) return value as any;
  return "api";
}

function requiredString(body: Record<string, any>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new AppError("INVALID_ARGUMENT", `'${key}' must be a non-empty string.`, 400);
  }
  return value;
}

function optionalString(body: Record<string, any>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new AppError("INVALID_ARGUMENT", `'${key}' must be a string.`, 400);
  return value;
}

export async function handleApiRequest(
  request: any,
  response: any,
  application: ControllerApplication,
  tokens: { operatorToken: string; agentToken: string },
  onShutdown?: () => void,
): Promise<boolean> {
  const url = parseRequestUrl(request, application.config.server.host);
  if (!url.pathname.startsWith("/api/")) {
    return false;
  }

  const method = String(request.method ?? "GET").toUpperCase();
  const source = requestSource(request);
  if (url.pathname === "/api/health" && method === "GET") {
    sendJson(response, 200, { ok: true, data: await application.controller.getHealth() });
    return true;
  }

  const tokenScope = requireToken(request, url, tokens);



  if (url.pathname === "/api/operator/shutdown" && method === "POST") {
    requireOperator(tokenScope);
    sendJson(response, 202, { ok: true, data: { message: "Controller shutdown accepted." } });
    setTimeout(() => onShutdown?.(), 25);
    return true;
  }

  if (url.pathname === "/api/operator/pause-all" && method === "POST") {
    requireOperator(tokenScope);
    const body = await readJsonBody(request);
    sendJson(response, 200, { ok: true, data: await application.controller.pauseAll(optionalString(body, "reason")) });
    return true;
  }

  if (url.pathname === "/api/operator/resume-all" && method === "POST") {
    requireOperator(tokenScope);
    sendJson(response, 200, { ok: true, data: await application.controller.resumeAll() });
    return true;
  }

  if (url.pathname === "/api/operator/end-all" && method === "POST") {
    requireOperator(tokenScope);
    const body = await readJsonBody(request);
    sendJson(response, 200, { ok: true, data: await application.controller.endAll(optionalString(body, "reason")) });
    return true;
  }

  if (url.pathname === "/api/runtime" && method === "GET") {
    sendJson(response, 200, {
      ok: true,
      data: {
        appName: application.config.appName,
        version: application.config.version,
        platform: application.config.bridge.platform,
        server: { host: application.config.server.host, port: application.config.server.port },
        policy: application.controller.policy.getConfigSummary(),
      },
    });
    return true;
  }

  if (url.pathname === "/api/targets" && method === "GET") {
    sendJson(response, 200, { ok: true, data: await application.controller.listTargets() });
    return true;
  }

  if (url.pathname === "/api/targets/approve" && method === "POST") {
    requireOperator(tokenScope);
    const body = await readJsonBody(request);
    sendJson(response, 200, { ok: true, data: await application.controller.approveTarget(requiredString(body, "targetId")) });
    return true;
  }

  if (url.pathname === "/api/sessions" && method === "GET") {
    const includeEnded = url.searchParams.get("includeEnded") === "1";
    sendJson(response, 200, { ok: true, data: application.controller.listSessions(includeEnded) });
    return true;
  }

  if (url.pathname === "/api/sessions" && method === "POST") {
    const body = await readJsonBody(request);
    const result = await application.controller.startSession(requiredString(body, "targetId"), optionalString(body, "approvalToken"));
    sendJson(response, 201, { ok: result.ok, data: result });
    return true;
  }


  if (url.pathname === "/api/adapters" && method === "GET") {
    sendJson(response, 200, { ok: true, data: application.controller.adapters.list() });
    return true;
  }

  if (url.pathname === "/api/adapters/reload" && method === "POST") {
    requireOperator(tokenScope);
    sendJson(response, 200, { ok: true, data: application.controller.adapters.load() });
    return true;
  }

  if (url.pathname === "/api/workflows" && method === "GET") {
    sendJson(response, 200, { ok: true, data: application.workflows.list() });
    return true;
  }

  if (url.pathname === "/api/workflows/reload" && method === "POST") {
    requireOperator(tokenScope);
    sendJson(response, 200, { ok: true, data: application.workflows.load() });
    return true;
  }

  if (url.pathname === "/api/evidence" && method === "GET") {
    const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit") ?? 100)));
    const sessionId = url.searchParams.get("sessionId") ?? undefined;
    sendJson(response, 200, { ok: true, data: await application.controller.evidence.readRecent(limit, sessionId) });
    return true;
  }

  const sessionRoute = routeSessionPath(url.pathname);
  if (!sessionRoute) {
    throw new AppError("NOT_FOUND", `API route '${url.pathname}' was not found.`, 404);
  }

  const { sessionId, action } = sessionRoute;
  if (!action && method === "GET") {
    sendJson(response, 200, { ok: true, data: application.controller.getSessionState(sessionId) });
    return true;
  }
  if (action === "adapter-actions" && method === "GET") {
    sendJson(response, 200, { ok: true, data: application.controller.listAdapterActions(sessionId) });
    return true;
  }
  if (method !== "POST") {
    throw new AppError("METHOD_NOT_ALLOWED", `Method ${method} is not allowed for this route.`, 405);
  }

  const releaseSessionQueue = await acquireSessionQueue(application, sessionId);
  try {
    const body = await readJsonBody(request);
    let result: unknown;
    switch (action) {
    case "observe":
      result = await application.controller.observe(sessionId, { source });
      break;
    case "inspect":
      result = application.controller.inspect(sessionId);
      break;
    case "select":
      result = await application.controller.select(sessionId, (body.selector ?? body) as ElementSelector, { source });
      break;
    case "navigate": {
      const direction = requiredString(body, "direction") as "next" | "previous" | "first" | "last" | NavigationDirection;
      const allowed = ["next", "previous", "first", "last", "up", "down", "left", "right"];
      if (!allowed.includes(direction)) throw new AppError("INVALID_DIRECTION", `Direction '${direction}' is invalid.`, 400);
      result = await application.controller.navigate(sessionId, direction, { source });
      break;
    }
    case "move": {
      const x = Number(body.x);
      const y = Number(body.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new AppError("INVALID_POINT", "x and y must be finite numbers.", 400);
      result = await application.controller.moveVirtualCursor(sessionId, { x, y }, { source });
      break;
    }
    case "activate":
      result = await application.controller.activate(sessionId, { source });
      break;
    case "set-text":
      if (typeof body.text !== "string") throw new AppError("INVALID_TEXT", "text must be a string.", 400);
      result = await application.controller.setText(sessionId, body.text, { source });
      break;
    case "scroll": {
      const direction = requiredString(body, "direction") as ScrollDirection;
      if (!["up", "down", "left", "right"].includes(direction)) {
        throw new AppError("INVALID_DIRECTION", `Scroll direction '${direction}' is invalid.`, 400);
      }
      const amount = body.amount === "large" ? "large" : "small";
      result = await application.controller.scroll(sessionId, direction, amount, { source });
      break;
    }
    case "pause":
      requireOperator(tokenScope);
      result = await application.controller.pause(sessionId, optionalString(body, "reason"));
      break;
    case "resume":
      requireOperator(tokenScope);
      result = await application.controller.resume(sessionId);
      break;
    case "end":
      result = await application.controller.endSession(sessionId, optionalString(body, "reason"));
      break;
    case "adapter-action": {
      const actionId = requiredString(body, "actionId");
      if (body.input !== undefined && (body.input === null || typeof body.input !== "object" || Array.isArray(body.input))) {
        throw new AppError("INVALID_ADAPTER_INPUT", "input must be a JSON object.", 400);
      }
      result = await application.controller.runAdapterAction(sessionId, actionId, body.input ?? {}, { source });
      break;
    }
    case "computer-actions": {
      if (!Array.isArray(body.actions)) throw new AppError("INVALID_ACTIONS", "actions must be an array.", 400);
      result = await application.controller.executeComputerActions(sessionId, body.actions as ComputerAction[]);
      break;
    }
    case "workflow": {
      const workflowId = requiredString(body, "workflowId");
      const inputs = (body.inputs ?? {}) as Record<string, JsonPrimitive>;
      result = await application.workflows.run(workflowId, sessionId, inputs);
      break;
    }
    case "command":
      result = await executeGenericCommand(application, sessionId, body, tokenScope, source);
      break;
    default:
      throw new AppError("NOT_FOUND", `Session action '${action ?? ""}' was not found.`, 404);
  }

  const resultOk = typeof result === "object" && result !== null && "ok" in result ? Boolean((result as { ok: unknown }).ok) : true;
    sendJson(response, 200, { ok: resultOk, data: result });
    return true;
  } finally {
    releaseSessionQueue();
  }
}

async function executeGenericCommand(
  application: ControllerApplication,
  sessionId: string,
  body: Record<string, any>,
  tokenScope: "operator" | "agent",
  source: "dashboard" | "api" | "cli" | "mcp" | "computer-use",
): Promise<unknown> {
  const command = requiredString(body, "command").replaceAll("_", "-");
  switch (command) {
    case "observe": return await application.controller.observe(sessionId, { source });
    case "inspect": return application.controller.inspect(sessionId);
    case "next": return await application.controller.navigate(sessionId, "next", { source });
    case "previous": return await application.controller.navigate(sessionId, "previous", { source });
    case "up": case "down": case "left": case "right":
      return await application.controller.navigate(sessionId, command as NavigationDirection, { source });
    case "activate": return await application.controller.activate(sessionId, { source });
    case "set-text":
      if (typeof body.text !== "string") throw new AppError("INVALID_TEXT", "text must be a string.", 400);
      return await application.controller.setText(sessionId, body.text, { source });
    case "scroll":
      return await application.controller.scroll(
        sessionId,
        (body.direction ?? "down") as ScrollDirection,
        body.amount === "large" ? "large" : "small",
        { source },
      );
    case "pause": requireOperator(tokenScope); return await application.controller.pause(sessionId);
    case "resume": requireOperator(tokenScope); return await application.controller.resume(sessionId);
    case "end": return await application.controller.endSession(sessionId);
    case "adapter-action":
      return await application.controller.runAdapterAction(sessionId, requiredString(body, "actionId"), body.input ?? {}, { source });
    case "run-workflow":
      return await application.workflows.run(requiredString(body, "workflowId"), sessionId, body.inputs ?? {});
    default:
      throw new AppError("UNKNOWN_COMMAND", `Command '${command}' is not supported.`, 400);
  }
}
