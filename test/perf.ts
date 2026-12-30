import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { chromium, type Browser, type Page } from "playwright-core";
import { audit } from "../src/server/features/audit/checks.ts";
import { buildTurnPrompt } from "../src/server/features/ask/context.ts";
import { LinkChecker } from "../src/server/features/ask/links.ts";
import { scan } from "../src/server/features/scan/scan.ts";
import { SearchIndex } from "../src/server/features/search/search.ts";
import { atlasSchema, type Finding } from "../src/shared/atlas.ts";
import {
  layoutOrganic,
  type OrganicEdgeInput,
  type OrganicInput,
  type OrganicNodeInput,
} from "../src/web/shared/utils/organicLayout.ts";
import { createPerfFixture, skillName, type PerfFixture } from "./perfFixture.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const WAIT_MS = 15_000;
const CPU_THROTTLE = 4;

type ScopeName = "startup" | "map" | "reader" | "server" | "chat";
const ALL_SCOPES: ScopeName[] = ["startup", "map", "reader", "server", "chat"];

interface MetricSummary {
  unit: "ms" | "bytes" | "count";
  median: number;
  iqr: number;
  madPct: number;
  samples: number[];
}

interface PerfReport {
  commit: string;
  dist: string;
  cpuThrottle: number;
  fixture: { skills: number; files: number; nodes: number; edges: number; findings: number };
  metrics: Record<string, MetricSummary>;
}

function out(line: string): void {
  process.stdout.write(`${line}\n`);
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const lo = sorted[base] ?? 0;
  const hi = sorted[base + 1] ?? lo;
  return lo + rest * (hi - lo);
}

function summarize(samples: number[], unit: MetricSummary["unit"]): MetricSummary {
  const sorted = [...samples].sort((a, b) => a - b);
  const median = quantile(sorted, 0.5);
  const iqr = quantile(sorted, 0.75) - quantile(sorted, 0.25);
  const deviations = sorted.map((v) => Math.abs(v - median)).sort((a, b) => a - b);
  const mad = quantile(deviations, 0.5);
  const madPct = median > 0 ? (mad / median) * 100 : 0;
  const round = (v: number) => Math.round(v * 100) / 100;
  return {
    unit,
    median: round(median),
    iqr: round(iqr),
    madPct: round(madPct),
    samples: samples.map(round),
  };
}

function fixedMetric(value: number, unit: MetricSummary["unit"]): MetricSummary {
  return { unit, median: value, iqr: 0, madPct: 0, samples: [value] };
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  server.close();
  await once(server, "close");
  if (address === null || typeof address === "string") throw new Error("No free port");
  return address.port;
}

class PerfServer {
  readonly url: string;
  readonly port: number;
  log = "";
  private child: ChildProcess | null = null;

  constructor(port: number) {
    this.port = port;
    this.url = `http://127.0.0.1:${port}`;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  async start(fixture: PerfFixture, targetRoot: string, distDir: string): Promise<void> {
    // A checkout from before the CLI started the server from src/server/app/main.ts.
    const entry = existsSync(path.join(targetRoot, "src", "cli", "index.ts"))
      ? ["src/cli/index.ts", "serve", "--no-open"]
      : ["src/server/app/main.ts"];
    const child = spawn(process.execPath, entry, {
      cwd: targetRoot,
      env: {
        ...process.env,
        SKILL_ATLAS_PORT: String(this.port),
        SKILL_ATLAS_HOME: fixture.home,
        SKILL_ATLAS_DATA: fixture.roots.dataDir,
        SKILL_ATLAS_DIST: distDir,
        SKILL_ATLAS_CLAUDE: path.join(ROOT, "test", "fakeClaude.ts"),
        SKILL_ATLAS_CHAT_BACKEND: "claude",
        FAKE_CLAUDE_MODE: "perf",
        FAKE_CLAUDE_STEP_MS: "0",
        FAKE_CLAUDE_CHUNK_MS: process.env["FAKE_CLAUDE_CHUNK_MS"] ?? "16",
        FAKE_CLAUDE_PIDS: path.join(fixture.home, "fake-claude-pids.txt"),
      },
    });
    this.child = child;
    const keep = (chunk: Buffer) => {
      this.log += chunk.toString("utf8");
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const deadline = Date.now() + WAIT_MS;
    while (Date.now() < deadline) {
      if (
        await fetch(`${this.url}/api/health`)
          .then((r) => r.ok)
          .catch(() => false)
      )
        return;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error(`Server failed to start within ${WAIT_MS} ms\n${this.log}`);
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill();
    await once(child, "exit");
  }
}

/** Deterministic suite of 12 flowcharts (8 to 24 nodes) for micro-benchmarking layoutOrganic. */
function buildOrganicSuite(): OrganicInput[] {
  const graphs: OrganicInput[] = [];
  for (let g = 0; g < 12; g += 1) {
    const count = 8 + (g % 5) * 4;
    const nodes: OrganicNodeInput[] = [];
    const edges: OrganicEdgeInput[] = [];
    const hasSubgraph = g % 3 === 0;
    if (hasSubgraph) {
      nodes.push({
        id: "sub_0",
        width: 120,
        height: 80,
        isGroup: true,
        titleWidth: 74,
        titleHeight: 16,
      });
    }
    for (let i = 0; i < count; i += 1) {
      const isDecision = i % 3 === 1;
      nodes.push({
        id: `n${i}`,
        width: isDecision ? 148 : 132 + (i % 4) * 14,
        height: isDecision ? 44 : 38,
        shape: i === 0 ? "ellipse" : isDecision ? "hexagon" : "box",
        parentId: hasSubgraph && i >= count - 3 ? "sub_0" : undefined,
      });
    }
    for (let i = 0; i < count - 1; i += 1) {
      edges.push({
        id: `e${i}_main`,
        source: `n${i}`,
        target: `n${i + 1}`,
        labelWidth: i % 3 === 1 ? 26 : undefined,
        labelHeight: i % 3 === 1 ? 14 : undefined,
        endArrow: true,
      });
      if (i % 3 === 1 && i + 2 < count) {
        edges.push({
          id: `e${i}_alt`,
          source: `n${i}`,
          target: `n${i + 2}`,
          labelWidth: 20,
          labelHeight: 14,
          endArrow: true,
        });
      }
      if (i % 5 === 3 && i >= 2) {
        edges.push({
          id: `e${i}_loop`,
          source: `n${i}`,
          target: `n${i - 2}`,
          labelWidth: 34,
          labelHeight: 14,
          endArrow: true,
        });
      }
    }
    graphs.push({ nodes, edges });
  }
  return graphs;
}

async function createThrottledPage(browser: Browser): Promise<Page> {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_THROTTLE });
  return page;
}

async function nextTwoFrames(page: Page): Promise<void> {
  await page.evaluate(
    "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))",
  );
}

async function gotoReady(page: Page, url: string): Promise<void> {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.locator('[data-ready="true"]').waitFor({ timeout: WAIT_MS });
  await page.locator('[data-card-main="skill:workflow-hub"]').waitFor({ timeout: WAIT_MS });
  await nextTwoFrames(page);
}

async function waitGone(page: Page, ...selectors: string[]): Promise<void> {
  for (const selector of selectors) {
    await page.locator(selector).first().waitFor({ state: "detached", timeout: WAIT_MS });
  }
}

async function waitForFakeClaudeExit(home: string): Promise<void> {
  const pidsPath = path.join(home, "fake-claude-pids.txt");
  let raw = "";
  try {
    raw = await fs.readFile(pidsPath, "utf8");
  } catch {
    return;
  }
  const pids = [
    ...new Set(
      raw
        .split(/\s+/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0),
    ),
  ];
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (pids.every((pid) => !alive(pid))) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

const PERF_STREAM_TEXT = [
  "Audit summary for the 56-skill fixture:\n\n",
  "Start with [workflow-hub](atlas:skill:workflow-hub) and check [diagram-alpha](atlas:skill:diagram-alpha/references/guide.md#L1) for layout rules, ",
  "then review [AGENTS.md](atlas:doc:AGENTS.md#L5) and [REGISTRY.md](atlas:doc:REGISTRY.md) ",
  "alongside [browser_bridge](atlas:mcp:browser_bridge) and [cua_driver](atlas:mcp:cua_driver).\n\n",
  "Verification checks `skills/workflow-hub/SKILL.md:1` against **token redaction** and *deterministic* MCP wiring across all five harnesses. ",
  "Every highlighted skill below spans one of the map groups with its entry file and budget.\n\n",
  "| Skill | Entry | Budget | Wiring |\n",
  "| --- | --- | --- | --- |\n",
  "| [workflow-hub](atlas:skill:workflow-hub) | `skills/workflow-hub/SKILL.md:1` | `100ms` | Claude, Codex, Antigravity, Cursor |\n",
  "| [diagram-alpha](atlas:skill:diagram-alpha) | `skills/diagram-alpha/references/guide.md#L1` | `105ms` | Claude, Codex, Antigravity, Cursor |\n",
  "| [skill-06](atlas:skill:skill-06) | `skills/skill-06/SKILL.md:10` | `130ms` | Claude, Codex, Antigravity, Cursor |\n",
  "| [skill-11](atlas:skill:skill-11) | `skills/skill-11/references/guide.md:4` | `155ms` | Claude, Codex, Antigravity, Cursor |\n",
  "| [skill-16](atlas:skill:skill-16) | `skills/skill-16/SKILL.md:10` | `180ms` | Claude, Codex, Antigravity, Cursor |\n",
  "| [skill-21](atlas:skill:skill-21) | `skills/skill-21/SKILL.md:10` | `205ms` | Claude, Codex, Antigravity, Cursor |\n",
  "| [skill-26](atlas:skill:skill-26) | `skills/skill-26/scripts/helper.ts` | `230ms` | Claude, Codex, Antigravity, Cursor |\n",
  "| [skill-31](atlas:skill:skill-31) | `skills/skill-31/SKILL.md:10` | `255ms` | Claude, Codex, Antigravity, Cursor |\n",
  "| [skill-36](atlas:skill:skill-36) | `skills/skill-36/SKILL.md:10` | `280ms` | Claude, Codex, Antigravity, Cursor |\n",
  "| [skill-41](atlas:skill:skill-41) | `skills/skill-41/SKILL.md:10` | `305ms` | Claude, Codex, Antigravity, Cursor |\n",
  "| [skill-46](atlas:skill:skill-46) | `skills/skill-46/SKILL.md:10` | `330ms` | Codex, Antigravity, OpenCode |\n",
  "| [skill-53](atlas:skill:skill-53) | `skills/skill-53/SKILL.md:10` | `365ms` | Codex, Antigravity, OpenCode |\n\n",
  "### Budget check helper\n\n",
  "```ts\n",
  "export function withinBudget(samples: number[], limitMs: number): boolean {\n",
  "  if (samples.length === 0) return true;\n",
  "  const ordered = [...samples].sort((a, b) => a - b);\n",
  "  const median = ordered[Math.floor(ordered.length / 2)] ?? 0;\n",
  "  return median <= limitMs;\n",
  "}\n",
  "// Verify strict-0 budgets before shipping\n",
  "```\n\n",
  "### Key references\n\n",
  "- Hub entry: `~/.agents/skills/workflow-hub/SKILL.md:1` with `--mode` and `strict-0`.\n",
  "- Beta checklist: `skills/diagram-beta/references/checklist.md` for `mcp__browser_bridge__run`.\n",
  "- Operations note: `notes/operations.md` targeting `100ms` median latency.\n",
  "- Global rules: `AGENTS.md` and `skills/skill-11/references/guide.md:4`.\n",
  "- Helper script: `skills/skill-26/scripts/helper.ts` (read-only verification).\n",
  "- All 12 skills highlighted across the 5 map groups without editing disk.\n",
].join("");

async function measureStartup(
  browser: Browser,
  url: string,
): Promise<Record<string, MetricSummary>> {
  const firstPaints: number[] = [];
  const longTaskTotals: number[] = [];
  let initialJsBytes = 0;
  let initialTransferBytes = 0;
  let initialRequests = 0;
  let atlasPayloadBytes = 0;

  const totalRuns = 9; // 2 warmups + 7 measured
  for (let run = 0; run < totalRuns; run += 1) {
    const page = await createThrottledPage(browser);
    let jsBytes = 0;
    let totalBytes = 0;
    let reqCount = 0;
    let atlasBytes = 0;
    const pending: Promise<void>[] = [];

    page.on("response", (res) => {
      const resUrl = res.url();
      if (resUrl.includes("/api/events")) return;
      reqCount += 1;
      pending.push(
        res
          .body()
          .then((body) => {
            totalBytes += body.byteLength;
            if (
              resUrl.endsWith(".js") ||
              (res.headers()["content-type"] ?? "").includes("javascript")
            ) {
              jsBytes += body.byteLength;
            }
            if (resUrl.endsWith("/api/atlas")) atlasBytes = body.byteLength;
          })
          .catch(() => undefined),
      );
    });

    await page.addInitScript(`(() => {
      const store = [];
      globalThis.__longTasks = store;
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) store.push(entry.duration);
      }).observe({ type: "longtask", buffered: true });
    })()`);

    const t0 = performance.now();
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.locator('[data-ready="true"]').waitFor({ timeout: WAIT_MS });
    await page.locator('[data-card-main="skill:workflow-hub"]').waitFor({ timeout: WAIT_MS });
    await nextTwoFrames(page);
    const elapsed = performance.now() - t0;
    await page.waitForTimeout(150);
    await Promise.all(pending);

    const longTotal = Number(
      await page.evaluate(`(globalThis.__longTasks || []).reduce((sum, d) => sum + d, 0)`),
    );

    if (run >= 2) {
      firstPaints.push(elapsed);
      longTaskTotals.push(longTotal);
      initialJsBytes = jsBytes;
      initialTransferBytes = totalBytes;
      initialRequests = reqCount;
      atlasPayloadBytes = atlasBytes;
    }
    await page.context().close();
  }

  return {
    "startup.initialJsBytes": fixedMetric(initialJsBytes, "bytes"),
    "startup.initialTransferBytes": fixedMetric(initialTransferBytes, "bytes"),
    "startup.initialRequests": fixedMetric(initialRequests, "count"),
    "startup.atlasPayloadBytes": fixedMetric(atlasPayloadBytes, "bytes"),
    "startup.firstMapPaintMs": summarize(firstPaints, "ms"),
    "startup.longTaskTotalMs": summarize(longTaskTotals, "ms"),
  };
}

async function measureMap(browser: Browser, url: string): Promise<Record<string, MetricSummary>> {
  const page = await createThrottledPage(browser);
  try {
    await gotoReady(page, url);

    // 1. Select high-degree hub node (2 warmup + 7 measured; clear hover/focus/retract before each click)
    const selectSamples: number[] = [];
    let svgEdgeElements = 0;
    for (let i = 0; i < 9; i += 1) {
      await page.mouse.move(10, 10);
      await page.keyboard.press("Escape");
      // Wait for restoreFocus's two-frame callback before blurring so faster builds cannot race it.
      await nextTwoFrames(page);
      await page.evaluate(
        "if (document.activeElement instanceof HTMLElement) document.activeElement.blur()",
      );
      await waitGone(page, '[data-connected="true"]', "path.atlas-edge");
      await nextTwoFrames(page);
      const t0 = performance.now();
      await page.locator('[data-card-main="skill:workflow-hub"]').click();
      await page
        .locator("aside #inspector-title", { hasText: "workflow-hub" })
        .waitFor({ timeout: WAIT_MS });
      await page.locator("path.atlas-edge[data-active]").first().waitFor({ timeout: WAIT_MS });
      await nextTwoFrames(page);
      const dt = performance.now() - t0;
      if (i >= 2) selectSamples.push(dt);
      if (i === 2) {
        svgEdgeElements = await page.locator("path.atlas-edge[data-active]").count();
      }
    }
    await page.mouse.move(10, 10);
    await page.keyboard.press("Escape");
    await nextTwoFrames(page);
    await page.evaluate(
      "if (document.activeElement instanceof HTMLElement) document.activeElement.blur()",
    );
    await waitGone(page, '[data-connected="true"]', "path.atlas-edge");
    await nextTwoFrames(page);

    // 2. Rapid hover sweep across 6 distinct cards (2 warmup + 7 measured)
    const hoverTargets = Array.from({ length: 6 }, (_, idx) => `skill:${skillName(idx * 2)}`);
    const hoverTotals: number[] = [];
    const hoverMaxFrames: number[] = [];
    for (let run = 0; run < 9; run += 1) {
      await page.mouse.move(10, 10);
      await waitGone(page, "path.atlas-edge");
      await nextTwoFrames(page);
      await page.evaluate(`(() => {
        const state = { active: true, last: performance.now(), maxFrame: 0 };
        globalThis.__frameProbe = state;
        const tick = (now) => {
          const dt = now - state.last;
          state.last = now;
          if (dt > state.maxFrame) state.maxFrame = dt;
          if (state.active) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      })()`);
      const t0 = performance.now();
      for (const id of hoverTargets) {
        await page.locator(`[data-card-main="${id}"]`).hover({ force: true });
        await page.evaluate("new Promise((r) => requestAnimationFrame(() => r()))");
      }
      await page.mouse.move(10, 10);
      await nextTwoFrames(page);
      const total = performance.now() - t0;
      const maxFrame = Number(
        await page.evaluate(`(() => {
          const state = globalThis.__frameProbe;
          state.active = false;
          return state.maxFrame;
        })()`),
      );
      if (run >= 2) {
        hoverTotals.push(total);
        hoverMaxFrames.push(maxFrame);
      }
    }

    // 3. Fold & unfold largest group (Coding workflow, 14 skills; 2 warmup + 7 measured)
    const foldSamples: number[] = [];
    const foldMaxFrames: number[] = [];
    const groupBtn = page.locator('[data-group-toggle="group:coding workflow"]');
    for (let run = 0; run < 9; run += 1) {
      await page.evaluate(`(() => {
        const state = { active: true, last: performance.now(), maxFrame: 0 };
        globalThis.__foldProbe = state;
        const tick = (now) => {
          const dt = now - state.last;
          state.last = now;
          if (dt > state.maxFrame) state.maxFrame = dt;
          if (state.active) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      })()`);
      const t0 = performance.now();
      await groupBtn.click();
      await page.waitForTimeout(360);
      await groupBtn.click();
      await page.waitForTimeout(360);
      await nextTwoFrames(page);
      const total = performance.now() - t0;
      const maxFrame = Number(
        await page.evaluate(`(() => {
          const state = globalThis.__foldProbe;
          state.active = false;
          return state.maxFrame;
        })()`),
      );
      if (run >= 2) {
        foldSamples.push(total);
        foldMaxFrames.push(maxFrame);
      }
    }

    // 4. Provider lens switch (Claude Code -> Every provider; 1 warmup + 5 measured)
    const lensSamples: number[] = [];
    for (let run = 0; run < 6; run += 1) {
      const t0 = performance.now();
      await page.getByRole("button", { name: "Provider lens: Every provider" }).click();
      await page.getByRole("menuitemradio", { name: "As Claude Code" }).click();
      await page.getByRole("button", { name: "Provider lens: As Claude Code" }).waitFor();
      await nextTwoFrames(page);
      await page.getByRole("button", { name: "Provider lens: As Claude Code" }).click();
      await page.getByRole("menuitemradio", { name: "Every provider" }).click();
      await page.getByRole("button", { name: "Provider lens: Every provider" }).waitFor();
      await nextTwoFrames(page);
      const dt = performance.now() - t0;
      if (run >= 1) lensSamples.push(dt);
    }

    return {
      "map.selectCardMs": summarize(selectSamples, "ms"),
      "map.hoverBurstMs": summarize(hoverTotals, "ms"),
      "map.hoverMaxFrameMs": summarize(hoverMaxFrames, "ms"),
      "map.foldToggleMs": summarize(foldSamples, "ms"),
      "map.foldMaxFrameMs": summarize(foldMaxFrames, "ms"),
      "map.lensSwitchMs": summarize(lensSamples, "ms"),
      "map.svgEdgeElements": fixedMetric(svgEdgeElements, "count"),
    };
  } finally {
    await page.context().close();
  }
}

async function measureReader(
  browser: Browser,
  url: string,
): Promise<Record<string, MetricSummary>> {
  // 1. Pure Node micro-benchmark of organicLayout on 12 flowcharts (10 warmup + 25 measured)
  const suite = buildOrganicSuite();
  const organicSamples: number[] = [];
  for (let i = 0; i < 35; i += 1) {
    const t0 = performance.now();
    for (const graph of suite) layoutOrganic(graph);
    const dt = performance.now() - t0;
    if (i >= 10) organicSamples.push(dt);
  }

  // 2. Cold diagram first paint + lazy JS bytes (2 warmup + 7 measured)
  const coldSamples: number[] = [];
  let diagramJsBytes = 0;
  for (let run = 0; run < 9; run += 1) {
    const page = await createThrottledPage(browser);
    await gotoReady(page, url);
    await page.mouse.move(10, 10);

    let extraJs = 0;
    const pending: Promise<void>[] = [];
    page.on("response", (res) => {
      const resUrl = res.url();
      if (resUrl.endsWith(".js") || (res.headers()["content-type"] ?? "").includes("javascript")) {
        pending.push(
          res
            .body()
            .then((b) => {
              extraJs += b.byteLength;
            })
            .catch(() => undefined),
        );
      }
    });

    const t0 = performance.now();
    await page.locator('[data-card-main="skill:workflow-hub"]').click();
    await page.locator("g.node[data-diagram-role]").first().waitFor({ timeout: WAIT_MS });
    await nextTwoFrames(page);
    const dt = performance.now() - t0;
    await Promise.all(pending);
    if (run >= 2) {
      coldSamples.push(dt);
      diagramJsBytes = extraJs;
    }
    await page.context().close();
  }

  // 3. Warm switches between 4 diagram skills + Organic <-> Flow toggle
  const page = await createThrottledPage(browser);
  try {
    await gotoReady(page, url);

    const diagramSkills = [
      "skill:workflow-hub",
      "skill:diagram-alpha",
      "skill:diagram-beta",
      "skill:diagram-gamma",
    ];
    // Warm all 4 diagram skills twice, then measure 7 full 4-skill cycles for low variance.
    const warmSamples: number[] = [];
    for (let cycle = 0; cycle < 9; cycle += 1) {
      const t0 = performance.now();
      for (const target of diagramSkills) {
        const expectedName = target.replace("skill:", "");
        await page.locator(`[data-card-main="${target}"]`).click();
        await page.getByRole("region", { name: new RegExp(`${expectedName}$`) }).waitFor();
        await page.locator("g.node[data-diagram-role]").first().waitFor({ timeout: WAIT_MS });
        await nextTwoFrames(page);
      }
      const dt = performance.now() - t0;
      if (cycle >= 2) warmSamples.push(dt / diagramSkills.length);
    }

    // Ensure workflow-hub (14-node flowchart) is open for Flow <-> Organic toggle benchmark
    await page.locator('[data-card-main="skill:workflow-hub"]').click();
    await page.getByRole("region", { name: /workflow-hub$/ }).waitFor();
    await page.locator("g.node[data-diagram-role]").first().waitFor({ timeout: WAIT_MS });
    await nextTwoFrames(page);

    const toggleSamples: number[] = [];
    const layoutGroup = page.getByRole("group", { name: "Diagram layout" });
    for (let i = 0; i < 9; i += 1) {
      const t0 = performance.now();
      await layoutGroup.getByRole("button", { name: "Flow" }).click();
      await page
        .locator('figure.mermaid-figure[data-layout="dagre"]:not([aria-busy])')
        .waitFor({ timeout: WAIT_MS });
      await nextTwoFrames(page);
      await layoutGroup.getByRole("button", { name: "Organic" }).click();
      await page
        .locator('figure.mermaid-figure[data-layout="organic"]:not([aria-busy])')
        .waitFor({ timeout: WAIT_MS });
      await nextTwoFrames(page);
      const dt = performance.now() - t0;
      if (i >= 2) toggleSamples.push(dt);
    }

    return {
      "reader.diagramJsBytes": fixedMetric(diagramJsBytes, "bytes"),
      "reader.coldDiagramMs": summarize(coldSamples, "ms"),
      "reader.warmSwitchMs": summarize(warmSamples, "ms"),
      "reader.layoutToggleMs": summarize(toggleSamples, "ms"),
      "reader.organicLayoutMs": summarize(organicSamples, "ms"),
    };
  } finally {
    await page.context().close();
  }
}

async function measureServer(
  fixture: PerfFixture,
  url: string,
): Promise<Record<string, MetricSummary>> {
  // 1. Direct scan + audit + SearchIndex build (3 warmup + 11 measured; batch index x50 for <4% MAD)
  const scanSamples: number[] = [];
  const indexSamples: number[] = [];
  let lastFiles: Awaited<ReturnType<typeof scan>>["files"] = [];

  for (let i = 0; i < 14; i += 1) {
    const t0 = performance.now();
    const res = await scan(fixture.roots);
    audit(res);
    new SearchIndex(res.files);
    const tScanEnd = performance.now();
    const tIdx = performance.now();
    for (let k = 0; k < 50; k += 1) new SearchIndex(res.files);
    const tIdxEnd = performance.now();
    lastFiles = res.files;
    if (i >= 3) {
      scanSamples.push(tScanEnd - t0);
      indexSamples.push((tIdxEnd - tIdx) / 50);
    }
  }

  // 2. Direct SearchIndex query benchmark (10 realistic queries x3 per sample; 10 warmup + 35 measured)
  const searchIndex = new SearchIndex(lastFiles);
  const queries = [
    "deterministic-benchmark-token",
    "latency-budget-24",
    "describeServer",
    "token redaction browser",
    "pnpm check warnings",
    "mcp__browser_bridge__run",
    "workflow-hub",
    "strict-12",
    "ab",
    "nonexistent-needle-xyz",
  ];
  const querySamples: number[] = [];
  for (let i = 0; i < 45; i += 1) {
    const t0 = performance.now();
    for (let rep = 0; rep < 3; rep += 1) {
      for (const q of queries) searchIndex.search(q);
    }
    const dt = performance.now() - t0;
    if (i >= 10) querySamples.push(dt / 3);
  }

  // 3. Live HTTP GET /api/atlas (batched x5 per sample; 5 warmup + 15 measured)
  const apiAtlasSamples: number[] = [];
  for (let i = 0; i < 20; i += 1) {
    const t0 = performance.now();
    for (let rep = 0; rep < 5; rep += 1) {
      const res = await fetch(`${url}/api/atlas`);
      await res.json();
    }
    const dt = performance.now() - t0;
    if (i >= 5) apiAtlasSamples.push(dt / 5);
  }

  // 4. Live HTTP GET /api/search across 5 queries (3 warmup + 15 measured)
  const apiQueries = queries.slice(0, 5);
  const apiSearchSamples: number[] = [];
  for (let i = 0; i < 18; i += 1) {
    const t0 = performance.now();
    for (const q of apiQueries) {
      const res = await fetch(`${url}/api/search?q=${encodeURIComponent(q)}`);
      await res.json();
    }
    const dt = performance.now() - t0;
    if (i >= 3) apiSearchSamples.push(dt);
  }

  // 5. File edit + POST /api/rescan -> updated /api/atlas (2 warmup + 9 measured)
  const targetFile = path.join(fixture.home, ".agents", "notes", "operations.md");
  const baseText = await fs.readFile(targetFile, "utf8");
  const rescanSamples: number[] = [];
  for (let i = 0; i < 11; i += 1) {
    await fs.writeFile(targetFile, `${baseText}\n<!-- tick ${i} -->\n`, "utf8");
    const t0 = performance.now();
    const post = await fetch(`${url}/api/rescan`, {
      method: "POST",
      headers: { "x-skill-atlas": "1" },
    });
    if (!post.ok) throw new Error(`Rescan failed: ${post.status}`);
    const atlasRes = await fetch(`${url}/api/atlas`);
    await atlasRes.json();
    const dt = performance.now() - t0;
    if (i >= 2) rescanSamples.push(dt);
  }
  await fs.writeFile(targetFile, baseText, "utf8");

  return {
    "server.coldScanAuditMs": summarize(scanSamples, "ms"),
    "server.searchIndexBuildMs": summarize(indexSamples, "ms"),
    "server.searchQuery10Ms": summarize(querySamples, "ms"),
    "server.apiAtlasMs": summarize(apiAtlasSamples, "ms"),
    "server.apiSearch5Ms": summarize(apiSearchSamples, "ms"),
    "server.rescanE2eMs": summarize(rescanSamples, "ms"),
  };
}

async function measureChat(
  browser: Browser,
  fixture: PerfFixture,
  url: string,
): Promise<Record<string, MetricSummary>> {
  // 1. Pure Node benchmark of buildTurnPrompt + LinkChecker on the 56-skill fixture (5 warmup + 21 measured)
  const scanRes = await scan(fixture.roots);
  const findings: Finding[] = audit(scanRes).map((finding) => ({ ...finding, dismissed: false }));
  const searchIndex = new SearchIndex(scanRes.files);
  const sources = {
    generatedAt: "2026-12-27T00:00:00.000Z",
    agentsRoot: fixture.roots.agentsRoot,
    nodes: scanRes.nodes,
    edges: scanRes.edges.filter((edge) => edge.kind !== "file-ref"),
    findings,
    files: scanRes.files,
    search: (query: string) => searchIndex.search(query),
  };
  const promptMessages = [
    "Which skills mention browser_bridge or latency budgets?",
    "Open workflow-hub and show its checklist and references",
    "List every missing link or unlinked skill for Claude Code",
    "Compare diagram-alpha and skill-11 guide instructions",
    "Show where describeServer redacts tokens in the atlas",
  ];
  const uiState = {
    selectedId: "skill:workflow-hub",
    tab: "read" as const,
    openFile: { path: "references/guide.md", line: 1, section: null },
    lens: "claude" as const,
    highlight: "all" as const,
    highlightedNodeIds: ["skill:workflow-hub", "skill:diagram-alpha", "doc:AGENTS.md"],
    findingFilter: "all" as const,
    foldedGroups: ["group:research"],
  };
  const manifestSamples: number[] = [];
  for (let i = 0; i < 26; i += 1) {
    const t0 = performance.now();
    for (const message of promptMessages) {
      buildTurnPrompt({ sources, message, includeManifest: true, uiState });
      new LinkChecker(sources.nodes, sources.files).answer(PERF_STREAM_TEXT);
    }
    const dt = performance.now() - t0;
    if (i >= 5) manifestSamples.push(dt / promptMessages.length);
  }

  const page = await createThrottledPage(browser);
  try {
    await gotoReady(page, url);
    const openBtn = page.locator('[data-map-pill="global"] button[aria-label="Chat with Claude"]');
    const chatPanel = page.locator('[data-chat-panel]:not([data-closing="true"])');
    const chatInput = page.locator("[data-chat-input]");
    const closeChatBtn = page.locator('[data-chat-panel] button[aria-label="Close chat"]');

    // 2. chat.openMs (2 warmup + 9 measured; settles docked close transition before each open)
    const openSamples: number[] = [];
    for (let i = 0; i < 11; i += 1) {
      if ((await closeChatBtn.count()) > 0) {
        await closeChatBtn.click();
        await waitGone(page, "[data-chat-panel]");
        await page.waitForTimeout(320);
        await nextTwoFrames(page);
      }
      const t0 = performance.now();
      await openBtn.click();
      await chatPanel.waitFor({ timeout: WAIT_MS });
      await page.locator("[data-chat-input]:focus").waitFor({ timeout: WAIT_MS });
      await nextTwoFrames(page);
      const dt = performance.now() - t0;
      if (i >= 2) openSamples.push(dt);
    }

    // 3. chat.streamReplyMs & chat.streamMaxFrameMs (2 warmup + 7 measured on "perf:stream")
    const streamTotals: number[] = [];
    const streamMaxFrames: number[] = [];
    const clearFocus = async () => {
      const focusClear = page.locator('[data-map-focus-bar]:not([data-closing="true"]) button', {
        hasText: "Clear",
      });
      if ((await focusClear.count()) > 0) {
        await focusClear.first().click();
      }
      await waitGone(page, "[data-map-focus-bar]");
    };
    const closeInspector = async () => {
      const inspectorClose = page.locator('aside button[aria-label="Close"]');
      if ((await inspectorClose.count()) > 0) {
        await inspectorClose.first().click();
        await waitGone(page, "aside #inspector-title");
      }
    };

    for (let run = 0; run < 9; run += 1) {
      if (run > 0) {
        const newChatBtn = page.locator('[data-chat-panel] button[aria-label="New chat"]');
        if ((await newChatBtn.count()) > 0) {
          await newChatBtn.click();
          await waitGone(page, '[data-chat-role="assistant"]');
        }
        await clearFocus();
        await closeInspector();
        await page.waitForTimeout(380);
        await nextTwoFrames(page);
      } else {
        // Settle initial docked rail animation before run 0
        await page.waitForTimeout(280);
        await nextTwoFrames(page);
      }

      const streamPromise = page.evaluate(`new Promise((resolve, reject) => {
        const body = document.querySelector("[data-chat-body]");
        if (!body) return reject(new Error("Missing [data-chat-body]"));
        let started = false;
        let t0 = 0;
        let last = 0;
        let maxFrame = 0;
        let rafId = 0;
        const tick = (now) => {
          const dt = now - last;
          last = now;
          if (dt > maxFrame) maxFrame = dt;
          rafId = requestAnimationFrame(tick);
        };
        const check = () => {
          const msg = body.querySelector('[data-chat-role="assistant"]');
          if (!msg) return;
          if (!started) {
            const answer = msg.querySelector(".ask-answer");
            if (answer && answer.textContent && answer.textContent.trim().length > 0) {
              started = true;
              t0 = performance.now();
              last = t0;
              rafId = requestAnimationFrame(tick);
            }
          }
          if (started && msg.getAttribute("data-chat-state") === "done") {
            observer.disconnect();
            requestAnimationFrame(() => requestAnimationFrame(() => {
              cancelAnimationFrame(rafId);
              resolve({ totalMs: performance.now() - t0, maxFrameMs: maxFrame });
            }));
          }
        };
        const observer = new MutationObserver(check);
        observer.observe(body, { childList: true, subtree: true, attributes: true, characterData: true });
        check();
      })`);

      await chatInput.fill("perf:stream");
      await chatInput.press("Enter");
      const { totalMs, maxFrameMs } = (await streamPromise) as {
        totalMs: number;
        maxFrameMs: number;
      };
      if (run >= 2) {
        streamTotals.push(totalMs);
        streamMaxFrames.push(maxFrameMs);
      }
    }

    // 4. chat.highlightStepMs (2 warmup + 7 measured; replay chip + 6 alternating top/bottom steps)
    const scrollChatToBottom = async () => {
      await waitGone(page, "[data-chat-dock]");
      await nextTwoFrames(page);
      await page.evaluate(`(() => {
        const body = document.querySelector("[data-chat-body]");
        if (body) body.scrollTo({ top: body.scrollHeight, behavior: "instant" });
      })()`);
      await waitGone(page, "[data-chat-jump-latest]");
      await nextTwoFrames(page);
    };

    const stepSamples: number[] = [];
    const highlightChip = page.locator('[data-chat-action="highlight_nodes"]').first();
    const focusBar = page.locator(
      '[data-map-focus-bar][data-focus-kind="chat"]:not([data-closing="true"])',
    );
    const prevStepBtn = focusBar.locator('button[aria-label="Previous highlighted card"]');
    const nextStepBtn = focusBar.locator('button[aria-label="Next highlighted card"]');

    for (let run = 0; run < 9; run += 1) {
      await clearFocus();
      await page.waitForTimeout(380);
      await scrollChatToBottom();

      const t0 = performance.now();
      await highlightChip.click();
      await focusBar.waitFor({ timeout: WAIT_MS });
      await nextTwoFrames(page);

      const steps: Array<{ btn: typeof prevStepBtn; label: string }> = [
        { btn: prevStepBtn, label: "12 / 12" },
        { btn: nextStepBtn, label: "1 / 12" },
        { btn: prevStepBtn, label: "12 / 12" },
        { btn: nextStepBtn, label: "1 / 12" },
        { btn: prevStepBtn, label: "12 / 12" },
        { btn: nextStepBtn, label: "1 / 12" },
      ];
      for (const step of steps) {
        await step.btn.click();
        await focusBar.getByText(step.label, { exact: true }).waitFor({ timeout: WAIT_MS });
        await nextTwoFrames(page);
      }
      const dt = performance.now() - t0;
      if (run >= 2) stepSamples.push(dt);
    }

    // 5. chat.scrollHistoryMs (populate 3 instant perf:history turns -> 4-turn ~7,000 px history; 2 warmup + 7 measured)
    await clearFocus();
    await closeInspector();
    for (let turn = 2; turn <= 4; turn += 1) {
      await chatInput.fill("perf:history");
      await chatInput.press("Enter");
      await page
        .locator('[data-chat-role="assistant"][data-chat-state="done"]')
        .nth(turn - 1)
        .waitFor({ timeout: WAIT_MS });
    }
    await nextTwoFrames(page);

    const scrollSamples: number[] = [];
    const chatBody = page.locator("[data-chat-body]");
    const jumpLatest = page.locator('div:not([data-phase="closing"]) > [data-chat-jump-latest]');
    for (let run = 0; run < 9; run += 1) {
      await scrollChatToBottom();
      const box = await chatBody.boundingBox();
      if (!box) throw new Error("Missing [data-chat-body] box");
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);

      const t0 = performance.now();
      for (let step = 0; step < 8; step += 1) {
        await page.mouse.wheel(0, -600);
        await page.evaluate("new Promise((r) => requestAnimationFrame(() => r()))");
      }
      await jumpLatest.waitFor({ timeout: WAIT_MS });
      await jumpLatest.click();
      await waitGone(page, "[data-chat-jump-latest]");
      await nextTwoFrames(page);
      const dt = performance.now() - t0;
      if (run >= 2) scrollSamples.push(dt);
    }

    return {
      "chat.openMs": summarize(openSamples, "ms"),
      "chat.streamReplyMs": summarize(streamTotals, "ms"),
      "chat.streamMaxFrameMs": summarize(streamMaxFrames, "ms"),
      "chat.highlightStepMs": summarize(stepSamples, "ms"),
      "chat.scrollHistoryMs": summarize(scrollSamples, "ms"),
      "chat.serverManifestMs": summarize(manifestSamples, "ms"),
    };
  } finally {
    const closeBtn = page.locator('[data-chat-panel] button[aria-label="Close chat"]');
    if ((await closeBtn.count().catch(() => 0)) > 0) {
      await closeBtn.click().catch(() => undefined);
    }
    await page.context().close();
    await waitForFakeClaudeExit(fixture.home);
  }
}

interface PerfArgs {
  serve: boolean;
  target: string;
  dist: string;
  jsonOut: string | null;
  scopes: Set<ScopeName>;
  ab: string | null;
  pairs: number;
}

function parseArgs(argv: string[]): PerfArgs {
  let serve = false;
  let target = ROOT;
  let dist: string | null = null;
  let jsonOut: string | null = null;
  let scopes = new Set<ScopeName>(ALL_SCOPES);
  let ab: string | null = null;
  let pairs = 3;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--serve") serve = true;
    else if (arg === "--ab" && argv[i + 1]) {
      ab = path.resolve(argv[i + 1] ?? "");
      i += 1;
    } else if (arg === "--pairs" && argv[i + 1]) {
      pairs = Number(argv[i + 1]);
      if (!Number.isInteger(pairs) || pairs < 1) {
        throw new Error(`--pairs must be a positive integer, got "${argv[i + 1] ?? ""}"`);
      }
      i += 1;
    } else if (arg === "--target" && argv[i + 1]) {
      target = path.resolve(argv[i + 1] ?? target);
      i += 1;
    } else if (arg === "--dist" && argv[i + 1]) {
      dist = path.resolve(argv[i + 1] ?? "");
      i += 1;
    } else if (arg === "--json" && argv[i + 1]) {
      jsonOut = path.resolve(argv[i + 1] ?? "");
      i += 1;
    } else if (arg === "--scope" && argv[i + 1]) {
      const requested = (argv[i + 1] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter((s): s is ScopeName => (ALL_SCOPES as string[]).includes(s));
      if (requested.length > 0) scopes = new Set(requested);
      i += 1;
    }
  }
  if (ab !== null && (serve || dist !== null)) {
    throw new Error("--ab runs each checkout's own .tsbuild/dist; drop --serve and --dist");
  }
  return {
    serve,
    target,
    dist: dist ?? path.join(target, ".tsbuild", "dist"),
    jsonOut,
    scopes,
    ab,
    pairs,
  };
}

function formatValue(unit: MetricSummary["unit"], value: number): string {
  return unit === "bytes"
    ? `${(value / 1024).toFixed(1)} KB`
    : unit === "count"
      ? `${value}`
      : `${value.toFixed(2)} ms`;
}

function formatMetric(name: string, m: MetricSummary): string {
  const noise =
    m.samples.length > 1 ? ` (IQR ${m.iqr.toFixed(2)}, MAD ${m.madPct.toFixed(1)}%)` : "";
  return `  ${name.padEnd(28)} ${formatValue(m.unit, m.median).padStart(12)}${noise}`;
}

function gitCommit(dir: string): string {
  try {
    const sha = execFileSync("git", ["-C", dir, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const dirty = execFileSync("git", ["-C", dir, "status", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return dirty === "" ? sha : `${sha}+dirty`;
  } catch {
    return "unknown";
  }
}

/** Runs `<dir>/test/perf.ts` against its own code and build, on its own temp fixture home. */
async function runPerfChild(
  dir: string,
  commit: string,
  scopes: Set<ScopeName>,
  jsonFile: string,
): Promise<PerfReport> {
  const child = spawn(
    process.execPath,
    [
      path.join(dir, "test", "perf.ts"),
      "--target",
      dir,
      "--dist",
      path.join(dir, ".tsbuild", "dist"),
      "--scope",
      [...scopes].join(","),
      "--json",
      jsonFile,
    ],
    {
      cwd: dir,
      env: { ...process.env, PERF_COMMIT: commit },
      stdio: ["ignore", "ignore", "inherit"],
    },
  );
  const [code] = (await once(child, "exit")) as [number | null];
  if (code !== 0) throw new Error(`perf run in ${dir} exited with code ${String(code)}`);
  const report = JSON.parse(await fs.readFile(jsonFile, "utf8")) as PerfReport;
  if (typeof report.metrics !== "object") throw new Error(`No metrics in ${jsonFile}`);
  return report;
}

interface AbMetric {
  unit: MetricSummary["unit"];
  aMedian: number;
  bMedian: number;
  deltaPctMedian: number;
  deltaPctRange: [number, number];
  aRuns: number[];
  bRuns: number[];
}

/** Interleaved A/B: pair p runs A,B when p is even and B,A when odd (ABBA), so steady drift cancels. */
async function runAb(args: PerfArgs, otherDir: string): Promise<void> {
  const sides = [
    { label: "A", dir: args.target, commit: gitCommit(args.target), runs: [] as PerfReport[] },
    { label: "B", dir: otherDir, commit: gitCommit(otherDir), runs: [] as PerfReport[] },
  ] as const;
  for (const side of sides) {
    for (const files of [
      [path.join("test", "perf.ts")],
      [
        path.join(".tsbuild", "dist", "web", "index.html"),
        path.join(".tsbuild", "dist", "index.html"),
      ],
    ]) {
      if (!files.some((file) => existsSync(path.join(side.dir, file)))) {
        throw new Error(
          `${side.label}: missing ${path.join(side.dir, files[0] ?? "")} (run \`pnpm build:check\` in ${side.dir})`,
        );
      }
    }
  }

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "skill-atlas-ab-"));
  try {
    for (let p = 0; p < args.pairs; p += 1) {
      const order = p % 2 === 0 ? sides : ([sides[1], sides[0]] as const);
      for (const side of order) {
        out(`pair ${p + 1}/${args.pairs}: ${side.label} (${side.commit}) ...`);
        const jsonFile = path.join(tmp, `${side.label}-${p}.json`);
        side.runs.push(await runPerfChild(side.dir, side.commit, args.scopes, jsonFile));
      }
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }

  const [a, b] = sides;
  const all = [...a.runs, ...b.runs];
  const firstA = a.runs[0];
  if (!firstA) throw new Error("No A runs");
  const keys = Object.keys(firstA.metrics);
  const shared = keys.filter((key) => all.every((r) => r.metrics[key] !== undefined));
  const onlyOne = [
    ...new Set(all.flatMap((r) => Object.keys(r.metrics)).filter((k) => !shared.includes(k))),
  ];
  const fixtureA = JSON.stringify(firstA.fixture);
  const fixtureB = JSON.stringify(b.runs[0]?.fixture);
  const median = (values: number[]) =>
    quantile(
      [...values].sort((x, y) => x - y),
      0.5,
    );
  const round = (v: number, digits: number) => Math.round(v * 10 ** digits) / 10 ** digits;

  out("");
  out(`Interleaved A/B (${args.pairs} ABBA pairs, scope=${[...args.scopes].join(",")})`);
  out(`  A: ${a.dir} (${a.commit})`);
  out(`  B: ${b.dir} (${b.commit})`);
  out(`  fixture: ${fixtureA}${fixtureA === fixtureB ? "" : `  WARNING B differs: ${fixtureB}`}`);
  out("");

  const metrics: Record<string, AbMetric> = {};
  for (const key of shared) {
    const unit = firstA.metrics[key]?.unit ?? "ms";
    const aRuns = a.runs.map((r) => r.metrics[key]?.median ?? 0);
    const bRuns = b.runs.map((r) => r.metrics[key]?.median ?? 0);
    const ratios = aRuns.map((av, i) => (av > 0 ? ((bRuns[i] ?? 0) - av) / av : 0));
    const aMedian = median(aRuns);
    const bMedian = median(bRuns);
    const pct = median(ratios) * 100;
    const minPct = Math.min(...ratios) * 100;
    const maxPct = Math.max(...ratios) * 100;
    metrics[key] = {
      unit,
      aMedian: round(aMedian, 2),
      bMedian: round(bMedian, 2),
      deltaPctMedian: round(pct, 1),
      deltaPctRange: [round(minPct, 1), round(maxPct, 1)],
      aRuns,
      bRuns,
    };
    const sign = pct > 0 ? "+" : "";
    out(
      `  ${key.padEnd(28)} ${formatValue(unit, aMedian).padStart(11)} -> ${formatValue(unit, bMedian).padStart(11)}  (${sign}${pct.toFixed(1)}%, range ${minPct.toFixed(1)}%..${maxPct.toFixed(1)}%)`,
    );
  }
  if (onlyOne.length > 0) out(`  not in every run, skipped: ${onlyOne.join(", ")}`);

  if (args.jsonOut) {
    const summary = {
      mode: "ab",
      pairs: args.pairs,
      scopes: [...args.scopes],
      cpuThrottle: CPU_THROTTLE,
      a: { dir: a.dir, commit: a.commit, fixture: firstA.fixture },
      b: { dir: b.dir, commit: b.commit, fixture: b.runs[0]?.fixture },
      metrics,
      skipped: onlyOne,
    };
    await fs.mkdir(path.dirname(args.jsonOut), { recursive: true });
    await fs.writeFile(args.jsonOut, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.ab !== null) {
    await runAb(args, args.ab);
    return;
  }
  const fixture = await createPerfFixture();
  const port = await freePort();
  const server = new PerfServer(port);

  try {
    await server.start(fixture, args.target, args.dist);
    const atlas = atlasSchema.parse(await (await fetch(`${server.url}/api/atlas`)).json());

    if (args.serve) {
      out(`Perf fixture server ready:`);
      out(`  URL:      ${server.url}`);
      out(`  Home:     ${fixture.home}`);
      out(`  Data:     ${fixture.roots.dataDir}`);
      out(`  PID:      ${server.pid ?? "unknown"}`);
      out(
        `  Fixture:  ${fixture.skills} skills, ${fixture.files} files, ${atlas.nodes.length} nodes, ${atlas.edges.length} edges, ${atlas.findings.length} findings`,
      );
      await new Promise<void>((resolve) => {
        const stop = () => resolve();
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
      });
      return;
    }

    const metrics: Record<string, MetricSummary> = {};
    if (args.scopes.has("server")) {
      Object.assign(metrics, await measureServer(fixture, server.url));
    }

    const needsBrowser =
      args.scopes.has("startup") ||
      args.scopes.has("map") ||
      args.scopes.has("reader") ||
      args.scopes.has("chat");
    if (needsBrowser) {
      const browser = await chromium.launch({ headless: true });
      try {
        if (args.scopes.has("startup")) {
          Object.assign(metrics, await measureStartup(browser, server.url));
        }
        if (args.scopes.has("map")) {
          Object.assign(metrics, await measureMap(browser, server.url));
        }
        if (args.scopes.has("reader")) {
          Object.assign(metrics, await measureReader(browser, server.url));
        }
        if (args.scopes.has("chat")) {
          Object.assign(metrics, await measureChat(browser, fixture, server.url));
        }
      } finally {
        await browser.close();
      }
    }

    const report: PerfReport = {
      commit: process.env["PERF_COMMIT"] ?? "HEAD",
      dist: args.dist,
      cpuThrottle: CPU_THROTTLE,
      fixture: {
        skills: fixture.skills,
        files: fixture.files,
        nodes: atlas.nodes.length,
        edges: atlas.edges.length,
        findings: atlas.findings.length,
      },
      metrics,
    };

    out(
      `Skill Atlas Perf Harness (${report.fixture.skills} skills, ${report.fixture.files} files, ${report.fixture.nodes} nodes, ${report.fixture.edges} edges, ${CPU_THROTTLE}x CPU throttle)`,
    );
    for (const [name, m] of Object.entries(metrics)) {
      out(formatMetric(name, m));
    }

    if (args.jsonOut) {
      await fs.mkdir(path.dirname(args.jsonOut), { recursive: true });
      await fs.writeFile(args.jsonOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }
  } finally {
    await server.stop();
    await waitForFakeClaudeExit(fixture.home);
    await fixture.remove();
  }
}

await main();
