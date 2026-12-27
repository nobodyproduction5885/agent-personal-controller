import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const includeRoots = ["src", "native", "powershell", "web", "demo-target", "examples"];
const extensions = new Set([".ts", ".js", ".mjs", ".cs", ".ps1", ".ahk", ".html"]);
const forbidden = [
  { name: "Win32 SendInput call/declaration", pattern: /\bSendInput\s*\(/i },
  { name: "Win32 SetCursorPos call/declaration", pattern: /\bSetCursorPos\s*\(/i },
  { name: "legacy mouse_event", pattern: /\bmouse_event\s*\(/i },
  { name: "legacy keybd_event", pattern: /\bkeybd_event\s*\(/i },
  { name: "foreground takeover", pattern: /\bSetForegroundWindow\s*\(/i },
  { name: "SendKeys injection", pattern: /(?:SendKeys\]|SendKeys\.)/i },
  { name: "robotjs injection", pattern: /(?:from\s+["']robotjs|require\(["']robotjs)/i },
  { name: "nut.js injection", pattern: /(?:from\s+["']@nut-tree|require\(["']@nut-tree)/i },
];
const allowedFiles = new Set([
  path.join(root, "scripts", "verify-no-input-injection.mjs"),
]);

function walk(directory) {
  const results = [];
  if (!fs.existsSync(directory)) return results;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) results.push(...walk(full));
    else if (extensions.has(path.extname(entry.name).toLowerCase())) results.push(full);
  }
  return results;
}

const findings = [];
for (const relative of includeRoots) {
  for (const file of walk(path.join(root, relative))) {
    if (allowedFiles.has(file)) continue;
    const content = fs.readFileSync(file, "utf8");
    for (const rule of forbidden) {
      const match = rule.pattern.exec(content);
      if (match) {
        const line = content.slice(0, match.index).split(/\r?\n/).length;
        findings.push({ rule: rule.name, file: path.relative(root, file), line, match: match[0] });
      }
    }
  }
}

if (findings.length) {
  process.stderr.write(`Unsafe global-input primitives detected:\n${findings.map((item) => `- ${item.rule}: ${item.file}:${item.line} (${item.match})`).join("\n")}\n`);
  process.exit(1);
}
process.stdout.write("PASS no forbidden global mouse/keyboard injection primitives detected.\n");
