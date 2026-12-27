const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

import { EvidenceLogger } from "../core/evidenceLogger";
import { assert, test } from "./testHarness";

test("evidence logger redacts field values and credentials while preserving metadata", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "apc-evidence-test-"));
  const logger = new EvidenceLogger({
    directory: root, saveScreenshots: true, maxScreenshotCountPerSession: 5, logTypedText: false,
  });
  await logger.initialize();
  try {
    await logger.log({
      type: "test.redaction", route: "none", ok: true, message: "redaction test",
      element: {
        id: "e", name: "Editor", automationId: "editor", className: "Edit", controlType: "Edit", isPassword: false,
        value: "private field text",
      },
      details: { token: "secret-token", password: "secret-password", textLength: 18, inputKeys: ["title"] },
    });
    const events = await logger.readRecent(5);
    const event = events[0]!;
    assert.equal(event.element?.value, "[REDACTED]");
    assert.equal((event.details as any).token, "[REDACTED]");
    assert.equal((event.details as any).password, "[REDACTED]");
    assert.equal((event.details as any).textLength, 18);
    assert.deepEqual((event.details as any).inputKeys, ["title"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
