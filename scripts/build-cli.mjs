// Bundles the CLI and server, every dependency inlined, into one `cli.mjs` that runs on plain Node.
// Usage: node scripts/build-cli.mjs [outDir]   (default: dist)
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { rolldown } from "rolldown";

const root = path.resolve(import.meta.dirname, "..");
const outDir = path.resolve(root, process.argv[2] ?? "dist");
const { version } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));

function readCommit() {
  try {
    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

const commit = readCommit();
const started = performance.now();
const bundle = await rolldown({
  input: path.join(root, "src/cli/index.ts"),
  platform: "node",
  logLevel: "warn",
  transform: {
    define: {
      __SKILL_ATLAS_VERSION__: JSON.stringify(version),
      __SKILL_ATLAS_COMMIT__: JSON.stringify(commit),
    },
  },
});
await bundle.write({
  file: path.join(outDir, "cli.mjs"),
  format: "esm",
  banner: "#!/usr/bin/env node",
  codeSplitting: false,
});
await bundle.close();
process.stderr.write(
  `cli.mjs built in ${Math.round(performance.now() - started)} ms -> ${path.relative(root, outDir) || "."}\n`,
);
