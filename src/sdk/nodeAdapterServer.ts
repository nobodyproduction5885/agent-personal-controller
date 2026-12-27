const fs = require("node:fs");
const fsp = require("node:fs/promises");
const net = require("node:net");
const path = require("node:path");

import { asError } from "../shared/errors";

export interface AdapterActionContext {
  requestId: string;
  adapterId: string;
  actionId: string;
  session: {
    id: string;
    target: { id: string; hwnd: string; processId: number; processName: string; title: string };
  };
}

export interface AdapterHandlerResult {
  message: string;
  stateChanged?: boolean;
  output?: unknown;
}

export type AdapterHandler = (input: Record<string, unknown>, context: AdapterActionContext) => Promise<AdapterHandlerResult> | AdapterHandlerResult;

export interface NodeAdapterServerOptions {
  adapterId: string;
  endpoint: string;
  socketDirectory?: string;
  handlers: Record<string, AdapterHandler>;
  maxRequestBytes?: number;
}

export interface RunningAdapterServer {
  endpoint: string;
  close(): Promise<void>;
}

export async function createNodeAdapterServer(options: NodeAdapterServerOptions): Promise<RunningAdapterServer> {
  const endpoint = resolveEndpoint(options.endpoint, options.socketDirectory);
  if (process.platform !== "win32") {
    await fsp.mkdir(path.dirname(endpoint), { recursive: true });
    if (fs.existsSync(endpoint)) await fsp.unlink(endpoint);
  }
  const maxBytes = options.maxRequestBytes ?? 1_048_576;
  const server = net.createServer((socket: any) => {
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", async (chunk: string) => {
      buffer += chunk;
      if (buffer.length > maxBytes) {
        socket.end(`${JSON.stringify({ id: "unknown", ok: false, error: { code: "REQUEST_TOO_LARGE", message: "Adapter request exceeded the configured limit." } })}\n`);
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      let request: any;
      try {
        request = JSON.parse(line);
        if (request.method !== "action.invoke") throw new Error(`Unsupported method '${request.method}'.`);
        if (request.params?.adapterId !== options.adapterId) throw new Error(`Adapter id '${request.params?.adapterId}' does not match '${options.adapterId}'.`);
        const handler = options.handlers[request.params?.actionId];
        if (!handler) throw new Error(`Action '${request.params?.actionId}' is not registered.`);
        const context: AdapterActionContext = {
          requestId: String(request.id),
          adapterId: options.adapterId,
          actionId: String(request.params.actionId),
          session: request.params.session,
        };
        const result = await handler(request.params.input ?? {}, context);
        socket.end(`${JSON.stringify({ id: request.id, ok: true, result })}\n`);
      } catch (error) {
        socket.end(`${JSON.stringify({
          id: request?.id ?? "unknown",
          ok: false,
          error: { code: "ADAPTER_HANDLER_ERROR", message: asError(error).message },
        })}\n`);
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint, () => resolve());
  });
  if (process.platform !== "win32") {
    try { await fsp.chmod(endpoint, 0o600); } catch {}
  }
  return {
    endpoint,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (process.platform !== "win32") {
        try { if (fs.existsSync(endpoint)) await fsp.unlink(endpoint); } catch {}
      }
    },
  };
}

export function resolveEndpoint(endpoint: string, socketDirectory = ".data/adapters"): string {
  if (process.platform === "win32") {
    return endpoint.startsWith("\\\\.\\pipe\\") ? endpoint : `\\\\.\\pipe\\${endpoint}`;
  }
  return path.isAbsolute(endpoint) ? endpoint : path.resolve(socketDirectory, `${endpoint}.sock`);
}
