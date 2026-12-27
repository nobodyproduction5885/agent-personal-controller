const fs = require("node:fs");

import { AppError, asError } from "../shared/errors";
import type {
  ControllerCommandResult,
  JsonPrimitive,
  WorkflowCatalog,
  AutomationElementSnapshot,
  ElementSelector,
  WorkflowCondition,
  WorkflowDefinition,
  WorkflowRunResult,
  WorkflowStep,
} from "../shared/types";
import { matchesPattern, nowIso, templateString } from "../shared/utils";
import { ControllerService } from "./controllerService";
import { PolicyEngine } from "./policyEngine";

const sleep = async (milliseconds: number): Promise<void> => {
  await new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, milliseconds)));
};

export class WorkflowEngine {
  private catalog: WorkflowCatalog = { version: 1, workflows: [] };

  public constructor(
    private readonly filePath: string,
    private readonly controller: ControllerService,
    private readonly policy: PolicyEngine,
  ) {}

  public load(): WorkflowCatalog {
    if (!fs.existsSync(this.filePath)) {
      this.catalog = { version: 1, workflows: [] };
      return this.catalog;
    }
    const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as WorkflowCatalog;
    if (!Number.isInteger(parsed.version) || !Array.isArray(parsed.workflows)) {
      throw new AppError("INVALID_WORKFLOW_CATALOG", `Workflow file '${this.filePath}' is invalid.`, 500);
    }
    const ids = new Set<string>();
    for (const workflow of parsed.workflows) {
      this.validateDefinition(workflow);
      if (ids.has(workflow.id)) {
        throw new AppError("DUPLICATE_WORKFLOW", `Workflow id '${workflow.id}' is duplicated.`, 500);
      }
      ids.add(workflow.id);
    }
    this.catalog = parsed;
    return this.catalog;
  }

  public list(): WorkflowDefinition[] {
    return this.catalog.workflows.map((workflow) => ({ ...workflow, steps: workflow.steps.map((step) => ({ ...step })) }));
  }

  public get(workflowId: string): WorkflowDefinition {
    const workflow = this.catalog.workflows.find((candidate) => candidate.id === workflowId);
    if (!workflow) {
      throw new AppError("WORKFLOW_NOT_FOUND", `Workflow '${workflowId}' was not found.`, 404);
    }
    return workflow;
  }

  public async run(
    workflowId: string,
    sessionId: string,
    suppliedInputs: Record<string, JsonPrimitive> = {},
  ): Promise<WorkflowRunResult> {
    const workflow = this.get(workflowId);
    this.policy.assertWorkflowAllowed(workflow);
    const session = this.controller.getSessionState(sessionId);
    this.assertTargetMatches(workflow, session.target.processName, session.target.title);
    const inputs = this.resolveInputs(workflow, suppliedInputs);
    const startedAt = nowIso();
    const results: ControllerCommandResult[] = [];

    try {
      const assertAuthority = this.controller.captureAuthority(sessionId);
      for (const step of workflow.steps) {
        assertAuthority();
        const result = await this.executeStep(step, sessionId, inputs, assertAuthority);
        if (result) {
          results.push(result);
          if (!result.ok) {
            return {
              workflowId,
              ok: false,
              startedAt,
              completedAt: nowIso(),
              results,
              error: result.message,
            };
          }
        }
      }
      return {
        workflowId,
        ok: true,
        startedAt,
        completedAt: nowIso(),
        results,
      };
    } catch (error) {
      return {
        workflowId,
        ok: false,
        startedAt,
        completedAt: nowIso(),
        results,
        error: asError(error).message,
      };
    }
  }

  private async executeStep(
    step: WorkflowStep,
    sessionId: string,
    inputs: Record<string, JsonPrimitive>,
    assertAuthority: () => void,
  ): Promise<ControllerCommandResult | undefined> {
    const context = { source: "workflow" as const, assertAuthority };
    switch (step.command) {
      case "observe":
        return await this.controller.observe(sessionId, context);
      case "select":
        return await this.controller.select(sessionId, this.resolveSelector(step.selector, inputs), context);
      case "navigate":
        return await this.controller.navigate(sessionId, step.direction, context);
      case "activate":
        return await this.controller.activate(sessionId, context);
      case "set_text":
        return await this.controller.setText(sessionId, templateString(step.text, inputs), context);
      case "scroll":
        return await this.controller.scroll(sessionId, step.direction, step.amount ?? "small", context);
      case "assert": {
        const observed = await this.controller.observe(sessionId, context);
        if (!observed.ok) return observed;
        this.assertCondition(
          observed.observation?.elements ?? [],
          this.resolveSelector(step.selector, inputs),
          step.condition,
          this.resolveExpected(step.expected, inputs),
          `Workflow assertion failed`,
        );
        return { ...observed, command: "assert", message: `Assertion '${step.condition}' passed.` };
      }
      case "wait_for": {
        const timeoutMs = Math.max(1, step.timeoutMs ?? 5000);
        const intervalMs = Math.max(25, step.intervalMs ?? 200);
        const selector = this.resolveSelector(step.selector, inputs);
        const expected = this.resolveExpected(step.expected, inputs);
        const deadline = Date.now() + timeoutMs;
        let latest: ControllerCommandResult | undefined;
        while (Date.now() <= deadline) {
          assertAuthority();
          latest = await this.controller.observe(sessionId, context);
          if (!latest.ok) return latest;
          if (this.conditionMatches(latest.observation?.elements ?? [], selector, step.condition, expected)) {
            return { ...latest, command: "wait_for", message: `Condition '${step.condition}' became true.` };
          }
          await sleep(intervalMs);
        }
        throw new AppError(
          "WORKFLOW_WAIT_TIMEOUT",
          `Condition '${step.condition}' did not become true within ${timeoutMs} ms.`,
          408,
          { selector, expected },
        );
      }
      case "adapter_action": {
        const templatedInput: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(step.input ?? {})) {
          templatedInput[key] = typeof value === "string" ? templateString(value, inputs) : value;
        }
        return await this.controller.runAdapterAction(sessionId, step.actionId, templatedInput, context);
      }
      case "wait":
        await sleep(step.milliseconds);
        assertAuthority();
        return {
          ok: true,
          command: "wait",
          message: `Waited ${step.milliseconds} ms.`,
          route: "workflow",
          stateChanged: false,
          requiresHuman: false,
          session: this.controller.getSessionState(sessionId),
        };
    }
  }

  private resolveSelector(selector: ElementSelector, inputs: Record<string, JsonPrimitive>): ElementSelector {
    const result: ElementSelector = { ...selector };
    for (const key of ["id", "automationId", "name", "nameContains", "controlType"] as const) {
      const value = result[key];
      if (typeof value === "string") result[key] = templateString(value, inputs);
    }
    return result;
  }

  private resolveExpected(expected: string | boolean | undefined, inputs: Record<string, JsonPrimitive>): string | boolean | undefined {
    return typeof expected === "string" ? templateString(expected, inputs) : expected;
  }

  private assertCondition(
    elements: AutomationElementSnapshot[],
    selector: ElementSelector,
    condition: WorkflowCondition,
    expected: string | boolean | undefined,
    prefix: string,
  ): void {
    if (!this.conditionMatches(elements, selector, condition, expected)) {
      throw new AppError("WORKFLOW_ASSERTION_FAILED", `${prefix}: condition '${condition}' was false.`, 409, { selector, expected });
    }
  }

  private conditionMatches(
    elements: AutomationElementSnapshot[],
    selector: ElementSelector,
    condition: WorkflowCondition,
    expected: string | boolean | undefined,
  ): boolean {
    let matches = elements.filter((element) => this.matchesSelector(element, selector));
    if (selector.index !== undefined) matches = matches.slice(selector.index, selector.index + 1);
    if (condition === "exists") return matches.length > 0;
    if (condition === "not_exists") return matches.length === 0;
    if (condition === "value_equals") return matches.some((element) => String(element.value ?? "") === String(expected ?? ""));
    if (condition === "name_contains") return matches.some((element) => element.name.toLowerCase().includes(String(expected ?? "").toLowerCase()));
    if (condition === "enabled") return matches.some((element) => element.enabled === (expected === undefined ? true : Boolean(expected)));
    return false;
  }

  private matchesSelector(element: AutomationElementSnapshot, selector: ElementSelector): boolean {
    if (selector.id && element.id !== selector.id) return false;
    if (selector.automationId && element.automationId.toLowerCase() !== selector.automationId.toLowerCase()) return false;
    if (selector.name && element.name.toLowerCase() !== selector.name.toLowerCase()) return false;
    if (selector.nameContains && !element.name.toLowerCase().includes(selector.nameContains.toLowerCase())) return false;
    if (selector.controlType && element.controlType.toLowerCase() !== selector.controlType.toLowerCase()) return false;
    return true;
  }

  private resolveInputs(
    workflow: WorkflowDefinition,
    supplied: Record<string, JsonPrimitive>,
  ): Record<string, JsonPrimitive> {
    const resolved: Record<string, JsonPrimitive> = {};
    for (const [name, definition] of Object.entries(workflow.inputs ?? {})) {
      const value = supplied[name] ?? definition.default;
      if ((value === undefined || value === null || value === "") && definition.required) {
        throw new AppError("WORKFLOW_INPUT_REQUIRED", `Workflow input '${name}' is required.`, 400);
      }
      if (value !== undefined) {
        const actualType = typeof value;
        if (value !== null && actualType !== definition.type) {
          throw new AppError(
            "WORKFLOW_INPUT_TYPE",
            `Workflow input '${name}' must be ${definition.type}; received ${actualType}.`,
            400,
          );
        }
        resolved[name] = value;
      }
    }
    for (const [name, value] of Object.entries(supplied)) {
      if (!(name in (workflow.inputs ?? {}))) {
        throw new AppError("UNKNOWN_WORKFLOW_INPUT", `Workflow '${workflow.id}' does not define input '${name}'.`, 400);
      }
      resolved[name] = value;
    }
    return resolved;
  }

  private assertTargetMatches(workflow: WorkflowDefinition, processName: string, title: string): void {
    if (workflow.targetProcessPatterns?.length && !matchesPattern(processName, workflow.targetProcessPatterns)) {
      throw new AppError(
        "WORKFLOW_TARGET_MISMATCH",
        `Workflow '${workflow.id}' does not allow process '${processName}'.`,
        409,
      );
    }
    if (workflow.targetTitlePatterns?.length && !matchesPattern(title, workflow.targetTitlePatterns)) {
      throw new AppError("WORKFLOW_TARGET_MISMATCH", `Workflow '${workflow.id}' does not allow window '${title}'.`, 409);
    }
  }

  private validateDefinition(workflow: WorkflowDefinition): void {
    if (!workflow.id || !workflow.name || !workflow.description || !Array.isArray(workflow.steps)) {
      throw new AppError("INVALID_WORKFLOW", "Every workflow requires id, name, description, and steps.", 500);
    }
    if (!/^[a-z0-9][a-z0-9._-]+$/i.test(workflow.id)) {
      throw new AppError("INVALID_WORKFLOW_ID", `Workflow id '${workflow.id}' is invalid.`, 500);
    }
    if (workflow.steps.length === 0) {
      throw new AppError("EMPTY_WORKFLOW", `Workflow '${workflow.id}' has no steps.`, 500);
    }
    if (workflow.steps.length > 500) {
      throw new AppError("WORKFLOW_TOO_LARGE", `Workflow '${workflow.id}' exceeds 500 steps.`, 500);
    }
    for (const [name, input] of Object.entries(workflow.inputs ?? {})) {
      if (!/^[a-zA-Z][a-zA-Z0-9_.-]*$/.test(name)) {
        throw new AppError("INVALID_WORKFLOW_INPUT_NAME", `Workflow '${workflow.id}' input '${name}' is invalid.`, 500);
      }
      if (!["string", "number", "boolean"].includes(input.type)) {
        throw new AppError("INVALID_WORKFLOW_INPUT_TYPE", `Workflow '${workflow.id}' input '${name}' has invalid type.`, 500);
      }
    }
    for (const [index, step] of workflow.steps.entries()) {
      const prefix = `Workflow '${workflow.id}' step ${index + 1}`;
      switch (step.command) {
        case "observe": case "activate": break;
        case "select":
          if (!step.selector || Object.keys(step.selector).length === 0) throw new AppError("INVALID_WORKFLOW_STEP", `${prefix} requires a selector.`, 500);
          break;
        case "navigate":
          if (!["next", "previous", "first", "last", "up", "down", "left", "right"].includes(step.direction)) throw new AppError("INVALID_WORKFLOW_STEP", `${prefix} has invalid direction.`, 500);
          break;
        case "set_text":
          if (typeof step.text !== "string") throw new AppError("INVALID_WORKFLOW_STEP", `${prefix} requires text.`, 500);
          break;
        case "scroll":
          if (!["up", "down", "left", "right"].includes(step.direction)) throw new AppError("INVALID_WORKFLOW_STEP", `${prefix} has invalid scroll direction.`, 500);
          break;
        case "adapter_action":
          if (!step.actionId) throw new AppError("INVALID_WORKFLOW_STEP", `${prefix} requires actionId.`, 500);
          break;
        case "assert": case "wait_for":
          if (!step.selector || Object.keys(step.selector).length === 0) throw new AppError("INVALID_WORKFLOW_STEP", `${prefix} requires a selector.`, 500);
          if (!["exists", "not_exists", "value_equals", "name_contains", "enabled"].includes(step.condition)) throw new AppError("INVALID_WORKFLOW_STEP", `${prefix} has invalid condition.`, 500);
          if (step.command === "wait_for" && ((step.timeoutMs ?? 5000) < 1 || (step.intervalMs ?? 200) < 25)) throw new AppError("INVALID_WORKFLOW_STEP", `${prefix} has invalid wait timing.`, 500);
          break;
        case "wait":
          if (!Number.isInteger(step.milliseconds) || step.milliseconds < 0 || step.milliseconds > 300000) throw new AppError("INVALID_WORKFLOW_STEP", `${prefix} wait must be 0..300000 ms.`, 500);
          break;
        default:
          throw new AppError("INVALID_WORKFLOW_STEP", `${prefix} has an unknown command.`, 500);
      }
    }
  }
}
