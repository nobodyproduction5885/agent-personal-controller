const crypto = require("node:crypto");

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
import { sha256 } from "../shared/utils";
import { AgentAccessBridge } from "./agentAccessBridge";

interface ActionConnection {
  base: URL;
  clientId: string;
  clientSecret: string;
}

interface AgentAccessElementState {
  enabled: boolean;
  offscreen: boolean;
  focused: boolean;
  keyboardFocusable: boolean;
  password: boolean;
  readOnly: boolean;
  selected?: boolean | null;
  toggleState?: string | null;
  expandCollapseState?: string | null;
}

interface AgentAccessActionElement {
  id: string;
  role: string;
  name: string;
  automationId: string;
  className: string;
  processId: number;
  nativeWindowHandle: number;
  runtimeId: number[];
  fingerprint: string;
  state: AgentAccessElementState;
  supportedActions: string[];
}

interface AgentAccessActionSnapshot {
  id: string;
  window: {
    processId: number;
    processName?: string | null;
    nativeWindowHandle: number;
    title: string;
  };
  elements: AgentAccessActionElement[];
  schemaVersion: string;
}

interface SnapshotEnvelope {
  snapshot: AgentAccessActionSnapshot;
}

interface ActionPlan {
  action: string;
  value?: string;
  postcondition?: Record<string, unknown>;
  pattern: string;
}

interface PreviewResponse {
  authorization?: { decision?: string; reasonCode?: string };
  policy?: { decision?: string; risk?: string };
  snapshotFound?: boolean;
  elementFound?: boolean;
  activeRegistrySnapshotId?: string | null;
}

interface ExecutionResponse {
  authorization?: { decision?: string; reasonCode?: string };
  policy?: { decision?: string; risk?: string };
  result?: {
    succeeded?: boolean;
    snapshotId?: string;
    elementId?: string;
    action?: string;
    errorCode?: string | null;
  } | null;
  postcondition?: {
    evaluated?: boolean;
    satisfied?: boolean;
    failedFields?: string[];
    errorCode?: string | null;
  } | null;
  verificationErrorCode?: string | null;
  schemaVersion?: string;
  errorCode?: string;
  approval?: { approvalId?: string };
}

interface HttpResult<T> {
  status: number;
  payload: T;
}

type PendingPhase = "fresh" | "approval" | "reconcile";

interface PendingTransaction {
  connection: ActionConnection;
  createdAt: number;
  phase: PendingPhase;
  envelope: Record<string, unknown>;
  plan: ActionPlan;
  snapshotId: string;
  actionElementId: string;
  idempotencyKey: string;
  idempotencyKeySha256: string;
  approvalId?: string;
}

const DEFAULT_URL = "http://127.0.0.1:8766";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const APPROVAL_TTL_MS = 5 * 60_000;
const MAX_PENDING = 64;
const SAFE_CODES = new Set([
  "OPERATOR_APPROVAL_REQUIRED",
  "CALLER_CONFIRMATION_REQUIRED",
  "UI_POLICY_DENIED",
  "ACTION_TARGET_UNAVAILABLE",
  "IDEMPOTENCY_KEY_REQUIRED",
  "INVALID_IDEMPOTENCY_KEY",
  "IDEMPOTENCY_CONFLICT",
  "IDEMPOTENCY_IN_PROGRESS",
  "IDEMPOTENCY_REPLAY_TARGET_EXPIRED",
  "APPROVAL_INVALID",
  "APPROVAL_CAPACITY_EXHAUSTED",
  "IDEMPOTENCY_CAPACITY_EXHAUSTED",
  "FOREGROUND_CHANGED",
  "ACTION_OUTCOME_UNKNOWN",
]);

function flag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function normalize(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function stableHttpMessage(status: number): string {
  if (status === 401) return "AgentAccess rejected the configured action credentials.";
  if (status === 403) return "AgentAccess denied the requested action capability or target scope.";
  if (status === 404) return "AgentAccess could not resolve the requested action target or resource.";
  if (status === 409) return "AgentAccess rejected the action because authority, policy, idempotency, or target state changed.";
  if (status === 422) return "AgentAccess could not verify the semantic action outcome.";
  if (status === 429) return "AgentAccess rate-limited the action client.";
  if (status === 503) return "AgentAccess action capacity is temporarily unavailable.";
  return `AgentAccess secure action API returned HTTP ${status}.`;
}

export function agentAccessMutationsEnabled(): boolean {
  return flag(process.env.APC_AGENTACCESS_MUTATIONS);
}

export class AgentAccessMutationBridge implements PlatformBridge {
  public readonly name = "agentaccess-secure-mutation-bridge";
  public readonly supportsRealWindows = true;

  private readonly pending = new Map<string, PendingTransaction>();
  private readonly readBridge: AgentAccessBridge;
  private mutationTail: Promise<void> = Promise.resolve();
  private stopping = false;

  public constructor(
    private readonly config: BridgeConfig,
    readBridge?: AgentAccessBridge,
  ) {
    this.readBridge = readBridge ?? new AgentAccessBridge(config);
    this.assertLoopbackUrl();
  }

  public async start(): Promise<void> {
    this.actionConnection();
    this.stopping = false;
    await this.readBridge.start();
  }

  public async stop(): Promise<void> {
    this.stopping = true;
    await this.mutationTail;
    this.pending.clear();
    await this.readBridge.stop();
  }

  public async ping(): Promise<{ name: string; version: string; capabilities: string[] }> {
    this.actionConnection();
    const read = await this.readBridge.ping();
    return {
      name: this.name,
      version: "phase-b-preview",
      capabilities: [
        ...read.capabilities,
        "agentaccess:snapshot-capture",
        "agentaccess:action-preview",
        "agentaccess:action-execute",
        "agentaccess:separate-action-credential",
        "agentaccess:approval-continuation",
        "agentaccess:same-key-reconciliation",
        "agentaccess:serialized-mutation-registry",
      ],
    };
  }

  public async listTargets(): Promise<TargetWindow[]> {
    return await this.readBridge.listTargets();
  }

  public async observe(target: TargetWindow, maxElements: number): Promise<BridgeObservation> {
    return await this.readBridge.observe(target, maxElements);
  }

  public async capture(target: TargetWindow, overlay?: CaptureOverlay): ReturnType<PlatformBridge["capture"]> {
    return await this.readBridge.capture(target, overlay);
  }

  public async activate(target: TargetWindow, element: AutomationElementSnapshot, assertAuthority?: () => void): Promise<BridgeActionResult> {
    return await this.enqueueMutation(() => this.mutate(target, element, "activate", {}, assertAuthority));
  }

  public async setText(
    target: TargetWindow,
    element: AutomationElementSnapshot,
    text: string,
    assertAuthority?: () => void,
  ): Promise<BridgeActionResult> {
    return await this.enqueueMutation(() => this.mutate(target, element, "setText", { text }, assertAuthority));
  }

  public async scroll(
    target: TargetWindow,
    element: AutomationElementSnapshot,
    direction: ScrollDirection,
    amount: "small" | "large",
    assertAuthority?: () => void,
  ): Promise<BridgeActionResult> {
    return await this.enqueueMutation(() => this.mutate(target, element, "scroll", { direction, amount }, assertAuthority));
  }

  private enqueueMutation<T>(run: () => Promise<T>): Promise<T> {
    if (this.stopping) {
      return Promise.reject(new AppError(
        "AGENTACCESS_BRIDGE_STOPPED",
        "The AgentAccess mutation bridge is stopping or stopped.",
        409,
      ));
    }
    const queued = this.mutationTail.then(run);
    this.mutationTail = queued.then(() => undefined, () => undefined);
    return queued;
  }

  private async mutate(
    target: TargetWindow,
    element: AutomationElementSnapshot,
    command: "activate" | "setText" | "scroll",
    input: { text?: string; direction?: ScrollDirection; amount?: "small" | "large" } = {},
    assertAuthority: () => void = () => undefined,
  ): Promise<BridgeActionResult> {
    assertAuthority();
    if (this.stopping) throw new AppError("AGENTACCESS_BRIDGE_STOPPED", "AgentAccess bridge is stopped.", 409);
    this.actionConnection();
    this.prunePending();
    const key = this.transactionKey(target, element, command, input);
    let transaction = this.pending.get(key);

    if (!transaction) {
      this.requirePendingCapacity();
      transaction = await this.createTransaction(target, element, command, input);
      // Reserve before preview/dispatch so concurrent/in-flight work also counts
      // against the bounded transaction set. Mutation execution is serialized,
      // but this keeps the invariant explicit.
      this.pending.set(key, transaction);
    }

    if (transaction.phase === "reconcile") await this.readBridge.assertExactLocalTarget(target);
    else await this.assertCurrentTarget(target);
    this.assertTransactionConnection(transaction);

    // Protected replay intentionally runs before AgentAccess action-registry
    // validation. A reconciliation retry must therefore skip preview and reuse
    // the original envelope/key after the registry was invalidated.
    if (transaction.phase !== "reconcile") {
      try {
        await this.preview(transaction);
      } catch (error) {
        this.pending.delete(key);
        throw error;
      }
    }

    // Recheck at the last synchronous boundary before the HTTP dispatch.
    // Controller pause/end/fault invalidates work waiting in this bridge queue.
    try {
      assertAuthority();
      if (this.stopping) throw new AppError("AGENTACCESS_BRIDGE_STOPPED", "AgentAccess bridge is stopped.", 409);
      this.assertTransactionConnection(transaction);
    } catch (error) {
      if (transaction.phase !== "reconcile") this.pending.delete(key);
      throw error;
    }
    const executionEnvelope = transaction.approvalId
      ? { ...transaction.envelope, approvalId: transaction.approvalId }
      : transaction.envelope;

    let execution: HttpResult<ExecutionResponse>;
    try {
      execution = await this.executeRequest(
        executionEnvelope,
        transaction.idempotencyKey,
        transaction.idempotencyKeySha256,
        transaction.plan,
        transaction.snapshotId,
        transaction.actionElementId,
      );
    } catch (error) {
      if (transaction.phase === "reconcile" || (error instanceof AppError && error.code === "ACTION_OUTCOME_UNKNOWN")) {
        transaction.phase = "reconcile";
        this.pending.set(key, transaction);
      } else {
        this.pending.delete(key);
      }
      throw error;
    }

    const payload = execution.payload ?? {};
    if (execution.status === 202 && payload.errorCode === "OPERATOR_APPROVAL_REQUIRED") {
      if (transaction.phase === "reconcile") {
        throw this.uncertainError("ACTION_OUTCOME_UNKNOWN", "The original uncertain transaction remains reconciliation-only.", 409, transaction);
      }
      const approvalId = payload.approval?.approvalId;
      if (typeof approvalId !== "string" || !/^[A-Za-z0-9_.:-]{1,160}$/.test(approvalId)) {
        this.pending.delete(key);
        throw new AppError(
          "AGENTACCESS_INVALID_RESPONSE",
          "AgentAccess returned an invalid operator-approval response.",
          502,
        );
      }
      transaction.phase = "approval";
      transaction.approvalId = approvalId;
      this.pending.set(key, transaction);
      throw new AppError(
        "OPERATOR_APPROVAL_REQUIRED",
        "AgentAccess requires a separate operator to approve this exact action request. Repeat the same APC command only after that external approval is decided.",
        409,
        {
          approvalId,
          idempotencyKeySha256: transaction.idempotencyKeySha256,
          actionSnapshotId: transaction.snapshotId,
          actionElementId: transaction.actionElementId,
          agentAccessAction: transaction.plan.action,
        },
      );
    }

    if (execution.status !== 200) {
      const error = this.executionFailure(execution, transaction);
      if (transaction.phase === "reconcile" || ["FOREGROUND_CHANGED", "ACTION_OUTCOME_UNKNOWN", "IDEMPOTENCY_IN_PROGRESS"].includes(error.code)) {
        transaction.phase = "reconcile";
        this.pending.set(key, transaction);
      } else {
        this.pending.delete(key);
      }
      throw error;
    }

    const result = payload.result;
    const verified = result?.succeeded === true
      && result.snapshotId === transaction.snapshotId
      && result.elementId === transaction.actionElementId
      && normalize(result.action) === normalize(transaction.plan.action)
      && payload.verificationErrorCode == null
      && (transaction.plan.postcondition === undefined || payload.postcondition?.satisfied === true);

    if (!verified) {
      transaction.phase = "reconcile";
      this.pending.set(key, transaction);
      throw this.uncertainError(
        "AGENTACCESS_ACTION_NOT_VERIFIED",
        "AgentAccess did not return a complete verified result for the exact semantic action.",
        422,
        transaction,
      );
    }

    this.pending.delete(key);
    return {
      success: true,
      route: "ui-automation",
      action: transaction.plan.action,
      elementId: element.id,
      message: "AgentAccess executed and verified the exact semantic action.",
      stateChanged: true,
      details: {
        backend: "agentaccess-secure-api",
        actionSnapshotId: transaction.snapshotId,
        actionElementId: transaction.actionElementId,
        idempotencyKeySha256: transaction.idempotencyKeySha256,
        pattern: transaction.plan.pattern,
        agentAccessAction: transaction.plan.action,
        postconditionVerified: payload.postcondition?.satisfied ?? true,
      },
    };
  }

  private async createTransaction(
    target: TargetWindow,
    element: AutomationElementSnapshot,
    command: "activate" | "setText" | "scroll",
    input: { text?: string; direction?: ScrollDirection; amount?: "small" | "large" },
  ): Promise<PendingTransaction> {
    const connection = this.actionConnection();
    const { snapshot, actionElement } = await this.captureActionSnapshot(target, element);
    const plan = this.planAction(command, actionElement, input);
    const idempotencyKey = `apc_${crypto.randomBytes(16).toString("hex")}`;
    return {
      connection,
      createdAt: Date.now(),
      phase: "fresh",
      envelope: {
        schemaVersion: "1.0",
        action: {
          schemaVersion: "1.0",
          snapshotId: snapshot.id,
          elementId: actionElement.id,
          action: plan.action,
          ...(plan.value === undefined ? {} : { value: plan.value }),
          confirmed: true,
        },
        ...(plan.postcondition === undefined ? {} : { postcondition: plan.postcondition }),
      },
      plan,
      snapshotId: snapshot.id,
      actionElementId: actionElement.id,
      idempotencyKey,
      idempotencyKeySha256: sha256(idempotencyKey),
    };
  }

  private async preview(transaction: PendingTransaction): Promise<void> {
    const preview = await this.requestJson<PreviewResponse>(
      "/v1/actions/preview",
      "POST",
      transaction.envelope,
    );
    if (
      preview.snapshotFound !== true
      || preview.elementFound !== true
      || preview.activeRegistrySnapshotId !== transaction.snapshotId
      || normalize(preview.authorization?.decision) !== "allow"
      || normalize(preview.policy?.decision) !== "allow"
    ) {
      throw new AppError(
        "AGENTACCESS_ACTION_PREVIEW_REJECTED",
        "AgentAccess preview did not confirm the exact action snapshot, element, policy, and authorization state.",
        409,
      );
    }
  }

  private transactionKey(
    target: TargetWindow,
    element: AutomationElementSnapshot,
    command: string,
    input: { text?: string; direction?: ScrollDirection; amount?: "small" | "large" },
  ): string {
    return sha256(JSON.stringify({
      targetId: target.id,
      hwnd: target.hwnd,
      processId: target.processId,
      processName: normalize(target.processName),
      elementId: element.id,
      automationId: element.automationId,
      className: element.className,
      command,
      textSha256: input.text === undefined ? undefined : sha256(input.text),
      direction: input.direction,
      amount: input.amount,
    }));
  }

  private prunePending(): void {
    const cutoff = Date.now() - APPROVAL_TTL_MS;
    for (const [key, transaction] of this.pending) {
      // Approval requests have not dispatched a mutation and may expire safely.
      // Reconciliation entries represent an uncertain mutation and must remain
      // pinned to the original idempotency identity for the life of the bridge.
      if (transaction.phase === "approval" && transaction.createdAt < cutoff) {
        this.pending.delete(key);
      }
    }
  }

  private requirePendingCapacity(): void {
    this.prunePending();
    if (this.pending.size >= MAX_PENDING) {
      throw new AppError(
        "AGENTACCESS_RECONCILIATION_CAPACITY_EXHAUSTED",
        "AgentAccess mutation reconciliation capacity is full; resolve or restart under explicit operator control before issuing more mutations.",
        503,
      );
    }
  }

  private async assertCurrentTarget(target: TargetWindow): Promise<void> {
    const current = (await this.readBridge.listTargets()).find((candidate) =>
      candidate.id === target.id
      && candidate.hwnd === target.hwnd
      && candidate.processId === target.processId
      && normalize(candidate.processName) === normalize(target.processName));
    if (!current) {
      throw new AppError(
        "TARGET_BINDING_LOST",
        "The exact APC target is no longer present in the AgentAccess read scope.",
        409,
      );
    }
  }

  private async captureActionSnapshot(
    target: TargetWindow,
    element: AutomationElementSnapshot,
  ): Promise<{ snapshot: AgentAccessActionSnapshot; actionElement: AgentAccessActionElement }> {
    await this.assertCurrentTarget(target);
    const envelope = await this.requestJson<SnapshotEnvelope>(
      `/v1/snapshots/window/${encodeURIComponent(target.hwnd)}`,
      "POST",
    );
    const snapshot = envelope?.snapshot;
    if (
      !snapshot
      || snapshot.schemaVersion !== "1.0"
      || !Array.isArray(snapshot.elements)
      || String(snapshot.window?.nativeWindowHandle) !== target.hwnd
      || snapshot.window?.processId !== target.processId
      || normalize(snapshot.window?.processName) !== normalize(target.processName)
    ) {
      throw new AppError(
        "TARGET_BINDING_LOST",
        "AgentAccess action capture did not preserve the exact APC target identity.",
        409,
      );
    }

    const actionElement = snapshot.elements.find((candidate) => candidate.id === element.id);
    if (
      !actionElement
      || actionElement.processId !== target.processId
      || String(actionElement.nativeWindowHandle) !== target.hwnd
      || actionElement.automationId !== element.automationId
      || actionElement.className !== element.className
      || normalize(actionElement.role) !== normalize(element.controlType)
      || !Array.isArray(actionElement.runtimeId)
      || actionElement.runtimeId.length === 0
      || typeof actionElement.fingerprint !== "string"
      || actionElement.fingerprint.length === 0
      || !Array.isArray(actionElement.supportedActions)
      || actionElement.supportedActions.some((value) => typeof value !== "string")
    ) {
      throw new AppError(
        "AGENTACCESS_ACTION_TARGET_STALE",
        "The selected APC element could not be rebound exactly into the fresh AgentAccess action snapshot.",
        409,
      );
    }
    if (actionElement.state?.password) {
      throw new AppError(
        "PASSWORD_FIELD_BLOCKED",
        "AgentAccess mutation is blocked for password fields.",
        403,
      );
    }
    return { snapshot, actionElement };
  }

  private planAction(
    command: "activate" | "setText" | "scroll",
    element: AgentAccessActionElement,
    input: { text?: string; direction?: ScrollDirection; amount?: "small" | "large" },
  ): ActionPlan {
    const advertised = new Set(element.supportedActions.map((value) => normalize(value)));
    const supports = (value: string) => advertised.has(normalize(value));

    if (command === "setText") {
      if (!supports("setValue")) {
        throw new AppError("AGENTACCESS_ACTION_UNSUPPORTED", "The exact element does not advertise SetValue.", 409);
      }
      if (element.state?.readOnly) {
        throw new AppError("READ_ONLY", "The exact AgentAccess value target is read-only.", 409);
      }
      const text = input.text ?? "";
      return {
        action: "setValue",
        value: text,
        postcondition: { expectedValue: text },
        pattern: "Value",
      };
    }

    if (command === "scroll") {
      const action = input.direction === "down" || input.direction === "right"
        ? "scrollForward"
        : "scrollBackward";
      if (!supports(action)) {
        throw new AppError("AGENTACCESS_ACTION_UNSUPPORTED", `The exact element does not advertise ${action}.`, 409);
      }
      return { action, pattern: "Scroll" };
    }

    if (supports("invoke")) return { action: "invoke", pattern: "Invoke" };
    if (supports("toggle")) {
      const target = normalize(element.state?.toggleState) === "on" ? "off" : "on";
      return {
        action: "toggle",
        value: target,
        postcondition: { expectedToggleState: target },
        pattern: "Toggle",
      };
    }
    if (normalize(element.state?.expandCollapseState) === "expanded" && supports("collapse")) {
      return {
        action: "collapse",
        postcondition: { expectedExpandCollapseState: "collapsed" },
        pattern: "ExpandCollapse",
      };
    }
    if (supports("expand")) {
      return {
        action: "expand",
        postcondition: { expectedExpandCollapseState: "expanded" },
        pattern: "ExpandCollapse",
      };
    }
    if (supports("select")) {
      return {
        action: "select",
        postcondition: { expectedSelected: true },
        pattern: "SelectionItem",
      };
    }
    throw new AppError(
      "AGENTACCESS_ACTION_UNSUPPORTED",
      "The exact element does not advertise a deterministic APC activation action.",
      409,
    );
  }

  private executionFailure(
    execution: HttpResult<ExecutionResponse>,
    transaction: PendingTransaction,
  ): AppError {
    const payload = execution.payload ?? {};
    const rawCode = payload.result?.errorCode
      ?? payload.verificationErrorCode
      ?? payload.postcondition?.errorCode
      ?? payload.errorCode;
    const bounded = typeof rawCode === "string" && SAFE_CODES.has(rawCode)
      ? rawCode
      : undefined;

    if (bounded === "FOREGROUND_CHANGED") {
      return this.uncertainError(
        "FOREGROUND_CHANGED",
        "AgentAccess detected a foreground-window change during the semantic action.",
        execution.status,
        transaction,
      );
    }
    if (
      bounded === "ACTION_OUTCOME_UNKNOWN"
      || bounded === "IDEMPOTENCY_IN_PROGRESS"
      || execution.status === 422
      || execution.status >= 500
    ) {
      return this.uncertainError(
        bounded === "IDEMPOTENCY_IN_PROGRESS" ? bounded : "ACTION_OUTCOME_UNKNOWN",
        "AgentAccess could not prove the final semantic action outcome; reconcile only with the same idempotency identity.",
        execution.status,
        transaction,
      );
    }

    const code = bounded ?? `AGENTACCESS_HTTP_${execution.status}`;
    return new AppError(code, stableHttpMessage(execution.status), execution.status, {
      status: execution.status,
      idempotencyKeySha256: transaction.idempotencyKeySha256,
    });
  }

  private uncertainError(
    code: string,
    message: string,
    status: number,
    transaction: PendingTransaction,
  ): AppError {
    return new AppError(code, message, status, {
      idempotencyKeySha256: transaction.idempotencyKeySha256,
      bridgeDetails: {
        backend: "agentaccess-secure-api",
        pattern: transaction.plan.pattern,
        agentAccessAction: transaction.plan.action,
        providerMutationDispatched: true,
        actionMayHaveCompleted: true,
        mutationOutcomeUncertain: true,
        errorCode: code,
        idempotencyKeySha256: transaction.idempotencyKeySha256,
        actionSnapshotId: transaction.snapshotId,
        actionElementId: transaction.actionElementId,
      },
    });
  }

  private assertTransactionConnection(transaction: PendingTransaction): void {
    const current = this.actionConnection();
    if (current.base.href !== transaction.connection.base.href || current.clientId !== transaction.connection.clientId
      || current.clientSecret !== transaction.connection.clientSecret) {
      throw new AppError("AGENTACCESS_ACTION_CONNECTION_CHANGED",
        "The original action endpoint and credential identity must remain unchanged for continuation.", 409);
    }
  }

  private actionConnection(): ActionConnection {
    const clientId = process.env.APC_AGENTACCESS_ACTION_CLIENT_ID?.trim();
    const clientSecret = process.env.APC_AGENTACCESS_ACTION_CLIENT_SECRET;
    if (!clientId || !clientSecret
      || clientId === process.env.APC_AGENTACCESS_CLIENT_ID?.trim()
      || clientSecret === process.env.APC_AGENTACCESS_CLIENT_SECRET) {
      throw new AppError(
        "AGENTACCESS_ACTION_CREDENTIALS_REQUIRED",
        "Set separate APC_AGENTACCESS_ACTION_CLIENT_ID and APC_AGENTACCESS_ACTION_CLIENT_SECRET environment variables before enabling AgentAccess mutations.",
        500,
      );
    }
    return { base: this.assertLoopbackUrl(), clientId, clientSecret };
  }

  private assertLoopbackUrl(): URL {
    const configured = process.env.APC_AGENTACCESS_URL?.trim() || DEFAULT_URL;
    let parsed: URL;
    try {
      parsed = new URL(configured);
    } catch {
      throw new AppError("AGENTACCESS_URL_INVALID", "APC_AGENTACCESS_URL must be a valid absolute URL.", 500);
    }
    if (!["http:", "https:"].includes(parsed.protocol) || !LOOPBACK_HOSTS.has(parsed.hostname)) {
      throw new AppError("AGENTACCESS_URL_NOT_LOOPBACK", "AgentAccess mutation connections are restricted to loopback HTTP(S).", 500);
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

  private async requestJson<T>(pathname: string, method: "GET" | "POST", body?: unknown): Promise<T> {
    const response = await this.request<T>(pathname, method, body);
    if (response.status < 200 || response.status >= 300) {
      const payload = response.payload as unknown as { errorCode?: unknown };
      const code = typeof payload?.errorCode === "string" && SAFE_CODES.has(payload.errorCode)
        ? payload.errorCode
        : `AGENTACCESS_HTTP_${response.status}`;
      throw new AppError(code, stableHttpMessage(response.status), response.status, { status: response.status });
    }
    return response.payload;
  }

  private async executeRequest(
    envelope: unknown,
    idempotencyKey: string,
    idempotencyKeySha256: string,
    plan: ActionPlan,
    snapshotId: string,
    actionElementId: string,
  ): Promise<HttpResult<ExecutionResponse>> {
    try {
      return await this.request<ExecutionResponse>(
        "/v1/actions",
        "POST",
        envelope,
        { "Idempotency-Key": idempotencyKey },
      );
    } catch (error) {
      if (
        error instanceof AppError
        && [
          "AGENTACCESS_REDIRECT_BLOCKED",
          "AGENTACCESS_TIMEOUT",
          "AGENTACCESS_UNAVAILABLE",
          "AGENTACCESS_INVALID_RESPONSE",
        ].includes(error.code)
      ) {
        throw new AppError(
          "ACTION_OUTCOME_UNKNOWN",
          "The AgentAccess action request may have reached the server but its final outcome could not be observed. Reconcile with the same idempotency identity only.",
          503,
          {
            idempotencyKeySha256,
            bridgeDetails: {
              backend: "agentaccess-secure-api",
              pattern: plan.pattern,
              providerMutationDispatched: true,
              actionMayHaveCompleted: true,
              mutationOutcomeUncertain: true,
              errorCode: "ACTION_OUTCOME_UNKNOWN",
              idempotencyKeySha256,
              actionSnapshotId: snapshotId,
              actionElementId,
            },
          },
        );
      }
      throw error;
    }
  }

  private async request<T>(
    pathname: string,
    method: "GET" | "POST",
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<HttpResult<T>> {
    const { base, clientId, clientSecret } = this.actionConnection();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
    try {
      let response: Response;
      try {
        response = await fetch(new URL(pathname, base).toString(), {
          method,
          headers: {
            "Accept": "application/json",
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
            "X-AgentAccess-Client-Id": clientId,
            "X-AgentAccess-Client-Secret": clientSecret,
            ...extraHeaders,
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          cache: "no-store",
          redirect: "manual",
          signal: controller.signal,
        });
      } catch {
        if (controller.signal.aborted) {
          throw new AppError("AGENTACCESS_TIMEOUT", "AgentAccess secure API request timed out.", 504);
        }
        throw new AppError("AGENTACCESS_UNAVAILABLE", "AgentAccess secure API is unavailable on the configured loopback endpoint.", 503);
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new AppError("AGENTACCESS_REDIRECT_BLOCKED", "AgentAccess redirects are not permitted.", 502);
      }

      let text: string;
      try {
        text = await response.text();
      } catch {
        if (controller.signal.aborted) {
          throw new AppError("AGENTACCESS_TIMEOUT", "AgentAccess secure API response timed out.", 504);
        }
        throw new AppError("AGENTACCESS_INVALID_RESPONSE", "AgentAccess returned an unreadable response.", 502);
      }

      let payload: unknown = {};
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch {
          throw new AppError("AGENTACCESS_INVALID_RESPONSE", "AgentAccess returned invalid JSON.", 502);
        }
      }
      return { status: response.status, payload: payload as T };
    } finally {
      clearTimeout(timer);
    }
  }
}
