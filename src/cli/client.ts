const fs = require("node:fs");
const childProcess = require("node:child_process");

import { AppError, asError } from "../shared/errors";
import { loadRuntimeDescriptor, RuntimeClient, type RuntimeRole } from "../shared/runtimeClient";

interface ParsedArgs {
  command: string;
  positionals: string[];
  runtimeFile?: string;
  role: RuntimeRole;
  compact: boolean;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  let runtimeFile: string | undefined;
  let role: RuntimeRole = "operator";
  let compact = false;
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--runtime") runtimeFile = argv[++index];
    else if (value === "--agent") role = "agent";
    else if (value === "--compact") compact = true;
    else if (value) positionals.push(value);
  }
  return { command: positionals.shift() ?? "help", positionals, runtimeFile, role, compact };
}

function usage(): string {
  return `agent-personal-controller CLI

Usage:
  npm run cli -- <command> [arguments] [--agent] [--runtime FILE] [--compact]

Operator commands:
  health
  runtime
  targets
  sessions [--all]
  approve <target-id>
  start <target-id> [approval-token]
  start-auto <title-or-process-fragment>
  pause <session-id>
  resume <session-id>
  panic [reason]
  resume-all
  end-all [reason]
  shutdown

Agent-safe commands:
  observe <session-id>
  inspect <session-id>
  select <session-id> <selector-json>
  next|previous|up|down|left|right <session-id>
  activate <session-id>
  set-text <session-id> <text>
  scroll <session-id> <up|down|left|right> [small|large]
  workflows
  adapters
  adapter-actions <session-id>
  adapter-run <session-id> <action-id> [input-json]
  run <session-id> <workflow-id> [inputs-json]
  actions <session-id> <actions-json-or-@file>
  end <session-id>
  evidence [session-id] [limit]
  open-dashboard

Examples:
  npm run cli -- targets
  npm run cli -- start-auto "APC Demo Target"
  npm run cli -- next session_abc --agent
  npm run cli -- set-text session_abc "APC synthetic task" --agent
`;
}

function required(values: string[], index: number, name: string): string {
  const value = values[index];
  if (!value) throw new Error(`Missing required argument: ${name}`);
  return value;
}

function parseJsonArgument(value: string): unknown {
  const text = value.startsWith("@") ? fs.readFileSync(value.slice(1), "utf8") : value;
  return JSON.parse(text);
}

function openUrl(url: string): void {
  if (process.platform === "win32") {
    childProcess.spawn("cmd.exe", ["/d", "/s", "/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
  } else if (process.platform === "darwin") {
    childProcess.spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
  } else {
    childProcess.spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
  }
}

async function execute(parsed: ParsedArgs): Promise<unknown> {
  if (parsed.command === "help" || parsed.command === "--help" || parsed.command === "-h") {
    return usage();
  }
  const runtime = loadRuntimeDescriptor(parsed.runtimeFile);
  if (parsed.command === "runtime") return runtime;
  if (parsed.command === "open-dashboard") {
    openUrl(runtime.dashboardUrl);
    return { ok: true, dashboardUrl: runtime.dashboardUrl };
  }

  const client = new RuntimeClient(runtime, parsed.role, "cli");
  const args = parsed.positionals;
  switch (parsed.command) {
    case "health": return await client.request("/api/health");
    case "panic": return await client.request("/api/operator/pause-all", { body: { reason: args.join(" ") || undefined } });
    case "resume-all": return await client.request("/api/operator/resume-all", { body: {} });
    case "end-all": return await client.request("/api/operator/end-all", { body: { reason: args.join(" ") || undefined } });
    case "shutdown": return await client.request("/api/operator/shutdown", { body: {} });
    case "targets": return await client.request("/api/targets");
    case "sessions": return await client.request(`/api/sessions${args.includes("--all") ? "?includeEnded=1" : ""}`);
    case "approve": return await client.request("/api/targets/approve", { body: { targetId: required(args, 0, "target-id") } });
    case "start": return await client.request("/api/sessions", { body: { targetId: required(args, 0, "target-id"), approvalToken: args[1] } });
    case "start-auto": {
      if (parsed.role !== "operator") throw new Error("start-auto requires the operator role.");
      const query = required(args, 0, "title-or-process-fragment").toLowerCase();
      const targets = await client.request<any[]>("/api/targets");
      const matches = targets.filter((target) => target.title.toLowerCase().includes(query) || target.processName.toLowerCase().includes(query));
      if (matches.length !== 1) {
        throw new Error(matches.length === 0 ? `No target matched '${query}'.` : `${matches.length} targets matched '${query}'; use an exact target id.`);
      }
      const target = matches[0];
      let approvalToken: string | undefined;
      if (!target.approved) {
        const approval = await client.request<any>("/api/targets/approve", { body: { targetId: target.id } });
        approvalToken = approval.token;
      }
      return await client.request("/api/sessions", { body: { targetId: target.id, approvalToken } });
    }
    case "observe": return await sessionPost(client, required(args, 0, "session-id"), "observe");
    case "inspect": return await sessionPost(client, required(args, 0, "session-id"), "inspect");
    case "select": return await sessionPost(client, required(args, 0, "session-id"), "select", { selector: parseJsonArgument(required(args, 1, "selector-json")) });
    case "next": case "previous": case "up": case "down": case "left": case "right":
      return await sessionPost(client, required(args, 0, "session-id"), "navigate", { direction: parsed.command });
    case "activate": return await sessionPost(client, required(args, 0, "session-id"), "activate");
    case "set-text": return await sessionPost(client, required(args, 0, "session-id"), "set-text", { text: required(args, 1, "text") });
    case "scroll": return await sessionPost(client, required(args, 0, "session-id"), "scroll", { direction: required(args, 1, "direction"), amount: args[2] ?? "small" });
    case "pause": return await sessionPost(client, required(args, 0, "session-id"), "pause");
    case "resume": return await sessionPost(client, required(args, 0, "session-id"), "resume");
    case "end": return await sessionPost(client, required(args, 0, "session-id"), "end");
    case "workflows": return await client.request("/api/workflows");
    case "adapters": return await client.request("/api/adapters");
    case "adapter-actions": return await client.request(`/api/sessions/${encodeURIComponent(required(args, 0, "session-id"))}/adapter-actions`);
    case "adapter-run": return await sessionPost(client, required(args, 0, "session-id"), "adapter-action", {
      actionId: required(args, 1, "action-id"),
      input: args[2] ? parseJsonArgument(args[2]) : {},
    });
    case "run": return await sessionPost(client, required(args, 0, "session-id"), "workflow", {
      workflowId: required(args, 1, "workflow-id"),
      inputs: args[2] ? parseJsonArgument(args[2]) : {},
    });
    case "actions": return await sessionPost(client, required(args, 0, "session-id"), "computer-actions", {
      actions: parseJsonArgument(required(args, 1, "actions-json-or-@file")),
    });
    case "evidence": {
      const sessionId = args[0];
      const limit = Number(args[1] ?? 100);
      return await client.request(`/api/evidence?limit=${encodeURIComponent(String(limit))}${sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : ""}`);
    }
    default: throw new Error(`Unknown command '${parsed.command}'.\n\n${usage()}`);
  }
}

async function sessionPost(client: RuntimeClient, sessionId: string, action: string, body: unknown = {}): Promise<unknown> {
  return await client.request(`/api/sessions/${encodeURIComponent(sessionId)}/${action}`, { body });
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  const result = await execute(parsed);
  if (typeof result === "string") process.stdout.write(result);
  else process.stdout.write(`${JSON.stringify(result, null, parsed.compact ? 0 : 2)}\n`);
  if (result && typeof result === "object" && "ok" in result && (result as { ok?: unknown }).ok === false) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((error) => {
    const parsed = asError(error);
    const structured = parsed instanceof AppError
      ? { ok: false, error: { code: parsed.code, message: parsed.message, details: parsed.details } }
      : { ok: false, error: { code: "CLI_ERROR", message: parsed.message } };
    process.stdout.write(`${JSON.stringify(structured)}\n`);
    process.exit(1);
  });
}
