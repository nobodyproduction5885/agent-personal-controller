const childProcess = require("node:child_process");
const crypto = require("node:crypto");
const readline = require("node:readline");
const fs = require("node:fs");
const path = require("node:path");

import { AppError, asError } from "../shared/errors";
import type {
  AutomationElementSnapshot,
  BridgeActionResult,
  BridgeConfig,
  BridgeObservation,
  CaptureOverlay,
  PlatformBridge,
  ScrollDirection,
  TargetWindow,
} from "../shared/types";
import { randomId } from "../shared/utils";

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface BridgeResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: { code?: string; message?: string; details?: unknown };
}

interface BackgroundActionResponse {
  ok: boolean;
  result?: BridgeActionResult;
  error?: { code?: string; message?: string; details?: Record<string, unknown> };
}

export interface NativeHelperStderrSummary extends Record<string, unknown> {
  exitCode: number | null;
  stderrPresent: boolean;
  stderrByteLength: number;
  stderrSha256: string | null;
}

export class NativeHelperStderrAccumulator {
  private readonly hash = crypto.createHash("sha256");
  private stderrByteLength = 0;
  private finalized = false;

  public update(chunk: unknown): void {
    if (this.finalized) {
      throw new Error("Native helper stderr diagnostics are already finalized.");
    }
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    this.stderrByteLength += bytes.length;
    this.hash.update(bytes);
  }

  public summarize(exitCode: number | null): NativeHelperStderrSummary {
    if (this.finalized) {
      throw new Error("Native helper stderr diagnostics can be finalized only once.");
    }
    this.finalized = true;
    return {
      exitCode,
      stderrPresent: this.stderrByteLength > 0,
      stderrByteLength: this.stderrByteLength,
      stderrSha256: this.stderrByteLength > 0 ? this.hash.digest("hex") : null,
    };
  }
}

export function summarizeNativeHelperStderr(
  stderr: string,
  exitCode: number | null,
): NativeHelperStderrSummary {
  const accumulator = new NativeHelperStderrAccumulator();
  if (stderr.length > 0) {
    accumulator.update(stderr);
  }
  return accumulator.summarize(exitCode);
}

function publicNativeHelperMessage(code: string, message?: string): string {
  if (code === "BACKGROUND_ACTION_FAILED" || code === "UIA_ACTION_FAILED" || code === "BACKGROUND_ACTION_PROCESS_FAILED") {
    return "The native background action helper failed while executing the semantic action.";
  }
  return typeof message === "string" && message.length > 0
    ? message.slice(0, 512)
    : "The background-safe UI Automation action failed.";
}

export class PowerShellBridge implements PlatformBridge {
  public readonly name = "windows-powershell-uia-bridge";
  public readonly supportsRealWindows = true;

  private child: any;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly backgroundActionDll: string;
  private started = false;

  public constructor(private readonly config: BridgeConfig) {
    const projectRoot = path.resolve(path.dirname(config.scriptPath), "..");
    this.backgroundActionDll = path.join(
      projectRoot,
      "dist",
      "native-actions",
      "AgentPersonalController.BackgroundActions.dll",
    );
  }

  public async start(): Promise<void> {
    if (this.started) {
      return;
    }
    if (process.platform !== "win32") {
      throw new AppError("WINDOWS_REQUIRED", "The PowerShell UI Automation bridge requires Windows.", 500);
    }
    if (!fs.existsSync(this.config.scriptPath)) {
      throw new AppError("BRIDGE_SCRIPT_MISSING", `Bridge script not found: ${this.config.scriptPath}`, 500);
    }

    const candidates = [this.config.powershellExecutable, "pwsh.exe", "powershell.exe"];
    let lastError: Error | undefined;
    for (const executable of [...new Set(candidates.filter(Boolean))]) {
      try {
        await this.spawn(executable);
        this.started = true;
        await this.ping();
        return;
      } catch (error) {
        lastError = asError(error);
        await this.stop();
      }
    }
    throw new AppError("BRIDGE_START_FAILED", lastError?.message ?? "Unable to start PowerShell bridge.", 500);
  }

  private async spawn(executable: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const child = childProcess.spawn(
        executable,
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", this.config.scriptPath],
        { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
      );
      this.child = child;
      const onError = (error: Error) => {
        if (!settled) {
          settled = true;
          reject(error);
        }
      };
      child.once("error", onError);
      child.once("spawn", () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });

      const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      lines.on("line", (line: string) => this.handleLine(line));
      child.stderr.on("data", (chunk: unknown) => {
        const text = String(chunk).trim();
        if (text) {
          process.stderr.write(`[apc-bridge] ${text}\n`);
        }
      });
      child.on("exit", (code: number | null, signal: string | null) => {
        this.started = false;
        const error = new Error(`PowerShell bridge exited (code=${code ?? "null"}, signal=${signal ?? "none"}).`);
        for (const pending of this.pending.values()) {
          clearTimeout(pending.timer);
          pending.reject(error);
        }
        this.pending.clear();
      });
    });
  }

  private handleLine(line: string): void {
    let response: BridgeResponse;
    try {
      response = JSON.parse(line) as BridgeResponse;
    } catch {
      process.stderr.write(`[apc-bridge] Ignored non-JSON stdout: ${line}\n`);
      return;
    }
    const pending = this.pending.get(response.id);
    if (!pending) {
      return;
    }
    this.pending.delete(response.id);
    clearTimeout(pending.timer);
    if (response.ok) {
      pending.resolve(response.result);
    } else {
      pending.reject(
        new AppError(
          response.error?.code ?? "BRIDGE_ERROR",
          response.error?.message ?? "The PowerShell bridge returned an error.",
          500,
          { bridgeDetails: response.error?.details },
        ),
      );
    }
  }

  private async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (!this.child || !this.child.stdin || this.child.killed) {
      throw new AppError("BRIDGE_NOT_RUNNING", "The PowerShell bridge is not running.", 500);
    }
    const id = randomId("bridge");
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AppError("BRIDGE_TIMEOUT", `Bridge method '${method}' timed out.`, 504));
      }, this.config.requestTimeoutMs);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      this.child.stdin.write(`${JSON.stringify({ id, method, params })}\n`, "utf8");
    });
  }

  private async runBackgroundAction(
    action: "activate" | "setText" | "scroll",
    target: TargetWindow,
    element: AutomationElementSnapshot,
    values: { text?: string; direction?: ScrollDirection; amount?: "small" | "large" } = {},
  ): Promise<BridgeActionResult> {
    if (!fs.existsSync(this.backgroundActionDll)) {
      throw new AppError(
        "BACKGROUND_ACTION_HELPER_MISSING",
        "The background-safe Windows action helper is not built. Run scripts/build-windows.ps1 before using semantic mutations.",
        500,
      );
    }

    const request = JSON.stringify({
      action,
      hwnd: target.hwnd,
      expectedProcessId: target.processId,
      elementId: element.id,
      ...values,
    });

    const response = await new Promise<BackgroundActionResponse>((resolve, reject) => {
      const processHandle = childProcess.spawn("dotnet", [this.backgroundActionDll], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = "";
      const stderrDiagnostics = new NativeHelperStderrAccumulator();
      let settled = false;
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        callback();
      };
      const timer = setTimeout(() => {
        try {
          processHandle.kill();
        } catch {}
        finish(() => reject(new AppError("BACKGROUND_ACTION_TIMEOUT", "The background-safe UI Automation action timed out.", 504)));
      }, this.config.requestTimeoutMs);

      processHandle.once("error", (error: Error & { code?: string }) =>
        finish(() =>
          reject(
            new AppError(
              "BACKGROUND_ACTION_PROCESS_START_FAILED",
              "The native background action helper could not be started.",
              500,
              { processErrorCode: error.code ?? "unknown" },
            ),
          ),
        ),
      );
      processHandle.stdout.on("data", (chunk: unknown) => {
        stdout += String(chunk);
        if (stdout.length > 1_048_576) {
          try {
            processHandle.kill();
          } catch {}
          finish(() => reject(new AppError("BACKGROUND_ACTION_OUTPUT_LIMIT", "The background action helper exceeded its output limit.", 500)));
        }
      });
      processHandle.stderr.on("data", (chunk: unknown) => {
        stderrDiagnostics.update(chunk);
      });
      processHandle.once("close", (code: number | null) => {
        finish(() => {
          const stderrSummary = stderrDiagnostics.summarize(code);
          let parsed: BackgroundActionResponse;
          try {
            parsed = JSON.parse(stdout.trim()) as BackgroundActionResponse;
          } catch {
            reject(
              new AppError(
                code === 0 ? "BACKGROUND_ACTION_RESPONSE_INVALID" : "BACKGROUND_ACTION_PROCESS_FAILED",
                code === 0
                  ? "The background action helper returned invalid JSON."
                  : "The background action helper exited without a structured response.",
                500,
                stderrSummary,
              ),
            );
            return;
          }
          if (code !== 0) {
            parsed.error ??= {
              code: "BACKGROUND_ACTION_PROCESS_FAILED",
              message: "The background action helper process failed.",
              details: {},
            };
            parsed.error.details = {
              ...parsed.error.details,
              ...stderrSummary,
            };
          }
          resolve(parsed);
        });
      });
      processHandle.stdin.end(`${request}\n`, "utf8");
    });

    if (!response.ok || !response.result) {
      const code = response.error?.code ?? "BACKGROUND_ACTION_FAILED";
      throw new AppError(
        code,
        publicNativeHelperMessage(code, response.error?.message),
        code === "FOREGROUND_CHANGED" ? 409 : 500,
        { bridgeDetails: response.error?.details },
      );
    }

    return response.result;
  }

  public async stop(): Promise<void> {
    if (this.child && !this.child.killed) {
      try {
        this.child.stdin.end();
      } catch {}
      try {
        this.child.kill();
      } catch {}
    }
    this.child = undefined;
    this.started = false;
  }

  public async ping(): Promise<{ name: string; version: string; capabilities: string[] }> {
    const base = await this.request<{ name: string; version: string; capabilities: string[] }>("ping");
    return {
      ...base,
      capabilities: [
        ...new Set([
          ...base.capabilities,
          fs.existsSync(this.backgroundActionDll)
            ? "background-actions:auto-focus-disabled"
            : "background-actions:not-built",
        ]),
      ],
    };
  }

  public async listTargets(): Promise<TargetWindow[]> {
    const result = await this.request<TargetWindow[] | TargetWindow | null>("listTargets");
    return Array.isArray(result) ? result : result ? [result] : [];
  }

  public async observe(target: TargetWindow, maxElements: number): Promise<BridgeObservation> {
    const result = await this.request<BridgeObservation>("observe", { hwnd: target.hwnd, maxElements });
    result.elements = Array.isArray(result.elements) ? result.elements : result.elements ? [result.elements] : [];
    result.warnings = Array.isArray(result.warnings) ? result.warnings : result.warnings ? [result.warnings] : [];
    return result;
  }

  public async capture(target: TargetWindow, overlay?: CaptureOverlay): Promise<{
    screenshotBase64: string;
    mimeType: string;
    width: number;
    height: number;
    warnings: string[];
  }> {
    return await this.request("capture", {
      hwnd: target.hwnd,
      overlay: overlay ?? null,
      maxScreenshotPixels: this.config.maxScreenshotPixels,
    });
  }

  public async activate(target: TargetWindow, element: AutomationElementSnapshot): Promise<BridgeActionResult> {
    return await this.runBackgroundAction("activate", target, element);
  }

  public async setText(
    target: TargetWindow,
    element: AutomationElementSnapshot,
    text: string,
  ): Promise<BridgeActionResult> {
    return await this.runBackgroundAction("setText", target, element, { text });
  }

  public async scroll(
    target: TargetWindow,
    element: AutomationElementSnapshot,
    direction: ScrollDirection,
    amount: "small" | "large",
  ): Promise<BridgeActionResult> {
    return await this.runBackgroundAction("scroll", target, element, { direction, amount });
  }
}
