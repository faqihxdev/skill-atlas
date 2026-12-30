import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");

/** A fixture or source file in the npm package would ship the owner's paths to everyone. */
describe("npm package", () => {
  it("holds only the CLI, the built UI, the bundled skill and npm's own files", () => {
    const out = execSync("npm pack --dry-run --json --ignore-scripts", {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const [pack] = JSON.parse(out) as [{ files: { path: string }[] }];
    const allowed = /^(package\.json|README\.md|LICENSE|dist\/cli\.mjs|dist\/web\/.+|skills\/.+)$/;
    expect(pack.files.map((file) => file.path).filter((file) => !allowed.test(file))).toEqual([]);
    expect(pack.files.some((file) => file.path === "skills/skill-atlas-setup/SKILL.md")).toBe(true);
  }, 30_000);

  it("has no runtime dependencies, because cli.mjs inlines them", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(pkg["dependencies"]).toBeUndefined();
    expect(pkg["bin"]).toEqual({ "skill-atlas": "dist/cli.mjs" });
  });
});
