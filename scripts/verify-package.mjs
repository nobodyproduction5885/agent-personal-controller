import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const required = [
  "package.json", "package-lock.json", "tsconfig.json", "README.md", "MANIFEST.sha256", "docs/build-evidence.json",
  "src/server/server.ts", "src/core/controllerService.ts", "src/platform/mockBridge.ts",
  "src/platform/powershellBridge.ts", "powershell/AgentPersonalController.Bridge.ps1",
  "web/index.html", "web/app.js", "web/styles.css",
  "demo-target/index.html", "config/appsettings.json", "config/workflows.json", "config/adapters.json",
  "docs/CODEX_HANDOFF.md", "scripts/validate-windows-native.ps1",
  "START-APC-TRAY.cmd", "powershell/AgentPersonalController.Tray.ps1",
];
const missing = required.filter((relative) => !fs.existsSync(path.join(root, relative)));
if (missing.length) {
  process.stderr.write(`Missing required package files:\n${missing.map((file) => `- ${file}`).join("\n")}\n`);
  process.exit(1);
}

const liveRuntimeFiles = [
  path.join(root, ".data", "runtime.json"),
  path.join(root, ".data", "runtime.json.lock"),
].filter((file) => fs.existsSync(file));
if (liveRuntimeFiles.length) {
  process.stderr.write(`Refusing validation while live runtime files exist; stop the server first:\n${liveRuntimeFiles.map((file) => `- ${path.relative(root, file)}`).join("\n")}\n`);
  process.exit(1);
}
process.stdout.write(`PASS package contains ${required.length} required surfaces and no live runtime token file.\n`);
