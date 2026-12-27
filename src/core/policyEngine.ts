import { AppError } from "../shared/errors";
import type {
  AdapterActionDefinition,
  ApprovalGrant,
  AutomationElementSnapshot,
  ControllerSession,
  PolicyConfig,
  TargetWindow,
  WorkflowDefinition,
} from "../shared/types";
import { matchesPattern, nowIso, randomId, sha256 } from "../shared/utils";

export interface TargetPolicyDecision {
  allowed: boolean;
  requiresApproval: boolean;
  reason: string;
}

export class PolicyEngine {
  private readonly approvals = new Map<string, ApprovalGrant>();

  public constructor(private readonly config: PolicyConfig) {}

  public evaluateTarget(target: TargetWindow): TargetPolicyDecision {
    if (matchesPattern(target.processName, this.config.denyProcesses)) {
      return { allowed: false, requiresApproval: false, reason: `Process '${target.processName}' is denied.` };
    }
    if (matchesPattern(target.title, this.config.denyTitlePatterns)) {
      return { allowed: false, requiresApproval: false, reason: `Window title '${target.title}' matches a denied pattern.` };
    }

    const explicitlyAllowed =
      matchesPattern(target.processName, this.config.allowProcesses) ||
      matchesPattern(target.title, this.config.allowTitlePatterns);

    if (explicitlyAllowed) {
      return { allowed: true, requiresApproval: false, reason: "Target matches the configured allowlist." };
    }

    if (this.config.requireApprovalForUnlisted) {
      return { allowed: true, requiresApproval: true, reason: "Target requires a short-lived human approval token." };
    }

    return { allowed: true, requiresApproval: false, reason: "Unlisted targets are permitted by configuration." };
  }

  public decorateTarget(target: TargetWindow): TargetWindow {
    const decision = this.evaluateTarget(target);
    return {
      ...target,
      approved: decision.allowed && !decision.requiresApproval,
      approvalReason: decision.reason,
    };
  }

  public createApproval(target: TargetWindow): ApprovalGrant {
    const decision = this.evaluateTarget(target);
    if (!decision.allowed) {
      throw new AppError("TARGET_DENIED", decision.reason, 403);
    }

    const created = new Date();
    const expires = new Date(created.getTime() + this.config.approvalTtlSeconds * 1000);
    const grant: ApprovalGrant = {
      token: randomId("approval"),
      targetId: target.id,
      targetFingerprint: sha256(`${target.processId}|${target.processName}|${target.title}|${target.hwnd}`),
      createdAt: created.toISOString(),
      expiresAt: expires.toISOString(),
    };
    this.approvals.set(grant.token, grant);
    return grant;
  }

  public assertTargetStartAllowed(target: TargetWindow, approvalToken?: string): void {
    const decision = this.evaluateTarget(target);
    if (!decision.allowed) {
      throw new AppError("TARGET_DENIED", decision.reason, 403);
    }
    if (!decision.requiresApproval) {
      return;
    }
    if (!approvalToken) {
      throw new AppError("APPROVAL_REQUIRED", decision.reason, 403, { targetId: target.id });
    }

    const grant = this.approvals.get(approvalToken);
    if (!grant || grant.targetId !== target.id) {
      throw new AppError("INVALID_APPROVAL", "The approval token is missing, invalid, or belongs to another target.", 403);
    }
    const currentFingerprint = sha256(`${target.processId}|${target.processName}|${target.title}|${target.hwnd}`);
    if (grant.targetFingerprint !== currentFingerprint) {
      this.approvals.delete(approvalToken);
      throw new AppError(
        "APPROVAL_TARGET_CHANGED",
        "The approved window identity changed before session start; request a new human approval.",
        403,
      );
    }
    if (grant.usedAt) {
      throw new AppError("APPROVAL_USED", "The approval token has already been used.", 403);
    }
    if (Date.parse(grant.expiresAt) <= Date.now()) {
      this.approvals.delete(approvalToken);
      throw new AppError("APPROVAL_EXPIRED", "The approval token expired.", 403);
    }
    grant.usedAt = nowIso();
  }

  public assertElementAllowed(element: AutomationElementSnapshot, action: "activate" | "set_text" | "scroll"): void {
    if (!element.enabled) {
      throw new AppError("ELEMENT_DISABLED", "The selected element is disabled.", 409, { elementId: element.id });
    }
    if (element.offscreen) {
      throw new AppError("ELEMENT_OFFSCREEN", "The selected element is offscreen.", 409, { elementId: element.id });
    }
    if (this.config.blockPasswordFields && element.isPassword) {
      throw new AppError("PASSWORD_FIELD_BLOCKED", `${action} is blocked for password fields.`, 403, {
        elementId: element.id,
      });
    }
  }

  public assertSessionCanAct(session: ControllerSession): void {
    if (session.status === "paused") {
      throw new AppError("SESSION_PAUSED", "The controller session is paused.", 409);
    }
    if (session.status === "ended") {
      throw new AppError("SESSION_ENDED", "The controller session has ended.", 409);
    }
    if (session.status === "faulted") {
      throw new AppError("SESSION_FAULTED", "The controller session is faulted.", 409, {
        lastError: session.lastError,
      });
    }

    const maximumAge = this.config.maxSessionMinutes * 60_000;
    if (Date.now() - Date.parse(session.createdAt) > maximumAge) {
      throw new AppError("SESSION_EXPIRED", "The controller session exceeded its configured lifetime.", 409);
    }

    const cutoff = Date.now() - 60_000;
    session.actionTimestamps = session.actionTimestamps.filter((value) => value >= cutoff);
    if (session.actionTimestamps.length >= this.config.maxActionsPerMinute) {
      throw new AppError("RATE_LIMITED", "The session exceeded its configured action rate.", 429);
    }
  }

  public recordAction(session: ControllerSession): void {
    session.actionTimestamps.push(Date.now());
    session.actionCount += 1;
    session.updatedAt = nowIso();
  }

  public assertWorkflowAllowed(workflow: WorkflowDefinition): void {
    if (workflow.destructive && !this.config.allowDestructiveWorkflows) {
      throw new AppError(
        "DESTRUCTIVE_WORKFLOW_BLOCKED",
        `Workflow '${workflow.id}' is marked destructive and destructive workflows are disabled.`,
        403,
      );
    }
  }


  public assertAdapterActionAllowed(action: AdapterActionDefinition): void {
    if (action.destructive && !this.config.allowDestructiveWorkflows) {
      throw new AppError(
        "DESTRUCTIVE_ADAPTER_ACTION_BLOCKED",
        `Adapter action '${action.id}' is marked destructive and destructive operations are disabled.`,
        403,
      );
    }
  }

  public getConfigSummary(): Record<string, unknown> {
    return {
      requireApprovalForUnlisted: this.config.requireApprovalForUnlisted,
      blockPasswordFields: this.config.blockPasswordFields,
      maxActionsPerMinute: this.config.maxActionsPerMinute,
      maxSessionMinutes: this.config.maxSessionMinutes,
      allowDestructiveWorkflows: this.config.allowDestructiveWorkflows,
      allowDoubleActivate: this.config.allowDoubleActivate,
    };
  }

  public get allowDoubleActivate(): boolean {
    return this.config.allowDoubleActivate;
  }
}
