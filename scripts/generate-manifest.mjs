import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const output = path.join(root, "MANIFEST.sha256");
const excludedDirectories = new Set([".git", "node_modules"]);
const excludedFiles = new Set(["MANIFEST.sha256"]);

function include(relative, entry) {
  const parts = relative.split(path.sep);
  if (parts.some((part) => excludedDirectories.has(part))) return false;
  if (parts[0] === ".data" && relative !== path.join(".data", ".gitkeep")) return false;
  if (excludedFiles.has(relative)) return false;
  if (entry.isFile() && relative.toLowerCase().endsWith(".zip")) return false;
  return true;
}

function walk(directory, prefix = "") {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = path.join(prefix, entry.name);
    if (!include(relative, entry)) continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walk(full, relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files;
}

const lines = walk(root).map((relative) => {
  const bytes = fs.readFileSync(path.join(root, relative));
  const hash = crypto.createHash("sha256").update(bytes).digest("hex");
  return `${hash}  ${relative.split(path.sep).join("/")}`;
});
fs.writeFileSync(output, `${lines.join("\n")}\n`, "utf8");
process.stdout.write(`Created MANIFEST.sha256 for ${lines.length} files.\n`);
