#!/usr/bin/env node
/**
 * NDJSON gateway for multi-mouse, workflow-buttons, HID, or other local tools.
 *
 * Input example:
 *   {"deviceId":"mouse-2","control":"pause","event":"pressed"}
 *
 * The gateway does not read hardware itself. It consumes normalized events from
 * an existing device listener and routes only configured operator commands.
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runtimePath = path.resolve(process.env.APC_RUNTIME || path.join(root, ".data/runtime.json"));
const bindingsPath = path.resolve(process.argv[2] || path.join(root, "config/supervisor-bindings.json"));
const runtime = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
const catalog = JSON.parse(fs.readFileSync(bindingsPath, "utf8"));

async function post(apiPath, body = {}) {
  const response = await fetch(`${runtime.baseUrl}${apiPath}`, {
    method: "POST",
    headers: { authorization: `Bearer ${runtime.operatorToken || runtime.token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json();
  if (!response.ok || payload.error) throw new Error(payload.error?.message || `HTTP ${response.status}`);
  return payload.data;
}

async function route(action, event) {
  switch (action) {
    case "pause-all": return await post("/api/operator/pause-all", { reason: `Supervisor event ${event.deviceId}:${event.control}` });
    case "resume-all": return await post("/api/operator/resume-all");
    case "end-all": return await post("/api/operator/end-all", { reason: `Supervisor event ${event.deviceId}:${event.control}` });
    case "open-dashboard": {
      const command = process.platform === "win32" ? "cmd.exe" : process.platform === "darwin" ? "open" : "xdg-open";
      const args = process.platform === "win32" ? ["/d", "/s", "/c", "start", "", runtime.dashboardUrl] : [runtime.dashboardUrl];
      spawn(command, args, { detached: true, stdio: "ignore" }).unref();
      return { opened: true };
    }
    default: throw new Error(`Unknown supervisor action '${action}'.`);
  }
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (!line.trim()) continue;
  let event;
  try {
    event = JSON.parse(line);
    const binding = catalog.bindings.find((item) =>
      (item.deviceId === "*" || item.deviceId === event.deviceId) && item.control === event.control && item.event === event.event,
    );
    if (!binding) {
      process.stdout.write(`${JSON.stringify({ ok: false, ignored: true, event })}\n`);
      continue;
    }
    const result = await route(binding.action, event);
    process.stdout.write(`${JSON.stringify({ ok: true, action: binding.action, result })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: error.message, event })}\n`);
  }
}
