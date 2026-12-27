import type { BridgeConfig, PlatformBridge } from "../shared/types";
import { AgentAccessBridge } from "./agentAccessBridge";
import { AgentAccessMutationBridge, agentAccessMutationsEnabled } from "./agentAccessMutationBridge";
import { MockBridge } from "./mockBridge";
import { PowerShellBridge } from "./powershellBridge";

function agentAccessReadonlyEnabled(): boolean {
  const value = process.env.APC_AGENTACCESS_READONLY?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

export function createBridge(config: BridgeConfig): PlatformBridge {
  if (agentAccessMutationsEnabled()) {
    return new AgentAccessMutationBridge(config);
  }
  if (agentAccessReadonlyEnabled()) {
    return new AgentAccessBridge(config);
  }
  const selected = config.platform === "auto" ? (process.platform === "win32" ? "windows" : "mock") : config.platform;
  return selected === "windows" ? new PowerShellBridge(config) : new MockBridge();
}
