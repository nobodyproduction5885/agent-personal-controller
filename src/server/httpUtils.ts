const crypto = require("node:crypto");

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");

import { AppError } from "../shared/errors";

const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

export function sendJson(response: any, statusCode: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(body);
}

export function sendText(response: any, statusCode: number, text: string, contentType = "text/plain; charset=utf-8"): void {
  response.writeHead(statusCode, {
    "content-type": contentType,
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(text);
}

export async function readJsonBody(request: any, maxBytes = 1_048_576): Promise<Record<string, any>> {
  const chunks: any[] = [];
  let length = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > maxBytes) {
      throw new AppError("REQUEST_TOO_LARGE", `Request body exceeds ${maxBytes} bytes.`, 413);
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) {
    return {};
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Body must be a JSON object.");
    }
    return parsed;
  } catch (error) {
    throw new AppError("INVALID_JSON", error instanceof Error ? error.message : "Request body is invalid JSON.", 400);
  }
}

export function parseRequestUrl(request: any, host = "127.0.0.1"): URL {
  return new URL(request.url ?? "/", `http://${request.headers.host ?? host}`);
}

export type TokenScope = "operator" | "agent";

export function requireToken(
  request: any,
  url: URL,
  tokens: { operatorToken: string; agentToken: string },
): TokenScope {
  const authorization = String(request.headers.authorization ?? "");
  const bearer = authorization.toLowerCase().startsWith("bearer ") ? authorization.slice(7) : "";
  const supplied = bearer || String(request.headers["x-apc-token"] ?? "") || url.searchParams.get("token") || "";
  if (safeTokenEqual(supplied, tokens.operatorToken)) return "operator";
  if (safeTokenEqual(supplied, tokens.agentToken)) return "agent";
  throw new AppError("UNAUTHORIZED", "A valid local controller token is required.", 401);
}

function safeTokenEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, "utf8");
  const rightBuffer = Buffer.from(right, "utf8");
  if (leftBuffer.length !== rightBuffer.length) return false;
  return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

export function requireOperator(scope: TokenScope): void {
  if (scope !== "operator") {
    throw new AppError("OPERATOR_REQUIRED", "This operation requires the human operator token.", 403);
  }
}

export async function sendStaticFile(
  response: any,
  root: string,
  requestedPath: string,
  headers: Record<string, string> = {},
): Promise<boolean> {
  const safePath = requestedPath.replace(/^\/+/, "");
  const resolved = path.resolve(root, safePath);
  const normalizedRoot = path.resolve(root) + path.sep;
  if (resolved !== path.resolve(root) && !resolved.startsWith(normalizedRoot)) {
    throw new AppError("PATH_TRAVERSAL", "Requested static path is outside the allowed root.", 403);
  }
  if (!fs.existsSync(resolved) || !(await fsp.stat(resolved)).isFile()) {
    return false;
  }
  const bytes = await fsp.readFile(resolved);
  const extension = path.extname(resolved).toLowerCase();
  response.writeHead(200, {
    "content-type": contentTypes[extension] ?? "application/octet-stream",
    "content-length": bytes.length,
    "cache-control": extension === ".html" ? "no-store" : "no-cache",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  response.end(bytes);
  return true;
}

export function routeSessionPath(pathname: string): { sessionId: string; action?: string } | undefined {
  const match = /^\/api\/sessions\/([^/]+)(?:\/([^/]+))?$/.exec(pathname);
  if (!match?.[1]) return undefined;
  return { sessionId: decodeURIComponent(match[1]), action: match[2] ? decodeURIComponent(match[2]) : undefined };
}
