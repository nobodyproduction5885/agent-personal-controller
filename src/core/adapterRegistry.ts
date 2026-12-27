const fs = require("node:fs");
const fsp = require("node:fs/promises");
const net = require("node:net");
const path = require("node:path");

import { AppError, asError } from "../shared/errors";
import type {
  AdapterActionDefinition,
  AdapterCatalog,
  AdapterConfig,
  AdapterDefinition,
  AdapterInvocationResult,
  PublicSessionState,
  TargetWindow,
} from "../shared/types";
import { matchesPattern, randomId } from "../shared/utils";
import { validateJsonSchema } from "./schemaValidator";

interface AdapterWireResponse {
  id: string;
  ok: boolean;
  result?: { message?: string; stateChanged?: boolean; output?: unknown };
  error?: { code?: string; message?: string; details?: unknown };
}

export class AdapterRegistry {
  private catalog: AdapterCatalog = { version: 1, adapters: [] };

  public constructor(private readonly config: AdapterConfig) {}

  public async initialize(): Promise<void> {
    await fsp.mkdir(this.config.socketDirectory, { recursive: true });
    this.load();
  }

  public load(): AdapterCatalog {
    if (!this.config.enabled || !fs.existsSync(this.config.registryFile)) {
      this.catalog = { version: 1, adapters: [] };
      return this.catalog;
    }
    const parsed = JSON.parse(fs.readFileSync(this.config.registryFile, "utf8")) as AdapterCatalog;
    if (!Number.isInteger(parsed.version) || !Array.isArray(parsed.adapters)) {
      throw new AppError("INVALID_ADAPTER_CATALOG", `Adapter registry '${this.config.registryFile}' is invalid.`, 500);
    }
    const ids = new Set<string>();
    for (const adapter of parsed.adapters) {
      this.validateAdapter(adapter);
      if (ids.has(adapter.id)) throw new AppError("DUPLICATE_ADAPTER", `Adapter id '${adapter.id}' is duplicated.`, 500);
      ids.add(adapter.id);
    }
    this.catalog = parsed;
    return this.catalog;
  }

  public list(): AdapterDefinition[] {
    return this.catalog.adapters.map((adapter) => ({ ...adapter, actions: adapter.actions.map((action) => ({ ...action })) }));
  }

  public matching(target: TargetWindow): AdapterDefinition[] {
    return this.catalog.adapters.filter((adapter) => {
      const processMatch = !adapter.processPatterns?.length || matchesPattern(target.processName, adapter.processPatterns);
      const titleMatch = !adapter.titlePatterns?.length || matchesPattern(target.title, adapter.titlePatterns);
      return processMatch && titleMatch;
    });
  }

  public actionsForTarget(target: TargetWindow): Array<AdapterActionDefinition & { adapterId: string; adapterName: string }> {
    return this.matching(target).flatMap((adapter) => adapter.actions.map((action) => ({
      ...action,
      adapterId: adapter.id,
      adapterName: adapter.name,
    })));
  }

  public async invoke(
    session: PublicSessionState,
    actionId: string,
    input: Record<string, unknown> = {},
    assertAuthority: () => void = () => {},
  ): Promise<AdapterInvocationResult> {
    const candidateAdapters = this.matching(session.target);
    const adapter = candidateAdapters.find((item) => item.actions.some((action) => action.id === actionId));
    if (!adapter) {
      throw new AppError("ADAPTER_ACTION_NOT_FOUND", `No adapter action '${actionId}' matches '${session.target.title}'.`, 404);
    }
    const action = adapter.actions.find((item) => item.id === actionId)!;
    validateJsonSchema(input, action.inputSchema, `adapter.${adapter.id}.${action.id}.input`);

    const endpoint = this.resolveEndpoint(adapter.endpoint);
    const id = randomId("adapter");
    const response = await this.send(endpoint, {
      id,
      method: "action.invoke",
      params: {
        adapterId: adapter.id,
        actionId,
        input,
        session: {
          id: session.id,
          target: {
            id: session.target.id,
            hwnd: session.target.hwnd,
            processId: session.target.processId,
            processName: session.target.processName,
            title: session.target.title,
          },
        },
      },
    }, assertAuthority);
    if (response.id !== id) {
      throw new AppError(
        "ADAPTER_RESPONSE_ID_MISMATCH",
        `Adapter '${adapter.id}' returned a response for a different request.`,
        502,
      );
    }
    if (!response.ok) {
      throw new AppError(
        response.error?.code ?? "ADAPTER_ACTION_FAILED",
        response.error?.message ?? `Adapter '${adapter.id}' rejected '${actionId}'.`,
        502,
        { adapterId: adapter.id, actionId, adapterDetails: response.error?.details },
      );
    }
    return {
      success: true,
      adapterId: adapter.id,
      actionId,
      message: response.result?.message ?? `Adapter action '${actionId}' completed.`,
      stateChanged: response.result?.stateChanged ?? !action.readOnly,
      output: response.result?.output,
    };
  }

  public resolveEndpoint(endpoint: string): string {
    if (process.platform === "win32") {
      return endpoint.startsWith("\\\\.\\pipe\\") ? endpoint : `\\\\.\\pipe\\${endpoint}`;
    }
    return path.isAbsolute(endpoint) ? endpoint : path.join(this.config.socketDirectory, `${endpoint}.sock`);
  }

  private async send(endpoint: string, request: Record<string, unknown>, assertAuthority: () => void): Promise<AdapterWireResponse> {
    return await new Promise<AdapterWireResponse>((resolve, reject) => {
      let settled = false;
      let buffer = "";
      const socket = net.createConnection(endpoint);
      const timer = setTimeout(() => finish(new AppError("ADAPTER_TIMEOUT", `Adapter endpoint '${endpoint}' timed out.`, 504)), this.config.requestTimeoutMs);
      const finish = (error?: Error, response?: AdapterWireResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { socket.destroy(); } catch {}
        if (error) reject(error); else resolve(response!);
      };
      socket.setEncoding("utf8");
      socket.on("connect", () => {
        try {
          assertAuthority();
          socket.write(`${JSON.stringify(request)}\n`, "utf8");
        } catch (error) {
          finish(asError(error));
        }
      });
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        if (buffer.length > 1_048_576) {
          finish(new AppError("ADAPTER_RESPONSE_TOO_LARGE", "Adapter response exceeded 1 MiB.", 502));
          return;
        }
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        try {
          const parsed = JSON.parse(buffer.slice(0, newline)) as AdapterWireResponse;
          finish(undefined, parsed);
        } catch (error) {
          finish(new AppError("ADAPTER_INVALID_RESPONSE", asError(error).message, 502));
        }
      });
      socket.on("error", (error: Error) => finish(new AppError("ADAPTER_UNAVAILABLE", `Adapter endpoint '${endpoint}' is unavailable: ${error.message}`, 503)));
      socket.on("end", () => {
        if (!settled) finish(new AppError("ADAPTER_CONNECTION_CLOSED", "Adapter closed without a response.", 502));
      });
    });
  }

  private validateAdapter(adapter: AdapterDefinition): void {
    if (!adapter.id || !adapter.name || !adapter.endpoint || !Array.isArray(adapter.actions)) {
      throw new AppError("INVALID_ADAPTER", "Every adapter requires id, name, endpoint, and actions.", 500);
    }
    if (!adapter.processPatterns?.length && !adapter.titlePatterns?.length) {
      throw new AppError("UNSCOPED_ADAPTER", `Adapter '${adapter.id}' must declare a process or title scope.`, 500);
    }
    const actionIds = new Set<string>();
    for (const action of adapter.actions) {
      if (!action.id || !action.title || !action.description || !action.inputSchema) {
        throw new AppError("INVALID_ADAPTER_ACTION", `Adapter '${adapter.id}' contains an incomplete action.`, 500);
      }
      if (actionIds.has(action.id)) throw new AppError("DUPLICATE_ADAPTER_ACTION", `Adapter action '${action.id}' is duplicated.`, 500);
      actionIds.add(action.id);
    }
  }
}
