const fs = require("node:fs");
const path = require("node:path");

import { AppError } from "./errors";
import type { RuntimeDescriptor } from "./types";
import { findProjectRoot } from "./utils";

export type RuntimeRole = "operator" | "agent";

export function loadRuntimeDescriptor(filePath?: string): RuntimeDescriptor {
  const resolved = path.resolve(filePath ?? process.env.APC_RUNTIME ?? path.join(findProjectRoot(), ".data", "runtime.json"));
  if (!fs.existsSync(resolved)) {
    throw new AppError(
      "RUNTIME_NOT_FOUND",
      `Controller runtime file was not found at '${resolved}'. Start the local server first.`,
      503,
    );
  }
  const runtime = JSON.parse(fs.readFileSync(resolved, "utf8")) as RuntimeDescriptor;
  if (!runtime.baseUrl || !(runtime.agentToken || runtime.token)) {
    throw new AppError("INVALID_RUNTIME", `Runtime file '${resolved}' is invalid.`, 500);
  }
  return runtime;
}

export class RuntimeClient {
  public constructor(
    public readonly runtime: RuntimeDescriptor,
    public readonly role: RuntimeRole = "agent",
    public readonly source: "cli" | "mcp" | "computer-use" | "api" = "api",
  ) {}

  public async request<T>(apiPath: string, options: { method?: string; body?: unknown } = {}): Promise<T> {
    const token = this.role === "operator"
      ? this.runtime.operatorToken ?? this.runtime.token
      : this.runtime.agentToken ?? this.runtime.token;
    const response = await fetch(`${this.runtime.baseUrl}${apiPath}`, {
      method: options.method ?? (options.body === undefined ? "GET" : "POST"),
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-apc-source": this.source,
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const payload = await response.json().catch(() => ({ ok: false, error: { message: `HTTP ${response.status}` } }));
    if (!response.ok || payload.error) {
      throw new AppError(
        payload.error?.code ?? "HTTP_ERROR",
        payload.error?.message ?? `HTTP ${response.status}`,
        response.status,
        payload.error?.details,
      );
    }
    return payload.data as T;
  }
}
