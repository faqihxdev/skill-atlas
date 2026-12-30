import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { transformAsync, types as t, type PluginObj } from "@babel/core";
import { reactCompilerPreset } from "@vitejs/plugin-react";
import { describe, expect, it } from "vitest";

const WEB_ROOT = path.join(import.meta.dirname, "../src/web");

/** Files with a component or hook the compiler cannot compile, so it runs without its memos. */
const KNOWN_SKIPS: string[] = [];

async function webSources(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = await Promise.all(
    entries.map((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return webSources(full);
      return /\.(?:ts|tsx)$/.test(entry.name) ? [full] : [];
    }),
  );
  return files.flat();
}

interface Copy {
  name: string;
  line: number;
}

/** Collects every `copy = name` where `name` is a module variable that something reassigns. */
function collectCopies(copies: Copy[]): PluginObj {
  return {
    visitor: {
      Program(program) {
        for (const [name, binding] of Object.entries(program.scope.bindings)) {
          if (binding.constantViolations.length === 0) continue;
          for (const { node, parent } of binding.referencePaths) {
            let target: t.Node | null = null;
            if (t.isVariableDeclarator(parent) && parent.init === node) target = parent.id;
            if (t.isAssignmentExpression(parent, { operator: "=" }) && parent.right === node) {
              target = parent.left;
            }
            if (t.isIdentifier(target)) copies.push({ name, line: node.loc?.start.line ?? 0 });
          }
        }
      },
    },
  };
}

interface Compilation {
  compiled: string[];
  skipped: string[];
  lostCopies: string[];
  code: string;
}

/**
 * Compiles a file with the preset the build uses, and lists what goes wrong in a build without a
 * word: functions the compiler skips, and copies of module variables it loses. It takes such a
 * variable for a constant, so it reads the variable again where the source uses the copy.
 */
async function compile(filename: string, source: string): Promise<Compilation> {
  const compiled: string[] = [];
  const skipped: string[] = [];
  const copies: Copy[] = [];
  const ranges: t.SourceLocation[] = [];
  const { preset } = reactCompilerPreset({
    logger: {
      logEvent(_filename, event) {
        if (event.kind === "CompileSuccess") {
          compiled.push(event.fnName ?? "anonymous");
          if (event.fnLoc) ranges.push(event.fnLoc);
        } else if (event.kind === "CompileError") skipped.push(String(event.detail));
        else if (event.kind === "CompileSkip") skipped.push("Opted out by a directive");
        else if (event.kind === "PipelineError") skipped.push(event.data);
      },
    },
  });
  const result = await transformAsync(source, {
    filename,
    babelrc: false,
    configFile: false,
    parserOpts: {
      sourceType: "module",
      plugins: filename.endsWith("x") ? ["typescript", "jsx"] : ["typescript"],
    },
    plugins: [collectCopies(copies)],
    presets: [preset],
  });
  const lostCopies = copies
    .filter(({ line }) => ranges.some(({ start, end }) => start.line <= line && line <= end.line))
    .map(({ name, line }) => `${name}, copied on line ${line}`);
  return { compiled, skipped, lostCopies, code: result?.code ?? "" };
}

describe("React Compiler", () => {
  it("compiles every component and hook in the web app, apart from the few listed", async () => {
    const compiled: string[] = [];
    const unexpected: string[] = [];
    const lostCopies: string[] = [];
    const used = new Set<string>();
    for (const file of await webSources(WEB_ROOT)) {
      const relative = path.relative(WEB_ROOT, file).replaceAll("\\", "/");
      const result = await compile(file, await readFile(file, "utf8"));
      compiled.push(...result.compiled);
      lostCopies.push(...result.lostCopies.map((copy) => `${relative}: ${copy}`));
      if (result.skipped.length > 0 && KNOWN_SKIPS.includes(relative)) used.add(relative);
      else unexpected.push(...result.skipped.map((reason) => `${relative}: ${reason}`));
    }
    expect(unexpected).toEqual([]);
    expect(lostCopies, "Copy these in a plain function, which is not compiled").toEqual([]);
    expect([...used].sort(), "KNOWN_SKIPS names a file that compiles now").toEqual(
      [...KNOWN_SKIPS].sort(),
    );
    expect(compiled).toContain("GraphCanvas");
  }, 60_000);

  it("compiles defaults in destructured props, which Babel 8 syntax trees make it skip", async () => {
    expect(
      await compile("Sample.tsx", "export function Sample({ a = 1 }) { return <p>{a}</p>; }"),
    ).toMatchObject({ compiled: ["Sample"], skipped: [] });
  });

  it("reports what the compiler skips", async () => {
    expect(
      await compile("useSample.ts", "export function useSample(on) { if (on) useOther(); }"),
    ).toMatchObject({
      compiled: [],
      skipped: [expect.stringContaining("Hooks must always be called in a consistent order")],
    });
    expect(
      await compile(
        "useSample.ts",
        'export function useSample() { "use no memo"; return useOther(); }',
      ),
    ).toMatchObject({ compiled: [], skipped: ["Opted out by a directive"] });
  });

  it("reports the copies of module variables the compiler loses", async () => {
    const { lostCopies, code } = await compile(
      "useSample.ts",
      `let last = 0;
      function take() { const copy = last; last = 0; return copy; }
      export function useSample(next) {
        useEffect(() => { const copy = last; last = next; log(copy); });
      }`,
    );
    expect(lostCopies).toEqual(["last, copied on line 4"]);
    expect(code, "The compiler keeps copies now, so stop looking for them").toContain("log(last)");
  });
});
