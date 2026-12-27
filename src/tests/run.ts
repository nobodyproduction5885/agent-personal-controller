import "./navigation.test";
import "./policy.test";
import "./controller.test";
import "./controllerSafetyRegression.test";
import "./controllerAuthority.test";
import "./agentAccessBridge.test";
import "./agentAccessMutationBridge.test";
import "./agentAccessMutationContinuation.test";
import "./agentAccessMutationController.test";
import "./adapter.test";
import "./evidence.test";
import "./server.test";
import "./mcp.test";
import "./backgroundActions.test";
import { runTests } from "./testHarness";

async function main(): Promise<void> {
  const result = await runTests();
  process.stdout.write(`\nTests: ${result.passed} passed, ${result.failed} failed\n`);
  if (result.failed > 0) process.exit(1);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
