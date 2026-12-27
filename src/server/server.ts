const http = require("node:http");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const childProcess = require("node:child_process");

import { AppError, asError } from "../shared/errors";
import { findProjectRoot, nowIso, randomId } from "../shared/utils";
import type { RuntimeDescriptor } from "../shared/types";
import { createControllerApplication, type ControllerApplication } from "../core/factory";
import { loadConfig } from "../core/config";
import { handleApiRequest } from "./apiRouter";
import { parseRequestUrl, sendJson, sendStaticFile, sendText } from "./httpUtils";

export interface RunningServer {
  application: ControllerApplication;
  server: any;
  runtime: RuntimeDescriptor;
  close(): Promise<void>;
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.toLowerCase().trim();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1" || normalized === "[::1]";
}

function securityHeaders(): Record<string, string> {
  return {
    "content-security-policy": [
      "default-src 'self'",
      "img-src 'self' data:",
      "style-src 'self'",
      "script-src 'self'",
      "connect-src 'self'",
      "font-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
    ].join("; "),
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=()",
  };
}

function openDashboard(url: string): void {
  try {
    if (process.platform === "win32") {
      childProcess.spawn("cmd.exe", ["/d", "/s", "/c", "start", "", url], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      }).unref();
    } else if (process.platform === "darwin") {
      childProcess.spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      childProcess.spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch (error) {
    process.stderr.write(`[apc] Could not open dashboard automatically: ${asError(error).message}\n`);
  }
}

function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireRuntimeLock(lockPath: string): void {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const descriptor = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, startedAt: nowIso() }), "utf8");
      } finally {
        fs.closeSync(descriptor);
      }
      return;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== "EEXIST") throw error;
      let ownerPid = 0;
      try {
        const owner = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: unknown };
        ownerPid = typeof owner.pid === "number" && Number.isInteger(owner.pid) ? owner.pid : 0;
      } catch {}
      if (ownerPid > 0 && processIsRunning(ownerPid)) {
        throw new AppError("SERVER_ALREADY_RUNNING", `Agent Personal Controller is already running (PID ${ownerPid}).`, 409);
      }
      try { fs.unlinkSync(lockPath); } catch {}
    }
  }
  throw new AppError("SERVER_LOCK_FAILED", "Could not acquire the controller runtime lock.", 500);
}

export async function startServer(options: { openBrowser?: boolean } = {}): Promise<RunningServer> {
  const projectRoot = findProjectRoot();
  const preflightConfig = loadConfig(projectRoot);
  const runtimeLockPath = `${preflightConfig.server.runtimeFile}.lock`;
  acquireRuntimeLock(runtimeLockPath);
  let application: ControllerApplication;
  try {
    application = await createControllerApplication();
  } catch (error) {
    try { fs.unlinkSync(runtimeLockPath); } catch {}
    throw error;
  }
  const { config } = application;
  if (!isLoopbackHost(config.server.host) && process.env.APC_ALLOW_REMOTE !== "1") {
    await application.controller.shutdown();
    throw new AppError(
      "LOOPBACK_REQUIRED",
      `Refusing to bind to '${config.server.host}'. Set APC_ALLOW_REMOTE=1 only after adding transport security.`,
      500,
    );
  }

  const operatorToken = randomId("operator");
  const agentToken = randomId("agent");
  const webRoot = path.join(projectRoot, "web");
  const demoRoot = path.join(projectRoot, "demo-target");
  const headers = securityHeaders();
  let requestShutdown: (() => void) | undefined;

  const server = http.createServer(async (request: any, response: any) => {
    try {
      for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
      const url = parseRequestUrl(request, config.server.host);
      if (await handleApiRequest(request, response, application, { operatorToken, agentToken }, requestShutdown)) return;

      if (url.pathname === "/" || url.pathname === "/dashboard") {
        const sent = await sendStaticFile(response, webRoot, "index.html", headers);
        if (!sent) throw new AppError("DASHBOARD_MISSING", "Dashboard index.html is missing.", 500);
        return;
      }
      if (url.pathname === "/demo" || url.pathname === "/demo/") {
        const sent = await sendStaticFile(response, demoRoot, "index.html", headers);
        if (!sent) throw new AppError("DEMO_MISSING", "Demo target index.html is missing.", 500);
        return;
      }
      if (url.pathname.startsWith("/demo/")) {
        const sent = await sendStaticFile(response, demoRoot, url.pathname.slice("/demo/".length), headers);
        if (!sent) sendText(response, 404, "Not found.");
        return;
      }
      if (url.pathname === "/favicon.svg") {
        const sent = await sendStaticFile(response, webRoot, "favicon.svg", headers);
        if (!sent) sendText(response, 404, "Not found.");
        return;
      }
      const sent = await sendStaticFile(response, webRoot, url.pathname, headers);
      if (!sent) sendText(response, 404, "Not found.");
    } catch (error) {
      const parsed = error instanceof AppError ? error : new AppError("INTERNAL_ERROR", asError(error).message, 500);
      if (!response.headersSent) {
        sendJson(response, parsed.statusCode, {
          ok: false,
          error: { code: parsed.code, message: parsed.message, details: parsed.details },
        });
      } else {
        response.end();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.server.port, config.server.host, () => resolve());
  }).catch(async (error) => {
    await application.controller.shutdown();
    try { fs.unlinkSync(runtimeLockPath); } catch {}
    throw error;
  });

  const boundAddress = server.address();
  const boundPort = typeof boundAddress === "object" && boundAddress ? boundAddress.port : config.server.port;
  const baseUrl = `http://${config.server.host}:${boundPort}`;
  const runtime: RuntimeDescriptor = {
    pid: process.pid,
    host: config.server.host,
    port: boundPort,
    token: operatorToken,
    operatorToken,
    agentToken,
    baseUrl,
    dashboardUrl: `${baseUrl}/dashboard?token=${encodeURIComponent(operatorToken)}`,
    startedAt: nowIso(),
    platform: application.controller.bridge.name,
    version: config.version,
  };
  await fsp.mkdir(path.dirname(config.server.runtimeFile), { recursive: true });
  await fsp.writeFile(config.server.runtimeFile, JSON.stringify(runtime, null, 2), { mode: 0o600 });
  try { await fsp.chmod(config.server.runtimeFile, 0o600); } catch {}

  await application.controller.evidence.log({
    type: "server.listening",
    ok: true,
    message: `Local controller API is listening on ${baseUrl}.`,
    details: { host: config.server.host, port: boundPort, pid: process.pid },
  });

  const shouldOpen = options.openBrowser ?? config.server.openBrowserOnStart;
  if (shouldOpen) openDashboard(runtime.dashboardUrl);

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await application.controller.shutdown();
    try {
      if (fs.existsSync(config.server.runtimeFile)) await fsp.unlink(config.server.runtimeFile);
    } catch {}
    try {
      if (fs.existsSync(runtimeLockPath)) await fsp.unlink(runtimeLockPath);
    } catch {}
  };

  requestShutdown = () => { void close(); };
  return { application, server, runtime, close };
}

async function main(): Promise<void> {
  const running = await startServer();
  process.stdout.write(`\n${running.application.config.appName} ${running.application.config.version}\n`);
  process.stdout.write(`Dashboard: ${running.runtime.baseUrl}/dashboard\n`);
  process.stdout.write(`Bridge: ${running.runtime.platform}\n`);
  process.stdout.write("Human mouse/keyboard injection: disabled\n\n");

  const shutdown = async () => {
    await running.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`[apc] Fatal: ${asError(error).stack ?? asError(error).message}\n`);
    process.exit(1);
  });
}
