import { spawn } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";

const child = spawn(process.execPath, [fileURLToPath(new URL("../dist/server/server.js", import.meta.url))], {
  stdio: "inherit",
  env: { ...process.env, APC_PLATFORM: "mock", APC_OPEN_BROWSER: process.env.APC_OPEN_BROWSER ?? "true" },
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
