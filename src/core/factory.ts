import { ControllerService } from "./controllerService";
import { loadConfig } from "./config";
import { EvidenceLogger } from "./evidenceLogger";
import { PolicyEngine } from "./policyEngine";
import { WorkflowEngine } from "./workflowEngine";
import { AdapterRegistry } from "./adapterRegistry";
import { createBridge } from "../platform/createBridge";
import type { AppConfig } from "../shared/types";

export interface ControllerApplication {
  config: AppConfig;
  controller: ControllerService;
  workflows: WorkflowEngine;
}

export async function createControllerApplication(configOverride?: AppConfig): Promise<ControllerApplication> {
  const config = configOverride ?? loadConfig();
  const bridge = createBridge(config.bridge);
  const policy = new PolicyEngine(config.policy);
  const evidence = new EvidenceLogger(config.evidence);
  const adapters = new AdapterRegistry(config.adapters);
  const controller = new ControllerService(config, bridge, policy, evidence, adapters);
  const workflows = new WorkflowEngine(config.workflowsFile, controller, policy);
  workflows.load();
  await controller.initialize();
  return { config, controller, workflows };
}
