import { AppError, asError } from "../shared/errors";
import type {
  AdapterActionDefinition,
  AppConfig,
  AutomationElementSnapshot,
  BridgeActionResult,
  BridgeObservation,
  ComputerAction,
  ControllerCommandResult,
  ControllerSession,
  ElementSelector,
  HarnessBatchResult,
  NavigationDirection,
  PlatformBridge,
  Point,
  PublicSessionState,
  ScrollDirection,
  SelectedElementSummary,
  TargetWindow,
} from "../shared/types";
import { clamp, nowIso, randomId, rectCenter, sha256 } from "../shared/utils";
import { EvidenceLogger } from "./evidenceLogger";
import { elementAtLocalPoint, edgeElement, navigableElements, nextElement, spatialElement, toLocalRect } from "./navigation";
import { PolicyEngine } from "./policyEngine";
import { AdapterRegistry } from "./adapterRegistry";

const delay = async (milliseconds: number): Promise<void> => {
  await new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, milliseconds)));
};

export interface CommandContext {
  /** Internal guard inherited by composite commands; never serialized to clients. */
  assertAuthority?: () => void;
  mappedElementId?: string;
  source?: "dashboard" | "api" | "cli" | "mcp" | "computer-use" | "workflow" | "test";
}

export class ControllerService {
  private readonly sessions = new Map<string, ControllerSession>();
  private initialized = false;

  public constructor(
    public readonly config: AppConfig,
    public readonly bridge: PlatformBridge,
    public readonly policy: PolicyEngine,
    public readonly evidence: EvidenceLogger,
    public readonly adapters: AdapterRegistry,
  ) {}

  public async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }
    await this.evidence.initialize();
    await this.adapters.initialize();
    await this.bridge.start();
    const bridge = await this.bridge.ping();
    await this.evidence.log({
      type: "controller.started",
      ok: true,
      message: `Controller started with ${bridge.name} ${bridge.version}.`,
      details: {
        bridge: bridge.name,
        version: bridge.version,
        capabilities: bridge.capabilities,
        supportsRealWindows: this.bridge.supportsRealWindows,
      },
    });
    this.initialized = true;
  }

  public async shutdown(): Promise<void> {
    for (const session of this.sessions.values()) {
      if (session.status !== "ended") {
        this.changeAuthority(session, "ended");
        session.lastObservation = undefined;
        session.endedAt = nowIso();
        session.updatedAt = session.endedAt;
      }
    }
    if (this.initialized) {
      await this.evidence.log({
        type: "controller.stopped",
        ok: true,
        message: "Controller shutdown completed.",
      });
    }
    await this.bridge.stop();
    this.initialized = false;
  }

  public async getHealth(): Promise<Record<string, unknown>> {
    const bridge = await this.bridge.ping();
    return {
      ok: true,
      appName: this.config.appName,
      version: this.config.version,
      initialized: this.initialized,
      platform: process.platform,
      bridge,
      supportsRealWindows: this.bridge.supportsRealWindows,
      activeSessions: [...this.sessions.values()].filter((session) => session.status === "active").length,
      policy: this.policy.getConfigSummary(),
      adapterCount: this.adapters.list().length,
      guarantees: {
        globalMouseInjection: false,
        globalKeyboardInjection: false,
        semanticActionsOnly: true,
      },
    };
  }

  public async listTargets(): Promise<TargetWindow[]> {
    const targets = await this.bridge.listTargets();
    return targets.map((target) => this.policy.decorateTarget(target));
  }

  public async approveTarget(targetId: string): Promise<{ token: string; target: TargetWindow; expiresAt: string }> {
    const target = await this.findTarget(targetId);
    const approval = this.policy.createApproval(target);
    await this.evidence.log({
      type: "target.approved",
      ok: true,
      message: `A short-lived approval was issued for '${target.title}'.`,
      target,
      details: { expiresAt: approval.expiresAt },
    });
    return { token: approval.token, target, expiresAt: approval.expiresAt };
  }

  public async startSession(targetId: string, approvalToken?: string): Promise<ControllerCommandResult> {
    const target = await this.findTarget(targetId);
    this.policy.assertTargetStartAllowed(target, approvalToken);

    const session: ControllerSession = {
      id: randomId("session"),
      target: structuredClone(target),
      approvedTargetIdentity: Object.freeze({
        id: target.id,
        hwnd: target.hwnd,
        processId: target.processId,
        processName: this.normalizeProcessIdentity(target.processName),
      }),
      authorityGeneration: 0,
      status: "active",
      createdAt: nowIso(),
      updatedAt: nowIso(),
      virtualCursor: {
        x: Math.round(target.bounds.width / 2),
        y: Math.round(target.bounds.height / 2),
      },
      actionTimestamps: [],
      actionCount: 0,
      textSelectAllPending: false,
    };
    this.sessions.set(session.id, session);

    await this.evidence.log({
      sessionId: session.id,
      type: "session.started",
      command: "start_session",
      route: "virtual",
      ok: true,
      message: `Session started for '${target.title}'.`,
      target,
      details: {
        globalMouseInjection: false,
        globalKeyboardInjection: false,
      },
    });

    const observed = await this.observe(session.id, { source: "dashboard" });
    return {
      ...observed,
      command: "start_session",
      message: `Session started for '${target.title}'. ${observed.message}`,
    };
  }

  public listSessions(includeEnded = false): PublicSessionState[] {
    return [...this.sessions.values()]
      .filter((session) => includeEnded || session.status !== "ended")
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
      .map((session) => this.publicSession(session));
  }

  public getSessionState(sessionId: string): PublicSessionState {
    return this.publicSession(this.requireSession(sessionId));
  }

  public async observe(sessionId: string, context: CommandContext = {}): Promise<ControllerCommandResult> {
    const session = this.requireSession(sessionId);
    const assertAuthority = this.captureAuthority(sessionId, context);

    try {
      const observation = await this.observeBoundTarget(session, assertAuthority);

      const candidates = navigableElements(observation.elements);
      const currentStillExists = session.selectedElementId
        ? observation.elements.some((element) => element.id === session.selectedElementId)
        : false;
      if (!currentStillExists) {
        session.selectedElementId = candidates[0]?.id;
      }

      const selected = observation.elements.find((element) => element.id === session.selectedElementId);
      if (selected) {
        const center = rectCenter(toLocalRect(selected.bounds, session.target.bounds));
        session.virtualCursor = this.clampPoint(session, center);
      }

      const capture = await this.captureBoundTarget(session, observation, selected, assertAuthority);
      observation.screenshotBase64 = capture.screenshotBase64;
      observation.screenshotMimeType = capture.mimeType;
      observation.screenshotWidth = capture.width;
      observation.screenshotHeight = capture.height;
      observation.warnings = [...new Set([...observation.warnings, ...capture.warnings])];
      session.lastObservation = observation;
      session.updatedAt = nowIso();
      this.policy.recordAction(session);

      const screenshotPath = await this.evidence.saveScreenshot(
        session.id,
        capture.screenshotBase64,
        capture.mimeType,
      );
      await this.evidence.log({
        sessionId: session.id,
        type: "observation.captured",
        command: "observe",
        route: this.bridge.supportsRealWindows ? "ui-automation" : "mock",
        ok: true,
        message: `Captured ${observation.elements.length} accessibility elements and a target-window frame.`,
        target: session.target,
        element: selected,
        screenshotPath,
        details: {
          source: context.source ?? "unknown",
          elementCount: observation.elements.length,
          screenshotMimeType: observation.screenshotMimeType ?? "unknown",
          warnings: observation.warnings,
        },
      });

      return this.result(session, "observe", {
        message: `Captured ${observation.elements.length} elements.`,
        route: this.bridge.supportsRealWindows ? "ui-automation" : "mock",
        stateChanged: false,
        observation,
      });
    } catch (error) {
      return await this.commandFailure(session, "observe", error, context);
    }
  }

  public inspect(sessionId: string): ControllerCommandResult {
    const session = this.requireSession(sessionId);
    this.policy.assertSessionCanAct(session);
    const element = this.requireSelectedElement(session);
    return this.result(session, "inspect", {
      message: `${element.controlType} '${element.name || element.automationId || element.id}'.`,
      route: "virtual",
      stateChanged: false,
      data: {
        selectedElement: this.selectedSummary(element),
        availableOperations: this.availableOperations(element),
      },
    });
  }

  public async select(
    sessionId: string,
    selector: ElementSelector,
    context: CommandContext = {},
  ): Promise<ControllerCommandResult> {
    const session = this.requireSession(sessionId);
    const assertAuthority = this.captureAuthority(sessionId, context);
    await this.ensureObservation(session, { ...context, assertAuthority });
    assertAuthority();
    const elements = session.lastObservation?.elements ?? [];
    let matches = elements.filter((element) => {
      if (selector.id && element.id !== selector.id) return false;
      if (selector.automationId && element.automationId.toLowerCase() !== selector.automationId.toLowerCase()) return false;
      if (selector.name && element.name.toLowerCase() !== selector.name.toLowerCase()) return false;
      if (selector.nameContains && !element.name.toLowerCase().includes(selector.nameContains.toLowerCase())) return false;
      if (selector.controlType && element.controlType.toLowerCase() !== selector.controlType.toLowerCase()) return false;
      return true;
    });
    if (selector.index !== undefined) {
      matches = matches.slice(selector.index, selector.index + 1);
    }
    const selected = matches[0];
    if (!selected) {
      throw new AppError("ELEMENT_NOT_FOUND", "No element matched the supplied selector.", 404, { selector });
    }
    session.selectedElementId = selected.id;
    session.virtualCursor = this.clampPoint(session, rectCenter(toLocalRect(selected.bounds, session.target.bounds)));
    session.textSelectAllPending = false;
    session.updatedAt = nowIso();
    this.policy.recordAction(session);
    await this.evidence.log({
      sessionId: session.id,
      type: "element.selected",
      command: "select",
      route: "virtual",
      ok: true,
      message: `Selected ${selected.controlType} '${selected.name}'.`,
      target: session.target,
      element: selected,
      details: { source: context.source ?? "unknown", selector },
    });
    return this.result(session, "select", {
      message: `Selected ${selected.controlType} '${selected.name}'.`,
      route: "virtual",
      stateChanged: false,
      data: { selectedElement: this.selectedSummary(selected) },
    });
  }

  public async navigate(
    sessionId: string,
    direction: "next" | "previous" | "first" | "last" | NavigationDirection,
    context: CommandContext = {},
  ): Promise<ControllerCommandResult> {
    const session = this.requireSession(sessionId);
    const assertAuthority = this.captureAuthority(sessionId, context);
    await this.ensureObservation(session, { ...context, assertAuthority });
    assertAuthority();
    const elements = session.lastObservation?.elements ?? [];
    let element: AutomationElementSnapshot | undefined;
    if (direction === "next") element = nextElement(elements, session.selectedElementId, 1);
    else if (direction === "previous") element = nextElement(elements, session.selectedElementId, -1);
    else if (direction === "first" || direction === "last") element = edgeElement(elements, direction);
    else element = spatialElement(elements, session.selectedElementId, direction);

    if (!element) {
      throw new AppError("NO_NAVIGABLE_ELEMENT", `No navigable element exists in direction '${direction}'.`, 409);
    }
    session.selectedElementId = element.id;
    session.virtualCursor = this.clampPoint(session, rectCenter(toLocalRect(element.bounds, session.target.bounds)));
    session.textSelectAllPending = false;
    session.updatedAt = nowIso();
    this.policy.recordAction(session);
    await this.evidence.log({
      sessionId: session.id,
      type: "navigation.changed",
      command: "navigate",
      route: "virtual",
      ok: true,
      message: `Navigated ${direction} to ${element.controlType} '${element.name}'.`,
      target: session.target,
      element,
      details: { direction, source: context.source ?? "unknown" },
    });
    return this.result(session, "navigate", {
      message: `Selected ${element.controlType} '${element.name}'.`,
      route: "virtual",
      stateChanged: false,
      data: { direction, selectedElement: this.selectedSummary(element) },
    });
  }

  public async moveVirtualCursor(
    sessionId: string,
    point: Point,
    context: CommandContext = {},
  ): Promise<ControllerCommandResult> {
    const session = this.requireSession(sessionId);
    const assertAuthority = this.captureAuthority(sessionId, context);
    await this.ensureObservation(session, { ...context, assertAuthority });
    assertAuthority();
    session.virtualCursor = this.clampPoint(session, point);
    const element = elementAtLocalPoint(
      session.lastObservation?.elements ?? [],
      session.target.bounds,
      session.virtualCursor,
    );
    session.selectedElementId = element?.id;
    session.textSelectAllPending = false;
    session.updatedAt = nowIso();
    this.policy.recordAction(session);
    return this.result(session, "move", {
      message: element
        ? `Virtual cursor moved to ${element.controlType} '${element.name}'.`
        : "Virtual cursor moved; no accessible element was mapped at that point.",
      route: "virtual",
      stateChanged: false,
      data: {
        virtualCursor: session.virtualCursor,
        mappedElement: element ? this.selectedSummary(element) : null,
      },
    });
  }

  public async activate(sessionId: string, context: CommandContext = {}): Promise<ControllerCommandResult> {
    const session = this.requireSession(sessionId);
    const assertAuthority = this.captureAuthority(sessionId, context);
    let element: AutomationElementSnapshot | undefined;
    try {
      await this.ensureObservation(session, { ...context, assertAuthority });
      assertAuthority();
      element = context.mappedElementId
        ? session.lastObservation?.elements.find((candidate) => candidate.id === context.mappedElementId)
        : this.requireSelectedElement(session);
      if (!element) throw new AppError("ELEMENT_NOT_FOUND", "The control mapped by this click is no longer available.", 409);
      this.policy.assertElementAllowed(element, "activate");

      await this.refreshTargetBinding(session);
      assertAuthority();
      const action = await this.bridge.activate(session.target, element, assertAuthority);
      this.assertMutationOutcome(action);
      if (action.details) action.details = this.safeBridgeDetails(action.details);
      this.policy.recordAction(session);
      session.textSelectAllPending = false;
      await this.logAction(session, "activate", action, element, context);
      if (action.success && this.authorityIsCurrent(assertAuthority)) {
        await this.refreshAfterMutation(session, context, assertAuthority);
      }
      return this.result(session, "activate", {
        ok: action.success,
        message: action.message,
        route: action.route,
        stateChanged: Boolean(action.stateChanged),
        requiresHuman: !action.success,
        unsupportedReason: action.success ? undefined : action.message,
        action,
      });
    } catch (error) {
      return await this.commandFailure(session, "activate", error, context, element);
    }
  }

  public async setText(
    sessionId: string,
    text: string,
    context: CommandContext = {},
  ): Promise<ControllerCommandResult> {
    const session = this.requireSession(sessionId);
    const assertAuthority = this.captureAuthority(sessionId, context);
    let element: AutomationElementSnapshot | undefined;
    try {
      await this.ensureObservation(session, { ...context, assertAuthority });
      assertAuthority();
      element = this.requireSelectedElement(session);
      this.policy.assertElementAllowed(element, "set_text");
      if (!element.patterns.some((pattern) => pattern.toLowerCase() === "value")) {
        throw new AppError("VALUE_PATTERN_UNAVAILABLE", `Element '${element.name}' does not expose ValuePattern.`, 409);
      }

      await this.refreshTargetBinding(session);
      assertAuthority();
      const action = await this.bridge.setText(session.target, element, text, assertAuthority);
      this.assertMutationOutcome(action);
      if (action.details) action.details = this.safeBridgeDetails(action.details);
      this.policy.recordAction(session);
      session.textSelectAllPending = false;
      await this.logAction(session, "set_text", action, element, context, {
        text: this.evidence.redactTypedText(text),
      });
      if (action.success && this.authorityIsCurrent(assertAuthority)) {
        await this.refreshAfterMutation(session, context, assertAuthority);
      }
      return this.result(session, "set_text", {
        ok: action.success,
        message: action.message,
        route: action.route,
        stateChanged: Boolean(action.stateChanged),
        requiresHuman: !action.success,
        unsupportedReason: action.success ? undefined : action.message,
        action,
      });
    } catch (error) {
      return await this.commandFailure(session, "set_text", error, context, element, {
        text: this.evidence.redactTypedText(text),
      });
    }
  }

  public async scroll(
    sessionId: string,
    direction: ScrollDirection,
    amount: "small" | "large" = "small",
    context: CommandContext = {},
  ): Promise<ControllerCommandResult> {
    const session = this.requireSession(sessionId);
    const assertAuthority = this.captureAuthority(sessionId, context);
    let element: AutomationElementSnapshot | undefined;
    try {
      await this.ensureObservation(session, { ...context, assertAuthority });
      assertAuthority();
      element = this.selectedElement(session);
      const elements = session.lastObservation?.elements ?? [];
      if (!element?.patterns.some((pattern) => pattern.toLowerCase() === "scroll")) {
        element = elements.find((candidate) => candidate.patterns.some((pattern) => pattern.toLowerCase() === "scroll")) ?? element;
      }
      if (!element) {
        throw new AppError("SCROLL_TARGET_UNAVAILABLE", "No accessible scroll target is available.", 409);
      }
      this.policy.assertElementAllowed(element, "scroll");

      await this.refreshTargetBinding(session);
      assertAuthority();
      const action = await this.bridge.scroll(session.target, element, direction, amount, assertAuthority);
      this.assertMutationOutcome(action);
      if (action.details) action.details = this.safeBridgeDetails(action.details);
      this.policy.recordAction(session);
      await this.logAction(session, "scroll", action, element, context, { direction, amount });
      if (action.success && this.authorityIsCurrent(assertAuthority)) {
        await this.refreshAfterMutation(session, context, assertAuthority);
      }
      return this.result(session, "scroll", {
        ok: action.success,
        message: action.message,
        route: action.route,
        stateChanged: Boolean(action.stateChanged),
        requiresHuman: !action.success,
        unsupportedReason: action.success ? undefined : action.message,
        action,
      });
    } catch (error) {
      return await this.commandFailure(session, "scroll", error, context, element, { direction, amount });
    }
  }

  public async pauseAll(reason = "Emergency pause requested by human operator."): Promise<ControllerCommandResult[]> {
    const results: ControllerCommandResult[] = [];
    for (const session of this.sessions.values()) {
      if (session.status === "active") results.push(await this.pause(session.id, reason));
    }
    await this.evidence.log({
      type: "operator.pause_all",
      command: "pause_all",
      route: "virtual",
      ok: true,
      message: `Paused ${results.length} active session(s).`,
      details: { reason },
    });
    return results;
  }

  public async resumeAll(): Promise<ControllerCommandResult[]> {
    const results: ControllerCommandResult[] = [];
    for (const session of this.sessions.values()) {
      if (session.status === "paused") results.push(await this.resume(session.id));
    }
    await this.evidence.log({
      type: "operator.resume_all",
      command: "resume_all",
      route: "virtual",
      ok: true,
      message: `Resumed ${results.length} paused session(s).`,
    });
    return results;
  }

  public async endAll(reason = "Emergency end requested by human operator."): Promise<ControllerCommandResult[]> {
    const results: ControllerCommandResult[] = [];
    for (const session of this.sessions.values()) {
      if (session.status !== "ended") results.push(await this.endSession(session.id, reason));
    }
    await this.evidence.log({
      type: "operator.end_all",
      command: "end_all",
      route: "virtual",
      ok: true,
      message: `Ended ${results.length} session(s).`,
      details: { reason },
    });
    return results;
  }

  public async pause(sessionId: string, reason = "Paused by controller command."): Promise<ControllerCommandResult> {
    const session = this.requireSession(sessionId);
    if (session.status === "ended") {
      throw new AppError("SESSION_ENDED", "The session has already ended.", 409);
    }
    if (session.status === "faulted") {
      throw new AppError("SESSION_FAULTED", "A faulted session must be ended; pause or resume cannot recover it.", 409);
    }
    this.changeAuthority(session, "paused");
    session.updatedAt = nowIso();
    await this.evidence.log({
      sessionId,
      type: "session.paused",
      command: "pause",
      route: "virtual",
      ok: true,
      message: reason,
      target: session.target,
    });
    return this.result(session, "pause", {
      message: reason,
      route: "virtual",
      stateChanged: true,
    });
  }

  public async resume(sessionId: string): Promise<ControllerCommandResult> {
    const session = this.requireSession(sessionId);
    if (session.status === "ended") {
      throw new AppError("SESSION_ENDED", "The session has already ended.", 409);
    }
    if (session.status === "faulted") {
      throw new AppError(
        "SESSION_FAULTED",
        "A faulted session cannot be resumed. End it and start a new explicitly approved session.",
        409,
      );
    }
    this.changeAuthority(session, "active");
    session.lastError = undefined;
    session.updatedAt = nowIso();
    await this.evidence.log({
      sessionId,
      type: "session.resumed",
      command: "resume",
      route: "virtual",
      ok: true,
      message: "Session resumed.",
      target: session.target,
    });
    return this.result(session, "resume", {
      message: "Session resumed.",
      route: "virtual",
      stateChanged: true,
    });
  }

  public async endSession(sessionId: string, reason = "Ended by controller command."): Promise<ControllerCommandResult> {
    const session = this.requireSession(sessionId);
    this.changeAuthority(session, "ended");
    session.endedAt = nowIso();
    session.updatedAt = session.endedAt;
    session.lastObservation = undefined;
    await this.evidence.log({
      sessionId,
      type: "session.ended",
      command: "end_session",
      route: "virtual",
      ok: true,
      message: reason,
      target: session.target,
      details: { actionCount: session.actionCount },
    });
    return this.result(session, "end_session", {
      message: reason,
      route: "virtual",
      stateChanged: true,
    });
  }

  public listAdapterActions(sessionId: string): Array<AdapterActionDefinition & { adapterId: string; adapterName: string }> {
    const session = this.requireSession(sessionId);
    this.captureAuthority(sessionId)();
    return this.adapters.actionsForTarget(session.target);
  }

  public async runAdapterAction(
    sessionId: string,
    actionId: string,
    input: Record<string, unknown> = {},
    context: CommandContext = {},
  ): Promise<ControllerCommandResult> {
    const session = this.requireSession(sessionId);
    const assertAuthority = this.captureAuthority(sessionId, context);
    try {
      await this.refreshTargetBinding(session);
      assertAuthority();
      const available = this.adapters.actionsForTarget(session.target);
      const actionDefinition = available.find((action) => action.id === actionId);
      if (!actionDefinition) {
        throw new AppError("ADAPTER_ACTION_NOT_FOUND", `Adapter action '${actionId}' is not available for this target.`, 404);
      }
      this.policy.assertAdapterActionAllowed(actionDefinition);
      assertAuthority();
      const invoked = await this.adapters.invoke(this.publicSession(session), actionId, input, assertAuthority);
      this.policy.recordAction(session);
      await this.evidence.log({
        sessionId: session.id,
        type: "adapter.action.executed",
        command: "adapter_action",
        route: "app-adapter",
        ok: invoked.success,
        message: `Adapter action '${actionId}' completed.`,
        target: session.target,
        details: {
          source: context.source ?? "unknown",
          adapterId: invoked.adapterId,
          actionId,
          inputKeys: Object.keys(input).sort(),
          inputSha256: sha256(JSON.stringify(input)),
          stateChanged: invoked.stateChanged,
        },
      });
      if (invoked.stateChanged && this.authorityIsCurrent(assertAuthority)) {
        await this.refreshAfterMutation(session, context, assertAuthority);
      }
      return this.result(session, "adapter_action", {
        message: invoked.message,
        route: "app-adapter",
        stateChanged: invoked.stateChanged,
        data: { adapterId: invoked.adapterId, actionId, output: invoked.output },
      });
    } catch (error) {
      return await this.commandFailure(session, "adapter_action", error, context, undefined, {
        actionId,
        inputKeys: Object.keys(input).sort(),
        inputSha256: sha256(JSON.stringify(input)),
      });
    }
  }

  public async executeComputerActions(
    sessionId: string,
    actions: ComputerAction[],
  ): Promise<HarnessBatchResult> {
    const session = this.requireSession(sessionId);
    const assertAuthority = this.captureAuthority(sessionId);
    const context: CommandContext = { source: "computer-use", assertAuthority };
    const results: ControllerCommandResult[] = [];
    let priorObservation = session.lastObservation;

    for (const action of actions) {
      let result: ControllerCommandResult;
      try {
        assertAuthority();
        switch (action.type) {
          case "screenshot":
            result = await this.observe(sessionId, context);
            break;
          case "move":
            result = await this.moveVirtualCursor(sessionId, { x: action.x, y: action.y }, context);
            break;
          case "click":
            result = await this.clickVirtual(sessionId, { x: action.x, y: action.y }, action.button ?? "left", context);
            break;
          case "double_click":
            if (!this.policy.allowDoubleActivate) {
              result = this.unsupported(
                session,
                "double_click",
                "Double activation is disabled by policy because it can produce ambiguous duplicate mutations.",
              );
            } else {
              const first = await this.clickVirtual(sessionId, { x: action.x, y: action.y }, action.button ?? "left", context);
              const second = first.ok
                ? await this.clickVirtual(sessionId, { x: action.x, y: action.y }, action.button ?? "left", context)
                : first;
              result = {
                ...second,
                command: "double_click",
                message: `${first.message} ${second.message}`,
              };
            }
            break;
          case "drag":
            result = this.unsupported(
              session,
              "drag",
              "Drag is not injected into Windows. Add an application adapter or an explicit drag-capable accessibility action.",
            );
            break;
          case "scroll": {
            await this.moveVirtualCursor(sessionId, { x: action.x, y: action.y }, context);
            const vertical = Math.abs(action.scroll_y) >= Math.abs(action.scroll_x);
            const direction: ScrollDirection = vertical
              ? action.scroll_y >= 0
                ? "down"
                : "up"
              : action.scroll_x >= 0
                ? "right"
                : "left";
            const magnitude = vertical ? Math.abs(action.scroll_y) : Math.abs(action.scroll_x);
            assertAuthority();
            result = await this.scroll(sessionId, direction, magnitude >= 500 ? "large" : "small", context);
            break;
          }
          case "keypress":
            result = await this.handleKeypress(sessionId, action.keys, context);
            break;
          case "type":
            result = await this.handleComputerType(sessionId, action.text, context);
            break;
          case "wait":
            await delay(this.config.harness.waitActionMilliseconds);
            assertAuthority();
            result = this.result(session, "wait", {
              message: `Waited ${this.config.harness.waitActionMilliseconds} ms.`,
              route: "virtual",
              stateChanged: false,
            });
            break;
        }
      } catch (error) {
        result = await this.commandFailure(session, action.type, error, context);
      }
      results.push(result);
      priorObservation = session.lastObservation ?? priorObservation;
      if (!result.ok || !this.authorityIsCurrent(assertAuthority)) {
        break;
      }
    }

    let observationResult: ControllerCommandResult | undefined;
    if (this.config.harness.screenshotAfterEachBatch && this.authorityIsCurrent(assertAuthority)) {
      try {
        observationResult = await this.observe(sessionId, context);
      } catch (error) {
        observationResult = await this.commandFailure(session, "observe", error, context);
      }
    }
    const fresh = observationResult?.ok === true && observationResult.observation !== undefined;
    const observation = fresh ? observationResult?.observation : priorObservation;
    return {
      ok: results.every((result) => result.ok) && observationResult?.ok !== false &&
        this.authorityIsCurrent(assertAuthority),
      results,
      session: this.publicSession(session),
      observation,
      observationFreshness: fresh ? "post-batch" : observation ? "prior" : "unavailable",
      observationError: observationResult?.error,
      screenshotBase64: observation?.screenshotBase64,
      screenshotMimeType: observation?.screenshotMimeType,
    };
  }

  private async clickVirtual(sessionId: string, point: Point, button: string, context: CommandContext): Promise<ControllerCommandResult> {
    const session = this.requireSession(sessionId);
    if (button.toLowerCase() !== "left") {
      return this.unsupported(
        session,
        "click",
        `Mouse button '${button}' has no deterministic semantic mapping in the current controller.`,
      );
    }
    const assertAuthority = this.captureAuthority(sessionId, context);
    const moved = await this.moveVirtualCursor(sessionId, point, { ...context, assertAuthority });
    if (!moved.ok) return moved;
    const mapped = moved.data?.mappedElement as SelectedElementSummary | null | undefined;
    if (!mapped) {
      return this.unsupported(session, "click", "No accessible control was mapped under the requested coordinate.");
    }
    assertAuthority();
    return await this.activate(sessionId, { ...context, assertAuthority, mappedElementId: mapped.id });
  }

  private async handleKeypress(sessionId: string, keys: string[], context: CommandContext): Promise<ControllerCommandResult> {
    const session = this.requireSession(sessionId);
    const normalized = keys.map((key) => key.toUpperCase());
    const joined = normalized.join("+");
    if (joined === "TAB") return await this.navigate(sessionId, "next", context);
    if (joined === "SHIFT+TAB" || joined === "TAB+SHIFT") {
      return await this.navigate(sessionId, "previous", context);
    }
    if (joined === "ENTER" || joined === "SPACE") return await this.activate(sessionId, context);
    if (joined === "ARROWUP") return await this.navigate(sessionId, "up", context);
    if (joined === "ARROWDOWN") return await this.navigate(sessionId, "down", context);
    if (joined === "ARROWLEFT") return await this.navigate(sessionId, "left", context);
    if (joined === "ARROWRIGHT") return await this.navigate(sessionId, "right", context);
    if (joined === "HOME") return await this.navigate(sessionId, "first", context);
    if (joined === "END") return await this.navigate(sessionId, "last", context);
    if (joined === "CTRL+A" || joined === "CONTROL+A" || joined === "A+CTRL" || joined === "A+CONTROL") {
      session.textSelectAllPending = true;
      return this.result(session, "keypress", {
        message: "Select-all intent recorded for the next semantic text operation.",
        route: "virtual",
        stateChanged: false,
      });
    }
    if ((joined === "BACKSPACE" || joined === "DELETE") && session.textSelectAllPending) {
      return await this.setText(sessionId, "", context);
    }
    if (joined === "ESC" || joined === "ESCAPE") {
      return this.unsupported(
        session,
        "keypress",
        "Escape has no safe universal semantic meaning. Register an application workflow or adapter for this target.",
      );
    }
    return this.unsupported(
      session,
      "keypress",
      `Key chord '${joined}' has no safe semantic mapping. Global key injection is intentionally unavailable.`,
    );
  }

  private async handleComputerType(sessionId: string, text: string, context: CommandContext): Promise<ControllerCommandResult> {
    const session = this.requireSession(sessionId);
    const assertAuthority = this.captureAuthority(sessionId, context);
    await this.ensureObservation(session, { ...context, assertAuthority });
    assertAuthority();
    const element = this.requireSelectedElement(session);
    const existing = element.value ?? "";
    let nextValue = text;
    if (this.config.harness.typingMode === "append") {
      nextValue = `${existing}${text}`;
    } else if (this.config.harness.typingMode === "smart") {
      nextValue = session.textSelectAllPending || existing.length === 0 ? text : `${existing}${text}`;
    }
    return await this.setText(sessionId, nextValue, context);
  }


  /** Capture once per command or composite operation, before any asynchronous preparation. */
  public captureAuthority(sessionId: string, context: CommandContext = {}): () => void {
    const session = this.requireSession(sessionId);
    const generation = session.authorityGeneration;
    const assertAuthority = () => {
      context.assertAuthority?.();
      this.policy.assertSessionCanAct(session);
      if (session.authorityGeneration !== generation) {
        throw new AppError("SESSION_AUTHORITY_CHANGED", "Session authority changed while this request was pending. Submit a new request.", 409);
      }
      this.assertApprovedTarget(session, session.target);
    };
    assertAuthority();
    return assertAuthority;
  }

  private authorityIsCurrent(assertAuthority: () => void): boolean {
    try { assertAuthority(); return true; } catch { return false; }
  }

  private changeAuthority(session: ControllerSession, status: ControllerSession["status"]): void {
    session.authorityGeneration += 1;
    // A late provider result cannot undo operator cleanup.
    if (session.status !== "ended") session.status = status;
    session.textSelectAllPending = false;
    session.updatedAt = nowIso();
  }

  private normalizeProcessIdentity(name: string): string {
    return name.trim().toLowerCase();
  }

  private assertApprovedTarget(session: ControllerSession, target?: TargetWindow): void {
    const approved = session.approvedTargetIdentity;
    if (!target || target.id !== approved.id || target.hwnd !== approved.hwnd ||
        target.processId !== approved.processId ||
        this.normalizeProcessIdentity(target.processName) !== approved.processName) {
      this.changeAuthority(session, "faulted");
      throw new AppError("TARGET_BINDING_LOST", "The approved target window disappeared or was replaced. Start a new approved session.", 409);
    }
  }

  private assertTargetPolicy(session: ControllerSession, target: TargetWindow): void {
    const decision = this.policy.evaluateTarget(target);
    if (!decision.allowed) {
      this.changeAuthority(session, "faulted");
      throw new AppError("TARGET_BECAME_DENIED", decision.reason, 403);
    }
  }

  private async observeBoundTarget(session: ControllerSession, assertAuthority: () => void): Promise<BridgeObservation> {
    assertAuthority();
    await this.refreshTargetBinding(session);
    assertAuthority();
    const observation = await this.bridge.observe(structuredClone(session.target), this.config.bridge.maxElements);
    assertAuthority();
    this.assertApprovedTarget(session, observation.target);
    this.assertTargetPolicy(session, observation.target);
    session.target = structuredClone(observation.target);
    return observation;
  }

  private async captureBoundTarget(
    session: ControllerSession, observation: BridgeObservation,
    selected: AutomationElementSnapshot | undefined, assertAuthority: () => void,
  ): ReturnType<PlatformBridge["capture"]> {
    await this.refreshTargetBinding(session);
    assertAuthority();
    this.assertApprovedTarget(session, observation.target);
    const capture = await this.bridge.capture(
      structuredClone(session.target), this.captureOverlay(session, observation, selected),
    );
    assertAuthority();
    return capture;
  }

  private mutationOutcomeUncertain(details: Record<string, unknown>): boolean {
    // An explicit pre-dispatch rejection wins over contradictory completion hints.
    return details.providerMutationDispatched !== false &&
      (details.providerMutationDispatched === true || details.actionMayHaveCompleted === true || details.mutationOutcomeUncertain === true);
  }

  private safeBridgeDetails(details: Record<string, unknown>): Record<string, unknown> {
    // Keep bounded protocol diagnostics and correlation IDs, never arbitrary provider text, paths, or payloads.
    const allowed = new Set([
      "actionClient", "autoSetFocus", "foregroundBefore", "foregroundAfter", "targetHwnd",
      "expectedProcessId", "actualProcessId", "windowProcessId", "rootProcessId", "elementProcessId",
      "foregroundChanged", "targetBecameForeground", "pattern", "providerMutationDispatched",
      "actionMayHaveCompleted", "mutationOutcomeUncertain", "postconditionVerified", "postconditionSource",
      "stateChanged", "stateBefore", "stateAfter", "requestedOperation", "selectedBefore", "selectedAfter",
      "requestedLength", "beforeLength", "afterLength", "valueMatched", "ancestorDepth",
      "offscreenBefore", "offscreenAfter", "approvedRootReached", "approvedRootProcessId",
      "processBoundaryVerified", "boundedAncestorCount", "selectedAncestorIndex", "selectedPatternTarget",
      "usedAncestorAboveApprovedRoot", "axis", "direction", "amount", "percentBefore", "percentAfter",
      "exceptionType", "hresult", "exitCode", "stderrPresent", "stderrByteLength", "stderrSha256", "errorCode",
      "backend", "idempotencyKeySha256", "actionSnapshotId", "actionElementId", "agentAccessAction", "approvalId",
    ]);
    return Object.fromEntries(Object.entries(details).filter(([key, value]) => {
      if (!allowed.has(key)) return false;
      if (key === "backend") return value === "agentaccess-secure-api";
      if (key === "idempotencyKeySha256") return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
      if (["actionSnapshotId", "actionElementId", "approvalId"].includes(key)) {
        return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(value);
      }
      if (key === "agentAccessAction") return typeof value === "string" &&
        ["setValue", "invoke", "toggle", "select", "expand", "collapse", "scrollForward", "scrollBackward"].includes(value);
      if (key === "pattern") return typeof value === "string" &&
        ["Value", "RangeValue", "Invoke", "Toggle", "SelectionItem", "ExpandCollapse", "Scroll", "ScrollItem"].includes(value);
      if (key === "errorCode") return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(value);
      return value === null || typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value)) || (typeof value === "string" && value.length <= 256);
    }));
  }

  private assertMutationOutcome(action: BridgeActionResult): void {
    if (!action.success && this.mutationOutcomeUncertain(action.details ?? {})) {
      throw new AppError(
        typeof action.details?.errorCode === "string" ? action.details.errorCode : "BRIDGE_ACTION_FAILED",
        action.message, 500, { bridgeDetails: action.details },
      );
    }
  }

  private async ensureObservation(session: ControllerSession, context: CommandContext): Promise<void> {
    if (!session.lastObservation) {
      const result = await this.observe(session.id, context);
      if (!result.ok) {
        throw new AppError("OBSERVATION_FAILED", result.message, 500);
      }
    }
  }

  private async refreshTargetBinding(session: ControllerSession): Promise<void> {
    this.assertApprovedTarget(session, session.target);
    const currentTargets = await this.bridge.listTargets();
    const current = currentTargets.find((target) => target.id === session.approvedTargetIdentity.id);
    this.assertApprovedTarget(session, current);
    this.assertTargetPolicy(session, current!);
    session.target = structuredClone(current!);
    session.updatedAt = nowIso();
  }

  private async refreshAfterMutation(
    session: ControllerSession, context: CommandContext, assertAuthority: () => void,
  ): Promise<void> {
    const priorId = session.selectedElementId;
    const observation = await this.observeBoundTarget(session, assertAuthority);
    if (priorId && observation.elements.some((element) => element.id === priorId)) {
      session.selectedElementId = priorId;
    } else {
      session.selectedElementId = navigableElements(observation.elements)[0]?.id;
    }
    const selected = observation.elements.find((element) => element.id === session.selectedElementId);
    const capture = await this.captureBoundTarget(session, observation, selected, assertAuthority);
    observation.screenshotBase64 = capture.screenshotBase64;
    observation.screenshotMimeType = capture.mimeType;
    observation.screenshotWidth = capture.width;
    observation.screenshotHeight = capture.height;
    observation.warnings = [...new Set([...observation.warnings, ...capture.warnings])];
    session.lastObservation = observation;
    session.updatedAt = nowIso();
    const screenshotPath = await this.evidence.saveScreenshot(session.id, capture.screenshotBase64, capture.mimeType);
    await this.evidence.log({
      sessionId: session.id,
      type: "observation.refreshed",
      command: "observe",
      route: this.bridge.supportsRealWindows ? "ui-automation" : "mock",
      ok: true,
      message: "Target state refreshed after an action.",
      target: session.target,
      element: selected,
      screenshotPath,
      details: { source: context.source ?? "unknown" },
    });
  }

  private async logAction(
    session: ControllerSession,
    command: string,
    action: BridgeActionResult,
    element: AutomationElementSnapshot,
    context: CommandContext,
    details: Record<string, unknown> = {},
  ): Promise<void> {
    await this.evidence.log({
      sessionId: session.id,
      type: "action.executed",
      command,
      route: action.route,
      ok: action.success,
      message: action.message,
      target: session.target,
      element,
      details: {
        source: context.source ?? "unknown",
        stateChanged: Boolean(action.stateChanged),
        ...this.safeBridgeDetails(action.details ?? {}),
        ...details,
      },
    });
  }

  private async commandFailure(
    session: ControllerSession,
    command: string,
    error: unknown,
    context: CommandContext,
    element?: AutomationElementSnapshot,
    details: Record<string, unknown> = {},
  ): Promise<ControllerCommandResult> {
    const parsed = asError(error);
    const appError = parsed instanceof AppError ? parsed : undefined;
    const bridgeDetails = appError?.details?.bridgeDetails;
    const hasBridgeDetails = bridgeDetails !== null && typeof bridgeDetails === "object";
    const faultDetails = this.safeBridgeDetails(hasBridgeDetails
      ? bridgeDetails as Record<string, unknown> : appError?.details ?? {});
    const safetyFault = appError?.code === "FOREGROUND_CHANGED" || this.mutationOutcomeUncertain(faultDetails);
    const bindingFault = ["TARGET_BINDING_LOST", "TARGET_BECAME_DENIED", "TARGET_NOT_FOUND", "TARGET_IDENTITY_CHANGED"].includes(appError?.code ?? "");
    if (safetyFault || bindingFault) this.changeAuthority(session, "faulted");
    session.lastError = parsed.message;
    session.updatedAt = nowIso();
    if (safetyFault || bindingFault) {
      await this.evidence.log({
        sessionId: session.id,
        type: bindingFault ? "session.target_binding_lost" : "session.safety_fault",
        command,
        route: "ui-automation",
        ok: false,
        message: parsed.message,
        target: session.target,
        element,
        details: {
          source: context.source ?? "unknown",
          errorCode: appError?.code,
          ...faultDetails,
          ...details,
        },
      });
    }
    await this.evidence.log({
      sessionId: session.id,
      type: "action.failed",
      command,
      route: safetyFault ? "ui-automation" : "none",
      ok: false,
      message: parsed.message,
      target: session.target,
      element,
      details: {
        source: context.source ?? "unknown",
        errorCode: appError?.code,
        ...faultDetails,
        ...details,
      },
    });
    return this.result(session, command, {
      ok: false,
      message: parsed.message,
      route: safetyFault ? "ui-automation" : "none",
      stateChanged: false,
      requiresHuman: true,
      unsupportedReason: parsed.message,
      error: appError ? { code: appError.code, details: hasBridgeDetails || safetyFault ? faultDetails : appError.details } : undefined,
      data: hasBridgeDetails || safetyFault ? { errorCode: appError?.code, ...faultDetails } : undefined,
    });
  }

  private unsupported(session: ControllerSession, command: string, reason: string): ControllerCommandResult {
    return this.result(session, command, {
      ok: false,
      message: reason,
      route: "none",
      stateChanged: false,
      requiresHuman: true,
      unsupportedReason: reason,
    });
  }

  private result(
    session: ControllerSession,
    command: string,
    values: Partial<ControllerCommandResult> & Pick<ControllerCommandResult, "message" | "route" | "stateChanged">,
  ): ControllerCommandResult {
    return {
      ok: values.ok ?? true,
      command,
      message: values.message,
      route: values.route,
      stateChanged: values.stateChanged,
      requiresHuman: values.requiresHuman ?? false,
      unsupportedReason: values.unsupportedReason,
      error: values.error,
      session: this.publicSession(session),
      observation: values.observation,
      action: values.action,
      data: values.data,
    };
  }

  private async findTarget(targetId: string): Promise<TargetWindow> {
    const targets = await this.bridge.listTargets();
    const target = targets.find((candidate) => candidate.id === targetId || candidate.hwnd === targetId);
    if (!target) {
      throw new AppError("TARGET_NOT_FOUND", `Target '${targetId}' is no longer available.`, 404);
    }
    return target;
  }

  private requireSession(sessionId: string): ControllerSession {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new AppError("SESSION_NOT_FOUND", `Session '${sessionId}' was not found.`, 404);
    }
    return session;
  }

  private selectedElement(session: ControllerSession): AutomationElementSnapshot | undefined {
    if (!session.selectedElementId) return undefined;
    return session.lastObservation?.elements.find((element) => element.id === session.selectedElementId);
  }

  private requireSelectedElement(session: ControllerSession): AutomationElementSnapshot {
    const selected = this.selectedElement(session);
    if (!selected) {
      throw new AppError("NO_SELECTED_ELEMENT", "No accessible element is selected.", 409);
    }
    return selected;
  }

  private selectedSummary(element: AutomationElementSnapshot): SelectedElementSummary {
    return {
      id: element.id,
      name: element.name,
      automationId: element.automationId,
      controlType: element.controlType,
      bounds: element.bounds,
      patterns: element.patterns,
      enabled: element.enabled,
      isPassword: element.isPassword,
      value: element.isPassword ? undefined : element.value,
    };
  }

  private publicSession(session: ControllerSession): PublicSessionState {
    const selected = this.selectedElement(session);
    return {
      id: session.id,
      status: session.status,
      target: structuredClone(session.target),
      virtualCursor: { ...session.virtualCursor },
      selectedElement: selected ? this.selectedSummary(selected) : undefined,
      actionCount: session.actionCount,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      endedAt: session.endedAt,
      lastError: session.lastError,
    };
  }

  private availableOperations(element: AutomationElementSnapshot): string[] {
    const result = new Set<string>(["inspect", "navigate", "move"]);
    const patterns = element.patterns.map((pattern) => pattern.toLowerCase());
    if (patterns.some((pattern) => ["invoke", "toggle", "selectionitem", "expandcollapse", "legacyiaccessible"].includes(pattern))) {
      result.add("activate");
    }
    if (patterns.includes("value") && !element.isPassword) result.add("set_text");
    if (patterns.includes("scroll")) result.add("scroll");
    return [...result];
  }

  private captureOverlay(
    session: ControllerSession,
    observation: BridgeObservation,
    selected?: AutomationElementSnapshot,
  ): import("../shared/types").CaptureOverlay {
    for (const element of observation.elements) delete element.visualHint;
    const hints: Array<{ rect: import("../shared/types").Rect; label: string }> = [];
    if (this.config.bridge.annotateActionableElements && this.config.bridge.maxOverlayElements > 0) {
      const candidates = navigableElements(observation.elements)
        .filter((element) => element.bounds.width >= 8 && element.bounds.height >= 8)
        .slice(0, this.config.bridge.maxOverlayElements);
      candidates.forEach((element, index) => {
        const hint = index + 1;
        element.visualHint = hint;
        const name = (element.name || element.automationId || element.controlType).replace(/\s+/g, " ").trim();
        hints.push({
          rect: toLocalRect(element.bounds, session.target.bounds),
          label: `${hint} ${name.slice(0, 32)}`,
        });
      });
    }
    return {
      cursor: session.virtualCursor,
      selectedRect: selected ? toLocalRect(selected.bounds, session.target.bounds) : undefined,
      selectedLabel: selected?.name,
      hints,
    };
  }

  private clampPoint(session: ControllerSession, point: Point): Point {
    return {
      x: Math.round(clamp(point.x, 0, Math.max(0, session.target.bounds.width - 1))),
      y: Math.round(clamp(point.y, 0, Math.max(0, session.target.bounds.height - 1))),
    };
  }
}
