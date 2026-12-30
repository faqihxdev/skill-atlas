// Copies this machine's Node into src-tauri/binaries as the desktop app's sidecar, named the way
// Tauri's externalBin expects: skill-atlas-node-<target triple>[.exe]. The desktop app then runs the
// same dist/cli.mjs on the same Node as the CLI.
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, stat } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
for (const built of ["dist/cli.mjs", "dist/web/index.html"]) {
  await stat(path.join(root, built)).catch(() => {
    throw new Error(`${built} is missing. Run pnpm build first.`);
  });
}

const triple =
  process.argv[2] ??
  /^host: (.+)$/m.exec(execFileSync("rustc", ["-vV"], { encoding: "utf8" }))?.[1]?.trim();
if (!triple)
  throw new Error("Could not read the target triple from rustc -vV. Pass it as an argument.");

const ext = process.platform === "win32" ? ".exe" : "";
const dest = path.join(root, "src-tauri", "binaries", `skill-atlas-node-${triple}${ext}`);
await mkdir(path.dirname(dest), { recursive: true });
await copyFile(process.execPath, dest);
const { size } = await stat(dest);
process.stderr.write(
  `Node ${process.version} -> ${path.relative(root, dest)} (${(size / 1e6).toFixed(1)} MB)\n`,
);
