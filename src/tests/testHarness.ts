const assertModule = require("node:assert/strict");

export const assert: any = assertModule;

interface TestCase {
  name: string;
  run: () => void | Promise<void>;
}

const tests: TestCase[] = [];

export function test(name: string, run: () => void | Promise<void>): void {
  tests.push({ name, run });
}

export async function runTests(): Promise<{ passed: number; failed: number }> {
  let passed = 0;
  let failed = 0;
  for (const item of tests) {
    const start = Date.now();
    try {
      await item.run();
      passed += 1;
      process.stdout.write(`PASS ${item.name} (${Date.now() - start} ms)\n`);
    } catch (error) {
      failed += 1;
      process.stderr.write(`FAIL ${item.name} (${Date.now() - start} ms)\n${error instanceof Error ? error.stack : String(error)}\n`);
    }
  }
  return { passed, failed };
}
