#!/usr/bin/env node
/**
 * Direct OpenAI Computer Use -> Agent Personal Controller harness.
 *
 * The controller server must already be running and a human operator must have
 * created an approved session. This script uses the scoped agent token and
 * cannot issue target approvals or resume a human-paused session.
 *
 * Required environment:
 *   OPENAI_API_KEY
 * Optional:
 *   OPENAI_MODEL (default: gpt-5.6)
 *   APC_RUNTIME   (default: .data/runtime.json)
 *   APC_SESSION_ID
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const task = option("--task") || args.find((arg) => !arg.startsWith("--") && arg !== option("--session") && arg !== option("--max-turns"));
const runtimePath = path.resolve(option("--runtime") || process.env.APC_RUNTIME || ".data/runtime.json");
const model = option("--model") || process.env.OPENAI_MODEL || "gpt-5.6";
const maxTurns = Number(option("--max-turns") || "30");

if (!process.env.OPENAI_API_KEY) {
  throw new Error("OPENAI_API_KEY is required for the direct Computer Use harness.");
}
if (!task) {
  throw new Error('Provide a task with --task "...".');
}
if (!fs.existsSync(runtimePath)) {
  throw new Error(`Controller runtime not found: ${runtimePath}`);
}
const runtime = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
const controllerToken = runtime.agentToken || runtime.token;

async function controller(apiPath, body) {
  const response = await fetch(`${runtime.baseUrl}${apiPath}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${controllerToken}`, "content-type": "application/json", "x-apc-source": "computer-use" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json();
  if (!response.ok || payload.error) {
    throw new Error(payload.error?.message || `Controller HTTP ${response.status}`);
  }
  return payload.data;
}

async function resolveSession() {
  const requested = option("--session") || process.env.APC_SESSION_ID;
  if (requested) return requested;
  const sessions = await controller("/api/sessions");
  const active = sessions.filter((session) => session.status === "active");
  if (active.length !== 1) {
    throw new Error(`Expected exactly one active approved session; found ${active.length}. Pass --session explicitly.`);
  }
  return active[0].id;
}

async function openai(body) {
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const payload = await response.json();
  if (!response.ok) {
    throw new Error(`OpenAI API ${response.status}: ${JSON.stringify(payload)}`);
  }
  return payload;
}

function outputText(response) {
  if (typeof response.output_text === "string" && response.output_text) return response.output_text;
  return (response.output || [])
    .filter((item) => item.type === "message")
    .flatMap((item) => item.content || [])
    .filter((item) => item.type === "output_text")
    .map((item) => item.text)
    .join("\n");
}

function computerCalls(response) {
  return (response.output || []).filter((item) => item.type === "computer_call");
}

async function main() {
  const sessionId = await resolveSession();
  const initial = await controller(`/api/sessions/${encodeURIComponent(sessionId)}/observe`, {});
  const dimensions = `${initial.observation?.screenshotWidth || "unknown"}x${initial.observation?.screenshotHeight || "unknown"}`;
  const instructions = [
    task,
    "You are controlling exactly one approved target through Agent Personal Controller.",
    `The target viewport is ${dimensions}.`,
    "Blue numbered boxes in screenshots mark accessible actionable controls; the green box is the current virtual focus.",
    "The physical Windows mouse and keyboard are unavailable by design.",
    "Clicks, movement, text, scrolling, and supported keypresses are translated into virtual-cursor and accessibility operations.",
    "Drag, unsafe key chords, password fields, and controls without semantic actions will stop and require a human or app adapter.",
    "Observe after important mutations and verify the visible result.",
  ].join("\n\n");

  let response = await openai({ model, tools: [{ type: "computer" }], input: instructions });
  for (let turn = 1; turn <= maxTurns; turn += 1) {
    const calls = computerCalls(response);
    if (calls.length === 0) {
      process.stdout.write(`${outputText(response) || JSON.stringify(response, null, 2)}\n`);
      return;
    }

    const outputs = [];
    for (const call of calls) {
      const pendingSafety = call.pending_safety_checks || call.safety_checks || [];
      if (pendingSafety.length) {
        throw new Error(`Computer Use requested safety acknowledgement; stopped for human review: ${JSON.stringify(pendingSafety)}`);
      }
      if (!Array.isArray(call.actions) || call.actions.length === 0) {
        throw new Error("Computer Use returned a computer_call without a non-empty actions array.");
      }
      const batch = await controller(`/api/sessions/${encodeURIComponent(sessionId)}/computer-actions`, {
        actions: call.actions,
      });
      if (!batch.screenshotBase64 || batch.screenshotMimeType !== "image/png") {
        throw new Error(`Computer Use requires a PNG frame; controller returned ${batch.screenshotMimeType || "none"}. Run the Windows bridge, not mock mode.`);
      }
      const stopped = batch.results?.find((result) => result.ok === false && result.requiresHuman);
      if (stopped) {
        throw new Error(`Controller stopped action '${stopped.command}' for human review: ${stopped.message}`);
      }
      outputs.push({
        type: "computer_call_output",
        call_id: call.call_id,
        output: {
          type: "computer_screenshot",
          image_url: `data:image/png;base64,${batch.screenshotBase64}`,
          detail: "original",
        },
      });
    }

    response = await openai({
      model,
      tools: [{ type: "computer" }],
      previous_response_id: response.id,
      input: outputs,
    });
  }
  throw new Error(`Maximum Computer Use turns exceeded (${maxTurns}).`);
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exit(1);
});
