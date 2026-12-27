const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");

import type { EvidenceConfig, EvidenceEvent } from "../shared/types";
import { nowIso, randomId, sha256, stripDataUri } from "../shared/utils";

const sensitiveKey = /(?:authorization|cookie|credential|password|secret|token|api[_-]?key)/i;

function redactSensitiveValues(value: unknown, key = ""): unknown {
  if (sensitiveKey.test(key)) {
    return "[REDACTED]";
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveValues(item));
  }
  if (value && typeof value === "object") {
    const redacted: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
      redacted[childKey] = redactSensitiveValues(childValue, childKey);
    }
    return redacted;
  }
  return value;
}

export class EvidenceLogger {
  private readonly screenshotCounts = new Map<string, number>();

  public constructor(private readonly config: EvidenceConfig) {}

  public async initialize(): Promise<void> {
    await fsp.mkdir(this.config.directory, { recursive: true });
  }

  public async log(event: Omit<EvidenceEvent, "id" | "timestamp">): Promise<EvidenceEvent> {
    const complete = redactSensitiveValues({
      id: randomId("event"),
      timestamp: nowIso(),
      ...event,
      element: event.element
        ? { ...event.element, value: event.element.value === undefined ? undefined : "[REDACTED]" }
        : undefined,
    }) as EvidenceEvent;
    const date = complete.timestamp.slice(0, 10);
    const logPath = path.join(this.config.directory, `${date}.jsonl`);
    await fsp.appendFile(logPath, `${JSON.stringify(complete)}\n`, "utf8");
    return complete;
  }

  public async saveScreenshot(
    sessionId: string,
    screenshotBase64: string,
    mimeType = "image/png",
  ): Promise<string | undefined> {
    if (!this.config.saveScreenshots) {
      return undefined;
    }
    const currentCount = this.screenshotCounts.get(sessionId) ?? 0;
    if (currentCount >= this.config.maxScreenshotCountPerSession) {
      return undefined;
    }
    this.screenshotCounts.set(sessionId, currentCount + 1);

    const directory = path.join(this.config.directory, "sessions", sessionId, "frames");
    await fsp.mkdir(directory, { recursive: true });
    const stamp = nowIso().replace(/[:.]/g, "-");
    const bytes = Buffer.from(stripDataUri(screenshotBase64), "base64");
    const extension = mimeType === "image/svg+xml" ? "svg" : mimeType === "image/jpeg" ? "jpg" : "png";
    const fileName = `${String(currentCount + 1).padStart(4, "0")}-${stamp}-${sha256(bytes.toString("base64")).slice(0, 10)}.${extension}`;
    const filePath = path.join(directory, fileName);
    await fsp.writeFile(filePath, bytes);
    return filePath;
  }

  public redactTypedText(text: string): Record<string, string | number> {
    if (this.config.logTypedText) {
      return { text, length: text.length, sha256: sha256(text) };
    }
    return { redacted: "<typed text redacted>", length: text.length, sha256: sha256(text) };
  }

  public async readRecent(limit = 100, sessionId?: string): Promise<EvidenceEvent[]> {
    if (!fs.existsSync(this.config.directory)) {
      return [];
    }
    const files: string[] = (await fsp.readdir(this.config.directory))
      .filter((name: string) => name.endsWith(".jsonl"))
      .sort()
      .reverse();
    const events: EvidenceEvent[] = [];
    for (const file of files) {
      const content = await fsp.readFile(path.join(this.config.directory, file), "utf8");
      const lines = content.split(/\r?\n/).filter(Boolean).reverse();
      for (const line of lines) {
        try {
          const event = JSON.parse(line) as EvidenceEvent;
          if (!sessionId || event.sessionId === sessionId) {
            events.push(event);
          }
          if (events.length >= limit) {
            return events;
          }
        } catch {
          // A truncated last line should not make the whole evidence store unreadable.
        }
      }
    }
    return events;
  }
}
