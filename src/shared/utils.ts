const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

import type { AutomationElementSnapshot, Point, Rect } from "./types";

export function nowIso(): string {
  return new Date().toISOString();
}

export function randomId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(12).toString("hex")}`;
}

export function sha256(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function rectCenter(rect: Rect): Point {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

export function containsPoint(rect: Rect, point: Point): boolean {
  return (
    point.x >= rect.x &&
    point.y >= rect.y &&
    point.x <= rect.x + rect.width &&
    point.y <= rect.y + rect.height
  );
}

export function rectArea(rect: Rect): number {
  return Math.max(0, rect.width) * Math.max(0, rect.height);
}

export function isElementVisible(element: AutomationElementSnapshot): boolean {
  return !element.offscreen && element.bounds.width > 0 && element.bounds.height > 0;
}

export function matchesPattern(value: string, patterns: string[]): boolean {
  const normalized = value.toLowerCase();
  return patterns.some((pattern) => {
    const candidate = pattern.trim().toLowerCase();
    if (!candidate) {
      return false;
    }
    if (candidate.startsWith("regex:")) {
      try {
        return new RegExp(candidate.slice(6), "i").test(value);
      } catch {
        return false;
      }
    }
    return normalized.includes(candidate);
  });
}

export function findProjectRoot(fromPath = __dirname): string {
  let current = path.resolve(fromPath);
  for (let index = 0; index < 8; index += 1) {
    if (fs.existsSync(path.join(current, "package.json"))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return process.cwd();
}

export function stripDataUri(value: string): string {
  const marker = "base64,";
  const index = value.indexOf(marker);
  return index >= 0 ? value.slice(index + marker.length) : value;
}

export function templateString(value: string, inputs: Record<string, unknown>): string {
  return value.replace(/\$\{([a-zA-Z0-9_.-]+)\}/g, (_match: string, key: string) => {
    const replacement = inputs[key];
    return replacement === undefined || replacement === null ? "" : String(replacement);
  });
}
