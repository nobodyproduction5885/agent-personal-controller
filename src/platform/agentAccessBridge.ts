import { AppError } from "../shared/errors";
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
import { PowerShellBridge } from "./powershellBridge";

interface AgentAccessWindowCandidate {
  nativeWindowHandle: number;
  processId: number;
  processName?: string | null;
  title: string;
  zOrder?: number;
}

interface AgentAccessWindow {
  elementId: string;
  title: string;
  processId: number;
  processName?: string | null;
  nativeWindowHandle: number;
}

interface AgentAccessElementState {
  enabled: boolean;
  offscreen: boolean;
  focused: boolean;
  keyboardFocusable: boolean;
  password: boolean;
  readOnly: boolean;
}

interface AgentAccessElement {
  id: string;
  parentId?: string | null;
  role: string;
  name: string;
  value?: string | null;
  automationId: string;
  className: string;
  frameworkId: string;
  localizedControlType: string;
  bounds: { x: number; y: number; width: number; height: number };
  state: AgentAccessElementState;
  supportedPatterns?: string[];
  supportedActions?: string[];
  children?: string[];
  depth: number;
  processId: number;
  nativeWindowHandle: number;
  runtimeId?: number[];
  fingerprint?: string;
}

interface AgentAccessSnapshot {
  id: string;
  capturedAtUtc: string;
  window: AgentAccessWindow;
  focusedElementId?: string | null;
  elements: AgentAccessElement[];
  truncated: boolean;
  maxDepth: number;
  maxElements: number;
  schemaVersion: string;
}

interface AgentAccessObservationStatus {
  sessionId: string;
  nativeWindowHandle: number;
  state: string;
  schemaVersion: string;
}

interface AgentAccessConnection {
  base: URL;
  clientId: string;
  clientSecret: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const DEFAULT_AGENTACCESS_URL = "http://127.0.0.1:8766";

function normalizedProcessName(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function stableHttpMessage(status: number): string {
  if (status === 401) return "AgentAccess rejected the configured client credentials.";
  if (status === 403) return "AgentAccess denied the requested read capability or target scope.";
  if (status === 404) return "AgentAccess could not resolve the requested target or resource.";
  if (status === 409) return "AgentAccess rejected the request because the target or snapshot state changed.";
  if (status === 429) return "AgentAccess rate-limited the client request.";
  return `AgentAccess secure API returned HTTP ${status}.`;
}

export class AgentAccessBridge implements PlatformBridge {
  public readonly name = "agentaccess-secure-read-bridge";
  public readonly supportsRealWindows = true;

  private readonly captureBridge: PlatformBridge;
  private started = false;
  private stopping = false;
  private unresolvedStart = false;
  private observationTail: Promise<void> = Promise.resolve();
  private readonly pendingStops = new Map<string, AgentAccessConnection>();

  public constructor(
    private readonly config: BridgeConfig,
    captureBridge?: PlatformBridge,
  ) {
    this.captureBridge = captureBridge ?? new PowerShellBridge(config);
    this.assertLoopbackUrl();
  }

  public async start(): Promise<void> {
    if (this.started) return;
    this.requireCredentials();
    await this.captureBridge.start();
    try {
      await this.ping();
      this.started = true;
      this.stopping = false;
    } catch (error) {
      await this.captureBridge.stop();
      throw error;
    }
  }

  public async stop(): Promise<void> {
    this.stopping = true;
    await this.observationTail;
    try {
      let cleanupError: unknown;
      for (const [sessionId, connection] of this.pendingStops) {
        try { await this.stopObservation(sessionId, connection); } catch (error) { cleanupError = error; }
      }
      if (cleanupError) throw cleanupError;
      if (this.unresolvedStart) throw this.cleanupFailed();
    } finally {
      await this.captureBridge.stop();
      this.started = false;
    }
  }

  public async ping(): Promise<{ name: string; version: string; capabilities: string[] }> {
    await this.authorizedWindows();
    return {
      name: this.name,
      version: "phase-a-readonly",
      capabilities: [
        "agentaccess:windows-read",
        "agentaccess:observation-manage",
        "capture:local-apc-readonly",
        "mutations:blocked-pending-agentaccess-21",
      ],
    };
  }

  public async listTargets(): Promise<TargetWindow[]> {
    const authorized = await this.authorizedWindows();
    const local = await this.captureBridge.listTargets();
    return authorized.flatMap((window) => {
      const target = local.find((candidate) => this.matchesWindow(candidate, window));
      return target ? [{ ...target, title: window.title }] : [];
    });
  }

  public async observe(target: TargetWindow, maxElements: number): Promise<BridgeObservation> {
    const snapshot = await this.readSnapshot(target);
    const localTarget = await this.resolveLocalTarget(target);
    const observedTarget: TargetWindow = {
      ...localTarget,
      id: target.id,
      hwnd: target.hwnd,
      processId: snapshot.window.processId,
      processName: snapshot.window.processName ?? target.processName,
      title: snapshot.window.title,
    };
    return {
      target: observedTarget,
      capturedAt: snapshot.capturedAtUtc,
      elements: snapshot.elements.slice(0, maxElements).map((element) => this.mapElement(element)),
      warnings: [
        "AgentAccess read-only semantics are active; semantic mutations are blocked until agent-accessibility-windows#21 is proven.",
      ],
    };
  }

  public async capture(target: TargetWindow, overlay?: CaptureOverlay): Promise<{
    screenshotBase64: string;
    mimeType: string;
    width: number;
    height: number;
    warnings: string[];
  }> {
    // Both read capabilities must still authorize this exact target before framing it.
    await this.readSnapshot(target);
    const localTarget = await this.resolveLocalTarget(target);
    const capture = await this.captureBridge.capture(localTarget, overlay);
    // Never adopt a frame whose target disappeared/replaced itself during the local read.
    await this.resolveScopedLocalTarget(target);
    return {
      ...capture,
      warnings: [
        ...capture.warnings,
        "Semantic state came from AgentAccess; target-frame capture came from APC's existing read-only local capture path.",
      ],
    };
  }

  public async activate(_target: TargetWindow, _element: AutomationElementSnapshot): Promise<BridgeActionResult> {
    throw this.mutationBlocked();
  }

  public async setText(
    _target: TargetWindow,
    _element: AutomationElementSnapshot,
    _text: string,
  ): Promise<BridgeActionResult> {
    throw this.mutationBlocked();
  }

  public async scroll(
    _target: TargetWindow,
    _element: AutomationElementSnapshot,
    _direction: ScrollDirection,
    _amount: "small" | "large",
  ): Promise<BridgeActionResult> {
    throw this.mutationBlocked();
  }

  private mutationBlocked(): AppError {
    return new AppError(
      "AGENTACCESS_MUTATION_BLOCKED",
      "AgentAccess mutation routing is disabled until agent-accessibility-windows#21 has exact Windows background-safety evidence.",
      409,
      { prerequisite: "Nobodyworld/agent-accessibility-windows#21" },
    );
  }

  private async resolveLocalTarget(target: TargetWindow): Promise<TargetWindow> {
    const local = await this.captureBridge.listTargets();
    const resolved = local.find((candidate) =>
      candidate.hwnd === target.hwnd &&
      candidate.processId === target.processId &&
      normalizedProcessName(candidate.processName) === normalizedProcessName(target.processName),
    );
    if (!resolved) {
      throw new AppError(
        "TARGET_BINDING_LOST",
        "The exact AgentAccess target is no longer available to APC's local capture path.",
        409,
      );
    }
    return resolved;
  }

  private matchesWindow(target: TargetWindow, window: AgentAccessWindowCandidate): boolean {
    const processName = normalizedProcessName(window?.processName);
    return Number.isSafeInteger(window?.nativeWindowHandle) && window.nativeWindowHandle > 0 &&
      Number.isSafeInteger(window.processId) && window.processId > 0 &&
      String(window.nativeWindowHandle) === target.hwnd && window.processId === target.processId &&
      processName !== "" && processName !== "unknown" &&
      processName === normalizedProcessName(target.processName);
  }

  private async authorizedWindows(connection?: AgentAccessConnection): Promise<AgentAccessWindowCandidate[]> {
    const windows = await this.request<AgentAccessWindowCandidate[]>("/v1/windows", "GET", undefined, connection);
    if (!Array.isArray(windows) || windows.some((window) =>
      !window || typeof window !== "object" || typeof window.title !== "string")) {
      throw this.invalidResponse();
    }
    return windows;
  }

  public async assertExactLocalTarget(target: TargetWindow): Promise<void> {
    // A revoked AgentAccess provider cannot perform discovery. Protected replay
    // still validates its original request/grant on the secure server; first
    // reject a replaced or missing local APC target without publishing authority.
    await this.resolveLocalTarget(target);
  }

  private async resolveScopedLocalTarget(target: TargetWindow, connection?: AgentAccessConnection): Promise<TargetWindow> {
    if (!(await this.authorizedWindows(connection)).some((window) => this.matchesWindow(target, window))) {
      throw new AppError("TARGET_BINDING_LOST", "AgentAccess no longer exposes the exact authorized target.", 409);
    }
    return await this.resolveLocalTarget(target);
  }

  private readSnapshot(target: TargetWindow): Promise<AgentAccessSnapshot> {
    // The upstream manager permits one active observation per HWND. Serialize transient
    // reads, including frame authorization, and drain this queue when the bridge stops.
    const authority = { ...target };
    const read = this.observationTail.then(async () => {
      if (this.stopping) {
        throw new AppError("AGENTACCESS_BRIDGE_STOPPED", "The AgentAccess bridge is stopping or stopped.", 409);
      }
      if (this.pendingStops.size > 0 || this.unresolvedStart) throw this.cleanupFailed();
      return await this.readObservationSnapshot(authority);
    });
    this.observationTail = read.then(() => undefined, () => undefined);
    return read;
  }

  private async readObservationSnapshot(target: TargetWindow): Promise<AgentAccessSnapshot> {
    // Keep the originating endpoint and credentials through DELETE, even if the
    // process environment changes while this read is in flight.
    const connection = this.connection();
    await this.resolveScopedLocalTarget(target, connection);
    let sessionId: string | undefined;
    try {
      const status = await this.request<AgentAccessObservationStatus>("/v1/observations", "POST", {
        nativeWindowHandle: Number(target.hwnd),
        schemaVersion: "1.1",
        debounceMs: 25,
        captureTimeoutMs: Math.max(100, Math.min(5000, this.config.requestTimeoutMs)),
        journalCapacity: 32,
        snapshotCapacity: 2,
        signalCapacity: 8,
        maxConsecutiveFailures: 1,
        maxDepth: 12,
        maxElements: Math.max(10, Math.min(10000, this.config.maxElements)),
        maxValueLength: 4000,
      }, connection, (headers) => {
        // Created carries the owned session in Location before its JSON body.
        // Retain it even if body parsing or body receipt subsequently fails.
        const location = /^\/v1\/observations\/(obs_[a-f0-9]{32})$/.exec(headers.get("location") ?? "");
        if (location) {
          sessionId = location[1]!;
          this.pendingStops.set(sessionId, connection);
        }
      });
      if (typeof status?.sessionId !== "string" || !/^obs_[a-f0-9]{32}$/.test(status.sessionId) ||
        (sessionId !== undefined && sessionId !== status.sessionId)) throw this.invalidResponse();
      sessionId = status.sessionId;
      this.pendingStops.set(sessionId, connection);
      if (status.nativeWindowHandle !== Number(target.hwnd)) {
        throw new AppError("TARGET_BINDING_LOST", "AgentAccess started an observation for a different target.", 409);
      }
      if (status.schemaVersion !== "1.1" || !["starting", "running"].includes(status.state)) {
        throw this.invalidResponse();
      }
      const latest = `/v1/observations/${sessionId}/snapshots/latest`;
      let snapshot: AgentAccessSnapshot;
      try {
        snapshot = await this.request<AgentAccessSnapshot>(latest, "GET", undefined, connection);
      } catch (error) {
        // Start normally retains its initial snapshot. Only a missing retained
        // snapshot warrants one refresh and a bounded wait on this same session.
        if (!(error instanceof AppError) || error.code !== "AGENTACCESS_HTTP_404") throw error;
        const refreshed = await this.request<{ sessionId: string; accepted: boolean }>(
          `/v1/observations/${sessionId}/refresh`, "POST", undefined, connection,
        );
        if (refreshed?.sessionId !== sessionId || refreshed.accepted !== true) throw this.invalidResponse();
        for (let attempt = 0; ; attempt += 1) {
          await new Promise<void>((resolve) => setTimeout(resolve, 100));
          try {
            snapshot = await this.request<AgentAccessSnapshot>(latest, "GET", undefined, connection);
            break;
          } catch (retryError) {
            if (attempt >= 2 || !(retryError instanceof AppError) || retryError.code !== "AGENTACCESS_HTTP_404") {
              throw retryError;
            }
          }
        }
      }
      return this.validateSnapshot(snapshot, target);
    } catch (error) {
      if (!sessionId && error instanceof AppError &&
        ["AGENTACCESS_TIMEOUT", "AGENTACCESS_UNAVAILABLE", "AGENTACCESS_INVALID_RESPONSE"].includes(error.code)) {
        // A lost start response may have created a session. Do not create more
        // sessions when its ownership cannot be recovered without guessing.
        this.unresolvedStart = true;
      }
      throw error;
    } finally {
      if (sessionId) await this.stopObservation(sessionId, connection);
    }
  }

  private async stopObservation(sessionId: string, connection: AgentAccessConnection): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const status = await this.request<AgentAccessObservationStatus>(
          `/v1/observations/${sessionId}`, "DELETE", undefined, connection,
        );
        if (status?.sessionId !== sessionId || status.schemaVersion !== "1.1" ||
          !["stopped", "windowLost", "faulted"].includes(status.state)) throw this.invalidResponse();
        this.pendingStops.delete(sessionId);
        return;
      } catch {
        // An inaccessible session (including HTTP 404) is not proof of cleanup.
        // Keep ownership so shutdown can retry with the original connection.
      }
    }
    throw this.cleanupFailed();
  }

  private cleanupFailed(): AppError {
    return new AppError("AGENTACCESS_OBSERVATION_CLEANUP_FAILED",
      "AgentAccess observation cleanup could not be confirmed; further semantic reads are blocked.", 503);
  }

  private validateSnapshot(snapshot: AgentAccessSnapshot, target: TargetWindow): AgentAccessSnapshot {
    if (!snapshot?.window || !Array.isArray(snapshot.elements) ||
      typeof snapshot.capturedAtUtc !== "string" || snapshot.schemaVersion !== "1.0") {
      throw this.invalidResponse();
    }
    if (!this.matchesWindow(target, snapshot.window)) {
      throw new AppError("TARGET_BINDING_LOST", "AgentAccess returned a snapshot for a different target identity.", 409);
    }
    if (!snapshot.elements.every((element) => {
      const state = element?.state;
      const bounds = element?.bounds;
      return element && typeof element.id === "string" && typeof element.role === "string" &&
        typeof element.name === "string" && state &&
        [state.enabled, state.offscreen, state.focused, state.keyboardFocusable, state.password, state.readOnly]
          .every((value) => typeof value === "boolean") &&
        bounds && [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) &&
        (element.value == null || typeof element.value === "string") &&
        (element.supportedPatterns === undefined || (Array.isArray(element.supportedPatterns) &&
          element.supportedPatterns.every((value) => typeof value === "string"))) &&
        (element.supportedActions === undefined || (Array.isArray(element.supportedActions) &&
          element.supportedActions.every((value) => typeof value === "string")));
    })) throw this.invalidResponse();
    return snapshot;
  }

  private invalidResponse(): AppError {
    return new AppError("AGENTACCESS_INVALID_RESPONSE", "AgentAccess returned an invalid read response.", 502);
  }

  private mapElement(element: AgentAccessElement): AutomationElementSnapshot {
    const patterns = this.patternsFor(element);
    return {
      id: element.id,
      parentId: element.parentId ?? undefined,
      name: element.name ?? "",
      automationId: element.automationId ?? "",
      className: element.className ?? "",
      controlType: element.role || element.localizedControlType || "Custom",
      controlTypeId: 0,
      bounds: {
        x: Math.round(element.bounds?.x ?? 0),
        y: Math.round(element.bounds?.y ?? 0),
        width: Math.max(0, Math.round(element.bounds?.width ?? 0)),
        height: Math.max(0, Math.round(element.bounds?.height ?? 0)),
      },
      depth: element.depth ?? 0,
      enabled: Boolean(element.state?.enabled),
      offscreen: Boolean(element.state?.offscreen),
      keyboardFocusable: Boolean(element.state?.keyboardFocusable),
      hasKeyboardFocus: Boolean(element.state?.focused),
      isPassword: Boolean(element.state?.password),
      value: element.state?.password ? undefined : element.value ?? undefined,
      helpText: "",
      patterns,
      actionable: patterns.some((pattern) =>
        ["Invoke", "Value", "RangeValue", "Toggle", "SelectionItem", "ExpandCollapse", "Scroll"].includes(pattern),
      ),
    };
  }

  private patternsFor(element: AgentAccessElement): string[] {
    const patterns = new Set<string>();
    const names: Record<string, string> = {
      invoke: "Invoke", value: "Value", rangevalue: "RangeValue", toggle: "Toggle",
      selectionitem: "SelectionItem", expandcollapse: "ExpandCollapse", scroll: "Scroll",
    };
    const actions: Record<string, string> = {
      invoke: "Invoke", setvalue: "Value", setrangevalue: "RangeValue", toggle: "Toggle",
      select: "SelectionItem", expand: "ExpandCollapse", collapse: "ExpandCollapse",
      scrollforward: "Scroll", scrollbackward: "Scroll",
    };
    for (const value of element.supportedPatterns ?? []) {
      const key = value.toLowerCase().replace(/patternidentifiers\.pattern$/, "");
      if (Object.hasOwn(names, key)) patterns.add(names[key]!);
    }
    for (const value of element.supportedActions ?? []) {
      const key = value.toLowerCase();
      if (Object.hasOwn(actions, key)) patterns.add(actions[key]!);
    }
    return [...patterns];
  }

  private requireCredentials(): { clientId: string; clientSecret: string } {
    const clientId = process.env.APC_AGENTACCESS_CLIENT_ID?.trim();
    const clientSecret = process.env.APC_AGENTACCESS_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      throw new AppError(
        "AGENTACCESS_CREDENTIALS_REQUIRED",
        "Set APC_AGENTACCESS_CLIENT_ID and APC_AGENTACCESS_CLIENT_SECRET in the local process environment before using the AgentAccess bridge.",
        500,
      );
    }
    return { clientId, clientSecret };
  }

  private assertLoopbackUrl(): URL {
    const configured = process.env.APC_AGENTACCESS_URL?.trim() || DEFAULT_AGENTACCESS_URL;
    let parsed: URL;
    try {
      parsed = new URL(configured);
    } catch {
      throw new AppError("AGENTACCESS_URL_INVALID", "APC_AGENTACCESS_URL must be a valid absolute URL.", 500);
    }
    if (!["http:", "https:"].includes(parsed.protocol) || !LOOPBACK_HOSTS.has(parsed.hostname)) {
      throw new AppError(
        "AGENTACCESS_URL_NOT_LOOPBACK",
        "AgentAccess bridge connections are restricted to loopback HTTP(S).",
        500,
      );
    }
    if (parsed.username || parsed.password || (parsed.pathname && parsed.pathname !== "/") || parsed.search || parsed.hash) {
      throw new AppError(
        "AGENTACCESS_URL_INVALID",
        "AgentAccess URL must contain only loopback scheme, host, and optional port; credentials and path data are not allowed.",
        500,
      );
    }
    return parsed;
  }

  private connection(): AgentAccessConnection {
    return { base: this.assertLoopbackUrl(), ...this.requireCredentials() };
  }

  private async request<T>(pathname: string, method: "GET" | "POST" | "DELETE",
    body?: unknown, connection = this.connection(), onAcceptedHeaders?: (headers: Headers) => void): Promise<T> {
    const { base, clientId, clientSecret } = connection;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
    try {
      const response = await fetch(new URL(pathname, base).toString(), {
        method,
        headers: {
          "Accept": "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          "X-AgentAccess-Client-Id": clientId,
          "X-AgentAccess-Client-Secret": clientSecret,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: "no-store",
        redirect: "manual",
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new AppError("AGENTACCESS_REDIRECT_BLOCKED", "AgentAccess redirects are not permitted.", 502);
      }
      if (!response.ok) {
        await response.body?.cancel();
        // Provider bodies and even errorCode fields are untrusted and may contain credentials.
        throw new AppError(
          `AGENTACCESS_HTTP_${response.status}`, stableHttpMessage(response.status),
          response.status, { status: response.status },
        );
      }
      onAcceptedHeaders?.(response.headers);
      const text = await response.text();
      try {
        return JSON.parse(text) as T;
      } catch {
        throw this.invalidResponse();
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (controller.signal.aborted) {
        throw new AppError("AGENTACCESS_TIMEOUT", "AgentAccess secure API request timed out.", 504);
      }
      throw new AppError("AGENTACCESS_UNAVAILABLE", "AgentAccess secure API is unavailable on the configured loopback endpoint.", 503);
    } finally {
      clearTimeout(timer);
    }
  }
}
