import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = path.join(root, "MANIFEST.sha256");
if (!fs.existsSync(manifestPath)) {
  process.stderr.write("MANIFEST.sha256 is missing.\n");
  process.exit(1);
}
const failures = [];
const lines = fs.readFileSync(manifestPath, "utf8").split(/\r?\n/).filter(Boolean);
for (const line of lines) {
  const match = /^([a-f0-9]{64})  (.+)$/.exec(line);
  if (!match) { failures.push(`Malformed line: ${line}`); continue; }
  const [, expected, relativePosix] = match;
  const file = path.join(root, ...relativePosix.split("/"));
  if (!fs.existsSync(file)) { failures.push(`Missing: ${relativePosix}`); continue; }
  const actual = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  if (actual !== expected) failures.push(`Hash mismatch: ${relativePosix}`);
}
if (failures.length) {
  process.stderr.write(`${failures.join("\n")}\n`);
  process.exit(1);
}
process.stdout.write(`PASS verified ${lines.length} manifest entries.\n`);
