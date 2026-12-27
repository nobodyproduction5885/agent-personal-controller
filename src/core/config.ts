const fs = require("node:fs");
const path = require("node:path");

import type { AppConfig } from "../shared/types";
import { findProjectRoot } from "../shared/utils";

const defaultConfig: AppConfig = {
  appName: "Agent Personal Controller",
  version: "0.1.0-pre-github",
  server: {
    host: "127.0.0.1",
    port: 3170,
    openBrowserOnStart: true,
    runtimeFile: ".data/runtime.json",
  },
  bridge: {
    platform: "auto",
    powershellExecutable: "pwsh.exe",
    scriptPath: "powershell/AgentPersonalController.Bridge.ps1",
    requestTimeoutMs: 15_000,
    maxElements: 1500,
    maxScreenshotPixels: 33_177_600,
    annotateActionableElements: true,
    maxOverlayElements: 30,
  },
  policy: {
    denyProcesses: ["winlogon", "logonui", "credentialuibroker", "consent", "securityhealthhost", "taskmgr"],
    denyTitlePatterns: ["windows security", "credential", "enter password", "sign in", "user account control"],
    allowProcesses: [],
    allowTitlePatterns: ["APC Demo Target"],
    requireApprovalForUnlisted: true,
    approvalTtlSeconds: 300,
    blockPasswordFields: true,
    maxActionsPerMinute: 120,
    maxSessionMinutes: 120,
    allowDestructiveWorkflows: false,
    allowDoubleActivate: false,
  },
  evidence: {
    directory: ".data/evidence",
    saveScreenshots: true,
    logTypedText: false,
    maxScreenshotCountPerSession: 250,
  },
  adapters: {
    enabled: true,
    registryFile: "config/adapters.json",
    requestTimeoutMs: 10_000,
    socketDirectory: ".data/adapters",
  },
  harness: {
    typingMode: "smart",
    screenshotAfterEachBatch: true,
    waitActionMilliseconds: 1200,
  },
  workflowsFile: "config/workflows.json",
};

function merge<T>(base: T, override: Partial<T>): T {
  const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override as Record<string, unknown>)) {
    const current = result[key];
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      current &&
      typeof current === "object" &&
      !Array.isArray(current)
    ) {
      result[key] = merge(current, value as never);
    } else if (value !== undefined) {
      result[key] = value;
    }
  }
  return result as T;
}

export function loadConfig(projectRoot = findProjectRoot()): AppConfig {
  const requestedPath = process.env.APC_CONFIG
    ? path.resolve(process.env.APC_CONFIG)
    : path.join(projectRoot, "config", "appsettings.json");

  let loaded: Partial<AppConfig> = {};
  if (fs.existsSync(requestedPath)) {
    loaded = JSON.parse(fs.readFileSync(requestedPath, "utf8")) as Partial<AppConfig>;
  }

  const config = merge(defaultConfig, loaded);
  if (process.env.APC_PLATFORM) {
    const platform = process.env.APC_PLATFORM.toLowerCase();
    if (platform === "auto" || platform === "windows" || platform === "mock") {
      config.bridge.platform = platform;
    } else {
      throw new Error(`APC_PLATFORM must be auto, windows, or mock; received '${process.env.APC_PLATFORM}'.`);
    }
  }
  if (process.env.APC_PORT) {
    config.server.port = Number(process.env.APC_PORT);
  }
  if (process.env.APC_HOST) {
    config.server.host = process.env.APC_HOST;
  }
  if (process.env.APC_OPEN_BROWSER) {
    config.server.openBrowserOnStart = process.env.APC_OPEN_BROWSER === "1" || process.env.APC_OPEN_BROWSER === "true";
  }

  config.server.runtimeFile = path.resolve(projectRoot, config.server.runtimeFile);
  config.bridge.scriptPath = path.resolve(projectRoot, config.bridge.scriptPath);
  config.evidence.directory = path.resolve(projectRoot, config.evidence.directory);
  config.adapters.registryFile = path.resolve(projectRoot, config.adapters.registryFile);
  config.adapters.socketDirectory = path.resolve(projectRoot, config.adapters.socketDirectory);
  config.workflowsFile = path.resolve(projectRoot, config.workflowsFile);

  validateConfig(config);
  return config;
}

function validateConfig(config: AppConfig): void {
  const fail = (message: string): never => { throw new Error(`Invalid Agent Personal Controller configuration: ${message}`); };
  if (!config.appName || !config.version) fail("appName and version are required.");
  if (!Number.isInteger(config.server.port) || config.server.port < 0 || config.server.port > 65535) fail("server.port must be an integer from 0 to 65535.");
  if (!config.server.host) fail("server.host is required.");
  if (!Number.isInteger(config.bridge.maxElements) || config.bridge.maxElements < 1 || config.bridge.maxElements > 100000) fail("bridge.maxElements must be 1..100000.");
  if (!Number.isInteger(config.bridge.maxScreenshotPixels) || config.bridge.maxScreenshotPixels < 10000) fail("bridge.maxScreenshotPixels must be at least 10000.");
  if (!Number.isInteger(config.bridge.maxOverlayElements) || config.bridge.maxOverlayElements < 0 || config.bridge.maxOverlayElements > 500) fail("bridge.maxOverlayElements must be 0..500.");
  if (!Number.isInteger(config.bridge.requestTimeoutMs) || config.bridge.requestTimeoutMs < 100) fail("bridge.requestTimeoutMs must be at least 100.");
  if (!Number.isInteger(config.policy.approvalTtlSeconds) || config.policy.approvalTtlSeconds < 1) fail("policy.approvalTtlSeconds must be positive.");
  if (!Number.isInteger(config.policy.maxActionsPerMinute) || config.policy.maxActionsPerMinute < 1) fail("policy.maxActionsPerMinute must be positive.");
  if (!Number.isInteger(config.policy.maxSessionMinutes) || config.policy.maxSessionMinutes < 1) fail("policy.maxSessionMinutes must be positive.");
  for (const [name, value] of Object.entries({
    denyProcesses: config.policy.denyProcesses, denyTitlePatterns: config.policy.denyTitlePatterns,
    allowProcesses: config.policy.allowProcesses, allowTitlePatterns: config.policy.allowTitlePatterns,
  })) {
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) fail(`policy.${name} must be a string array.`);
  }
  if (!Number.isInteger(config.evidence.maxScreenshotCountPerSession) || config.evidence.maxScreenshotCountPerSession < 0) fail("evidence.maxScreenshotCountPerSession must be zero or positive.");
  if (!Number.isInteger(config.adapters.requestTimeoutMs) || config.adapters.requestTimeoutMs < 100) fail("adapters.requestTimeoutMs must be at least 100.");
  if (!["replace", "append", "smart"].includes(config.harness.typingMode)) fail("harness.typingMode is invalid.");
  if (!Number.isInteger(config.harness.waitActionMilliseconds) || config.harness.waitActionMilliseconds < 0) fail("harness.waitActionMilliseconds must be zero or positive.");
}
