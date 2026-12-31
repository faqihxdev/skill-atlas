import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { atlasSchema, type Atlas } from "../src/shared/atlas.ts";
import { createFixture, SECRETS, type Fixture } from "./fixture.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const WAIT_MS = 10_000;
/** The shipped bundle by default; SKILL_ATLAS_PROVE_CLI points at another build, e.g. dist/cli.mjs. */
const CLI = path.resolve(
  ROOT,
  process.env["SKILL_ATLAS_PROVE_CLI"] ?? path.join(".tsbuild", "dist", "cli.mjs"),
);

function check(ok: boolean, expected: string): void {
  if (!ok) throw new Error(`Expected ${expected}`);
}

/** The real server in its own process, on a fixture home, a free port and throwaway data. */
class Instance {
  url = "";
  readonly fixture: Fixture;
  log = "";
  /** Extra environment for the server, set before `start`. */
  env: Record<string, string> = {};
  private child: ChildProcess | null = null;

  constructor(fixture: Fixture) {
    this.fixture = fixture;
  }

  async start(): Promise<void> {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SKILL_ATLAS_HOME: this.fixture.home,
      SKILL_ATLAS_DATA: this.fixture.roots.dataDir,
      SKILL_ATLAS_CLAUDE: path.join(ROOT, "test", "fakeClaude.ts"),
      SKILL_ATLAS_CHAT_BACKEND: "claude",
      FAKE_CLAUDE_PIDS: path.join(this.fixture.home, "fake-claude-pids.txt"),
      FAKE_CLAUDE_STEP_MS: "1200",
      ...this.env,
    };
    delete env["SKILL_ATLAS_PORT"];
    delete env["SKILL_ATLAS_DIST"];
    const child = spawn(
      process.execPath,
      [CLI, "serve", "--port", "0", "--json-ready", "--no-open", "--exit-with-stdin"],
      { cwd: ROOT, env },
    );
    this.child = child;
    let stdout = "";
    const ready = new Promise<string>((resolve, reject) => {
      child.stdout.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        this.log += text;
        stdout += text;
        const line = stdout.split("\n", 1)[0];
        if (line !== undefined && stdout.includes("\n")) {
          const event = JSON.parse(line) as { event: string; url?: string };
          if (event.event === "ready" && event.url) resolve(event.url);
          else reject(new Error(`The server did not start: ${line}\n${this.log}`));
        }
      });
      child.once("exit", () =>
        reject(new Error(`The server exited before it was ready\n${this.log}`)),
      );
    });
    child.stderr.on("data", (chunk: Buffer) => {
      this.log += chunk.toString("utf8");
    });
    this.url = await ready;
    await this.until(
      async () => (await fetch(`${this.url}/api/health`)).ok,
      "the server to answer",
    );
  }

  /** Closes stdin, which stops the server gracefully, as the desktop app does. */
  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.stdin?.end();
    const timer = setTimeout(() => child.kill(), 5000);
    await exited;
    clearTimeout(timer);
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  async ended(): Promise<void> {
    if (this.child) await once(this.child, "exit");
  }

  async atlas(): Promise<Atlas> {
    return atlasSchema.parse(await (await fetch(`${this.url}/api/atlas`)).json());
  }

  async until(ready: () => Promise<boolean>, what: string): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    while (Date.now() < deadline) {
      if (await ready().catch(() => false)) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Waited ${WAIT_MS / 1000} s for ${what}\n${this.log}`);
  }
}

interface Journey {
  name: string;
  /** `shoot` saves an extra screenshot in the evidence folder, named after the journey. */
  run: (page: Page, app: Instance, shoot: (label: string) => Promise<void>) => Promise<void>;
  /** Runs this journey on its own fixture and server, prepared by this callback. */
  isolated?: (app: Instance) => Promise<void>;
}

/** The map's Chat button, whose name follows the agent that answers. */
const CHAT_TOGGLE = '[data-map-pill="global"] [data-chat-toggle]';
const card = (page: Page, id: string) => page.locator(`[data-card-main="${id}"]`);
const groupHead = (page: Page, id: string) => page.locator(`[data-group-toggle="${id}"]`);

type Box = { x: number; y: number; width: number; height: number };

function overlaps(a: Box, b: Box): boolean {
  return a.x + a.width > b.x && a.x < b.x + b.width && a.y + a.height > b.y && a.y < b.y + b.height;
}

async function visibleBoxes(page: Page, selector: string): Promise<Box[]> {
  const items = await page.locator(selector).all();
  const boxes = await Promise.all(items.map((item) => item.boundingBox()));
  return boxes.filter((box): box is Box => box !== null);
}

/** Fails when a lane label, group header or card sits under a map control pill or the focus bar. */
async function checkClearOfControls(page: Page, phase: string, pillCount = 2): Promise<void> {
  const pills = await visibleBoxes(page, ".map-controls");
  check(
    pills.length === pillCount,
    `${pillCount} map control pills visible (${phase}, found ${pills.length})`,
  );
  const bars = [...pills, ...(await visibleBoxes(page, "main [data-map-focus-bar]"))];
  const hits: string[] = [];
  for (const item of await page
    .locator('[data-id^="lane:"], [data-group-toggle], [data-card-main]')
    .all()) {
    const box = await item.boundingBox();
    if (box && bars.some((bar) => overlaps(box, bar))) {
      hits.push(
        (await item.getAttribute("data-card-main")) ??
          (await item.getAttribute("data-group-toggle")) ??
          (await item.getAttribute("data-id")) ??
          "node",
      );
    }
  }
  check(hits.length === 0, `no map item under controls (${phase}), hit: ${hits.join(", ")}`);
}

const mapTransform = (page: Page): Promise<string> =>
  page
    .locator(".react-flow__viewport")
    .evaluate((el) => (el as { style: { transform: string } }).style.transform);

/** Lets the page act on a new size: its observers run after layout, and React after them. */
async function settleLayout(page: Page): Promise<void> {
  await page.evaluate(`(async () => {
    for (let frame = 0; frame < 4; frame += 1) await new Promise(requestAnimationFrame);
  })()`);
}

/** Fails unless the open finding's note rests below the sticky bars, with nothing on top of it. */
async function checkNoteInView(app: Instance, page: Page, phase: string): Promise<void> {
  const note = page.locator("aside [data-finding-callout]");
  await note.waitFor();
  await app.until(
    async () =>
      (await page.evaluate(
        `document.getAnimations().every(({ playState }) => playState !== "running")`,
      )) === true,
    `the page to come to rest (${phase})`,
  );
  const at = await onElement<{ top: number; barsEnd: number; onTop: boolean }>(
    note,
    `(note) => {
      const aside = note.closest("aside");
      let barsEnd = aside.getBoundingClientRect().top;
      for (const bar of aside.querySelectorAll("[data-sticky]")) {
        const box = bar.getBoundingClientRect();
        if (getComputedStyle(bar).position === "sticky" && box.top <= barsEnd + 1) {
          barsEnd = Math.max(barsEnd, box.bottom);
        }
      }
      const { top, left, width } = note.getBoundingClientRect();
      return { top, barsEnd, onTop: note.contains(document.elementFromPoint(left + width / 2, top + 4)) };
    }`,
    null,
  );
  check(
    at.top >= at.barsEnd && at.onTop,
    `the finding's note clear of the sticky bars (${phase}): ${JSON.stringify(at)}`,
  );
}

/** Fails unless the map control toolbar sits 12 px from both the top and the left edge of the map. */
async function checkControlsGap(page: Page, phase: string): Promise<void> {
  const map = await page.getByRole("main", { name: "Map" }).boundingBox();
  const bar = await page.locator("[data-map-toolbar]").boundingBox();
  check(map !== null && bar !== null, `map and its controls visible (${phase})`);
  if (!map || !bar) return;
  const top = bar.y - map.y;
  const left = bar.x - map.x;
  check(
    Math.abs(top - 12) < 0.5 && Math.abs(left - 12) < 0.5,
    `map controls 12 px from the top and left (${phase}): top ${top.toFixed(2)}, left ${left.toFixed(2)}`,
  );
}

/** The IDs of the map cards a lit link reaches from the hovered or selected card or group. */
async function connectedCards(page: Page): Promise<string[]> {
  const ids: string[] = [];
  for (const item of await page.locator('[data-connected="true"]').all()) {
    const handle = item.locator("[data-card-main], [data-group-toggle]").first();
    ids.push(
      (await handle.getAttribute("data-card-main")) ??
        (await handle.getAttribute("data-group-toggle")) ??
        "",
    );
  }
  return ids.sort();
}

const ZERO_COUNT =
  /\b0\s+(?:tools?|skills?|MCP|instruction|providers?|errors?|warnings?|notes?|findings?|files?|lines?|tokens?)\b|\b(?:Problems|Errors|Warnings|Notes|Findings|Files)\s+0\b/i;

async function checkNoZeroCounts(page: Page, label: string): Promise<void> {
  check((await page.getByRole("banner").count()) === 0, `no top bar (${label})`);
  const aside = await page.locator("aside").innerText();
  const match = ZERO_COUNT.exec(aside);
  check(match === null, `no zero counts (${label}), found "${match?.[0] ?? ""}"`);
}

interface HighlightInspection {
  total: number;
  inside: number;
  texts: string[];
  outlineStyle: string;
}

/** Reads the active CSS Custom Highlight ranges and outline style for the located block. */
async function inspectSearchMark(
  page: Page,
  locatorSelector: string,
): Promise<HighlightInspection> {
  return page.locator(locatorSelector).evaluate((element) => {
    const win = globalThis as unknown as {
      CSS?: {
        highlights?: Map<
          string,
          Iterable<{
            startContainer: unknown;
            endContainer: unknown;
            toString(): string;
          }>
        >;
      };
      getComputedStyle: (el: unknown) => { outlineStyle: string };
    };
    const contains = (node: unknown): boolean =>
      (element as unknown as { contains(n: unknown): boolean }).contains(node);
    const highlight = win.CSS?.highlights?.get("search-match");
    const ranges = highlight ? [...highlight] : [];
    const texts: string[] = [];
    let inside = 0;
    for (const range of ranges) {
      texts.push(range.toString());
      if (contains(range.startContainer) && contains(range.endContainer)) inside += 1;
    }
    return {
      total: ranges.length,
      inside,
      texts,
      outlineStyle: win.getComputedStyle(element).outlineStyle,
    };
  });
}

/**
 * Runs in the page: the WCAG contrast of an element's colour (text by default) against everything
 * painted behind it, translucent layers composited. For `background-color` the element itself is
 * the mark and its ancestors the background. Text in a diagram box also sits on the box's fill.
 */
const CONTRAST_IN_PAGE = `(element, property) => {
  const parse = (value) => {
    let match = /^rgba?\\(([^)]+)\\)$/.exec(value);
    if (match) {
      const parts = match[1].split(/[\\s,/]+/).filter(Boolean).map(Number);
      return [parts[0], parts[1], parts[2], parts.length > 3 ? parts[3] : 1];
    }
    match = /^color\\(srgb ([^ ]+) ([^ ]+) ([^ /)]+)(?: \\/ ([^)]+))?\\)$/.exec(value);
    if (match) {
      return [Number(match[1]) * 255, Number(match[2]) * 255, Number(match[3]) * 255, match[4] === undefined ? 1 : Number(match[4])];
    }
    match = /^(oklab|oklch)\\(([^ ]+) ([^ ]+) ([^ /)]+)(?: \\/ ([^)]+))?\\)$/.exec(value);
    if (match) {
      const L = Number(match[2]);
      let a = Number(match[3]);
      let b = Number(match[4]);
      if (match[1] === "oklch") {
        const hue = (b * Math.PI) / 180;
        [a, b] = [a * Math.cos(hue), a * Math.sin(hue)];
      }
      const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
      const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
      const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
      const encode = (v) => {
        const c = Math.min(1, Math.max(0, v));
        return 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
      };
      return [
        encode(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
        encode(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
        encode(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
        match[5] === undefined ? 1 : Number(match[5]),
      ];
    }
    throw new Error("Unreadable colour " + value);
  };
  const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3]));
  const layers = [];
  for (let node = property === "background-color" ? element.parentElement : element; node; node = node.parentElement) {
    const layer = parse(getComputedStyle(node).backgroundColor);
    if (layer[3] > 0) layers.push(layer);
    if (layer[3] >= 1) break;
  }
  let bg = [255, 255, 255];
  for (const layer of layers.reverse()) bg = over(layer, bg);
  const shape = property === "color" ? element.closest("g.node")?.querySelector("rect, polygon, path") : null;
  const fill = shape ? getComputedStyle(shape).fill : "none";
  if (/^(rgb|color|okl)/.test(fill)) bg = over(parse(fill), bg);
  const fg = over(parse(getComputedStyle(element).getPropertyValue(property)), bg);
  const lum = (rgb) => {
    const [r, g, b] = rgb.map((v) => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [high, low] = [lum(fg), lum(bg)].sort((a, b) => b - a);
  const hex = (rgb) => "#" + rgb.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
  return { fg: hex(fg), bg: hex(bg), ratio: (high + 0.05) / (low + 0.05) };
}`;

/**
 * Calls `source`, a function written as a string because these scripts have no DOM types, on the
 * element in the page.
 */
async function onElement<R>(locator: Locator, source: string, arg: unknown): Promise<R> {
  await locator.page().evaluate(`globalThis.__probe = ${source}`);
  type Probe = { __probe: (element: unknown, input: unknown) => R };
  return locator.evaluate(
    (element, input) => (globalThis as unknown as Probe).__probe(element, input),
    arg,
  );
}

interface DiagramShape {
  viewBox: string;
  broken: boolean;
  nodes: number;
  overlaps: number;
  labels: number;
  labelsOnBoxes: number;
  labelsOnArrows: number;
  framed: boolean;
}

/** Reads a drawn flowchart: its boxes, the edge labels that have text, and its one subgraph. */
const DIAGRAM_IN_PAGE = `(svg) => {
  const meet = (a, b) =>
    Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
    Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
  const nodes = [...svg.querySelectorAll("g.node")];
  const boxes = nodes.map((node) => node.getBoundingClientRect());
  const overlaps = boxes.flatMap((a, at) => boxes.slice(at + 1).filter((b) => meet(a, b)));
  const labels = [...svg.querySelectorAll("g.edgeLabel")]
    .filter((label) => label.textContent.trim() !== "")
    .map((label) => label.getBoundingClientRect())
    .filter((box) => box.width > 0 && box.height > 0);
  const tips = [...svg.querySelectorAll("path[data-edge]")].map((path) => {
    const end = path.getPointAtLength(path.getTotalLength());
    return new DOMPoint(end.x, end.y).matrixTransform(path.getScreenCTM());
  });
  const frame = svg.querySelector("g.cluster rect")?.getBoundingClientRect();
  const members = nodes
    .filter((node) => /flowchart-(Merge|Watch)-/.test(node.id))
    .map((node) => node.getBoundingClientRect());
  return {
    viewBox: svg.getAttribute("viewBox") ?? "",
    broken: svg.outerHTML.includes("NaN"),
    nodes: nodes.length,
    overlaps: overlaps.length,
    labels: labels.length,
    labelsOnBoxes: labels.filter((label) => boxes.some((box) => meet(label, box))).length,
    labelsOnArrows: labels.filter((label) =>
      tips.some(
        (tip) =>
          tip.x > label.left - 2 &&
          tip.x < label.right + 2 &&
          tip.y > label.top - 2 &&
          tip.y < label.bottom + 2,
      ),
    ).length,
    framed:
      frame !== undefined &&
      members.length === 2 &&
      members.every(
        (box) =>
          box.left >= frame.left - 0.5 &&
          box.right <= frame.right + 0.5 &&
          box.top >= frame.top - 0.5 &&
          box.bottom <= frame.bottom + 0.5,
      ),
  };
}`;

/** Every contrast measured in this run, written to the evidence folder. */
const contrastLog: string[] = [];

async function measureContrast(
  locator: Locator,
  label: string,
  minimum: number,
  property = "color",
): Promise<void> {
  const theme = (await locator.page().locator("html.light").count()) > 0 ? "light" : "dark";
  const result = await onElement<{ fg: string; bg: string; ratio: number }>(
    locator,
    CONTRAST_IN_PAGE,
    property,
  );
  const line = `${theme.padEnd(6)}${label.padEnd(44)}${result.fg} on ${result.bg}  ${result.ratio.toFixed(2)}:1`;
  contrastLog.push(line);
  check(result.ratio >= minimum, `${label} (${theme}) to clear ${minimum}:1, ${line}`);
}

/** A CSS colour as the page resolves it, in the form computed styles use. */
async function resolvedColor(page: Page, value: string): Promise<string> {
  return (await page.evaluate(`(() => {
    const probe = document.createElement("span");
    probe.style.color = ${JSON.stringify(value)};
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  })()`)) as string;
}

async function tokenColor(page: Page, token: string): Promise<string> {
  return resolvedColor(page, `var(${token})`);
}

async function computed(locator: Locator, property: string): Promise<string> {
  return onElement<string>(
    locator,
    "(element, property) => getComputedStyle(element).getPropertyValue(property)",
    property,
  );
}

async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
  await page.emulateMedia({ colorScheme: theme });
  await page.locator(theme === "light" ? "html.light" : "html:not(.light)").waitFor();
}

/** Scrolls an element into view and waits for its entrance animation to end, for a screenshot. */
async function settled(app: Instance, locator: Locator): Promise<void> {
  await locator.scrollIntoViewIfNeeded();
  await app.until(
    () =>
      onElement<boolean>(
        locator,
        "(element) => element.getAnimations().every((animation) => animation.playState === 'finished')",
        null,
      ),
    "the element to finish animating in",
  );
}

/** Journeys run side by side but share one clipboard, so they copy one at a time. */
let clipboardFree: Promise<unknown> = Promise.resolve();

/** Clicks the copy button called `name` in `scope` and returns the text it copied. */
async function copyWith(app: Instance, scope: Locator, name: string): Promise<string> {
  const copying = clipboardFree.then(async () => {
    const page = scope.page();
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: app.url,
    });
    await scope.getByRole("button", { name }).click();
    await scope.getByRole("button", { name: "Copied" }).waitFor();
    type Clipboard = { clipboard: { readText: () => Promise<string> } };
    const copied = await page.evaluate(() =>
      (navigator as unknown as Clipboard).clipboard.readText(),
    );
    return copied.replaceAll("\r\n", "\n");
  });
  clipboardFree = copying.catch(() => undefined);
  return copying;
}

/** The finding or group header that has focus, by its data attribute. */
async function focusedStop(page: Page): Promise<string | null> {
  return (await page.evaluate(`(() => {
    const active = document.activeElement;
    return active?.getAttribute("data-finding-open") ?? active?.getAttribute("data-finding-group-toggle") ?? null;
  })()`)) as string | null;
}

/** Opens a lane of the summary if it is folded, so its rows can be clicked. */
async function openLane(page: Page, lane: string): Promise<void> {
  const header = page.locator(`[data-finding-group-toggle="lane:${lane}"]`);
  if ((await header.getAttribute("aria-expanded")) === "false") await header.click();
}

const JOURNEYS: Journey[] = [
  {
    name: "map",
    run: async (page, app) => {
      await card(page, "skill:alpha").waitFor();
      await page.locator('[data-ready="true"]').waitFor();
      check((await page.getByRole("banner").count()) === 0, "no banner landmark");
      const mainBox = await page.locator("main").boundingBox();
      const asideBox = await page.locator("aside").boundingBox();
      const handleBox = await page
        .getByRole("separator", { name: "Resize the side panel" })
        .boundingBox();
      const toolbarBox = await page.locator("[data-map-toolbar]").boundingBox();
      check((mainBox?.height ?? 0) === 900, `map uses full height (${mainBox?.height ?? 0})`);
      check(
        asideBox !== null && mainBox !== null && asideBox.x === 0 && mainBox.x >= asideBox.width,
        `sidebar sits on the left of the map (aside x=${asideBox?.x ?? -1}, main x=${mainBox?.x ?? -1})`,
      );
      check(
        asideBox !== null &&
          handleBox !== null &&
          toolbarBox !== null &&
          handleBox.x >= asideBox.x + asideBox.width - 0.5 &&
          handleBox.x + handleBox.width <= toolbarBox.x,
        `resize handle sits clear of sidebar scrollbar and map controls (aside right=${asideBox ? asideBox.x + asideBox.width : -1}, handle=${handleBox ? `${handleBox.x}..${handleBox.x + handleBox.width}` : "null"}, toolbar x=${toolbarBox?.x ?? -1})`,
      );
      await app.until(
        async () =>
          ((await page.locator('[data-id^="lane:"]').first().boundingBox())?.y ?? -1) >= 16,
        "lane label clear of the top edge",
      );
      // Two paired pills sit top-left: compact global icons beside zoom, fit and key.
      const globalButtons = await page
        .locator('[data-map-pill="global"] button')
        .evaluateAll((buttons) =>
          buttons.map((button) => {
            const rect = (
              button as unknown as {
                ariaLabel: string | null;
                getBoundingClientRect(): { width: number; height: number };
                innerText: string;
              }
            ).getBoundingClientRect();
            return {
              label: (button as unknown as { ariaLabel: string | null }).ariaLabel,
              w: Math.round(rect.width),
              h: Math.round(rect.height),
              text: (button as unknown as { innerText: string }).innerText.trim(),
            };
          }),
        );
      const globalNames = globalButtons.map((button) => button.label);
      check(
        globalNames.length === 7 &&
          globalNames[0] === "Search skills, file contents and findings" &&
          /^Chat(?: with \w+)?$/.test(globalNames[1] ?? "") &&
          globalNames[2] === "Provider lens: Every provider" &&
          globalNames[3] === "Highlight on map" &&
          (globalNames[4]?.endsWith("Status and scan") ?? false) &&
          globalNames[5] === "Preferences" &&
          (globalNames[6]?.startsWith("Theme:") ?? false),
        `global map pill holds search, chat, lens, highlight, status, preferences and theme (${globalNames.join(", ")})`,
      );
      check(
        globalButtons.every((button) => button.w === 32 && button.h === 32 && button.text === ""),
        `global controls are quiet 32x32 icon buttons while live (${JSON.stringify(globalButtons)})`,
      );
      const zoomNames = await page
        .locator('[data-map-pill="zoom"] button')
        .evaluateAll((buttons) =>
          buttons.map((button) => (button as unknown as { ariaLabel: string | null }).ariaLabel),
        );
      check(
        zoomNames.join(",") === "Zoom out,Zoom in,Fit the whole map,Key to the map",
        `zoom map pill holds only zoom, fit and the key (${zoomNames.join(", ")})`,
      );
      await checkControlsGap(page, "1440 px");
      check(
        (await page.locator(".react-flow__minimap, .react-flow__panel").count()) === 0 &&
          (await page.getByLabel("Map legend").count()) === 0,
        "no minimap or corner legend on the map",
      );
      await checkClearOfControls(page, "first load");

      // Docked Chat beside a wide side panel, or in a smaller window, leaves no room for one row of
      // controls. A map whose lane names start right below that row, as a large map does from the
      // start, makes way for the second row and comes back once it has gone.
      const namesTop = async () =>
        (await page.locator('[data-id^="lane:"]').first().boundingBox())?.y ?? 0;
      const panUp = (await namesTop()) - 72;
      await page.mouse.move(1300, 800);
      await page.mouse.down();
      await page.mouse.move(1300, 800 - panUp, { steps: 8 });
      await page.mouse.up();
      check(
        Math.abs((await namesTop()) - 72) < 12,
        `lane names right below the controls (${await namesTop()})`,
      );
      await checkClearOfControls(page, "one row above the lane names");
      const viewBefore = await mapTransform(page);
      const dockedChat = page.locator('[data-chat-panel][data-chat-mode="docked"]');
      const panelEdge = page.getByRole("separator", { name: "Resize the side panel" });
      const checkSecondRow = async (phase: string) => {
        await settleLayout(page);
        const pills = await page.locator(".map-controls").all();
        const rows = new Set(
          await Promise.all(pills.map(async (pill) => (await pill.boundingBox())?.y)),
        );
        check(rows.size === 2, `map controls in two rows (${phase}, found ${rows.size})`);
        await checkClearOfControls(page, phase);
      };
      await page.keyboard.press("Control+i");
      await dockedChat.waitFor();
      await panelEdge.dblclick();
      await checkSecondRow("docked Chat beside a wide panel");
      await panelEdge.dblclick();
      await page.setViewportSize({ width: 1200, height: 800 });
      await checkSecondRow("docked Chat at 1200 px");
      await page.setViewportSize({ width: 1440, height: 900 });
      await dockedChat.getByRole("button", { name: "Close chat" }).click();
      await dockedChat.waitFor({ state: "detached" });
      await settleLayout(page);
      check(
        (await mapTransform(page)) === viewBefore,
        `the map comes back once its controls fit one row (${viewBefore} -> ${await mapTransform(page)})`,
      );
      await page.keyboard.press("f");
      await page.waitForTimeout(80);
      await checkClearOfControls(page, "after F fit");

      // Key popover opens downward, keeps its open press-dip, and stays inside the viewport.
      const keyTrigger = page.getByRole("button", { name: "Key to the map" });
      const triggerBox = await keyTrigger.boundingBox();
      await page.emulateMedia({ reducedMotion: "no-preference" });
      try {
        await keyTrigger.click();
        const keyPopover = page.locator(".overlay-popup").filter({ hasText: "Key to the map" });
        await keyPopover.waitFor();
        const popoverBox = await keyPopover.boundingBox();
        const keyOpenState = (await page.evaluate(`(() => {
          const button = document.querySelector('button[aria-label="Key to the map"]');
          return {
            expanded: button?.getAttribute("aria-expanded") ?? null,
            animationName: button ? getComputedStyle(button).animationName : null,
          };
        })()`)) as { expanded: string | null; animationName: string | null };
        check(
          keyOpenState.expanded === "true" && keyOpenState.animationName === "press-dip",
          `popover trigger dips on open (${JSON.stringify(keyOpenState)})`,
        );
        check(
          triggerBox !== null &&
            popoverBox !== null &&
            popoverBox.y >= triggerBox.y + triggerBox.height &&
            popoverBox.x >= 0 &&
            popoverBox.x + popoverBox.width <= 1440 &&
            popoverBox.y + popoverBox.height <= 900,
          "key popover opens downward inside the window",
        );
        const shortcuts = await keyPopover.locator("kbd").allTextContents();
        check(
          shortcuts.join(",") === "Ctrl K,/,Ctrl I,?,F,[ / ],C,Alt+←,↑,PgUp,PgDn,Esc",
          `the key ends with the app's shortcuts (${shortcuts.join(", ")})`,
        );
        await page.keyboard.press("Escape");
        await keyPopover.waitFor({ state: "detached" });

        // Hovering a tooltip trigger neither triggers press-dip nor animates tooltip transform.
        const lensTipTrigger = page.getByRole("button", { name: "Provider lens: Every provider" });
        await lensTipTrigger.hover();
        const tipPopup = page
          .locator(".tip[data-open]")
          .filter({ hasText: "Provider lens: Every provider" });
        await tipPopup.waitFor();
        const tipState = (await page.evaluate(`(() => {
          const trigger = document.querySelector('button[aria-label="Provider lens: Every provider"]');
          const tip = document.querySelector(".tip[data-open]");
          return {
            popupOpen: trigger?.hasAttribute("data-popup-open") ?? false,
            expanded: trigger?.getAttribute("aria-expanded") ?? null,
            triggerAnim: trigger ? getComputedStyle(trigger).animationName : null,
            tipTransition: tip ? getComputedStyle(tip).transitionProperty : null,
          };
        })()`)) as {
          popupOpen: boolean;
          expanded: string | null;
          triggerAnim: string | null;
          tipTransition: string | null;
        };
        check(
          tipState.popupOpen &&
            tipState.expanded === "false" &&
            tipState.triggerAnim === "none" &&
            tipState.tipTransition === "opacity",
          `tooltip hover skips press-dip and fades opacity only (${JSON.stringify(tipState)})`,
        );
        await page.mouse.move(10, 10);
        await tipPopup.waitFor({ state: "detached" });
      } finally {
        await page.emulateMedia({ reducedMotion: "reduce" });
      }

      // Scrolled finding row actions stay under the sticky summary header rather than painting over it.
      await page.setViewportSize({ width: 1440, height: 600 });
      await openLane(page, "skill");
      const hitOverCopy = (await page.evaluate(`(() => {
        const aside = document.querySelector("aside");
        const copy = document.querySelector("aside [data-sticky] button");
        const rowBtn = document.querySelector("[data-finding-row] button:not([data-finding-open])");
        if (!aside || !copy || !rowBtn) return null;
        const copyRect = copy.getBoundingClientRect();
        const btnRect = rowBtn.getBoundingClientRect();
        aside.scrollTop = Math.max(0, aside.scrollTop + (btnRect.top - copyRect.top));
        const after = copy.getBoundingClientRect();
        const top = document.elementFromPoint(after.left + after.width / 2, after.top + after.height / 2);
        return Boolean(aside.scrollTop > 0 && top && (copy === top || copy.contains(top)));
      })()`)) as boolean | null;
      check(hitOverCopy === true, "sticky summary header stays above scrolled row action icons");
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.evaluate(
        `(() => { const aside = document.querySelector("aside"); if (aside) aside.scrollTop = 0; })()`,
      );

      const atlas = await app.atlas();
      const nodes = atlas.nodes.length;
      check(
        (await page.locator("[data-card-main]").count()) === nodes,
        `${nodes} cards on the map`,
      );

      // Counts live in brackets on each lane, on the map and in the summary, instead of as prose.
      const summaryText = await page.locator("aside").innerText();
      check(
        !/read by \d+ provider/i.test(summaryText) &&
          !summaryText.includes("Select anything on the map"),
        "summary panel omits redundant count sentence and map hint",
      );
      const expectedLanes: [string, number][] = [
        ["lane:providers", atlas.nodes.filter((node) => node.kind === "provider").length],
        [
          "lane:docs",
          atlas.nodes.filter((node) => node.kind === "doc" && !node.name.startsWith("notes/"))
            .length,
        ],
        [
          "lane:notes",
          atlas.nodes.filter((node) => node.kind === "doc" && node.name.startsWith("notes/"))
            .length,
        ],
        ["lane:skills", atlas.nodes.filter((node) => node.kind === "skill").length],
        ["lane:mcps", atlas.nodes.filter((node) => node.kind === "mcp").length],
        ["lane:tools", atlas.nodes.filter((node) => node.kind === "tool").length],
      ];
      for (const [id, expected] of expectedLanes) {
        const countEl = page.locator(`[data-id="${id}"] [data-lane-count]`);
        if (expected === 0) {
          check((await countEl.count()) === 0, `empty lane ${id} omitted`);
        } else {
          const text = (await countEl.innerText()).trim();
          check(text === `(${expected})`, `${id} shows bracket count (${expected}) (got ${text})`);
        }
      }
      const laneBaselineDiff = (await page.evaluate(`(() => {
        const name = document.querySelector('[data-id="lane:skills"] [data-lane-name]');
        const count = document.querySelector('[data-id="lane:skills"] [data-lane-count]');
        if (!name || !count) return null;
        const probe = (el) => {
          const mark = document.createElement("span");
          mark.style.cssText = "display:inline-block;width:0;height:0;overflow:hidden";
          el.append(mark);
          const y = mark.getBoundingClientRect().bottom;
          mark.remove();
          return y;
        };
        return Math.abs(probe(name) - probe(count));
      })()`)) as number | null;
      check(
        laneBaselineDiff !== null && laneBaselineDiff < 0.75,
        `lane heading name and bracket count share a baseline (diff ${laneBaselineDiff?.toFixed(2) ?? "null"} px)`,
      );

      // Links are hidden at rest; only hovered, focused or selected cards show arrows.
      check(
        (await page.locator(".atlas-edge, .atlas-port").count()) === 0,
        "no link paths or ports render at rest",
      );

      // Cards never open; a skill with more than one file shows a quiet count instead.
      check(
        (await page.locator("[data-card-toggle], [data-file-row]").count()) === 0,
        "no expand toggle or file rows on cards",
      );
      for (const node of atlas.nodes) {
        if (node.kind !== "skill") continue;
        const files = node.files.length;
        const count = page
          .locator(".atlas-card")
          .filter({ has: card(page, node.id) })
          .locator("[data-file-count]");
        const label = (await card(page, node.id).getAttribute("aria-label")) ?? "";
        if (files > 1) {
          check(
            (await count.innerText()) === String(files) && label.includes(`, ${files} files`),
            `${node.name} shows and names its ${files} files (${label})`,
          );
        } else {
          check(
            (await count.count()) === 0 && !/files?\b/.test(label),
            `${node.name}, with ${files} file, shows no file count (${label})`,
          );
        }
      }
      check(
        atlas.nodes.some((node) => node.kind === "skill" && node.files.length > 1) &&
          atlas.nodes.some((node) => node.kind === "skill" && node.files.length === 1),
        "the fixture has skills with one file and with several",
      );

      // Dragging a card pans the map: the card keeps its place on the map and opens nothing.
      const alphaNode = page.locator('.react-flow__node[data-id="skill:alpha"]');
      const placeOf = () =>
        alphaNode.evaluate(
          (element) => (element as unknown as { style: { transform: string } }).style.transform,
        );
      const betaCard = card(page, "skill:beta");
      const placeBefore = await placeOf();
      const alphaBefore = await card(page, "skill:alpha").boundingBox();
      const betaBefore = await betaCard.boundingBox();
      check(alphaBefore !== null && betaBefore !== null, "alpha and beta cards visible to drag");
      if (alphaBefore && betaBefore) {
        const startX = alphaBefore.x + alphaBefore.width / 2;
        const startY = alphaBefore.y + alphaBefore.height / 2;
        await page.mouse.move(startX, startY);
        await page.mouse.down();
        await page.mouse.move(startX + 60, startY + 30, { steps: 12 });
        await page.mouse.move(startX + 120, startY + 60, { steps: 6 });
        await page.mouse.up();
        const alphaAfter = await card(page, "skill:alpha").boundingBox();
        const betaAfter = await betaCard.boundingBox();
        const placeAfter = await placeOf();
        const moved = (before: Box, after: Box | null) =>
          after === null ? null : { x: after.x - before.x, y: after.y - before.y };
        const alphaMoved = moved(alphaBefore, alphaAfter);
        const betaMoved = moved(betaBefore, betaAfter);
        check(
          placeAfter === placeBefore,
          `dragging a card leaves its place on the map (${placeBefore} -> ${placeAfter})`,
        );
        check(
          alphaMoved !== null &&
            betaMoved !== null &&
            alphaMoved.x > 90 &&
            alphaMoved.y > 40 &&
            Math.abs(alphaMoved.x - betaMoved.x) < 0.5 &&
            Math.abs(alphaMoved.y - betaMoved.y) < 0.5,
          `dragging a card pans the whole map (alpha ${JSON.stringify(alphaMoved)}, beta ${JSON.stringify(betaMoved)})`,
        );
        check(
          (await page.locator("aside #inspector-title").count()) === 0,
          "dragging a card does not open it",
        );
      }
      await page.keyboard.press("f");
      if (alphaBefore) {
        await app.until(async () => {
          const box = await card(page, "skill:alpha").boundingBox();
          return (
            box !== null &&
            Math.abs(box.x - alphaBefore.x) < 2 &&
            Math.abs(box.y - alphaBefore.y) < 2
          );
        }, "F fits the map back after dragging a card");
      }

      // Slight pointer jitter (3 px) while clicking a card still opens it instead of panning.
      const deltaBefore = await card(page, "skill:delta").boundingBox();
      check(deltaBefore !== null, "delta card visible for jitter-click check");
      if (deltaBefore) {
        const cx = deltaBefore.x + deltaBefore.width / 2;
        const cy = deltaBefore.y + deltaBefore.height / 2;
        await page.mouse.move(cx, cy);
        await page.mouse.down();
        await page.mouse.move(cx + 3, cy);
        await page.mouse.up();
        await page.getByRole("region", { name: /delta$/ }).waitFor();
        await page.keyboard.press("Escape");
        await page.locator("aside #inspector-title").waitFor({ state: "detached" });
        await page.mouse.move(4, 4);
        await app.until(
          async () => (await page.locator(".atlas-edge, .atlas-port").count()) === 0,
          "links hide again once selection and hover clear",
        );
      }

      // Closing the panel with the mouse hands focus back to the card without lighting its links.
      await card(page, "skill:delta").click();
      await page.getByRole("region", { name: /delta$/ }).waitFor();
      await page.locator("aside").getByRole("button", { name: "Close", exact: true }).click();
      await page.locator("aside #inspector-title").waitFor({ state: "detached" });
      await page.locator('[data-card-main="skill:delta"]:focus').waitFor();
      check(
        (await page.locator('.atlas-edge, .atlas-card[data-dim="true"]').count()) === 0,
        "closing the panel with the mouse leaves no link lit and no card dimmed",
      );

      // The card the arrow keys reach keeps its links while a resting mouse only trembles.
      await card(page, "skill:alpha").hover();
      await card(page, "skill:alpha").focus();
      await page.keyboard.press("ArrowLeft");
      await page.locator('[data-card-main="skill:beta"]:focus').waitFor();
      const litByKeys = await connectedCards(page);
      const restingOn = await card(page, "skill:alpha").boundingBox();
      check(
        restingOn !== null && litByKeys.includes("skill:alpha"),
        "beta's links light by keyboard",
      );
      if (restingOn) {
        const y = restingOn.y + restingOn.height / 2;
        await page.mouse.move(restingOn.x + restingOn.width / 2 + 1, y);
        check(
          String(await connectedCards(page)) === String(litByKeys),
          "a 1 px mouse move leaves the links with the card the keyboard is on",
        );
      }

      await card(page, "skill:alpha").click();
      await page.getByRole("region", { name: /alpha$/ }).waitFor();
      interface DomProbe {
        createElement: (tag: string) => { style: { color: string }; remove: () => void };
        body: { append: (node: unknown) => void };
        defaultView: { getComputedStyle: (node: unknown) => { color: string; stroke: string } };
      }
      const tokens = await page.locator("body").evaluate((body) => {
        const doc = (body as unknown as { ownerDocument: DomProbe }).ownerDocument;
        const resolve = (token: string) => {
          const probe = doc.createElement("span");
          probe.style.color = `var(${token})`;
          doc.body.append(probe);
          const color = doc.defaultView.getComputedStyle(probe).color;
          probe.remove();
          return color;
        };
        return {
          skill: resolve("--color-kind-skill"),
          mcp: resolve("--color-kind-mcp"),
        };
      });
      const strokeOf = (kind: string) =>
        page
          .locator(`.atlas-edge[data-active][data-target-kind="${kind}"]`)
          .first()
          .evaluate((element) => {
            const doc = (element as unknown as { ownerDocument: DomProbe }).ownerDocument;
            return doc.defaultView.getComputedStyle(element).stroke;
          });
      const skillStroke = await strokeOf("skill");
      const mcpStroke = await strokeOf("mcp");
      check(
        skillStroke === tokens.skill && mcpStroke === tokens.mcp,
        `lit connection lines coloured by connected kind (skill ${skillStroke} vs ${tokens.skill}, mcp ${mcpStroke} vs ${tokens.mcp})`,
      );
      check(skillStroke !== mcpStroke, "skill and mcp lit connection lines differ in colour");
      check(
        (await page.locator(".atlas-edge-head").count()) === 0,
        "no map arrowheads render on active links",
      );
      const dashedCount = await page.locator(".atlas-edge[data-active]").evaluateAll((els) => {
        return els.filter((el) => {
          const doc = (
            el as unknown as {
              ownerDocument: {
                defaultView: { getComputedStyle: (n: unknown) => { strokeDasharray: string } };
              };
            }
          ).ownerDocument;
          const dash = doc.defaultView.getComputedStyle(el).strokeDasharray;
          return dash !== "none" && dash !== "1px, 1px" && dash !== "1.02px, 1.02px";
        }).length;
      });
      check(
        dashedCount === 0,
        `all map links are solid with no dashed mention lines (${dashedCount})`,
      );

      // Under normal motion, departing links retract cleanly when clearing focus or switching cards.
      await page.keyboard.press("Escape");
      await page.locator("aside #inspector-title").waitFor({ state: "detached" });
      await page.mouse.move(4, 4);
      await app.until(
        async () => (await page.locator(".atlas-edge, .atlas-port").count()) === 0,
        "reduced-motion clear leaves no retracting links",
      );
      await page.emulateMedia({ reducedMotion: "no-preference" });
      // A quick brush over a card never flashes full-length retracting lines and unmounts cleanly.
      // It runs in slow motion, so the brush stays quick next to the drawing on a busy machine.
      const motion = await page.context().newCDPSession(page);
      await motion.send("Animation.enable");
      await motion.send("Animation.setPlaybackRate", { playbackRate: 0.05 });
      await card(page, "skill:alpha").hover();
      await page.locator(".atlas-edge[data-active]").first().waitFor({ state: "attached" });
      await page.mouse.move(4, 4);
      await page.locator(".atlas-edge-retract").first().waitFor({ state: "attached" });
      const minBrushOffset = await page.locator(".atlas-edge").evaluateAll((els) => {
        let min = 1.02;
        for (const el of els) {
          const doc = (
            el as unknown as {
              ownerDocument: {
                defaultView: { getComputedStyle: (n: unknown) => { strokeDashoffset: string } };
              };
            }
          ).ownerDocument;
          const v = Number.parseFloat(doc.defaultView.getComputedStyle(el).strokeDashoffset);
          if (Number.isFinite(v)) min = Math.min(min, v);
        }
        return min;
      });
      check(
        minBrushOffset > 0.7,
        `quick brush over alpha never flashes full-length links (min offset ${minBrushOffset.toFixed(2)})`,
      );
      await motion.send("Animation.setPlaybackRate", { playbackRate: 1 });
      await app.until(
        async () => (await page.locator(".atlas-edge, .atlas-port").count()) === 0,
        "brushed links unmount cleanly",
      );

      // A settled hover retracts smoothly when leaving and when switching to another card.
      await card(page, "skill:alpha").hover();
      await app.until(
        async () => (await page.locator(".atlas-edge[data-active]").count()) > 0,
        "hovering alpha draws active links",
      );
      await page.waitForTimeout(560);
      await page.mouse.move(4, 4);
      const retractingOnLeave = await page
        .locator('.atlas-edge-retract[data-retracting="true"]')
        .count();
      check(
        retractingOnLeave > 0,
        `leaving settled alpha starts retracting its links (${retractingOnLeave})`,
      );
      await app.until(
        async () => (await page.locator(".atlas-edge, .atlas-port").count()) === 0,
        "retracting links and dots unmount cleanly after 240 ms",
      );
      await card(page, "skill:alpha").hover();
      await app.until(
        async () => (await page.locator(".atlas-edge[data-active]").count()) > 0,
        "re-hovering alpha draws links again",
      );
      await page.waitForTimeout(560);
      await card(page, "skill:beta").hover();
      const activeAfterSwitch = await page.locator(".atlas-edge[data-active]").count();
      check(
        activeAfterSwitch > 0,
        `switching hover to beta draws beta's links (${activeAfterSwitch})`,
      );
      await app.until(
        async () => (await page.locator('[data-retracting="true"]').count()) === 0,
        "departing links from card switch finish retracting and unmount",
      );

      // The light holds as the pointer leaves a card, so crossing to the next never flashes the map.
      const betaBox = await card(page, "skill:beta").boundingBox();
      const [held] = await Promise.all([
        page.evaluate(`new Promise((resolve) => {
          setTimeout(resolve, 2000, 0);
          const beta = document.querySelector('[data-card-main="skill:beta"]').closest(".atlas-card");
          beta.addEventListener("pointerleave", () => {
            const left = performance.now();
            const look = () => {
              if (document.querySelector('.atlas-card[data-dim="true"]')) requestAnimationFrame(look);
              else resolve(performance.now() - left);
            };
            look();
          }, { once: true });
        })`) as Promise<number>,
        page.mouse.move((betaBox?.x ?? 0) + 40, (betaBox?.y ?? 0) - 5),
      ]);
      check(held >= 95, `the light held 100 ms past a card's edge (${held.toFixed(0)} ms)`);
      await page.mouse.move(4, 4);
      await app.until(
        async () => (await page.locator(".atlas-edge, .atlas-port").count()) === 0,
        "all links unmount after leaving beta",
      );
      await page.emulateMedia({ reducedMotion: "reduce" });
      await card(page, "skill:alpha").click();
      await page.getByRole("region", { name: /alpha$/ }).waitFor();

      // Global controls stay reachable on the map while a card is open; Inspector keeps no More menu.
      check(
        (await page.getByRole("button", { name: "More options" }).count()) === 0,
        "inspector omits More options menu now that global controls live on the map",
      );
      const lensTrigger = page.getByRole("button", { name: "Provider lens: Every provider" });
      await lensTrigger.click();
      await page.getByRole("menuitemradio", { name: "As Claude Code" }).click();
      const activeLens = page.getByRole("button", { name: "Provider lens: As Claude Code" });
      await activeLens.waitFor();
      const focusBar = page.locator("main [data-map-focus-bar]");
      await focusBar.waitFor();
      check(
        (await focusBar.getAttribute("data-focus-kind")) === "lens" &&
          (await focusBar.innerText()).includes("As Claude Code") &&
          (await focusBar.getByRole("button", { name: "Next highlighted card" }).count()) === 0,
        "provider lens shows compact non-stepping Map Focus Bar",
      );

      // Activating Problems while a Provider lens is on replaces it cleanly (mutually exclusive).
      const highlightTrigger = page.getByRole("button", { name: "Highlight on map" });
      await highlightTrigger.click();
      check(
        (await highlightTrigger.getAttribute("aria-pressed")) === "true" &&
          (await focusBar.getAttribute("data-focus-kind")) === "problems" &&
          (await page.getByRole("button", { name: "Provider lens: Every provider" }).count()) === 1,
        "Highlight on map replaces active provider lens cleanly",
      );
      const nextProblem = focusBar.getByRole("button", { name: "Next highlighted card" });
      const clearProblems = focusBar.getByRole("button", { name: "Clear" });
      const buttonsAt = () => Promise.all([nextProblem.boundingBox(), clearProblems.boundingBox()]);
      const buttonsBefore = await buttonsAt();
      await nextProblem.click();
      check(
        /\b1 \/ \d+/.test(await focusBar.innerText()) &&
          (await page.locator('.atlas-card[data-stepped="true"]').count()) === 1,
        "stepping Problems shows 1 / N readout and stepped reticle on card",
      );
      await page.keyboard.press("]");
      check(/\b2 \/ \d+/.test(await focusBar.innerText()), "] steps to the next highlighted card");
      const buttonsAfter = await buttonsAt();
      check(
        !buttonsBefore.includes(null) &&
          JSON.stringify(buttonsBefore) === JSON.stringify(buttonsAfter),
        `Next and Clear stay under the pointer from step to step (${JSON.stringify([buttonsBefore, buttonsAfter])})`,
      );
      const litByStep = String(await connectedCards(page));
      await page.keyboard.press("[");
      check(/\b1 \/ \d+/.test(await focusBar.innerText()), "[ steps back");
      await card(page, "skill:beta").hover();
      const litByMouse = String(await connectedCards(page));
      await page.keyboard.press("]");
      const litByNextStep = String(await connectedCards(page));
      check(
        litByNextStep === litByStep && litByMouse !== litByStep,
        `a step takes the links from the card the mouse rests on (${litByMouse} -> ${litByNextStep})`,
      );
      const focusBarBox = await focusBar.boundingBox();
      const firstLaneBox = await page.locator('[data-id^="lane:"]').first().boundingBox();
      check(
        focusBarBox !== null && firstLaneBox !== null && !overlaps(focusBarBox, firstLaneBox),
        "Map Focus Bar stays clear of lane headings",
      );
      await highlightTrigger.click();
      check(
        (await highlightTrigger.getAttribute("aria-pressed")) === "false",
        "Highlight on map toggles off while inspector is open",
      );
      await focusBar.waitFor({ state: "detached" });

      const tablist = page.locator("[data-inspector-tabs]").getByRole("tablist");
      await tablist.waitFor();
      const checkTabRow = async (target: Locator, label: string) => {
        const box = await target.evaluate((element) => ({
          scrollHeight: (element as { scrollHeight: number }).scrollHeight,
          clientHeight: (element as { clientHeight: number }).clientHeight,
          scrollWidth: (element as { scrollWidth: number }).scrollWidth,
          clientWidth: (element as { clientWidth: number }).clientWidth,
        }));
        check(
          box.scrollHeight === box.clientHeight,
          `tab row ${label}: scrollHeight (${box.scrollHeight}) equals clientHeight (${box.clientHeight})`,
        );
        return box;
      };
      await checkTabRow(tablist, "inspector at 1440px");
      await page.setViewportSize({ width: 390, height: 844 });
      await checkControlsGap(page, "390 px");
      await page.addStyleTag({ content: "html { font-size: 32px !important; }" });
      await checkTabRow(tablist, "inspector at 390px and 200% text");
      const sheetTabs = page.locator("[data-sheet-tabs]");
      await sheetTabs.waitFor();
      const sheetTabBox = await checkTabRow(sheetTabs, "mobile sheet at 390px and 200% text");
      check(
        sheetTabBox.scrollWidth === sheetTabBox.clientWidth,
        `mobile sheet tabs have zero horizontal overflow at 390px and 200% text (${sheetTabBox.scrollWidth} vs ${sheetTabBox.clientWidth})`,
      );
      const findingsTab = tablist.getByRole("tab", { name: /^Findings/ });
      await findingsTab.scrollIntoViewIfNeeded();
      await findingsTab.click();
      check(
        (await findingsTab.getAttribute("aria-selected")) === "true",
        "overflowing tab stays reachable",
      );
      await page.addStyleTag({ content: "html { font-size: 16px !important; }" });

      // On a phone held sideways the open card expands the sheet by itself. Fit folds it again.
      await page.setViewportSize({ width: 667, height: 375 });
      const sheet = page.locator(".panel-shell");
      await app.until(
        async () => (await sheet.getAttribute("data-expanded")) === "true",
        "an open card to expand the sheet at 667x375",
      );
      await page.keyboard.press("f");
      await app.until(async () => {
        const map = await page.locator("main").boundingBox();
        const cards = await page.locator("[data-card-main]").all();
        const boxes = await Promise.all(cards.map((item) => item.boundingBox()));
        return (
          (await sheet.getAttribute("data-expanded")) === "false" &&
          map !== null &&
          map.height >= 150 &&
          boxes.every(
            (box) =>
              box !== null &&
              box.x >= map.x &&
              box.x + box.width <= map.x + map.width &&
              box.y >= map.y &&
              box.y + box.height <= map.y + map.height,
          )
        );
      }, "Fit to fold the sheet and show every card at 667x375");
      await checkClearOfControls(page, "after Fit at 667x375");
      await page.setViewportSize({ width: 1440, height: 900 });
      await tablist.getByRole("tab", { name: "Details" }).click();
    },
  },
  {
    name: "groups",
    run: async (page, app, shoot) => {
      await card(page, "skill:alpha").waitFor();
      await page.locator('[data-ready="true"]').waitFor();
      await app.until(
        async () =>
          ((await page.locator('[data-id^="lane:"]').first().boundingBox())?.y ?? -1) >= 16,
        "lane label clear of the top edge",
      );
      const workflow = groupHead(page, "group:coding workflow");
      const research = groupHead(page, "group:research");
      const frameOf = (id: string) =>
        page.locator(".group-frame").filter({ has: groupHead(page, id) });
      const folded = async (head: typeof workflow) =>
        (await head.getAttribute("aria-expanded")) === "false";
      const search = async (text: string) => {
        await page.keyboard.press("Control+k");
        await page.getByRole("dialog", { name: "Search" }).waitFor();
        await page.keyboard.type(text);
        await page.keyboard.press("Enter");
      };

      // Groups, sub-groups and skills keep the registry's order; skills with no group come last.
      const order: string[] = [];
      for (const head of await page.locator("[data-group-toggle]").all()) {
        order.push((await head.getAttribute("data-group-toggle")) ?? "");
      }
      check(
        order.join(",") === "group:coding workflow,group:research,group:",
        `groups in registry order with Ungrouped last (${order.join(", ")})`,
      );
      const stages = await page.locator('[data-id^="group:coding workflow/"]').allInnerTexts();
      check(
        stages.join(",") === "Plan,Build",
        `sub-groups in registry order (${stages.join(", ")})`,
      );
      const beta = await card(page, "skill:beta").boundingBox();
      const alpha = await card(page, "skill:alpha").boundingBox();
      check(
        beta !== null &&
          alpha !== null &&
          beta.x + beta.width < alpha.x &&
          Math.abs(beta.y - alpha.y) < 1,
        `sub-groups sit side by side (beta=${beta?.x.toFixed(1)},${beta?.y.toFixed(1)} alpha=${alpha?.x.toFixed(1)},${alpha?.y.toFixed(1)})`,
      );
      const members: [string, string[]][] = [
        ["group:coding workflow", ["skill:beta", "skill:alpha"]],
        ["group:research", ["skill:delta"]],
        ["group:", ["skill:gamma-skill"]],
      ];
      for (const [group, ids] of members) {
        const frame = await frameOf(group).boundingBox();
        for (const id of ids) {
          const box = await card(page, id).boundingBox();
          check(
            frame !== null &&
              box !== null &&
              box.x >= frame.x &&
              box.y >= frame.y &&
              box.x + box.width <= frame.x + frame.width &&
              box.y + box.height <= frame.y + frame.height,
            `${id} inside its group frame`,
          );
        }
      }
      const groupCounts = await page.locator(".group-head .group-count").allInnerTexts();
      check(
        groupCounts.join(",") === "(2),(1),(1)",
        `group headers show bracket counts (${groupCounts.join(", ")})`,
      );
      const groupBaselineDiff = (await page.evaluate(`(() => {
        const name = document.querySelector('[data-group-toggle="group:coding workflow"] .group-name');
        const count = document.querySelector('[data-group-toggle="group:coding workflow"] .group-count');
        if (!name || !count) return null;
        const probe = (el) => {
          const mark = document.createElement("span");
          mark.style.cssText = "display:inline-block;width:0;height:0;overflow:hidden";
          el.append(mark);
          const y = mark.getBoundingClientRect().bottom;
          mark.remove();
          return y;
        };
        return Math.abs(probe(name) - probe(count));
      })()`)) as number | null;
      check(
        groupBaselineDiff !== null && groupBaselineDiff < 0.75,
        `group header name and bracket count share a baseline (diff ${groupBaselineDiff?.toFixed(2) ?? "null"} px)`,
      );
      await checkClearOfControls(page, "groups open");
      await shoot("open-light");

      // Dragging an open group header pans the map without folding it.
      const headBox = await workflow.boundingBox();
      check(headBox !== null, "workflow header visible to drag");
      if (headBox) {
        const sx = headBox.x + headBox.width / 2;
        const sy = headBox.y + headBox.height / 2;
        await page.mouse.move(sx, sy);
        await page.mouse.down();
        await page.mouse.move(sx + 80, sy + 20, { steps: 8 });
        await page.mouse.up();
        const afterBox = await workflow.boundingBox();
        check(
          !(await folded(workflow)) && afterBox !== null && afterBox.x - headBox.x > 60,
          `dragging an open group header pans without folding (dx=${afterBox ? (afterBox.x - headBox.x).toFixed(1) : "null"})`,
        );
        await page.keyboard.press("f");
        if (afterBox) {
          await app.until(async () => {
            const box = await workflow.boundingBox();
            return box !== null && box.x < afterBox.x - 30;
          }, "F fits the map back after dragging a group header");
        }
      }

      // Folding a group leaves one bar with its count and problems, and its links move onto it.
      await workflow.click();
      await card(page, "skill:alpha").waitFor({ state: "detached" });
      check(await folded(workflow), "folded header says it is collapsed");
      const groupFindings = (await app.atlas()).findings.filter(
        (finding) =>
          !finding.dismissed &&
          (finding.nodeId === "skill:alpha" || finding.nodeId === "skill:beta"),
      );
      const groupErrors = groupFindings.filter((finding) => finding.severity === "error").length;
      const groupWarnings = groupFindings.filter(
        (finding) => finding.severity === "warning",
      ).length;
      const barLabel = (await workflow.getAttribute("aria-label")) ?? "";
      check(
        new RegExp(
          `^Group: Coding workflow, 2\\sskills, ${groupErrors}\\serror, ${groupWarnings}\\swarnings$`,
        ).test(barLabel),
        `folded bar names its skills, ${groupErrors} error and ${groupWarnings} warnings (${barLabel})`,
      );
      check(
        (await page.locator('.atlas-edge, .atlas-card[data-dim="true"]').count()) === 0,
        "a fold by click lights nothing until the pointer moves",
      );
      await workflow.hover();
      const fromBar = await connectedCards(page);
      check(
        fromBar.join(",") ===
          "doc:.mac-sync,doc:AGENTS.md,doc:REGISTRY.md,mcp:demo_mcp,provider:claude,provider:codex,skill:gamma-skill",
        `links of the folded skills, their wiring included, reach the bar (${fromBar.join(", ")})`,
      );
      const litLinks = await page.locator(".atlas-edge-draw").count();
      check(litLinks === 7, `one lit link per neighbour, none inside the group (${litLinks})`);
      await shoot("folded-light");
      await card(page, "doc:AGENTS.md").hover();
      check(
        (await connectedCards(page)).includes("group:coding workflow"),
        "a link into a folded skill lights the bar",
      );

      // The fold survives a reload and keeps the map clear of the controls.
      await page.reload();
      await page.locator('[data-ready="true"]').waitFor();
      await workflow.waitFor();
      check(
        (await folded(workflow)) && (await card(page, "skill:alpha").count()) === 0,
        "fold kept after a reload",
      );
      await checkClearOfControls(page, "group folded");
      await page.keyboard.press("f");
      await page.waitForTimeout(80);
      await checkClearOfControls(page, "group folded, after F fit");

      // Under a lens a folded group dims only when every skill in it is left out.
      await research.click();
      await card(page, "skill:delta").waitFor({ state: "detached" });
      await search("Show the map as Claude Code");
      await page.locator('[data-filtering="true"]').waitFor();
      check(
        (await frameOf("group:coding workflow").getAttribute("data-dim")) === "false",
        "lens keeps a group holding a skill Claude loads",
      );
      check(
        (await frameOf("group:research").getAttribute("data-dim")) === "true",
        "lens dims a group whose skills Claude does not load",
      );
      await search("Show the map for every provider");
      await page.locator('[data-filtering="false"]').waitFor();
      await research.click();
      await card(page, "skill:delta").waitFor();

      // Keyboard: Enter folds and unfolds a focused header; arrows move between it and its cards.
      await workflow.focus();
      await page.keyboard.press("Enter");
      await card(page, "skill:beta").waitFor();
      check(!(await folded(workflow)), "Enter unfolds the group");
      await page.keyboard.press("ArrowDown");
      await page.locator('[data-card-main="skill:beta"]:focus').waitFor();
      await page.keyboard.press("ArrowUp");
      await page.locator('[data-group-toggle="group:coding workflow"]:focus').waitFor();
      await page.keyboard.press("Enter");
      await card(page, "skill:beta").waitFor({ state: "detached" });
      check(await folded(workflow), "Enter folds the group, focus stays on its header");
      check(
        (await page.locator('[data-group-toggle="group:coding workflow"]:focus').count()) === 1,
        "focus stays on the folded header",
      );

      // With motion on, an unfold undone halfway, then a whole one and back, ends where it began.
      const framesBefore = JSON.stringify(await visibleBoxes(page, ".group-frame"));
      await page.emulateMedia({ reducedMotion: "no-preference" });
      for (const presses of [2, 1, 1]) {
        for (let press = 0; press < presses; press += 1) await workflow.press("Enter");
        await page.locator("[data-gliding]").waitFor({ state: "detached" });
      }
      await page.emulateMedia({ reducedMotion: "reduce" });
      check(
        (await page.locator(".react-flow__node[inert]").count()) === 0,
        "no picture of a folded card left on the map",
      );
      const framesAfter = JSON.stringify(await visibleBoxes(page, ".group-frame"));
      check(
        framesAfter === framesBefore,
        `group frames back in place after folding with motion (${framesBefore} then ${framesAfter})`,
      );

      // Reaching a folded skill from search, a finding or the address unfolds its group.
      await search("alpha");
      await page.getByRole("region", { name: /alpha$/ }).waitFor();
      await card(page, "skill:alpha").waitFor();
      const pane = await page.locator(".react-flow").boundingBox();
      const revealed = await card(page, "skill:alpha").boundingBox();
      check(
        !(await folded(workflow)) &&
          pane !== null &&
          revealed !== null &&
          revealed.x >= pane.x &&
          revealed.y >= pane.y &&
          revealed.x + revealed.width <= pane.x + pane.width &&
          revealed.y + revealed.height <= pane.y + pane.height,
        "search unfolds the group and brings the skill into view",
      );
      await page.keyboard.press("Escape");
      await page.locator("aside #inspector-title").waitFor({ state: "detached" });
      await workflow.click();
      await card(page, "skill:beta").waitFor({ state: "detached" });
      await openLane(page, "skill");
      await page.locator('[data-finding-open][aria-label*=", beta"]').first().click();
      await page.getByRole("region", { name: /beta$/ }).waitFor();
      await card(page, "skill:beta").waitFor();
      check(!(await folded(workflow)), "opening a finding unfolds the group");
      await page.keyboard.press("Escape");
      await page.locator("aside #inspector-title").waitFor({ state: "detached" });
      await workflow.click();
      await card(page, "skill:beta").waitFor({ state: "detached" });
      await page.goto(`${app.url}/?node=skill:beta`);
      await page.getByRole("region", { name: /beta$/ }).waitFor();
      await card(page, "skill:beta").waitFor();
      check(!(await folded(workflow)), "a deep link unfolds the group");
      await page.keyboard.press("Escape");
      await page.locator("aside #inspector-title").waitFor({ state: "detached" });

      // Inspector LinkRow hover previews a folded group cleanly without hijacking hoveredId.
      await workflow.click();
      await card(page, "skill:alpha").waitFor({ state: "detached" });
      await card(page, "doc:AGENTS.md").click();
      await page.getByRole("region", { name: /AGENTS\.md$/ }).waitFor();
      await page.getByRole("tab", { name: "Details" }).click();
      const alphaLinkRow = page
        .locator("aside")
        .getByRole("button", { name: /^alpha\b/ })
        .first();
      await alphaLinkRow.hover();
      await app.until(
        async () =>
          (await frameOf("group:coding workflow").getAttribute("data-preview")) === "true",
        "hovering Inspector link to a folded skill previews its folded group bar",
      );
      await page.mouse.move(4, 4);
      await app.until(
        async () =>
          (await frameOf("group:coding workflow").getAttribute("data-preview")) === "false",
        "leaving Inspector link clears folded group preview",
      );
      await page.keyboard.press("Escape");
      await page.locator("aside #inspector-title").waitFor({ state: "detached" });

      // Toggling Problems keeps folded groups folded; stepping onto a folded problem skill unfolds it.
      const problemsBtn = page.getByRole("button", { name: "Highlight on map" });
      await problemsBtn.click();
      const groupsFocusBar = page.locator("main [data-map-focus-bar]");
      await groupsFocusBar.waitFor();
      check(
        await folded(workflow),
        "toggling Problems keeps folded groups collapsed until stepped",
      );
      const nextProblemBtn = groupsFocusBar.getByRole("button", {
        name: "Next highlighted card",
      });
      for (let i = 0; i < 12 && (await folded(workflow)); i += 1) {
        await nextProblemBtn.click();
      }
      check(
        !(await folded(workflow)) &&
          (await page.locator('.atlas-card[data-stepped="true"]').count()) === 1,
        "stepping Problems onto a skill inside a folded group unfolds it on demand",
      );
      await groupsFocusBar.getByRole("button", { name: "Clear" }).click();
      await groupsFocusBar.waitFor({ state: "detached" });

      // With nothing else open, Escape clears the map focus too.
      await problemsBtn.click();
      await groupsFocusBar.waitFor();
      await page.keyboard.press("Escape");
      await groupsFocusBar.waitFor({ state: "detached" });

      // The same states in the dark theme.
      await page.emulateMedia({ colorScheme: "dark" });
      await page.locator("html:not(.light)").waitFor();
      await page.mouse.move(4, 4);
      await shoot("open-dark");
      await workflow.click();
      await card(page, "skill:alpha").waitFor({ state: "detached" });
      await workflow.hover();
      await shoot("folded-dark");
    },
  },
  {
    name: "notes",
    run: async (page, app, shoot) => {
      const note = "doc:notes/setup.md";
      await card(page, note).waitFor();
      await page.locator('[data-ready="true"]').waitFor();
      const iconOf = (id: string) =>
        page
          .locator(".atlas-card")
          .filter({ has: card(page, id) })
          .locator("svg")
          .first();
      const noteCard = page.locator(".atlas-card").filter({ has: card(page, note) });
      for (const theme of ["light", "dark"] as const) {
        await setTheme(page, theme);
        await page.mouse.move(4, 4);
        const teal = await tokenColor(page, "--color-kind-note");
        const purple = await tokenColor(page, "--color-kind-doc");
        check(teal !== purple, `notes and instructions differ in colour (${theme})`);
        check(
          (await computed(iconOf(note), "color")) === teal &&
            (await computed(iconOf("doc:AGENTS.md"), "color")) === purple,
          `a note's icon is teal and an instruction file's purple (${theme})`,
        );
        const dot = page.locator('[data-id="lane:notes"] [data-lane-dot]');
        check(
          (await dot.getAttribute("data-lane-dot")) === "note" &&
            (await computed(dot, "background-color")) === teal,
          `the Notes lane dot is teal (${theme})`,
        );
        await measureContrast(dot, "Notes lane dot on the canvas", 3, "background-color");
        await measureContrast(iconOf(note), "note icon on a resting card", 3);
        const fill = () => computed(noteCard, "background-color");
        const raised = await tokenColor(page, "--color-map-card-raised");
        await card(page, note).hover();
        await app.until(async () => (await fill()) === raised, "the note card to rise");
        await measureContrast(iconOf(note), "note icon on a raised card", 3);

        // A link into a note is teal, and the note fills with a teal wash.
        await card(page, "doc:AGENTS.md").hover();
        check((await noteCard.getAttribute("data-connected")) === "true", "the note is lit");
        const wash = await resolvedColor(
          page,
          "color-mix(in srgb, var(--color-kind-note) var(--card-wash), var(--card-wash-base))",
        );
        await app.until(async () => (await fill()) === wash, "the note card to take its teal wash");
        await measureContrast(iconOf(note), "note icon on its lit wash", 3);
        const edge = page.locator('.atlas-edge[data-active][data-target-kind="note"]').first();
        check(
          (await computed(edge, "stroke")) === teal,
          `a lit link into a note is teal (${theme})`,
        );
        const port = page.locator('.atlas-port[data-active="true"][data-target-kind="note"]');
        check((await port.count()) > 0, `the edge dot at a note is teal (${theme})`);
        await measureContrast(edge, "lit link into a note on the canvas", 3, "stroke");
        await shoot(`lit-${theme}`);

        // The key names notes apart from instruction files.
        await page.mouse.move(4, 4);
        await page.getByRole("button", { name: "Key to the map" }).click();
        const key = page.locator(".overlay-popup").filter({ hasText: "Key to the map" });
        await key.waitFor();
        const sampleOf = (label: string) =>
          key
            .locator("li")
            .filter({ hasText: new RegExp(`^${label}$`) })
            .locator("svg");
        check(
          (await computed(sampleOf("Note"), "color")) === teal &&
            (await computed(sampleOf("Instruction file"), "color")) === purple,
          `the key shows a teal Note beside a purple Instruction file (${theme})`,
        );
        await measureContrast(sampleOf("Note"), "Note sample in the key", 3);
        await shoot(`key-${theme}`);
        await page.keyboard.press("Escape");
        await key.waitFor({ state: "detached" });

        // The panel's header icon follows.
        await card(page, note).click();
        await page.getByRole("region", { name: /setup\.md$/ }).waitFor();
        const headerIcon = page.locator("aside header svg").first();
        check(
          (await computed(headerIcon, "color")) === teal,
          `the note's panel header icon is teal (${theme})`,
        );
        await page.keyboard.press("Escape");
        await page.locator("aside #inspector-title").waitFor({ state: "detached" });
      }
    },
  },
  {
    name: "file-count",
    run: async (page, app, shoot) => {
      await card(page, "skill:alpha").waitFor();
      await page.locator('[data-ready="true"]').waitFor();
      const alpha = page.locator(".atlas-card").filter({ has: card(page, "skill:alpha") });
      const count = alpha.locator("[data-file-count]");
      const icon = count.locator("svg");
      const fill = () => computed(alpha, "background-color");
      await card(page, "skill:alpha").hover();
      const linked = await connectedCards(page);
      const neighbour = linked.find((id) => id.startsWith("skill:") || id.startsWith("doc:"));
      const stranger = (await app.atlas()).nodes.find(
        (node) => node.kind === "skill" && node.id !== "skill:alpha" && !linked.includes(node.id),
      )?.id;
      check(
        neighbour !== undefined && stranger !== undefined,
        `alpha has a linked card and an unlinked skill (linked: ${linked.join(", ")})`,
      );
      if (neighbour === undefined || stranger === undefined) return;
      const measure = async (state: string) => {
        await measureContrast(count, `file count on a ${state} skill card`, 4.5);
        await measureContrast(icon, `file icon on a ${state} skill card`, 3);
      };
      for (const theme of ["dark", "light"] as const) {
        await setTheme(page, theme);
        await page.mouse.move(4, 4);
        const resting = await tokenColor(page, "--color-map-card");
        await app.until(async () => (await fill()) === resting, "alpha to rest");
        await measure("resting");
        await shoot(`resting-${theme}`);

        await card(page, "skill:alpha").hover();
        const raised = await tokenColor(page, "--color-map-card-raised");
        await app.until(async () => (await fill()) === raised, "alpha to rise");
        await measure("raised");

        await card(page, neighbour).hover();
        const wash = await resolvedColor(
          page,
          "color-mix(in srgb, var(--color-kind-skill) var(--card-wash), var(--card-wash-base))",
        );
        await app.until(async () => (await fill()) === wash, "alpha to take its blue wash");
        await measure("lit");
        await shoot(`lit-${theme}`);

        await card(page, stranger).hover();
        const frame = await tokenColor(page, "--color-map-frame");
        await app.until(
          async () => (await alpha.getAttribute("data-dim")) === "true" && (await fill()) === frame,
          "alpha to dim",
        );
        await measure("dimmed");
      }
    },
  },
  {
    name: "reading",
    run: async (page, app) => {
      await card(page, "skill:alpha").waitFor();

      // One click opens a skill's rendered SKILL.md directly without growing chrome above the text.
      await card(page, "skill:alpha").click();
      await page.locator("aside .prose").getByRole("heading", { name: "Alpha" }).waitFor();
      const asideBox = await page.locator("aside").boundingBox();
      const proseBox = await page.locator("aside .prose").boundingBox();
      const alphaAbove = asideBox && proseBox ? Math.round(proseBox.y - asideBox.y) : 999;
      check(alphaAbove <= 124, `height above text for multi-file skill (${alphaAbove} <= 124)`);
      check(
        (await page.getByRole("tab", { name: "Read" }).getAttribute("aria-selected")) === "true",
        "Read tab active on card select",
      );

      // Pointing at fenced code brings its copy button, which copies the block's text alone.
      const codeBlock = page.locator("aside .prose .code-block").first();
      const codeCopy = codeBlock.locator(".code-copy");
      check((await computed(codeCopy, "opacity")) === "0", "the code copy button hides at rest");
      await codeBlock.hover();
      await app.until(
        async () => (await computed(codeCopy, "opacity")) === "1",
        "the copy button to show over its code block",
      );
      const copiedCode = await copyWith(app, codeCopy, "Copy code");
      check(
        copiedCode === "echo [not a link](references/nowhere.md)",
        `copied code block (${JSON.stringify(copiedCode)})`,
      );

      const outline = page.getByRole("button", { name: "Jump to section" });
      check((await outline.count()) === 0, "a file with few headings has no outline button");

      // Switch to another file in the skill via the file switcher.
      await page.locator("aside [data-file-switcher]").click();
      await page.locator('[data-switcher-file="references/orphan.md"]').click();
      await page
        .locator("aside .prose")
        .getByRole("heading", { name: "Nobody links here" })
        .waitFor();

      // Switch back to SKILL.md, follow a link inside the text, and return with one Back click.
      await page.locator("aside [data-file-switcher]").click();
      await page.locator('[data-switcher-file="SKILL.md"]').click();
      await page.locator("aside .prose").getByRole("link", { name: "the guide" }).click();
      await page.locator("aside .prose").getByRole("heading", { name: "Guide" }).waitFor();
      await page.getByRole("button", { name: /^Back to SKILL\.md$/ }).click();
      await page.locator("aside .prose").getByRole("heading", { name: "Alpha" }).waitFor();

      // Clicking or dragging to highlight text in a scrolled file must not jump scroll back to the top.
      await page.setViewportSize({ width: 1440, height: 340 });
      const aside = page.locator("aside");
      const scrollbar = page.locator('.panel-shell .scroll-bar[data-orientation="vertical"]');
      const thumb = scrollbar.locator(".scroll-thumb");
      await scrollbar.waitFor({ state: "attached" });
      // Overlay scrollbar takes zero horizontal space, stays hidden at rest, appears on scroll and drags.
      const gutter = await aside.evaluate((element) => {
        const box = element as unknown as { offsetWidth: number; clientWidth: number };
        return box.offsetWidth - box.clientWidth;
      });
      check(gutter === 0, `overlay scrollbar takes zero horizontal space (gutter=${gutter})`);
      const bottomFade = page.locator(
        '.panel-shell .scroll-root > .scroll-fade[data-fade="bottom"]',
      );
      check(
        (await page
          .locator('.panel-shell .scroll-root > .scroll-fade[data-fade="top"]')
          .count()) === 0,
        "aside omits top scroll fade so sticky chrome stays crisp",
      );
      await app.until(
        async () => Number.parseFloat(await computed(bottomFade, "opacity")) > 0.9,
        "aside bottom scroll fade shows while content overflows below",
      );
      const bottomFadeBg = await computed(bottomFade, "background-image");
      const canvasColor = await tokenColor(page, "--color-canvas");
      check(
        bottomFadeBg.includes(canvasColor),
        `aside bottom scroll fade matches canvas (${canvasColor} in ${bottomFadeBg})`,
      );
      const restingOpacity = Number.parseFloat(await computed(scrollbar, "opacity"));
      check(restingOpacity === 0, `overlay scrollbar hidden at rest (opacity=${restingOpacity})`);
      const asideBoxShort = await aside.boundingBox();
      check(asideBoxShort !== null, "aside bounding box present for wheel scroll");
      if (asideBoxShort) {
        await page.mouse.move(asideBoxShort.x + 80, asideBoxShort.y + 120);
        await page.mouse.wheel(0, 120);
      }
      await app.until(
        async () =>
          (await scrollbar.getAttribute("data-scrolling")) !== null &&
          Number.parseFloat(await computed(scrollbar, "opacity")) > 0.9,
        "overlay scrollbar appears when scrolling",
      );
      const beforeDragTop = await aside.evaluate(
        (element) => (element as unknown as { scrollTop: number }).scrollTop,
      );
      const thumbBox = await thumb.boundingBox();
      check(
        thumbBox !== null && thumbBox.height >= 16,
        "overlay scrollbar thumb is visible and sized",
      );
      if (thumbBox) {
        await page.mouse.move(thumbBox.x + thumbBox.width / 2, thumbBox.y + thumbBox.height / 2);
        await page.mouse.down();
        await page.mouse.move(
          thumbBox.x + thumbBox.width / 2,
          thumbBox.y + thumbBox.height / 2 + 80,
          { steps: 4 },
        );
        await page.mouse.up();
      }
      const afterDragTop = await aside.evaluate(
        (element) => (element as unknown as { scrollTop: number }).scrollTop,
      );
      check(
        afterDragTop > beforeDragTop + 40,
        `dragging overlay thumb scrolls panel (${beforeDragTop} -> ${afterDragTop})`,
      );
      const scrolledTop = await aside.evaluate((element) => {
        const box = element as unknown as {
          scrollTop: number;
          scrollHeight: number;
          clientHeight: number;
        };
        box.scrollTop = Math.min(180, box.scrollHeight - box.clientHeight);
        return box.scrollTop;
      });
      check(scrolledTop >= 80, `reader scrolled down before selection (${scrolledTop})`);
      const targetPara = page.locator("aside .prose p").nth(1);
      const paraBox = await targetPara.boundingBox();
      check(paraBox !== null, "scrolled paragraph visible for drag selection");
      if (paraBox) {
        await page.mouse.move(paraBox.x + 8, paraBox.y + 8);
        await page.mouse.down();
        await page.mouse.move(paraBox.x + 120, paraBox.y + 8);
        await page.mouse.up();
      }
      const afterSelect = await aside.evaluate((element) => {
        const box = element as unknown as { scrollTop: number };
        const win = globalThis as unknown as { getSelection: () => unknown };
        return {
          scrollTop: box.scrollTop,
          selected: String(win.getSelection() ?? "").trim(),
        };
      });
      check(
        Math.abs(afterSelect.scrollTop - scrolledTop) <= 1,
        `drag-selecting text keeps scroll steady (${scrolledTop} -> ${afterSelect.scrollTop})`,
      );
      check(
        afterSelect.selected.length > 0,
        `drag-selecting captures text (${afterSelect.selected})`,
      );
      await page.setViewportSize({ width: 1440, height: 900 });

      // Widen button expands the panel and puts it back without overwriting saved panelWidth.
      const savedBefore = await page.evaluate(() => localStorage.getItem("skill-atlas-ui"));
      const narrowW = (await page.locator("aside").boundingBox())?.width ?? 0;
      await page.getByRole("button", { name: "Widen panel for reading" }).click();
      const wideW = (await page.locator("aside").boundingBox())?.width ?? 0;
      check(wideW > narrowW + 200, `wide mode widened panel (${narrowW} -> ${wideW})`);
      const savedWhileWide = await page.evaluate(() => localStorage.getItem("skill-atlas-ui"));
      check(savedWhileWide === savedBefore, "widen leaves saved panelWidth untouched");
      await page.getByRole("button", { name: "Return panel to narrow width" }).click();

      // Escape closes the panel in one press from any file and returns focus to the card.
      await page.keyboard.press("Escape");
      await page.locator("aside #inspector-title").waitFor({ state: "detached" });
      await page.locator('[data-card-main="skill:alpha"]:focus').waitFor();

      // Inline code paths that point into the atlas are clickable and Back returns to the caller.
      await card(page, "skill:alpha").click();
      const inlinePath = page.locator("aside .prose a[data-path-link]", {
        hasText: "~/.agents/skills/beta/SKILL.md",
      });
      await inlinePath.waitFor();
      await inlinePath.click();
      await page.getByRole("region", { name: /beta$/ }).waitFor();
      await page.getByRole("button", { name: /Back to alpha/ }).click();
      await page.getByRole("region", { name: /alpha$/ }).waitFor();
      await page.keyboard.press("Escape");
      await page.locator("aside #inspector-title").waitFor({ state: "detached" });
      await page.locator('[data-card-main="skill:alpha"]:focus').waitFor();

      // Opening an uncached finding from a scrolled Findings list still jumps to the marked line
      // inside the panel viewport and displays its inline finding note right in flow.
      await page.setViewportSize({ width: 1440, height: 320 });
      await openLane(page, "doc");
      await openLane(page, "skill");
      const scrolledSummary = await aside.evaluate((element) => {
        const box = element as unknown as {
          scrollTop: number;
          scrollHeight: number;
          clientHeight: number;
        };
        box.scrollTop = Math.min(160, Math.max(0, box.scrollHeight - box.clientHeight));
        return box.scrollTop;
      });
      check(scrolledSummary > 40, `Findings list scrolled before opening (${scrolledSummary})`);
      const registryFinding = page
        .locator('[data-finding-open][aria-label*="REGISTRY.md"]')
        .first();
      // With motion on, since the panel is still sliding in when the jump measures its bars.
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await registryFinding.click();
      const scrolledMark = page.locator('aside .prose [aria-current="location"]');
      await scrolledMark.waitFor();
      const scrolledCallout = page.locator("aside [data-finding-callout]");
      await checkNoteInView(app, page, "1440x320");
      const [asideRectShort, markRectShort, calloutRectShort] = await Promise.all([
        aside.boundingBox(),
        scrolledMark.boundingBox(),
        scrolledCallout.boundingBox(),
      ]);
      check(
        asideRectShort !== null &&
          markRectShort !== null &&
          markRectShort.y >= asideRectShort.y &&
          markRectShort.y + markRectShort.height <= asideRectShort.y + asideRectShort.height + 2,
        `scrolled finding lands inside aside viewport (mark=${JSON.stringify(markRectShort)}, aside=${JSON.stringify(asideRectShort)})`,
      );
      check(
        asideRectShort !== null &&
          calloutRectShort !== null &&
          markRectShort !== null &&
          calloutRectShort.y >= asideRectShort.y &&
          calloutRectShort.y + calloutRectShort.height <= markRectShort.y + 12,
        `finding callout appears visible above marked block (callout=${JSON.stringify(calloutRectShort)}, mark=${JSON.stringify(markRectShort)})`,
      );
      await page.keyboard.press("Escape");
      await page.locator("aside #inspector-title").waitFor({ state: "detached" });

      // At 1440x460 with the default 420px panel, the single-file sticky header keeps one steady height so the note stays clear.
      await page.setViewportSize({ width: 1440, height: 460 });
      await registryFinding.click();
      await checkNoteInView(app, page, "1440x460");
      await page.keyboard.press("Escape");
      await page.locator("aside #inspector-title").waitFor({ state: "detached" });

      // On a phone held sideways the sheet is still growing as well.
      await page.setViewportSize({ width: 667, height: 375 });
      await registryFinding.click();
      await checkNoteInView(app, page, "667x375");
      await page.keyboard.press("Escape");
      await page.locator("#findings-title").waitFor();

      // The next finding has a file but no line, so focus goes to the panel.
      await page
        .locator('[data-finding-open][aria-label*="alpha, SKILL.md line 12"]')
        .first()
        .click();
      await page.locator('aside [aria-current="location"]:focus').waitFor();
      await page.keyboard.press("]");
      await page.locator('aside [role="tab"][aria-selected="true"]:focus').waitFor();
      await page.locator("#file-bar").getByText("orphan.md").waitFor();
      await checkNoteInView(app, page, "a finding without a line at 667x375");
      await page.keyboard.press("Escape");
      await page.locator("#findings-title").waitFor();

      // Back past the first finding is the last one, in the order the summary shows them.
      await page.locator("[data-finding-open]").first().click();
      await page.getByRole("region", { name: /Codex$/ }).waitFor();
      await page.keyboard.press("[");
      await page.getByRole("region", { name: /paper_mcp$/ }).waitFor();
      await page.keyboard.press("Escape");
      await page.locator("#findings-title").waitFor();
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.setViewportSize({ width: 1440, height: 900 });

      // Opening a finding at a line lands on the rendered block, focused without a ring, and switchable to Source.
      const findingRow = page
        .locator('[data-finding-open][aria-label*="alpha, SKILL.md line"]')
        .first();
      await findingRow.focus();
      await page.keyboard.press("Enter");
      const findingMark = page.locator('aside .prose [aria-current="location"]:focus');
      await findingMark.waitFor();
      await page.locator("aside [data-finding-callout]").waitFor();
      check(
        (await findingMark.getAttribute("data-line-mark")) === "true",
        "finding keeps the quiet block mark",
      );
      const findingInspect = await inspectSearchMark(
        page,
        'aside .prose [aria-current="location"]',
      );
      check(findingInspect.total === 0, "finding draws no word highlights");
      check(findingInspect.outlineStyle === "none", "finding focus draws no outline ring");
      await page.getByRole("button", { name: "Source", exact: true }).click();
      await page.locator('aside [aria-current="location"]').waitFor();
      await page.locator("aside [data-finding-callout]").waitFor();
      await page.keyboard.press("Escape");

      // A node with no files and no findings hides the tab row.
      await card(page, "tool:helper.ps1").click();
      await page.locator("aside #inspector-title").waitFor();
      check((await page.locator('aside [role="tablist"]').count()) === 0, "1-tab row hidden");

      // The outline lists a longer file's headings, marks the one picked, and Back returns.
      await page.keyboard.press("f");
      await card(page, "doc:REGISTRY.md").click();
      await outline.click();
      const sections = page.getByRole("dialog", { name: "Sections" }).getByRole("button");
      await sections.first().waitFor();
      const titles = await sections.allTextContents();
      check(
        titles.join(",") === "Registry,Skills,MCPs",
        `the outline lists every heading (${titles.join(", ")})`,
      );
      await sections.filter({ hasText: "MCPs" }).click();
      const sectionMark = page.locator('aside .prose [aria-current="location"]:focus');
      await sectionMark.waitFor();
      check((await sectionMark.textContent()) === "MCPs", "a picked section takes the block mark");
      await page.getByRole("button", { name: /^Back to REGISTRY\.md$/ }).click();
      await page.locator('aside .prose [aria-current="location"]').waitFor({ state: "detached" });
    },
  },
  {
    name: "reader-style",
    run: async (page, _app, shoot) => {
      await card(page, "skill:gamma-skill").waitFor();
      const prose = page.locator("aside .prose");
      const closePanel = async () => {
        await page.keyboard.press("Escape");
        await page.locator("aside #inspector-title").waitFor({ state: "detached" });
      };
      for (const theme of ["light", "dark"] as const) {
        await setTheme(page, theme);

        // SKILL.md opens with its frontmatter read as fields, nested ones included.
        await card(page, "skill:gamma-skill").click();
        const meta = prose.getByRole("group", { name: "Frontmatter" });
        await meta.waitFor();
        const keys = await meta.locator("dt").allInnerTexts();
        check(
          keys.join(",") ===
            "name,description,argument-hint,disable-model-invocation,metadata,version,tags",
          `frontmatter fields in file order, nested ones under metadata (${keys.join(", ")})`,
        );
        check(
          (await meta.locator("li").allInnerTexts()).join(",") === "demo,fixture",
          "a list in the frontmatter shows as chips",
        );
        const chipTops = await Promise.all(
          [0, 1].map(async (at) => (await meta.locator("li").nth(at).boundingBox())?.y ?? -1),
        );
        check(
          chipTops[0] === chipTops[1] &&
            (await computed(meta.locator("ul"), "list-style-type")) === "none",
          `chips sit in one row without bullets (${chipTops.join(", ")})`,
        );
        check(
          !(await prose.innerText()).includes("---") &&
            (await prose.locator(".frontmatter-box").count()) === 0,
          "no raw fences or line numbers above the text",
        );
        await measureContrast(meta.locator("dt").first(), "frontmatter key", 4.5);
        await measureContrast(meta.locator("dd").nth(1), "frontmatter value", 4.5);
        await measureContrast(meta.locator("li").first(), "frontmatter list chip", 4.5);
        const dtBox = await meta.locator("dt").first().boundingBox();
        const ddBox = await meta.locator("dd").first().boundingBox();
        check(
          dtBox !== null && ddBox !== null && dtBox.y + dtBox.height <= ddBox.y + 1,
          `frontmatter label stacks above its value (${theme})`,
        );

        // Links are blue, inline code is a green pill, and fenced code stays neutral.
        const link = prose.getByRole("link", { name: "the spec site" });
        check(
          (await computed(link, "color")) === (await tokenColor(page, "--color-link")),
          `a link takes the link colour (${theme})`,
        );
        await measureContrast(link, "reader link", 4.5);
        const code = prose.locator("p > code").first();
        check(
          (await computed(code, "color")) === (await tokenColor(page, "--color-code")),
          `inline code takes the code colour (${theme})`,
        );
        await measureContrast(code, "inline code in a paragraph", 4.5);

        // Tables sit in a rounded frame with a filled header and padded cells.
        const frame = prose.locator(".table-wrap");
        check(
          (await computed(frame, "border-top-left-radius")) === "8px" &&
            (await computed(frame, "border-top-width")) === "1px" &&
            (await computed(frame, "overflow-x")) === "auto",
          `the table frame is rounded and scrolls sideways (${theme})`,
        );
        const cells = prose.locator("td");
        check(
          (await computed(cells.first(), "padding-left")) === "12px" &&
            (await computed(cells.last(), "padding-right")) === "12px" &&
            (await computed(cells.last(), "border-bottom-width")) === "0px",
          `cells are padded on all sides and the last row leaves the edge to the frame (${theme})`,
        );
        await measureContrast(prose.locator("th").first(), "table header", 4.5);
        await measureContrast(cells.last(), "table cell", 4.5);
        await measureContrast(prose.locator("td > code").first(), "inline code in a table", 4.5);
        await shoot(`skill-${theme}`);
        await closePanel();

        // A finding on a table row marks the row inside the frame.
        await openLane(page, "doc");
        await openLane(page, "skill");
        await page
          .locator('[data-finding-open][aria-label^="Registry lists a skill"]')
          .first()
          .click();
        const row = prose.locator('tr[aria-current="location"]');
        await row.waitFor();
        check(
          (await computed(row.locator("td").first(), "padding-left")) === "12px" &&
            (await computed(row.locator("td").first(), "box-shadow")) !== "none",
          `a marked row keeps its padding and draws its edge inside (${theme})`,
        );
        await measureContrast(row.locator("td").nth(1), "table cell in a marked row", 4.5);
        await measureContrast(row.locator(".broken-link"), "broken link in a marked row", 4.5);
        await measureContrast(prose.locator("td a").first(), "link in a table", 4.5);
        await shoot(`table-row-${theme}`);
        await closePanel();

        // A finding on a paragraph marks it; its inline code and broken link stay legible.
        await page
          .locator('[data-finding-open][aria-label*="alpha, SKILL.md line 11"]')
          .first()
          .click();
        const block = prose.locator('p[aria-current="location"]');
        await block.waitFor();
        await measureContrast(block.locator("code").first(), "inline code in a marked block", 4.5);
        await measureContrast(block.locator(".broken-link"), "broken link in a marked block", 4.5);
        const fenced = prose.locator("pre code").first();
        check(
          (await computed(fenced, "color")) === (await tokenColor(page, "--color-ink")) &&
            (await computed(fenced, "background-color")) === "rgba(0, 0, 0, 0)",
          `fenced code stays neutral (${theme})`,
        );
        await shoot(`marked-${theme}`);
        await closePanel();
      }
    },
  },
  {
    name: "diagram",
    run: async (page, app, shoot) => {
      const consoleErrors: string[] = [];
      page.on("console", (message) => {
        if (message.type() === "error") consoleErrors.push(message.text());
      });
      const panel = page.locator("aside");
      const inline = panel.locator("figure.mermaid-figure");
      const dialog = page.getByRole("dialog", { name: "Diagram full size" });
      const canvas = dialog.getByRole("region", { name: "Diagram canvas" });
      const pick = (scope: Locator, layout: "Organic" | "Flow") =>
        scope.getByRole("group", { name: "Diagram layout" }).getByRole("button", { name: layout });
      const drawn = async (where: Locator, layout: string, label: string): Promise<string> => {
        await app.until(
          async () =>
            (await where.getAttribute("data-layout")) === layout &&
            (await where.getAttribute("aria-busy")) === null,
          `the ${label} to draw in the ${layout} layout`,
        );
        const shape = await onElement<DiagramShape>(
          where.locator("svg").first(),
          DIAGRAM_IN_PAGE,
          null,
        );
        const named = `the ${layout} ${label}`;
        check(!shape.broken, `no NaN in ${named}`);
        check(
          shape.nodes === 5 && shape.overlaps === 0,
          `five boxes, none overlapping, in ${named} (${shape.nodes}, ${shape.overlaps} overlaps)`,
        );
        check(
          shape.labels === 3 && shape.labelsOnBoxes === 0 && shape.labelsOnArrows === 0,
          `three edge labels clear of the boxes and arrowheads in ${named} (${shape.labels}, ${shape.labelsOnBoxes} on boxes, ${shape.labelsOnArrows} on arrowheads)`,
        );
        check(shape.framed, `the subgraph frame holds its two boxes in ${named}`);
        return shape.viewBox;
      };

      for (const theme of ["dark", "light"] as const) {
        await setTheme(page, theme);
        await card(page, "skill:gamma-skill").click();
        await inline.waitFor();

        // A flowchart opens in the organic layout, and Flow switches it to Dagre and back.
        const organic = await drawn(inline, "organic", "inline diagram");
        check(
          (await pick(panel, "Organic").getAttribute("aria-pressed")) === "true",
          `Organic is pressed by default (${theme})`,
        );
        await settled(app, inline);
        await shoot(`organic-${theme}`);

        // Boxes take their role's colour and branches their answer's, all readable.
        for (const role of ["entry", "decision", "terminal", "step"]) {
          const box = inline.locator(`g.node[data-diagram-role="${role}"]`).first();
          await measureContrast(box.locator(".nodeLabel").first(), `${role} box text`, 4.5);
          const outline = box.locator("rect, polygon, path").first();
          await measureContrast(outline, `${role} box border`, 3, "stroke");
        }
        for (const branch of ["yes", "no"]) {
          const label = inline.locator(`g.edgeLabel[data-branch="${branch}"] p`).first();
          await measureContrast(label, `"${branch}" branch label`, 4.5);
        }
        // Marked diagrams sit on --color-surface-elevated; borders, branch text and scroll fades match it.
        const inlineFade = panel.locator(
          '.mermaid-wrap .scroll-root > .scroll-fade[data-fade="left"]',
        );
        const unmarkedFadeBg = await computed(inlineFade, "background-image");
        check(
          unmarkedFadeBg.includes(await tokenColor(page, "--color-canvas")),
          `mermaid scroll fade matches canvas (${theme})`,
        );
        await inline.evaluate((el) => {
          (el as unknown as { setAttribute: (k: string, v: string) => void }).setAttribute(
            "data-line-mark",
            "true",
          );
        });
        const markedFadeBg = await computed(inlineFade, "background-image");
        check(
          markedFadeBg.includes(await tokenColor(page, "--color-surface-elevated")),
          `marked mermaid scroll fade matches elevated surface (${theme})`,
        );
        await measureContrast(
          inline.locator('g.node[data-diagram-role="step"] rect').first(),
          "marked step box border",
          3,
          "stroke",
        );
        for (const branch of ["yes", "no"]) {
          await measureContrast(
            inline.locator(`g.edgeLabel[data-branch="${branch}"] p`).first(),
            `marked "${branch}" branch label`,
            4.5,
          );
        }
        await inline.evaluate((el) => {
          (el as unknown as { removeAttribute: (k: string) => void }).removeAttribute(
            "data-line-mark",
          );
        });
        const arrowhead = inline.locator("marker[id$='-pointEnd'] path").first();
        check(
          (await computed(arrowhead, "fill")) === "none",
          `arrowheads are open chevrons (${theme})`,
        );
        await measureContrast(arrowhead, "diagram arrowhead", 3, "stroke");

        // Directed flowchart arrows carry 1 px continuous flow streaks when motion is enabled,
        // and hide them under prefers-reduced-motion.
        const streaks = inline.locator(".edgeFlow .diagram-flow-streak");
        const streakCount = await streaks.count();
        check(
          streakCount === 5,
          `five directed flowchart arrows have flow streaks (${streakCount}, ${theme})`,
        );
        check(
          (await computed(streaks.first(), "display")) === "none",
          `flow streaks hide under reduced motion (${theme})`,
        );
        await page.emulateMedia({ reducedMotion: "no-preference" });
        const streakStyle = await streaks.first().evaluate((el) => {
          const cs = (
            el as unknown as {
              ownerDocument: {
                defaultView: { getComputedStyle: (n: unknown) => Record<string, string> };
              };
            }
          ).ownerDocument.defaultView.getComputedStyle(el);
          return {
            display: cs.display,
            strokeWidth: cs.strokeWidth,
            opacity: cs.opacity,
            animationName: cs.animationName,
            animationDuration: cs.animationDuration,
          };
        });
        check(
          streakStyle.display !== "none" &&
            streakStyle.strokeWidth === "1px" &&
            streakStyle.opacity === "0.5" &&
            streakStyle.animationName === "diagram-flow" &&
            streakStyle.animationDuration === "1.2s",
          `flow streaks animate at 1 px, 50% opacity, 1.2 s (${JSON.stringify(streakStyle)}, ${theme})`,
        );
        await page.emulateMedia({ reducedMotion: "reduce" });
        await pick(panel, "Flow").click();
        const flow = await drawn(inline, "dagre", "inline diagram");
        check(flow !== organic, `Flow draws another layout (${organic} then ${flow})`);
        await shoot(`flow-${theme}`);
        await pick(panel, "Organic").click();
        await drawn(inline, "organic", "inline diagram");

        // The lightbox shows the same layout, centred with no extra Tab stop, and switches carry back.
        await panel.getByRole("button", { name: "Open diagram full size" }).click();
        check(
          (await drawn(canvas, "organic", "full-size diagram")) === organic,
          `the lightbox shows the panel's layout (${theme})`,
        );
        const canvasBox = await canvas.boundingBox();
        const svgBox = await canvas.locator("svg").first().boundingBox();
        check(
          canvasBox !== null &&
            svgBox !== null &&
            Math.abs(
              svgBox.x - canvasBox.x - (canvasBox.x + canvasBox.width - (svgBox.x + svgBox.width)),
            ) <= 2,
          `lightbox diagram sits centred horizontally (${theme})`,
        );
        check(
          (await dialog.locator('div[role="presentation"][tabindex="0"]').count()) === 0,
          `lightbox has no unlabeled presentation Tab stop (${theme})`,
        );
        await shoot(`lightbox-organic-${theme}`);

        // `+` enlarges the full-size diagram and `0` fits it again.
        const drawnWidth = async () =>
          (await canvas.locator("svg").first().boundingBox())?.width ?? 0;
        const fitted = await drawnWidth();
        await page.keyboard.press("+");
        await dialog.getByRole("button", { name: /^Zoom \d+%\. Reset to fit$/ }).waitFor();
        await app.until(
          async () => (await drawnWidth()) > fitted * 1.1,
          `+ to enlarge the full-size diagram (${theme})`,
        );
        await page.keyboard.press("0");
        await dialog.getByRole("button", { name: /^Zoom: fit to window/ }).waitFor();
        await app.until(
          async () => Math.abs((await drawnWidth()) - fitted) < 1,
          `0 to fit the full-size diagram again (${theme})`,
        );
        await pick(dialog, "Flow").click();
        check(
          (await drawn(canvas, "dagre", "full-size diagram")) === flow,
          `the lightbox switches to Flow (${theme})`,
        );
        await shoot(`lightbox-flow-${theme}`);
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "detached" });
        await drawn(inline, "dagre", "inline diagram after the lightbox");
        await pick(panel, "Organic").click();
        await drawn(inline, "organic", "inline diagram");

        await page.keyboard.press("Escape");
        await page.locator("aside #inspector-title").waitFor({ state: "detached" });
      }
      check(consoleErrors.length === 0, `no console errors (${consoleErrors.join(" | ")})`);
    },
  },
  {
    name: "search",
    run: async (page) => {
      await card(page, "skill:alpha").waitFor();
      await page.keyboard.press("Control+k");
      await page.getByRole("dialog", { name: "Search" }).waitFor();
      await page.keyboard.type("gamma-skill");
      await page
        .getByRole("option", { name: /gamma-skill/ })
        .first()
        .waitFor();
      await page.keyboard.press("Enter");
      await page.getByRole("region", { name: /gamma-skill$/ }).waitFor();

      // Before anything is typed, search keeps Open Chat first and puts contextual actions right after, with shortcut keys.
      const dialog = page.getByRole("dialog", { name: "Search" });
      const action = (name: string) => dialog.getByRole("option", { name });
      await page.keyboard.press("Control+k");
      await dialog.waitFor();
      const firstAction = dialog.getByRole("option").nth(0);
      const secondAction = dialog.getByRole("option").nth(1);
      check(
        (await firstAction.getByText(/^Open Chat(?: with Claude)?$/).isVisible()) &&
          (await firstAction.locator("kbd").textContent()) === "Ctrl I" &&
          (await secondAction
            .getByText("Copy gamma-skill for chat", { exact: true })
            .isVisible()) &&
          (await secondAction.locator("kbd").textContent()) === "C" &&
          (await action("Fit the whole map").locator("kbd").textContent()) === "F",
        "search keeps Open Chat first, puts contextual Copy right after, and shows each action's shortcut",
      );
      check(
        (await action("Clear highlight").count()) === 0,
        "no Clear highlight while nothing is highlighted",
      );
      await action("Highlight errors and warnings").click();
      const focusBar = page.locator("main [data-map-focus-bar]");
      await focusBar.waitFor();
      await page.keyboard.press("Control+k");
      await action("Clear highlight").click();
      await focusBar.waitFor({ state: "detached" });
      await dialog.waitFor({ state: "detached" });

      // Inside files -> SKILL.md opens rendered Markdown with searched words marked and block focused without a ring.
      await page.keyboard.press("Control+k");
      await dialog.waitFor();
      await page.keyboard.type("pull request body");
      const insideFiles = dialog.getByRole("group", { name: /^Inside files/ });
      await insideFiles.getByRole("option", { name: /delta.*SKILL\.md:9/ }).waitFor();
      await page.keyboard.press("Enter");
      await page.getByRole("region", { name: /delta$/ }).waitFor();
      await page.locator("#file-bar").getByText("SKILL.md", { exact: true }).waitFor();
      const skillMark = page.locator('aside .prose [aria-current="location"]:focus');
      await skillMark.waitFor();
      check(
        (await skillMark.textContent())?.includes("pull request body") === true,
        "SKILL.md search hit lands on marked rendered block",
      );
      check(
        (await skillMark.getAttribute("data-line-mark")) === "words",
        "SKILL.md search hit marks words instead of the whole block",
      );
      const skillHighlight = await inspectSearchMark(
        page,
        'aside .prose [aria-current="location"]',
      );
      check(
        skillHighlight.total > 0 &&
          skillHighlight.inside === skillHighlight.total &&
          skillHighlight.texts.some((text) => text.toLowerCase() === "pull request body"),
        `SKILL.md marks typed words (${JSON.stringify(skillHighlight.texts)})`,
      );
      check(skillHighlight.outlineStyle === "none", "SKILL.md search focus draws no outline ring");

      // Switching to Source and returning via Back from a followed link both preserve the word marks.
      await page.getByRole("button", { name: "Source", exact: true }).click();
      await page.locator('aside [aria-current="location"]').waitFor();
      const sourceHighlight = await inspectSearchMark(page, 'aside [aria-current="location"]');
      check(
        sourceHighlight.total > 0 &&
          sourceHighlight.inside === sourceHighlight.total &&
          sourceHighlight.texts.some((text) => text.toLowerCase() === "pull request body"),
        `Source view preserves search word marks (${JSON.stringify(sourceHighlight.texts)})`,
      );
      await page.getByRole("button", { name: "Rendered", exact: true }).click();
      await page.locator('aside .prose [aria-current="location"]').waitFor();
      await page.locator("aside .prose").getByRole("link", { name: "the examples" }).click();
      await page.locator("aside .prose").getByRole("heading", { name: "Examples" }).waitFor();
      await page.getByRole("button", { name: /^Back to SKILL\.md$/ }).click();
      await page.locator('aside .prose [aria-current="location"]:focus').waitFor();
      const backHighlight = await inspectSearchMark(page, 'aside .prose [aria-current="location"]');
      check(
        backHighlight.total > 0 &&
          backHighlight.texts.some((text) => text.toLowerCase() === "pull request body"),
        `Back restores search word marks (${JSON.stringify(backHighlight.texts)})`,
      );

      // Inside files -> instruction doc (AGENTS.md) opens rendered Markdown with searched words marked.
      await page.keyboard.press("Control+k");
      await dialog.waitFor();
      // Enter before a slow answer arrives still opens the result.
      await page.route("**/api/search?*", async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        await route.continue().catch(() => {});
      });
      await page.keyboard.type("Before UI work");
      await page.keyboard.press("Enter");
      await page.getByRole("region", { name: /AGENTS\.md$/ }).waitFor();
      await page.unroute("**/api/search?*");
      const docMark = page.locator('aside .prose [aria-current="location"]:focus');
      await docMark.waitFor();
      check(
        (await docMark.textContent())?.includes("Before UI work") === true,
        "AGENTS.md search hit lands on marked rendered block",
      );
      check(
        (await docMark.getAttribute("data-line-mark")) === "words",
        "AGENTS.md search hit marks words instead of the whole block",
      );
      const docHighlight = await inspectSearchMark(page, 'aside .prose [aria-current="location"]');
      check(
        docHighlight.total > 0 &&
          docHighlight.inside === docHighlight.total &&
          docHighlight.texts.some((text) => text.toLowerCase() === "before ui work"),
        `AGENTS.md marks typed words (${JSON.stringify(docHighlight.texts)})`,
      );
      check(docHighlight.outlineStyle === "none", "AGENTS.md search focus draws no outline ring");

      // Inside files -> non-Markdown file opens in source view with searched words marked.
      await page.keyboard.press("Control+k");
      await dialog.waitFor();
      await page.keyboard.type("nothing runs this");
      await insideFiles.getByRole("option", { name: /delta.*unused\.py:1/ }).waitFor();
      await page.keyboard.press("Enter");
      await page.getByRole("region", { name: /delta$/ }).waitFor();
      await page.locator("#file-bar").getByText("unused.py", { exact: true }).waitFor();
      const codeMark = page.locator('aside [aria-current="location"]:focus');
      await codeMark.waitFor();
      check((await page.locator("aside .prose").count()) === 0, "non-Markdown hit opens as source");
      check(
        (await codeMark.textContent())?.includes("nothing runs this") === true,
        "non-Markdown search hit lands on marked source line",
      );
      check(
        (await codeMark.getAttribute("data-line-mark")) === "words",
        "non-Markdown search hit marks words instead of the whole line",
      );
      const codeHighlight = await inspectSearchMark(page, 'aside [aria-current="location"]');
      check(
        codeHighlight.total > 0 &&
          codeHighlight.inside === codeHighlight.total &&
          codeHighlight.texts.some((text) => text.toLowerCase() === "nothing runs this"),
        `unused.py marks typed words (${JSON.stringify(codeHighlight.texts)})`,
      );
      check(codeHighlight.outlineStyle === "none", "code search focus draws no outline ring");

      // A hit inside a SKILL.md's frontmatter shows the numbered block in place of the fields.
      await page.keyboard.press("Control+k");
      await dialog.waitFor();
      await page.keyboard.type("Standalone");
      await insideFiles.getByRole("option", { name: /gamma-skill.*SKILL\.md:3/ }).click();
      await page.getByRole("region", { name: /gamma-skill$/ }).waitFor();
      const frontmatterMark = page.locator('aside .frontmatter-box[aria-current="location"]:focus');
      await frontmatterMark.waitFor();
      check(
        (await page.locator("aside [data-frontmatter-card]").count()) === 0,
        "a frontmatter hit shows the numbered block, not the fields",
      );
      check(
        (await frontmatterMark.locator('[data-marked-line="true"]').innerText()).includes(
          "Standalone",
        ),
        "the hit's line is marked in the block",
      );
      const frontmatterHighlight = await inspectSearchMark(page, 'aside [aria-current="location"]');
      check(
        frontmatterHighlight.texts.some((text) => text.toLowerCase() === "standalone"),
        `the frontmatter block marks the typed word (${JSON.stringify(frontmatterHighlight.texts)})`,
      );
      await frontmatterMark.getByRole("button", { name: "Open in source" }).click();
      await page.locator('aside [aria-current="location"]').waitFor();
      check(
        (await page.locator("aside .prose").count()) === 0,
        "Open in source switches to the source",
      );

      // Phones hide the panel's title, so a result puts focus on its tab, and Close back on the card.
      for (const size of [
        { width: 390, height: 844 },
        { width: 667, height: 375 },
      ]) {
        await page.setViewportSize(size);
        await page.keyboard.press("Control+k");
        await dialog.waitFor();
        await page.keyboard.type("alpha");
        await dialog
          .getByRole("option", { name: /^alpha/ })
          .first()
          .waitFor();
        await page.keyboard.press("Enter");
        await page.locator("#file-bar").getByText("SKILL.md", { exact: true }).waitFor();
        await page.locator('aside [role="tab"][aria-selected="true"]:focus').waitFor();
        await page
          .locator(".panel-shell")
          .getByRole("button", { name: "Close", exact: true })
          .click();
        await page.locator('[data-card-main="skill:alpha"]:focus').waitFor();
      }
      await page.waitForTimeout(50);
    },
  },
  {
    // Claude here is test/fakeClaude.ts, speaking stream-json and calling the real loopback MCP bridge.
    name: "chat",
    run: async (page, app, shoot) => {
      const logFrom = app.log.length;
      let chats = 0;
      let deletes = 0;
      page.on("request", (request) => {
        const pathname = new URL(request.url()).pathname;
        if (pathname === "/api/chat" && request.method() === "POST") {
          chats += 1;
        }
        if (pathname.startsWith("/api/chat/") && request.method() === "DELETE") {
          deletes += 1;
        }
      });
      const dialog = page.getByRole("dialog", { name: "Search" });
      const paletteInput = dialog.getByRole("combobox");
      const chatPanel = page.locator("[data-chat-panel]");
      const chatInput = chatPanel.locator("[data-chat-input]");
      const assistantMsgs = chatPanel.locator('[data-chat-role="assistant"]');
      const textOf = async (locator: Locator) => (await locator.textContent()) ?? "";

      await card(page, "skill:alpha").waitFor();

      // Ctrl+K hands off a `?` query cleanly into the floating Chat panel and sends it.
      await page.keyboard.press("Control+k");
      await dialog.waitFor();
      await page.keyboard.type("?where is the guide?");
      const handoffRow = dialog.getByRole("option", { name: /^Ask (?:Claude|in Chat):/ });
      await handoffRow.waitFor();
      check(
        (await handoffRow.getAttribute("aria-selected")) === "true",
        "leading ? selects the Chat handoff row",
      );
      check(chats === 0, "no message sent while typing");
      await page.evaluate(`(() => {
        window.__firstStreamingLink = null;
        const observer = new MutationObserver(() => {
          const link = document.querySelector(
            '[data-chat-role="assistant"][data-chat-state="streaming"] a[data-atlas-link]',
          );
          if (link) {
            window.__firstStreamingLink = link;
            observer.disconnect();
          }
        });
        observer.observe(document.body, { childList: true, subtree: true });
      })()`);
      await page.keyboard.press("Enter");
      await dialog.waitFor({ state: "detached" });
      await chatPanel.waitFor();

      // Default desktop Chat (>= 1200px) docks as a flush full-height right rail beside <main>.
      check(
        (await chatPanel.getAttribute("data-chat-mode")) === "docked",
        "desktop Chat at 1440x900 opens docked by default",
      );
      const [initialAsideBox, initialMainBox, initialChatBox] = await Promise.all([
        page.locator("aside").boundingBox(),
        page.locator("main").boundingBox(),
        chatPanel.boundingBox(),
      ]);
      check(
        initialAsideBox !== null &&
          initialMainBox !== null &&
          initialChatBox !== null &&
          Math.abs(initialAsideBox.width + initialMainBox.width + initialChatBox.width - 1440) <=
            2 &&
          Math.abs(initialChatBox.height - 900) <= 1 &&
          Math.abs(initialChatBox.x - (initialMainBox.x + initialMainBox.width)) <= 2,
        `docked 3-pane desktop geometry sums to 1440x900 (${JSON.stringify({ aside: initialAsideBox?.width, main: initialMainBox?.width, chat: initialChatBox?.width, chatH: initialChatBox?.height })})`,
      );

      // Live progress shows tenths timer, tabular figures and each file step.
      await chatPanel
        .getByRole("status")
        .filter({ hasText: "Searching for “guide” in skills" })
        .waitFor();
      const progress = await onElement<{
        timer: string;
        tabular: boolean;
        stepText: string;
        docked: boolean;
      }>(
        chatPanel,
        `(el) => {
          const timer = el.querySelector("[data-chat-timer]");
          const strip = timer?.closest("[data-chat-dock]")?.getBoundingClientRect();
          const transcript = el.querySelector("[data-chat-body]").getBoundingClientRect();
          const composer = el.querySelector("[data-chat-input]").getBoundingClientRect();
          return {
            timer: timer?.textContent ?? "",
            tabular: Boolean(timer?.classList.contains("tabular-nums")),
            stepText: el.innerText ?? "",
            docked: Boolean(
              strip && strip.top >= transcript.bottom - 1 && strip.bottom <= composer.top,
            ),
          };
        }`,
        null,
      );
      check(
        /^\d+\.\d\s+s/.test(progress.timer),
        `the timer counts tenths (${JSON.stringify(progress.timer)})`,
      );
      check(progress.tabular, "the timer uses tabular figures");
      check(progress.docked, "progress sits in a strip between the transcript and the composer");
      await shoot("progress");

      const firstReply = assistantMsgs.nth(0);
      await firstReply.getByRole("button", { name: "Copy" }).waitFor();
      check(chats === 1, "one chat request sent on Enter");
      // Replaced by the next chunk of text, a link would lose the click, focus or selection on it.
      const linkPreserved = await onElement<boolean>(
        firstReply,
        `(el) => {
          const captured = window.__firstStreamingLink;
          delete window.__firstStreamingLink;
          return Boolean(
            captured &&
              captured.isConnected &&
              el.getAttribute("data-chat-state") === "done" &&
              el.querySelector("a[data-atlas-link]") === captured,
          );
        }`,
        null,
      );
      check(linkPreserved, "a link rendered while streaming stays the same DOM node once done");
      const firstText = await textOf(firstReply);
      const firstMeta = firstReply.locator(".tabular-nums").first();
      check(
        (await firstMeta.getAttribute("title")) === "claude-sonnet-5-6" &&
          /^\d+(\.\d)?\s+s$/.test((await textOf(firstMeta)).trim()),
        `reply footer shows time with model tooltip (${JSON.stringify(await textOf(firstMeta))})`,
      );
      check(
        firstText.includes("Ghost (no longer in the atlas) is gone") &&
          (await firstReply.locator("[data-stale-atlas-link]").count()) === 1,
        "a link to a made-up node stays marked once the reply is done",
      );
      check(
        (await firstReply.getByRole("link", { name: "this file" }).count()) === 0,
        "path outside atlas stays plain text",
      );
      check(
        (await firstReply.locator("a[data-path-link]").count()) === 1,
        "inline code path in chat becomes clickable",
      );

      // The reply's steps list what Claude did, and a file it read opens from there.
      const trailToggle = firstReply.getByRole("button", { name: /^\d+\ssteps?$/ });
      const readStep = firstReply.getByRole("link", {
        name: "skills/alpha/references/guide.md",
        exact: true,
      });
      await trailToggle.click();
      await readStep.waitFor();
      check(
        (await readStep.getAttribute("data-atlas-link")) === "skill:alpha",
        "a file Claude read links from the reply's steps",
      );
      await trailToggle.click();
      await readStep.waitFor({ state: "hidden" });

      // Clicking an inline code path opens that file in the left sidebar while Chat stays open.
      await firstReply.locator("a[data-path-link]").click();
      await page.getByRole("region", { name: /alpha$/ }).waitFor();
      await page.locator("#file-bar").getByText("guide.md", { exact: true }).waitFor();
      check(await chatPanel.isVisible(), "chat panel stays open when clicking a path");
      const mark = page.locator('aside .prose [aria-current="location"]');
      await mark.waitFor();
      check((await textOf(mark)).includes("Guide"), "inline path opens guide at line 1");

      // Follow-up turn invokes real loopback MCP read-only UI tools (open_file + highlight_nodes).
      await page.keyboard.press("Escape");
      await page.locator("aside #inspector-title").waitFor({ state: "detached" });
      // Pan the map slightly off-centre before the live open_file + highlight_nodes turn to prove Clear restores it.
      const mapPaneBox = await page.locator(".react-flow").boundingBox();
      if (mapPaneBox) {
        const px = mapPaneBox.x + 120;
        const py = mapPaneBox.y + 420;
        await page.mouse.move(px, py);
        await page.mouse.down();
        await page.mouse.move(px - 260, py - 140, { steps: 6 });
        await page.mouse.up();
      }
      const preTurnTransform = await mapTransform(page);
      await chatInput.fill("open the guide and highlight alpha");
      await chatInput.press("Enter");
      const secondReply = assistantMsgs.nth(1);
      await secondReply.getByRole("button", { name: "Copy" }).waitFor();
      check(chats === 2, "follow-up sent in the same conversation");
      await page.getByRole("region", { name: /alpha$/ }).waitFor();
      await page.locator("#file-bar").getByText("guide.md", { exact: true }).waitFor();
      const chatFocusBar = page.locator("main [data-map-focus-bar]");
      await chatFocusBar.waitFor();
      check(
        (await textOf(chatFocusBar)).includes("Guide & rules") &&
          (await textOf(chatFocusBar)).includes("– / 2"),
        "highlight_nodes shows map focus bar with label and count",
      );
      const betaCard = page.locator(".atlas-card").filter({ has: card(page, "skill:beta") });
      const alphaCard = page.locator(".atlas-card").filter({ has: card(page, "skill:alpha") });
      const demoMcpCard = page.locator(".atlas-card").filter({ has: card(page, "mcp:demo_mcp") });
      const claudeCard = page.locator(".atlas-card").filter({ has: card(page, "provider:claude") });
      check(
        (await betaCard.getAttribute("data-dim")) === "true" &&
          (await alphaCard.getAttribute("data-dim")) === "false",
        "highlight_nodes dims non-matching cards and keeps matching ones lit",
      );
      check(
        (await demoMcpCard.getAttribute("data-dim")) === "true" &&
          (await demoMcpCard.getAttribute("data-connected")) === "true" &&
          (await page.locator('path[data-active][data-target-kind="mcp"]').count()) === 1,
        "highlight_nodes still draws links from highlighted cards to connected cards outside the highlight",
      );
      const frameColor = await tokenColor(page, "--color-map-frame");
      await app.until(
        async () =>
          (await claudeCard.getAttribute("data-dim")) === "true" &&
          (await claudeCard.getAttribute("data-connected")) === "true" &&
          (await computed(claudeCard, "background-color")) === frameColor,
        "dimmed-connected provider in light mode to use --color-map-frame (distinct from raised cards)",
      );
      const [alphaBox, chatBox] = await Promise.all([
        alphaCard.boundingBox(),
        chatPanel.boundingBox(),
      ]);
      check(
        alphaBox !== null && chatBox !== null && !overlaps(alphaBox, chatBox),
        "highlighted card stays clear of the floating chat panel",
      );
      check(
        (await secondReply.locator('[data-chat-action="open_file"]').count()) === 1 &&
          (await secondReply.locator('[data-chat-action="highlight_nodes"]').count()) === 1,
        "executed UI tool calls show as replayable action chips",
      );
      await shoot("chat-light");
      await page.emulateMedia({ colorScheme: "dark" });
      await page.locator("html:not(.light)").waitFor();
      await shoot("chat-dark");
      await page.emulateMedia({ colorScheme: "light" });
      await page.locator("html.light").waitFor();

      // Step through Chat-highlighted cards via Focus Bar without invalidating Clear view restore.
      await chatFocusBar.getByRole("button", { name: "Next highlighted card" }).click();
      check(
        (await textOf(chatFocusBar)).includes("1 / 2") &&
          (await page.locator('.atlas-card[data-stepped="true"]').count()) === 1,
        "stepping Chat highlight shows 1 / 2 readout and stepped reticle",
      );

      // Hovering an inline atlas: link in Chat previews the card without moving the camera.
      const beforePreviewTransform = await mapTransform(page);
      await firstReply.locator('a[data-atlas-link="skill:alpha"]').first().hover();
      await app.until(
        async () => (await alphaCard.getAttribute("data-preview")) === "true",
        "hovering Chat atlas link sets data-preview on target card",
      );
      check(
        (await mapTransform(page)) === beforePreviewTransform,
        "Chat hover preview moves neither camera nor zoom",
      );
      await page.mouse.move(4, 4);
      await app.until(
        async () => (await alphaCard.getAttribute("data-preview")) === "false",
        "leaving Chat atlas link clears data-preview",
      );

      // Third follow-up reads current UI state over MCP get_ui_state.
      await chatInput.fill("what am i viewing?");
      await chatInput.press("Enter");
      const thirdReply = assistantMsgs.nth(2);
      await thirdReply.getByRole("button", { name: "Copy" }).waitFor();
      check(
        (await textOf(thirdReply)).includes("references/guide.md"),
        "get_ui_state reports the currently open file in the sidebar",
      );

      // Copy copies clean text with full paths and no atlas: scheme.
      const copied = await copyWith(app, firstReply, "Copy");
      check(
        copied.startsWith("Read alpha first:") &&
          copied.includes(
            path.join(app.fixture.roots.agentsRoot, "skills", "alpha", "references", "guide.md"),
          ) &&
          !copied.includes("atlas:"),
        `copied chat reply (${JSON.stringify(copied.slice(0, 180))})`,
      );

      // Clear map highlight restores pre-turn camera even though open_file + highlight_nodes both ran.
      await chatFocusBar.getByRole("button", { name: "Clear" }).click();
      await chatFocusBar.waitFor({ state: "detached" });
      await app.until(
        async () => (await mapTransform(page)) === preTurnTransform,
        "Clear restores pre-turn viewport after open_file + highlight_nodes in one turn",
      );

      // Hovering the multi-node highlight_nodes chip dry-runs both targets with zero edges.
      await secondReply.locator('[data-chat-action="highlight_nodes"]').hover();
      const agentsCard = page.locator(".atlas-card").filter({ has: card(page, "doc:AGENTS.md") });
      await app.until(
        async () =>
          (await alphaCard.getAttribute("data-preview")) === "true" &&
          (await agentsCard.getAttribute("data-preview")) === "true",
        "hovering highlight_nodes chip previews all target cards together",
      );
      check(
        (await page.locator(".atlas-edge[data-active]").count()) === 0,
        "multi-node chip preview suppresses chaotic edge clutter",
      );
      await page.mouse.move(4, 4);
      await app.until(
        async () => (await alphaCard.getAttribute("data-preview")) === "false",
        "leaving highlight_nodes chip clears multi-node preview",
      );

      // A link to a card out of sight dims nothing and moves nothing. A cue at the edge of the map
      // names the card, and a click on it brings the card in, lit until the pointer moves on.
      const visibleMap = await page.locator("main").boundingBox();
      const agentsInView = async () => {
        const box = await agentsCard.boundingBox();
        return (
          box !== null &&
          visibleMap !== null &&
          box.x >= visibleMap.x &&
          box.y >= visibleMap.y &&
          box.x + box.width <= visibleMap.x + visibleMap.width &&
          box.y + box.height <= visibleMap.y + visibleMap.height
        );
      };
      const mapState = async () =>
        JSON.stringify({
          dimmed: await page.locator('.atlas-card[data-dim="true"]').count(),
          links: await page.locator(".atlas-edge").count(),
          view: await mapTransform(page),
        });
      check(!(await agentsInView()), "AGENTS.md is out of sight after the pan");
      const stateBefore = await mapState();
      await firstReply.locator('a[data-atlas-link="doc:AGENTS.md"]').hover();
      const cue = page.locator('[data-offscreen-cue="left"]');
      await cue.waitFor();
      const stateWithCue = await mapState();
      check(
        stateWithCue === stateBefore && (await agentsCard.getAttribute("data-preview")) === "true",
        `a link to a card out of sight leaves the map as it is (${stateBefore} -> ${stateWithCue})`,
      );
      await shoot("offscreen-cue");
      await cue.getByRole("button", { name: "Show AGENTS.md on the map" }).click();
      await app.until(agentsInView, "the cue to bring AGENTS.md into view");
      check(
        (await agentsCard.getAttribute("data-preview")) === "true",
        "the card a cue brought in stays lit",
      );
      await page.mouse.move(4, 4);
      await app.until(
        async () => (await agentsCard.getAttribute("data-preview")) === "false",
        "the card to rest once the pointer moves on",
      );

      // Minimize to pill and restore.
      await chatPanel.getByRole("button", { name: "Minimize chat" }).click();
      const pill = page.locator("[data-chat-pill]");
      await pill.waitFor();
      await pill.getByRole("button", { name: /Chat \(3\)/ }).click();
      await chatPanel.waitFor();
      await page.locator("[data-chat-input]:focus").waitFor();

      // Docked Chat keyboard resize separator, double-click preset, Float <-> Dock toggle, and
      // 3-stage graceful degradation as the left Inspector widens or viewport shrinks.
      const chatResizeHandle = page.getByRole("separator", { name: "Resize chat width" });
      await chatResizeHandle.focus();
      await page.keyboard.press("ArrowLeft");
      await app.until(
        async () => (await chatResizeHandle.getAttribute("aria-valuenow")) === "432",
        "ArrowLeft widens docked Chat by 32px",
      );
      await page.keyboard.press("ArrowRight");
      await app.until(
        async () => (await chatResizeHandle.getAttribute("aria-valuenow")) === "400",
        "ArrowRight narrows docked Chat back to 400px",
      );
      await page.keyboard.press("Home");
      await app.until(
        async () => (await chatResizeHandle.getAttribute("aria-valuenow")) === "320",
        "Home narrows docked Chat to 320px",
      );
      await page.keyboard.press("End");
      await app.until(
        async () => (await chatResizeHandle.getAttribute("aria-valuenow")) === "660",
        "End widens docked Chat to maxW (660px)",
      );
      await chatResizeHandle.dblclick();
      await app.until(
        async () => (await chatResizeHandle.getAttribute("aria-valuenow")) === "400",
        "double-click returns wide docked Chat to compact 400px preset",
      );
      await chatResizeHandle.dblclick();
      await app.until(
        async () => (await chatResizeHandle.getAttribute("aria-valuenow")) === "540",
        "second double-click expands docked Chat to 540px wide preset",
      );
      await chatResizeHandle.dblclick();
      await app.until(
        async () => (await chatResizeHandle.getAttribute("aria-valuenow")) === "400",
        "third double-click restores compact 400px preset",
      );

      // Float <-> Dock toggle keeps focus on the toggle button, and opened steps open, across mode swap.
      const dockToggle = page.locator("[data-chat-dock-toggle]");
      await trailToggle.click();
      await readStep.waitFor();
      await dockToggle.click();
      await app.until(
        async () => (await chatPanel.getAttribute("data-chat-mode")) === "floating",
        "Float chat over map switches to floating presentation",
      );
      await app.until(
        async () => (await page.locator("[data-chat-dock-toggle]:focus").count()) === 1,
        "focus stays on dock/float toggle after floating",
      );
      check(await readStep.isVisible(), "a reply's opened steps stay open when Chat floats");
      const floatInput = chatPanel.locator("[data-chat-input]");
      await floatInput.fill("Line 1\nLine 2\nLine 3\nLine 4\nLine 5");
      const floatInputBox = await floatInput.boundingBox();
      check(
        floatInputBox !== null && floatInputBox.height >= 64,
        `floating Chat composer grows for a 5-line draft (got ${floatInputBox?.height ?? 0}px)`,
      );
      await floatInput.fill("");
      const [floatAsideBox, floatMainBox, floatChatBox] = await Promise.all([
        page.locator("aside").boundingBox(),
        page.locator("main").boundingBox(),
        chatPanel.boundingBox(),
      ]);
      check(
        floatAsideBox !== null &&
          floatMainBox !== null &&
          Math.abs(floatMainBox.width - (1440 - floatAsideBox.width)) <= 2,
        "floating Chat gives full map width back to <main>",
      );

      // Keyboard arrow navigation on the map keeps focused cards clear of floating Chat.
      await card(page, "skill:alpha").focus();
      for (let i = 0; i < 4; i += 1) await page.keyboard.press("ArrowRight");
      await page.waitForTimeout(100);
      const focusedMapBox = await page.locator("main :focus").boundingBox();
      check(
        focusedMapBox !== null && floatChatBox !== null && !overlaps(focusedMapBox, floatChatBox),
        "keyboard-focused map card stays clear of floating Chat",
      );

      await dockToggle.click();
      await app.until(
        async () => (await chatPanel.getAttribute("data-chat-mode")) === "docked",
        "Dock chat to side re-docks right rail",
      );
      await app.until(
        async () => (await page.locator("[data-chat-dock-toggle]:focus").count()) === 1,
        "focus stays on dock/float toggle after re-docking",
      );
      check(await readStep.isVisible(), "a reply's opened steps stay open when Chat docks");
      await trailToggle.click();
      await readStep.waitFor({ state: "hidden" });

      // Widen Inspector to 760px: stays docked (760 | 360 | 320); drag to 840px: auto-floats; narrow back: re-docks.
      await page.getByRole("button", { name: "Widen panel for reading" }).click();
      await app.until(async () => {
        const box = await chatPanel.boundingBox();
        return box !== null && Math.abs(box.width - 320) <= 2;
      }, "Wide Inspector clamps docked Chat smoothly to 320px");
      const [wideMainBox, wideChatBox] = await Promise.all([
        page.locator("main").boundingBox(),
        chatPanel.boundingBox(),
      ]);
      check(
        (await chatPanel.getAttribute("data-chat-mode")) === "docked" &&
          wideMainBox !== null &&
          wideChatBox !== null &&
          Math.abs(wideMainBox.width - 360) <= 2 &&
          Math.abs(wideChatBox.width - 320) <= 2,
        `Wide Inspector holds 760 | 360 | 320 docked (${JSON.stringify({ main: wideMainBox?.width, chat: wideChatBox?.width })})`,
      );
      const panelResizeHandle = page.getByRole("separator", { name: "Resize the side panel" });
      const panelHandleBox = await panelResizeHandle.boundingBox();
      if (panelHandleBox) {
        await page.mouse.move(panelHandleBox.x + 2, panelHandleBox.y + 120);
        await page.mouse.down();
        await page.mouse.move(840, panelHandleBox.y + 120, { steps: 5 });
        await page.mouse.up();
      }
      await app.until(
        async () => (await chatPanel.getAttribute("data-chat-mode")) === "floating",
        "dragging Inspector to 840px auto-floats Chat",
      );
      check(
        (await dockToggle.count()) === 0,
        "auto-floated Chat hides dock toggle when docking cannot fit",
      );
      const draggedHandleBox = await panelResizeHandle.boundingBox();
      if (draggedHandleBox) {
        await page.mouse.move(draggedHandleBox.x + 2, draggedHandleBox.y + 120);
        await page.mouse.down();
        await page.mouse.move(420, draggedHandleBox.y + 120, { steps: 5 });
        await page.mouse.up();
      }
      await app.until(
        async () => (await chatPanel.getAttribute("data-chat-mode")) === "docked",
        "narrowing Inspector back to 420px automatically re-docks Chat",
      );

      // 1199x800 auto-floats and hides dock toggle; 1440x900 re-docks.
      await page.setViewportSize({ width: 1199, height: 800 });
      await app.until(
        async () => (await chatPanel.getAttribute("data-chat-mode")) === "floating",
        "1199x800 auto-floats Chat",
      );
      check((await dockToggle.count()) === 0, "1199x800 omits dock toggle");
      await page.setViewportSize({ width: 1440, height: 900 });
      await app.until(
        async () => (await chatPanel.getAttribute("data-chat-mode")) === "docked",
        "returning to 1440x900 re-docks Chat",
      );

      // Short desktop landscape 844x390 clears toolbar and docks toast inside left panel.
      await page.setViewportSize({ width: 844, height: 390 });
      await app.until(
        async () => (await chatPanel.getAttribute("data-chat-mode")) === "floating",
        "844x390 floats Chat",
      );
      const [shortToolbarBox, shortChatBox] = await Promise.all([
        page.locator("[data-map-toolbar]").boundingBox(),
        chatPanel.boundingBox(),
      ]);
      check(
        shortToolbarBox !== null &&
          shortChatBox !== null &&
          shortChatBox.y >= shortToolbarBox.y + shortToolbarBox.height,
        `844x390 floating Chat clears toolbar (chat.y=${shortChatBox?.y}, toolbar.bottom=${shortToolbarBox ? shortToolbarBox.y + shortToolbarBox.height : -1})`,
      );
      await chatPanel.getByRole("button", { name: "New chat" }).click();
      const shortToast = page.locator(".toast");
      await shortToast.waitFor();
      const [shortToastBox, shortPanelBox] = await Promise.all([
        shortToast.boundingBox(),
        page.locator(".panel-shell").boundingBox(),
      ]);
      check(
        (await page.locator('[data-toast-viewport][data-desktop-docked="true"]').count()) === 1 &&
          shortToastBox !== null &&
          shortPanelBox !== null &&
          shortChatBox !== null &&
          shortToolbarBox !== null &&
          shortToastBox.x + shortToastBox.width <= shortPanelBox.x + shortPanelBox.width + 2 &&
          !overlaps(shortToastBox, shortChatBox) &&
          !overlaps(shortToastBox, shortToolbarBox),
        "844x390 docks Undo toast inside left panel clear of floating Chat and toolbar",
      );
      await shortToast.getByRole("button", { name: /Undo/ }).click();
      await app.until(
        async () => (await assistantMsgs.count()) === 3,
        "Undo restores 3 chat turns",
      );
      await page.setViewportSize({ width: 1440, height: 900 });
      await app.until(
        async () => (await chatPanel.getAttribute("data-chat-mode")) === "docked",
        "1440x900 re-docks after 844x390 check",
      );

      // Docked desktop toast stays clear left of the docked Chat rail.
      await chatPanel.getByRole("button", { name: "New chat" }).click();
      const dockedToast = page.locator(".toast");
      await dockedToast.waitFor();
      const [dockedToastBox, dockedChatBox] = await Promise.all([
        dockedToast.boundingBox(),
        chatPanel.boundingBox(),
      ]);
      check(
        dockedToastBox !== null &&
          dockedChatBox !== null &&
          dockedToastBox.x + dockedToastBox.width <= dockedChatBox.x - 8,
        "docked desktop toast clears left of the docked Chat rail",
      );
      await dockedToast.getByRole("button", { name: /Undo/ }).click();
      await app.until(
        async () => (await assistantMsgs.count()) === 3,
        "Undo restores 3 turns before mobile checks",
      );

      // A highlight on a small map keeps lane names and cards clear of the controls and its bar.
      const showCards = chatFocusBar.getByRole("button", { name: "Show the highlighted cards" });
      const highlightAt = async (width: number, height: number, pillCount: number) => {
        await page.setViewportSize({ width, height });
        const reply = assistantMsgs.nth(await assistantMsgs.count());
        await chatInput.fill("open the guide and highlight alpha");
        await chatInput.press("Enter");
        await reply.getByRole("button", { name: "Copy" }).waitFor();
        await chatFocusBar.waitFor();
        await settleLayout(page);
        await checkClearOfControls(page, `Chat highlight at ${width}x${height}`, pillCount);
        await shoot(`highlight-${width}`);
      };
      const clearHighlight = async () => {
        await chatFocusBar.getByRole("button", { name: "Clear" }).click();
        await chatFocusBar.waitFor({ state: "detached" });
      };
      await highlightAt(1200, 800, 2);
      check((await showCards.count()) === 0, "no Show beside docked Chat, which covers no card");
      await clearHighlight();
      await highlightAt(844, 390, 1);
      // Chat hides every highlighted card here, so the bar offers to put it away.
      await showCards.click();
      await pill.waitFor();
      await settleLayout(page);
      await checkClearOfControls(page, "highlight shown at 844x390");
      const [shownMap, shownAlpha, shownPill] = await Promise.all([
        page.locator("main").boundingBox(),
        alphaCard.boundingBox(),
        pill.boundingBox(),
      ]);
      check(
        shownMap !== null &&
          shownAlpha !== null &&
          shownPill !== null &&
          shownAlpha.x >= shownMap.x &&
          shownAlpha.x + shownAlpha.width <= shownMap.x + shownMap.width &&
          shownAlpha.y + shownAlpha.height <= shownMap.y + shownMap.height &&
          !overlaps(shownAlpha, shownPill),
        `Show brings a highlighted card into view (${JSON.stringify([shownMap, shownAlpha, shownPill])})`,
      );
      await shoot("highlight-shown");
      await clearHighlight();
      await pill.getByRole("button", { name: /^Chat/ }).click();
      await chatPanel.waitFor();
      await page.setViewportSize({ width: 1440, height: 900 });

      // Unified mobile tabbed sheet (390x844): zero scrim/pill, pinned MobileMapNotice,
      // link-click tab switch + lossless scroll restore on both tabs, mobile toast clearance.
      await page.setViewportSize({ width: 390, height: 844 });
      await app.until(
        async () => (await chatPanel.getAttribute("data-chat-mode")) === "mobile-tab",
        "390x844 switches Chat to mobile-tab inside unified sheet",
      );
      check(
        (await page.locator("[data-chat-scrim]").count()) === 0 &&
          (await page.locator("[data-chat-pill]").count()) === 0,
        "mobile tabbed sheet renders no scrim and no floating Chat pill",
      );
      const sheetTabs = page.locator("[data-sheet-tabs]");
      const panelTab = page.locator('[data-sheet-tab="panel"]');
      const chatTab = page.locator('[data-sheet-tab="chat"]');
      const [panelTabBox, chatTabBox] = await Promise.all([
        panelTab.boundingBox(),
        chatTab.boundingBox(),
      ]);
      check(
        panelTabBox !== null &&
          chatTabBox !== null &&
          panelTabBox.height >= 44 &&
          chatTabBox.height >= 44,
        "mobile sheet tabs meet 44px touch target",
      );
      await shoot("mobile-chat");

      // Re-activate Chat highlight banner via replay chip to prove MobileMapNotice stays pinned on both tabs.
      await secondReply.locator('[data-chat-action="highlight_nodes"]').click();
      await panelTab.waitFor();
      await app.until(
        async () => (await panelTab.getAttribute("aria-selected")) === "true",
        "highlight_nodes chip on mobile switches sheet to Tab 1",
      );
      const mobileFocusBar = page.locator(".panel-shell [data-map-focus-bar]");
      await mobileFocusBar.waitFor();
      // Open SKILL.md inside alpha so <aside> has generous scrollable height at 390x844.
      await page.locator("aside a").filter({ hasText: "the skill" }).click();
      await page.locator("#file-bar").getByText("SKILL.md", { exact: true }).waitFor();
      const noticeBeforeScroll = await mobileFocusBar.boundingBox();
      await page.locator("aside").evaluate((el) => {
        (el as { scrollTop: number }).scrollTop = 140;
      });
      await page.waitForTimeout(50);
      const [asideScrolledTop, noticeAfterScroll] = await Promise.all([
        page.locator("aside").evaluate((el) => (el as { scrollTop: number }).scrollTop),
        mobileFocusBar.boundingBox(),
      ]);
      check(
        asideScrolledTop > 40 &&
          noticeBeforeScroll !== null &&
          noticeAfterScroll !== null &&
          Math.abs(noticeBeforeScroll.y - noticeAfterScroll.y) <= 1,
        `MobileMapNotice stays pinned while scrolling Tab 1 (scrollTop=${asideScrolledTop})`,
      );

      // Switch to Chat tab: MobileMapNotice stays pinned, and scrolling Chat preserves scroll across tab switches.
      await chatTab.click();
      await chatPanel.waitFor();
      const noticeOnChat = await mobileFocusBar.boundingBox();
      check(
        noticeOnChat !== null &&
          noticeBeforeScroll !== null &&
          Math.abs(noticeOnChat.y - noticeBeforeScroll.y) <= 1,
        "MobileMapNotice stays pinned when switching to mobile Chat tab",
      );
      const chatScrollAfter = await chatPanel.locator("[data-chat-body]").evaluate((el) => {
        const node = el as { scrollTop: number; scrollHeight: number; clientHeight: number };
        node.scrollTop = Math.min(80, Math.max(0, node.scrollHeight - node.clientHeight));
        return node.scrollTop;
      });
      await page.waitForTimeout(50);
      // Switch back to Tab 1 (alpha): <aside> restores its exact scroll position.
      await panelTab.click();
      await page.locator("aside").waitFor();
      const restoredAsideTop = await page
        .locator("aside")
        .evaluate((el) => (el as { scrollTop: number }).scrollTop);
      check(
        Math.abs(restoredAsideTop - asideScrolledTop) <= 2,
        `Tab 1 restores aside scrollTop across Chat tab switch (${restoredAsideTop} vs ${asideScrolledTop})`,
      );
      // Switch back to Chat tab: [data-chat-body] restores its exact scroll position.
      await chatTab.click();
      await chatPanel.waitFor();
      const restoredChatTop = await chatPanel
        .locator("[data-chat-body]")
        .evaluate((el) => (el as { scrollTop: number }).scrollTop);
      check(
        Math.abs(restoredChatTop - chatScrollAfter) <= 2,
        `Chat tab restores scrollTop across Tab 1 switch (${restoredChatTop} vs ${chatScrollAfter})`,
      );

      // Clicking a path link in mobile Chat switches to Tab 1 (alpha / guide.md).
      await firstReply.locator("a[data-path-link]").click();
      await app.until(
        async () => (await panelTab.getAttribute("aria-selected")) === "true",
        "clicking inline path link in mobile Chat switches to Tab 1",
      );
      await page.locator("#file-bar").getByText("guide.md", { exact: true }).waitFor();
      await mobileFocusBar.getByRole("button", { name: "Clear" }).click();
      await app.until(
        async () =>
          (await page
            .locator('.panel-shell .fold[data-open="true"] [data-map-focus-bar]')
            .count()) === 0,
        "mobile MapFocusBar closes on Clear",
      );
      await shoot("mobile-inspector");

      // Mobile toast docks inside .panel-shell clear of map toolbar and Chat composer.
      await chatTab.click();
      await chatPanel.waitFor();
      await page.locator(".panel-shell").getByRole("button", { name: "New chat" }).click();
      const mobileToast = page.locator(".toast");
      await mobileToast.waitFor();
      const [mobileToastBox, mobileToolbarBox, mobileInputBox] = await Promise.all([
        mobileToast.boundingBox(),
        page.locator("[data-map-toolbar]").boundingBox(),
        chatInput.boundingBox(),
      ]);
      check(
        mobileToastBox !== null &&
          mobileToolbarBox !== null &&
          mobileInputBox !== null &&
          !overlaps(mobileToastBox, mobileToolbarBox) &&
          !overlaps(mobileToastBox, mobileInputBox) &&
          mobileToastBox.y >= mobileInputBox.y + mobileInputBox.height - 1,
        "mobile New chat toast docks below Chat composer inside sheet, clear of toolbar",
      );
      await mobileToast.getByRole("button", { name: /Undo/ }).click();
      await app.until(
        async () => (await assistantMsgs.count()) >= 3,
        "mobile Undo restores conversation",
      );

      // Streaming & unread indicator on mobile Chat tab while viewing Tab 1 (also seeds a live
      // server session for the Close chat DELETE check below).
      await chatInput.fill("where is the guide?");
      await chatInput.press("Enter");
      await panelTab.click();
      await page.locator('[data-sheet-chat-indicator="streaming"]').waitFor();
      await page.locator('[data-sheet-chat-indicator="unread"]').waitFor();
      await chatTab.click();
      await app.until(
        async () => (await page.locator("[data-sheet-chat-indicator]").count()) === 0,
        "opening mobile Chat tab clears unread indicator",
      );

      // 320x640 has zero overflow and 44px sheet header targets.
      const sideways = (locator: Locator) =>
        locator.evaluate((element) => {
          const box = element as { scrollWidth: number; clientWidth: number };
          return box.scrollWidth - box.clientWidth;
        });
      await page.setViewportSize({ width: 320, height: 640 });
      const narrow320 = {
        page: await sideways(page.locator("html")),
        tabs: await sideways(sheetTabs),
      };
      check(
        narrow320.page === 0 && narrow320.tabs === 0,
        `320x640 mobile sheet has zero overflow (${JSON.stringify(narrow320)})`,
      );

      // 667x375 short mobile landscape: tapping Chat tab auto-expands sheet with clear global pill and body >= 150px.
      await page.setViewportSize({ width: 667, height: 375 });
      await panelTab.click();
      await page.locator("aside").waitFor();
      if ((await page.locator(".panel-shell").getAttribute("data-expanded")) === "true") {
        await page.locator("[data-sheet-toggle]").click();
      }
      await chatTab.click();
      await chatPanel.waitFor();
      await app.until(
        async () => (await page.locator(".panel-shell").getAttribute("data-expanded")) === "true",
        "667x375 tapping Chat tab auto-expands mobile sheet",
      );
      const [landGlobalBox, landSheetBox, landBodyBox] = await Promise.all([
        page.locator('[data-map-pill="global"]').boundingBox(),
        page.locator(".panel-shell").boundingBox(),
        chatPanel.locator("[data-chat-body]").boundingBox(),
      ]);
      check(
        landGlobalBox !== null &&
          landSheetBox !== null &&
          landBodyBox !== null &&
          !overlaps(landGlobalBox, landSheetBox) &&
          landBodyBox.height >= 150 &&
          (await sideways(page.locator("html"))) === 0,
        `667x375 short mobile landscape keeps global pill clear and body >= 150px (bodyH=${landBodyBox?.height})`,
      );
      // Collapsing the auto-expanded landscape sheet still gives the map room back.
      await page.locator("[data-sheet-toggle]").click();
      await app.until(
        async () =>
          (await page.locator(".panel-shell").getAttribute("data-expanded")) === "false" &&
          (await page.locator("[data-sheet-toggle]").getAttribute("aria-expanded")) === "false",
        "667x375 Show more of the map collapses the auto-expanded chat sheet",
      );
      const collapsedLandMainBox = await page.locator("main").boundingBox();
      check(
        collapsedLandMainBox !== null && collapsedLandMainBox.height >= 150,
        `667x375 collapsed chat sheet gives the map >= 150px (got ${collapsedLandMainBox?.height})`,
      );
      // So does a chip that points at the map, with a card open behind Chat.
      await secondReply.locator('[data-chat-action="highlight_nodes"]').click();
      await app.until(
        async () =>
          (await panelTab.getAttribute("aria-selected")) === "true" &&
          (await page.locator(".panel-shell").getAttribute("data-expanded")) === "false",
        "667x375 highlight chip gives the map its room",
      );
      await mobileFocusBar.getByRole("button", { name: "Clear" }).click();
      await chatTab.click();
      await chatPanel.waitFor();

      // Mobile 390px at 200% text has zero sideways overflow in the chat panel and sheet tabs.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.addStyleTag({ content: "html { font-size: 32px !important; }" });
      const modelMeta = chatPanel.locator("[data-chat-role='assistant'] .tabular-nums").first();
      const stepsToggle = chatPanel
        .locator("[data-chat-role='assistant'] button[aria-expanded]")
        .first();
      await app.until(
        async () =>
          (await computed(modelMeta, "font-size")) === "24px" &&
          (await computed(stepsToggle, "font-size")) === "24px",
        "200% text scaling to settle across the chat panel",
      );
      const overflow = {
        page: await sideways(page.locator("html")),
        body: await sideways(chatPanel.locator("[data-chat-body]")),
        tabs: await sideways(sheetTabs),
      };
      check(
        overflow.page === 0 && overflow.body === 0 && overflow.tabs === 0,
        `no sideways scroll at 390px and 200% text (${JSON.stringify(overflow)})`,
      );
      await shoot("narrow");
      await page.addStyleTag({ content: "html { font-size: 16px !important; }" });
      await page.setViewportSize({ width: 1440, height: 900 });

      // Close chat (X) deletes the server session and clears messages.
      const deletesBeforeClose = deletes;
      await chatPanel.getByRole("button", { name: "Close chat" }).click();
      await chatPanel.waitFor({ state: "detached" });
      await app.until(
        async () => deletes > deletesBeforeClose,
        "Close chat to DELETE the server session",
      );
      await page.locator(CHAT_TOGGLE).click();
      await chatPanel.waitFor();
      check((await assistantMsgs.count()) === 0, "Close chat clears prior messages");
      check(
        await chatPanel
          .getByRole("button", { name: "Explain the findings on alpha and how to fix them" })
          .isVisible(),
        "an empty chat starts from the open card and its findings",
      );
      check(
        (await chatPanel.getByRole("button", { name: "Minimize chat" }).count()) === 0,
        "empty chat omits Minimize button",
      );
      await chatInput.fill("keep this unsent draft");
      await chatPanel.getByRole("button", { name: "Minimize chat" }).click();
      await pill.waitFor();
      await page.keyboard.press("Control+k");
      await dialog.waitFor();
      await page.keyboard.type("?");
      await page.keyboard.press("Enter");
      await dialog.waitFor({ state: "detached" });
      await chatPanel.waitFor();
      check(
        (await chatInput.inputValue()) === "keep this unsent draft",
        "Ctrl+K ? Enter preserves minimized unsent draft",
      );
      await chatPanel.getByRole("button", { name: "Close chat" }).click();
      await chatPanel.waitFor({ state: "detached" });

      // Search palette handoff rules: 5+ words keeps lexical hits first + Ask below; zero-match
      // multi-word and trailing ? select Ask at top; Shift+Enter hands straight into Chat.
      await page.keyboard.press("Control+k");
      await dialog.waitFor();
      await page.keyboard.type("first then follow the guide");
      await dialog.getByRole("group", { name: /^Inside files/ }).waitFor();
      await dialog.getByRole("group", { name: /^Ask (?:Claude|in Chat)$/ }).waitFor();
      const allOptions5 = dialog.getByRole("option");
      check(
        (await allOptions5.first().getAttribute("aria-selected")) === "true" &&
          !/^Ask (?:Claude|in Chat)/.test(await textOf(allOptions5.first())),
        "5+ words with hits keeps lexical result selected first",
      );
      check(
        /^Ask (?:Claude|in Chat):/.test(await textOf(allOptions5.last())),
        "5+ words with hits appends Ask Claude below",
      );
      await paletteInput.fill("missing words nowhere here");
      const askOption = dialog.getByRole("option", { name: /^Ask (?:Claude|in Chat):/ });
      await askOption.waitFor();
      check(
        (await askOption.getAttribute("aria-selected")) === "true",
        "zero-match multi-word query auto-selects Ask Claude",
      );
      await paletteInput.fill("alpha");
      await dialog.getByRole("option", { name: /alpha/ }).first().waitFor();
      await page.keyboard.press("Shift+Enter");
      await dialog.waitFor({ state: "detached" });
      await chatPanel.waitFor();
      await assistantMsgs.first().getByRole("button", { name: "Copy" }).waitFor();

      // Asking a new question from Ctrl+K while Chat is minimized starts a fresh chat.
      await chatPanel.getByRole("button", { name: "Minimize chat" }).click();
      await pill.waitFor();
      const deletesBeforePaletteFresh = deletes;
      await page.keyboard.press("Control+k");
      await dialog.waitFor();
      await page.keyboard.type("?where is the guide?");
      await page.keyboard.press("Enter");
      await dialog.waitFor({ state: "detached" });
      await chatPanel.waitFor();
      await assistantMsgs.first().getByRole("button", { name: "Copy" }).waitFor();
      await app.until(
        async () => deletes > deletesBeforePaletteFresh,
        "Ctrl+K while minimized to DELETE the prior session",
      );
      check(
        (await assistantMsgs.count()) === 1,
        "Ctrl+K while minimized starts a fresh chat instead of appending",
      );

      // New chat resets messages inside the open panel.
      await chatPanel.getByRole("button", { name: "New chat" }).click();
      check((await assistantMsgs.count()) === 0, "New chat clears messages");

      // A tool call that reaches outside ~/.agents stops the chat cleanly.
      await chatInput.fill("look outside the folder");
      await chatInput.press("Enter");
      const alert = chatPanel.getByRole("alert");
      await alert.waitFor();
      check((await textOf(alert)).includes("outside ~/.agents"), "outside guard explained");

      // Minimized, the failure stays named on the pill and marked on the toolbar.
      await chatPanel.getByRole("button", { name: "Minimize chat" }).click();
      const failedPill = pill.getByRole("button", { name: "Chat · Failed" });
      await failedPill.waitFor();
      const toolbarDot = page.locator("[data-chat-toolbar-dot]");
      check(
        (await computed(toolbarDot, "background-color")) ===
          (await tokenColor(page, "--color-signal-error")),
        "the toolbar's Chat button marks the failed reply in red",
      );
      await failedPill.click();
      await chatPanel.waitFor();

      // Stop kills a slow Claude process cleanly.
      const pidFile = path.join(app.fixture.home, "fake-claude-pids.txt");
      const pids = async () => (await fs.readFile(pidFile, "utf8")).trim().split("\n").map(Number);
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const before = (await pids()).length;
      await chatInput.fill("a slow question");
      await chatInput.press("Enter");
      await app.until(async () => (await pids()).length > before, "the slow Claude to start");
      const slow = (await pids()).at(-1) ?? 0;
      await shoot("running");
      await chatPanel.getByRole("button", { name: "Stop", exact: true }).click();
      await chatPanel.getByText("Stopped.", { exact: true }).waitFor();
      await app.until(async () => !alive(slow), "the slow Claude to be killed");
      await chatInput.press("ArrowUp");
      check(
        (await chatInput.inputValue()) === "a slow question",
        "ArrowUp in an empty composer brings back the last question",
      );

      // Sending a new question from Ctrl+K while a reply is streaming cancels the first cleanly.
      await chatInput.fill("a slow question");
      await chatInput.press("Enter");
      await chatPanel.locator("[data-chat-timer]").waitFor();
      await page.keyboard.press("Control+k");
      await dialog.waitFor();
      await page.keyboard.type("?where is the guide?");
      await page.keyboard.press("Enter");
      await dialog.waitFor({ state: "detached" });
      await assistantMsgs.last().getByRole("button", { name: "Copy" }).waitFor();
      check(
        (await chatPanel.locator('[data-chat-state="streaming"]').count()) === 0,
        "superseding a streaming reply from search leaves no stuck streaming message",
      );
      check(
        (await textOf(assistantMsgs.last())).includes("Read alpha first"),
        "superseding reply receives its own clean answer",
      );

      // Docked Chat width persists across a full page reload.
      const persistHandle = page.getByRole("separator", { name: "Resize chat width" });
      await persistHandle.dblclick();
      await app.until(
        async () => (await persistHandle.getAttribute("aria-valuenow")) === "540",
        "docked Chat widens to 540px before reload",
      );
      await page.reload();
      await card(page, "skill:alpha").waitFor();
      await page.locator(CHAT_TOGGLE).click();
      await chatPanel.waitFor();
      check(
        (await chatPanel.getAttribute("data-chat-mode")) === "docked" &&
          (await page
            .getByRole("separator", { name: "Resize chat width" })
            .getAttribute("aria-valuenow")) === "540",
        "docked Chat mode and 540px width persist across reload",
      );

      // Chat opens and closes over the map without taking the app down: after shrinking from the
      // rail, on a fresh load where it does not fit beside the map, and when the owner floats it.
      const closeFloating = async (phase: string) => {
        await app.until(
          async () => (await chatPanel.getAttribute("data-chat-mode")) === "floating",
          `Chat to float ${phase}`,
        );
        await chatPanel.getByRole("button", { name: "Close chat" }).click();
        await chatPanel.waitFor({ state: "detached" });
        check(await card(page, "skill:alpha").isVisible(), `the map after closing Chat ${phase}`);
      };
      const openFresh = async () => {
        await page.reload();
        await card(page, "skill:alpha").waitFor();
        await page.locator(CHAT_TOGGLE).click();
      };
      await page.setViewportSize({ width: 844, height: 390 });
      await closeFloating("shrunk to 844x390");
      await openFresh();
      await closeFloating("on a fresh load at 844x390");
      await page.setViewportSize({ width: 1440, height: 900 });
      await openFresh();
      await dockToggle.click();
      await app.until(
        async () => (await chatPanel.getAttribute("data-chat-mode")) === "floating",
        "the owner to float Chat",
      );
      await openFresh();
      await closeFloating("on a fresh load at 1440x900");

      const errors = app.log
        .slice(logFrom)
        .split("\n")
        .filter((line) => / error /.test(line) && !/ error ask-outside /.test(line));
      check(errors.length === 0, `no errors in the log\n${errors.join("\n")}`);
    },
  },
  {
    // The code of Details, Search and Chat loads after the map, so each can be asked for too early.
    name: "early-open",
    isolated: async (app) => {
      await app.start();
    },
    run: async (page, app) => {
      const code = (panel: string) => `**/assets/${panel}-*.js`;
      const hold = async (panel: string) => {
        const { promise: arrived, resolve: arrive } = Promise.withResolvers<void>();
        await page.route(code(panel), async (route) => {
          await arrived;
          await route.continue();
        });
        return arrive;
      };
      const detailsArrive = await hold("Inspector");
      const searchArrives = await hold("CommandPalette");
      const chatArrives = await hold("ChatPanel");
      await page.reload();

      // The summary stays in place until the details can replace it.
      await card(page, "skill:alpha").click();
      await page.locator('aside[aria-label="Audit summary"][aria-busy="true"]').waitFor();
      check(await page.locator("#summary-title").isVisible(), "the summary while the details load");
      detailsArrive();
      await page.getByRole("region", { name: /alpha$/ }).waitFor();

      // Text waits for the parser its nested frontmatter needs, so its fields never push it down.
      const aside = page.locator("aside");
      const heading = (name: string) => aside.locator(".prose").getByRole("heading", { name });
      const fieldsArrive = await hold("frontmatterYaml");
      await card(page, "skill:gamma-skill").click();
      await aside.getByText("Opening gamma-skill…").waitFor();
      check(await heading("Alpha").isVisible(), "the last text while the next one waits");
      fieldsArrive();
      await heading("Gamma").waitFor();
      check(
        await aside.getByRole("group", { name: "Frontmatter" }).getByText("fixture").isVisible(),
        "nested frontmatter fields together with their text",
      );
      await card(page, "skill:alpha").click();
      await page.getByRole("region", { name: /alpha$/ }).waitFor();

      // Escape dismisses a loading panel without touching Details behind it.
      await page.keyboard.press("Control+k");
      await page.keyboard.press("Escape");
      check(
        await page.getByRole("region", { name: /alpha$/ }).isVisible(),
        "Details stays open after Esc on loading Search",
      );
      await page.keyboard.press("Control+i");
      await page.keyboard.press("Escape");
      await page.locator(`${CHAT_TOGGLE}:focus`).waitFor();
      check(
        await page.getByRole("region", { name: /alpha$/ }).isVisible(),
        "Details stays open after Esc on loading Chat",
      );
      await card(page, "skill:alpha").focus();

      // Letters typed meanwhile reach the panel with backward selection intact instead of shortcuts.
      await page.keyboard.press("Control+k");
      await page.keyboard.type("beta");
      await page.keyboard.press("Shift+ArrowLeft");
      await page.keyboard.press("Shift+ArrowLeft");
      searchArrives();
      const search = page.locator("[data-palette-input]:focus");
      await search.waitFor();
      await page.keyboard.press("Shift+ArrowLeft");
      await page.keyboard.type("X");
      check(
        (await search.inputValue()) === "bX",
        "Search preserves early text and backward selection",
      );
      await search.fill("gamma-skill");
      const dialog = page.getByRole("dialog", { name: "Search" });
      await dialog
        .getByRole("option", { name: /gamma-skill/ })
        .first()
        .waitFor();
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      await page.locator('[data-card-main="skill:alpha"]:focus').waitFor();

      // Cold Chat keeps multiple quotes added before its code arrives.
      await aside.getByText("2026-11-02").click({ clickCount: 3 });
      await page.keyboard.press("Control+i");
      await aside.getByText("The app's own").click({ clickCount: 3 });
      await page.keyboard.press("Control+i");
      chatArrives();
      const composer = page.locator("[data-chat-input]:focus");
      await composer.waitFor();
      const quotedDraft = await composer.inputValue();
      check(
        quotedDraft.includes("2026-11-02") && quotedDraft.includes("The app's own"),
        `Chat preserves both cold quotes (got ${JSON.stringify(quotedDraft)})`,
      );

      // Code that does not load is told once, and the next try opens the panel.
      await page.unroute(code("ChatPanel"));
      await page.route(code("ChatPanel"), async (route) => {
        await route.abort();
      });
      await page.setViewportSize({ width: 390, height: 844 });
      const tabsArrive = await hold("MobileSheetHeader");
      await page.reload();
      const topBefore = (await aside.boundingBox())?.y;
      tabsArrive();
      const chatTab = page.getByRole("tab", { name: "Chat" });
      await chatTab.waitFor();
      const topAfter = (await aside.boundingBox())?.y;
      check(
        topBefore !== undefined && topBefore === topAfter,
        `the panel holds still as its tab bar arrives (${topBefore} to ${topAfter})`,
      );
      await chatTab.click();
      await page.locator('[data-sheet-tab="panel"]:focus').waitFor();
      const notices = page.locator(".toast").filter({ hasText: "Chat did not open" });
      await notices.waitFor();
      await app.until(
        async () => /error browser operation="load-panel"/.test(app.log),
        "the failure to reach the server log",
      );
      check((await notices.count()) === 1, "one notice for one failure");
      await page.unroute(code("ChatPanel"));
      await chatTab.click();
      await composer.waitFor();
    },
  },
  {
    name: "setup-ledger",
    isolated: async (app) => {
      await app.start();
    },
    run: async (page, app, shoot) => {
      await card(page, "skill:alpha").waitFor();
      const atlas = await app.atlas();
      const idOf = (rule: string, nodeId: string, file?: string) =>
        atlas.findings.find(
          (finding) =>
            finding.rule === rule &&
            finding.nodeId === nodeId &&
            (file === undefined || finding.file === file),
        )?.id ?? "";
      const focusOn = async (id: string, what: string) => {
        await app.until(async () => (await focusedStop(page)) === id, what);
      };
      const lane = (id: string) => page.locator(`[data-ledger-lane="${id}"]`);
      const laneHeader = (id: string) => page.locator(`[data-finding-group-toggle="lane:${id}"]`);
      const row = (id: string) =>
        page.locator("li[data-finding-row]").filter({
          has: page.locator(`[data-finding-open="${id}"]`),
        });
      const names = (locator: Locator, attribute: string) =>
        locator.evaluateAll(
          (elements, name) =>
            elements.map((element) =>
              (
                element as unknown as { getAttribute: (name: string) => string | null }
              ).getAttribute(name),
            ),
          attribute,
        );
      const openLanes = async () =>
        (
          await names(
            page.locator('[data-finding-group-toggle][aria-expanded="true"]'),
            "data-finding-group-toggle",
          )
        ).join(",");

      // Lanes run in map order. With many findings open, only the first lane with an error starts open.
      check(
        (await names(page.locator("[data-ledger-lane]"), "data-ledger-lane")).join(",") ===
          "provider,doc,note,skill,mcp,tool",
        "the summary lists the map's lanes in the map's order",
      );
      check((await openLanes()) === "lane:provider", "only the first lane with an error is open");
      check(
        (await lane("skill").locator("[data-finding-open]").count()) === 0,
        "rows in a folded lane are no focus stops",
      );
      const labels = await names(page.locator("[data-finding-group-toggle]"), "aria-label");
      check(
        labels.join(" | ").replaceAll("\u00a0", " ") ===
          [
            "Providers: Claude Code, Codex, 1 error, 1 note",
            "Instructions (4), 3 errors",
            "Skills (4), 1 error, 7 warnings, 3 notes",
            "MCP servers (2), 1 note",
          ].join(" | "),
        `lane headers name their counts (${labels.join(" | ")})`,
      );
      for (const id of ["note", "tool"]) {
        check(
          (await lane(id).getByText("Nothing open").count()) === 1 &&
            (await lane(id).locator("button").count()) === 0,
          `the ${id} lane is a quiet line with a tick`,
        );
      }
      check(
        (await page.locator("aside").getByText("Note files").count()) === 1,
        "the lane of note files is not called Notes, which is a severity",
      );
      for (const theme of ["light", "dark"] as const) {
        await setTheme(page, theme);
        await shoot(`busy-${theme}`);
      }

      // An open lane puts each finding under its item, worst item first.
      await laneHeader("skill").click();
      await lane("skill").locator("[data-finding-open]").first().waitFor();
      check(
        (await names(lane("skill").locator("[data-ledger-item]"), "data-ledger-item")).join(",") ===
          "skill:alpha,skill:beta,skill:delta,skill:gamma-skill",
        "each skill with findings appears once",
      );
      const alphaRows = lane("skill").getByRole("list", { name: "alpha", exact: true });
      check(
        (await names(alphaRows.locator(":scope > li"), "data-severity")).join(",") ===
          "error,warning,warning,info,info",
        "an item's findings run errors, warnings, then notes",
      );
      const linkRow = (await alphaRows.locator(":scope > li").nth(1).innerText()).replaceAll(
        "\n",
        "",
      );
      check(
        linkRow.includes("Link target does not exist") &&
          linkRow.includes("references/missing.md") &&
          linkRow.includes(":11"),
        `a row shows its title, target and line (${JSON.stringify(linkRow)})`,
      );
      await settled(app, lane("skill"));
      await shoot("skills-dark");
      await setTheme(page, "light");
      await shoot("skills-light");
      await measureContrast(
        alphaRows.locator("[data-finding-open] > span > span").nth(1),
        "a row's target",
        4.5,
      );

      // One item's findings can be copied on their own.
      const copied = await copyWith(
        app,
        page.locator("aside"),
        "Copy delta for chat (2\u00a0findings)",
      );
      check(
        copied.includes("scripts/unused.py") && !copied.includes("references/missing.md"),
        "copying an item copies only its findings",
      );

      // An item's name previews it on the map, and opens it. Closing it leads back to the name.
      const betaName = page.locator('[data-ledger-item="skill:beta"]');
      await betaName.hover();
      await page.locator('.atlas-card[data-dim="true"]').first().waitFor();
      check(
        (await card(page, "skill:beta")
          .locator("xpath=ancestor-or-self::*[@data-dim]")
          .first()
          .getAttribute("data-dim")) === "false",
        "hovering an item's name lights its card",
      );
      await betaName.click();
      await page.getByRole("region", { name: /beta$/ }).waitFor();
      await page.keyboard.press("Escape");
      await page.locator('[data-ledger-item="skill:beta"]:focus').waitFor();

      // Opening a finding and pressing Escape keeps the lanes as they were and returns focus.
      const missing = (node: string) => idOf("claude-link-missing", node);
      await page.locator(`[data-finding-open="${missing("skill:beta")}"]`).click();
      await page.locator("aside #inspector-title").waitFor();
      await page.keyboard.press("Escape");
      await page.locator("aside #inspector-title").waitFor({ state: "detached" });
      await focusOn(missing("skill:beta"), "return focus lands back on the row");
      check(
        (await openLanes()) === "lane:provider,lane:skill",
        "open lanes stay open after inspecting a finding",
      );

      // A header folds with the keyboard too, and a reload starts over.
      await laneHeader("skill").press("Enter");
      await app.until(async () => (await openLanes()) === "lane:provider", "Enter to fold a lane");
      await laneHeader("doc").press("Enter");
      await app.until(
        async () => (await openLanes()) === "lane:provider,lane:doc",
        "Enter to open a lane",
      );
      await page.reload();
      await card(page, "skill:alpha").waitFor();
      check((await openLanes()) === "lane:provider", "reloading starts with one open lane again");

      // A severity filter hides rows. A lane it empties goes quiet, with no tick it has not earned.
      const filterGroup = page.getByRole("group", { name: "Show findings of" });
      await filterGroup.getByRole("button", { name: /^Warnings/ }).click();
      await openLane(page, "skill");
      check(
        (await page.locator('[data-finding-row]:not([data-severity="warning"])').count()) === 0 &&
          (await page.locator("[data-finding-row]").count()) === 7,
        "the Warnings filter shows only warnings",
      );
      check(
        (await lane("doc").locator("button").count()) === 0 &&
          (await lane("doc").getByText("Nothing open").count()) === 0,
        "a lane with only hidden findings has no header button and no tick",
      );
      await filterGroup.getByRole("button", { name: /^All/ }).click();

      // Dismissing steps focus to the next row, on to the next item, then to the next lane.
      const dismiss = (id: string) => row(id).getByRole("button", { name: /^Dismiss: / });
      await openLane(page, "skill");
      check(
        (await dismiss(missing("skill:delta")).getAttribute("aria-label"))?.startsWith(
          "Dismiss: Not linked into Claude Code: ",
        ) === true &&
          (await dismiss(missing("skill:delta")).getAttribute("aria-label"))?.endsWith(
            ", delta",
          ) === true,
        "a row's Dismiss button keeps the full name",
      );
      const orphan = idOf("unreferenced-file", "skill:alpha", "references/orphan.md");
      const tool = idOf("unreferenced-file", "skill:alpha", "scripts/tool.ps1");
      await dismiss(orphan).click();
      await focusOn(tool, "focus on the next row of the item");
      await dismiss(tool).click();
      await focusOn(missing("skill:beta"), "focus on the next item's first row");
      const gammaLast = missing("skill:gamma-skill");
      await dismiss(gammaLast).click();
      await focusOn("lane:mcp", "focus on the next lane's header");
      check(
        (await openLanes()) === "lane:provider,lane:skill",
        "dismissing leaves every lane as it stood",
      );

      // Dismissed findings come back into their own item, marked hollow, behind one switch.
      const dismissedSwitch = page.getByRole("switch", { name: "Show dismissed (3)", exact: true });
      check(
        (await dismissedSwitch.getAttribute("aria-checked")) === "false" &&
          (await page.locator("[data-finding-dismissed]").count()) === 0,
        "dismissed findings start hidden",
      );
      await dismissedSwitch.click();
      check(
        (await dismissedSwitch.getAttribute("aria-checked")) === "true" &&
          (await names(alphaRows.locator("[data-finding-open]"), "data-finding-open"))
            .slice(-2)
            .join(",") === [orphan, tool].join(","),
        "dismissed findings show last under their item",
      );
      check(
        (await laneHeader("skill").getAttribute("aria-label"))?.replaceAll("\u00a0", " ") ===
          "Skills (4), 1 error, 6 warnings, 1 note, 3 dismissed",
        "a lane counts its dismissed findings apart",
      );
      const openCopy = await copyWith(
        app,
        page.locator("aside"),
        "Copy alpha for chat (3\u00a0findings)",
      );
      check(!openCopy.includes("references/orphan.md"), "dismissed findings stay out of the copy");
      for (const theme of ["light", "dark"] as const) {
        await setTheme(page, theme);
        await settled(app, row(orphan));
        await shoot(`dismissed-${theme}`);
      }
      await measureContrast(
        row(orphan).locator("[data-finding-open] > span > span").first(),
        "a dismissed row's title",
        4.5,
      );

      // Bringing one back moves on to the next dismissed row. The last goes with the switch.
      const restore = (id: string) => row(id).getByRole("button", { name: /^Bring back: / });
      await restore(orphan).click();
      await focusOn(tool, "focus on the next dismissed row");
      await restore(tool).click();
      await focusOn(gammaLast, "focus on the last dismissed row");
      await restore(gammaLast).click();
      await page.getByRole("switch").waitFor({ state: "detached" });
      await focusOn(gammaLast, "focus stays on the row brought back");

      // On a phone the scoped Copy button sits in the summary filter bar, not the sheet header, and every control is 44 px.
      await page.setViewportSize({ width: 390, height: 844 });
      const aside = page.locator("aside");
      await aside.locator("[data-ledger-lane]").first().waitFor();
      const summaryCopy = page.locator("[data-copy-summary]");
      check(
        (await summaryCopy.count()) === 1 &&
          (await page.getByRole("button", { name: "Copy for chat", exact: true }).count()) === 0,
        "one scoped summary Copy button on a phone, none in the sheet header",
      );
      const copyBox = await summaryCopy.boundingBox();
      check((copyBox?.height ?? 0) >= 44, `summary Copy is 44 px on a phone (${copyBox?.height})`);
      await dismiss(orphan).scrollIntoViewIfNeeded();
      await dismiss(orphan).click();
      const phoneSwitch = page.getByRole("switch", { name: "Show dismissed (1)" });
      for (const [name, target] of [
        ["lane header", laneHeader("skill")],
        ["item name", betaName],
        ["row", page.locator(`[data-finding-open="${tool}"]`)],
        ["row action", dismiss(tool)],
        ["dismissed switch", phoneSwitch],
      ] as const) {
        const box = await target.boundingBox();
        check((box?.height ?? 0) >= 44, `${name} is 44 px on a phone (${box?.height})`);
      }
      check(
        (await computed(dismiss(tool), "opacity")) === "1",
        "row actions show without hover on a phone",
      );
      check(
        (await phoneSwitch.getAttribute("aria-checked")) === "true" &&
          (await row(orphan)
            .getByRole("button", { name: /^Bring back: / })
            .count()) === 1,
        "the switch stays on, so a finding dismissed now stays in its place",
      );
      for (const theme of ["dark", "light"] as const) {
        await setTheme(page, theme);
        await settled(app, row(orphan));
        await shoot(`mobile-${theme}`);
      }
    },
  },
  {
    name: "ledger-edges",
    isolated: async (app) => {
      for (const name of ["one", "two"]) {
        await app.fixture.write(
          `.agents/skills/delta/references/${name}.md`,
          `# ${name}\n\nSee [this](missing.md).\n`,
        );
      }
      await app.fixture.write(
        "code/app/.claude/skills/alpha/SKILL.md",
        "---\nname: alpha\ndescription: The app's own alpha.\n---\n\nSee [this](gone.md).\n",
      );
      await fs.mkdir(app.fixture.roots.dataDir, { recursive: true });
      await fs.writeFile(
        path.join(app.fixture.roots.dataDir, "config.json"),
        JSON.stringify({
          version: 1,
          workspaces: [
            { id: "app", name: "app", path: path.join(app.fixture.home, "code", "app") },
          ],
        }),
        "utf8",
      );
      await app.start();
    },
    run: async (page, app, shoot) => {
      await card(page, "skill:alpha").waitFor();
      const atlas = await app.atlas();
      const idOf = (rule: string, nodeId: string) =>
        atlas.findings.find((finding) => finding.rule === rule && finding.nodeId === nodeId)?.id ??
        "";
      const laneHeader = (id: string) => page.locator(`[data-finding-group-toggle="lane:${id}"]`);

      // A finding dismissed in another tab folds the lane that holds focus: focus goes to its header.
      const claudeNote = page.locator(
        `[data-finding-open="${idOf("claude-only-skill", "provider:claude")}"]`,
      );
      await claudeNote.focus();
      const answer = await fetch(
        `${app.url}/api/findings/${idOf("provider-wiring", "provider:codex")}/dismissed`,
        { method: "PUT", headers: { "x-skill-atlas": "1" } },
      );
      check(answer.ok, "the dismissal from another tab");
      await app.until(
        async () => (await laneHeader("provider").getAttribute("aria-expanded")) === "false",
        "the lane to fold once its error is gone",
      );
      await app.until(
        async () => (await focusedStop(page)) === "lane:provider",
        "focus to move from the folded row to its lane's header",
      );

      // Undo with the restored row filtered out lands on the filter that hides it.
      const filterGroup = page.getByRole("group", { name: "Show findings of" });
      await openLane(page, "mcp");
      await page.getByRole("button", { name: /^Dismiss: No provider config registers it/ }).click();
      const undo = page.locator(".toast").getByRole("button", { name: /^Undo/ });
      await undo.waitFor();
      await filterGroup.getByRole("button", { name: /^Errors/ }).click();
      // Focus leaves the filter first, or the closing toast would hand it back there by itself.
      await page.locator('[data-ledger-lane="note"]').click();
      await undo.press("Enter");
      await page.locator('[aria-label="Show findings of"] [aria-pressed="true"]:focus').waitFor();
      check(
        (await page.evaluate("document.activeElement?.textContent"))
          ?.toString()
          .startsWith("Errors") === true,
        "Undo of a filtered-out finding focuses the active filter",
      );
      await filterGroup.getByRole("button", { name: /^All/ }).click();

      // Two files with the same broken link on the same line read apart.
      await openLane(page, "skill");
      const links = page
        .getByRole("list", { name: "delta", exact: true })
        .locator("li", { hasText: "Link target does not exist" });
      const sources = (await links.allInnerTexts()).map((text) => text.replaceAll("\n", ""));
      check(
        sources.length === 2 &&
          sources.some((text) => text.includes("one.md:3")) &&
          sources.some((text) => text.includes("two.md:3")),
        `rows name a source other than SKILL.md (${sources.join(" | ")})`,
      );
      await settled(app, links.first());
      await shoot("sources");

      // A lane header at 200% text moves its counts to a second line, with nothing cut off.
      await page
        .getByRole("button", { name: /^Dismiss: Nothing points to this file/ })
        .first()
        .click();
      const dismissedSwitch = page.getByRole("switch", { name: /^Show dismissed/ });
      await dismissedSwitch.click();
      const oneLine = await laneHeader("skill").boundingBox();
      check((oneLine?.height ?? 99) <= 44, `one line at normal text (${oneLine?.height})`);
      await page.setViewportSize({ width: 320, height: 844 });
      await page.addStyleTag({ content: "html { font-size: 32px !important; }" });
      await laneHeader("skill").scrollIntoViewIfNeeded();
      const cut = (await page.evaluate(`(() => {
        const aside = document.querySelector("aside");
        const right = aside.getBoundingClientRect().left + aside.clientWidth;
        const parts = aside.querySelectorAll("[data-ledger-lane] > button *, [data-ledger-lane] > div:not(.fold) *, [role=switch] *");
        return [...parts].filter((part) => {
          const box = part.getBoundingClientRect();
          return box.width > 1 && (box.right > right + 0.5 || box.left < 0);
        }).map((part) => part.outerHTML.slice(0, 80));
      })()`)) as string[];
      check(
        cut.length === 0,
        `no lane header is cut off at 320 px and 200% text (${cut.join(" ")})`,
      );
      for (const theme of ["light", "dark"] as const) {
        await setTheme(page, theme);
        await shoot(`text200-${theme}`);
      }
      await page.addStyleTag({ content: "html { font-size: 16px !important; }" });
      await page.setViewportSize({ width: 1440, height: 900 });

      // In a project, two skills of one name carry their folders.
      await page.locator("[data-workspace-menu]").click();
      await page.getByRole("menuitemradio", { name: /^app/ }).click();
      await card(page, "skill:@app/alpha").waitFor();
      await openLane(page, "skill");
      for (const [id, name] of [
        ["skill:alpha", "alpha (~/.agents/skills)"],
        ["skill:@app/alpha", "alpha (app/.claude/skills)"],
      ] as const) {
        const item = page.locator(`[data-ledger-item="${id}"]`);
        await item.waitFor();
        check((await item.getAttribute("aria-label")) === name, `${id} is named ${name}`);
        check(
          (await page
            .getByRole("button", {
              name: new RegExp(`^Copy ${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} for chat \\(`),
            })
            .count()) === 1,
          `one copy button for ${name}`,
        );
      }
      check(
        (await page.locator('[data-ledger-item="skill:beta"]').getAttribute("aria-label")) ===
          "beta",
        "a name used once stays short",
      );
      await settled(app, page.locator('[data-ledger-item="skill:@app/alpha"]'));
      await shoot("same-name");
    },
  },
  {
    name: "grouped-findings",
    isolated: async (app) => {
      await app.start();
    },
    run: async (page, app, shoot) => {
      await card(page, "skill:alpha").waitFor();
      const atlas = await app.atlas();
      const focusOn = async (id: string, what: string) => {
        await app.until(async () => (await focusedStop(page)) === id, what);
      };
      const header = (name: string) => page.getByRole("button", { name, exact: true });

      // Undoing a summary dismissal from the node's Findings tab focuses its collapsed group header.
      await openLane(page, "skill");
      await page
        .getByRole("button", {
          name: /^Dismiss: Nothing points to this file: .+, alpha, references/,
        })
        .click();
      await page.getByRole("switch", { name: "Show dismissed (1)" }).waitFor();

      // In a node's panel, its own repeated check is grouped too and starts folded.
      await card(page, "skill:alpha").click();
      await page.getByRole("tab", { name: /^Findings/ }).click();
      await page
        .getByRole("region", { name: "Notifications" })
        .locator(".toast")
        .filter({ hasText: "Nothing points to this file" })
        .getByRole("button", { name: /^Undo/ })
        .click();
      const notesHeader = header("Note: Nothing points to this file, 2 findings");
      await notesHeader.waitFor();
      await focusOn(
        "node:skill:alpha|info|unreferenced-file|Nothing points to this file",
        "undo from Inspector focuses the collapsed node group header",
      );
      const notesGroup = page.locator("li[data-finding-group]").filter({ has: notesHeader });
      check(
        (await notesHeader.getAttribute("aria-expanded")) === "false" &&
          (await notesGroup.locator("[data-finding-open]").count()) === 0,
        "a node's finding groups start folded",
      );
      await notesHeader.click();
      const notesText = await notesGroup.locator("ul").innerText();
      check(
        notesText.includes("references/orphan.md") &&
          notesText.includes("scripts/tool.ps1") &&
          !notesText.includes("Nothing points to this file"),
        `a node's grouped rows show detail and file only (${JSON.stringify(notesText)})`,
      );
      await shoot("inspector-light");
      await setTheme(page, "dark");
      await shoot("inspector-dark");
      await setTheme(page, "light");
      await notesGroup
        .getByRole("button", {
          name: /^Dismiss: Nothing points to this file: .+, alpha, references/,
        })
        .click();
      const otherNote =
        atlas.findings.find(
          (finding) => finding.rule === "unreferenced-file" && finding.file === "scripts/tool.ps1",
        )?.id ?? "";
      await focusOn(otherNote, "focus on the other note");
      await page
        .getByRole("button", { name: /^Dismiss: Nothing points to this file, alpha, scripts/ })
        .click();
      await app.until(
        async () => (await focusedStop(page)) !== null,
        "focus to step back to the errors and warnings",
      );
      await page.getByRole("button", { name: "Show 2 dismissed findings" }).click();
      const inspectorDismissedHeader = header(
        "Note: Nothing points to this file (dismissed), 2 findings",
      );
      await inspectorDismissedHeader.waitFor();
      check(
        (await inspectorDismissedHeader.getAttribute("aria-expanded")) === "false",
        "a node's dismissed finding groups start folded",
      );
      await settled(app, page.getByRole("list", { name: "Dismissed findings" }));
      await shoot("inspector-dismissed-light");
    },
  },
  {
    name: "counts-and-state",
    isolated: async (app) => {
      await fs.rm(path.join(app.fixture.home, ".agents/tools/helper.ps1"));
      await app.start();
      const initial = await app.atlas();
      const keepWarning = initial.findings.find(
        (finding) => finding.nodeId === "skill:beta" && finding.severity === "warning",
      );
      const keepNote = initial.findings.find(
        (finding) => finding.nodeId === "skill:delta" && finding.severity === "info",
      );
      check(keepWarning !== undefined && keepNote !== undefined, "fixture warning and note");
      const dismissed: Record<string, string> = {};
      for (const finding of initial.findings) {
        if (finding.id !== keepWarning?.id && finding.id !== keepNote?.id) {
          dismissed[finding.id] = "2026-12-10T00:00:00.000Z";
        }
      }
      await app.stop();
      const snapshots = path.join(app.fixture.roots.dataDir, "snapshots");
      await fs.mkdir(snapshots, { recursive: true });
      await fs.writeFile(path.join(snapshots, "old-copy"), "kept", "utf8");
      await fs.writeFile(
        path.join(app.fixture.roots.dataDir, "state.json"),
        JSON.stringify(
          {
            version: 1,
            reviews: {
              "skill:alpha": {
                reviewedAt: "2026-12-10T00:00:00.000Z",
                files: { "SKILL.md": "a".repeat(64) },
              },
            },
            revisions: { "skill:alpha": 1 },
            nextRevision: 2,
            history: { "skill:alpha": [{ review: null, revision: 0 }] },
            dismissed,
          },
          null,
          2,
        ),
        "utf8",
      );
      await app.start();
    },
    run: async (page, app, shoot) => {
      await card(page, "skill:alpha").waitFor();
      const atlas = await app.atlas();
      check(atlas.damagedCopy === null, "old v1 state file loaded without being set aside");
      const openBefore = atlas.findings.filter((finding) => !finding.dismissed);
      const dismissedBefore = atlas.findings.filter((finding) => finding.dismissed);
      check(openBefore.length === 2, "only the two kept findings remain open");
      check(dismissedBefore.length > 0, "dismissals from old state file survived");
      check(
        (await fs.readFile(
          path.join(app.fixture.roots.dataDir, "snapshots", "old-copy"),
          "utf8",
        )) === "kept",
        "unused files in data folder left alone",
      );

      await checkNoZeroCounts(page, "with warning and note open");
      const filterGroup = page.getByRole("group", { name: "Show findings of" });
      await filterGroup.getByRole("button", { name: /^Warnings 1$/ }).waitFor();
      await filterGroup.getByRole("button", { name: /^Notes 1$/ }).waitFor();
      check(
        (await filterGroup.getByRole("button", { name: /^Errors/ }).count()) === 0,
        "zero Errors filter hidden",
      );

      // Node with only dismissed findings hides its Findings tab.
      await card(page, "skill:gamma-skill").click();
      await page.getByRole("region", { name: /gamma-skill$/ }).waitFor();
      check(
        (await page.getByRole("tab", { name: /Findings|Notes/ }).count()) === 0,
        "Findings tab hidden when only dismissed findings exist",
      );
      await checkNoZeroCounts(page, "gamma-skill inspector");

      // Node with only notes labels its tab without a zero count.
      await card(page, "skill:delta").click();
      await page.getByRole("tab", { name: "Notes 1" }).waitFor();
      await checkNoZeroCounts(page, "delta inspector");
      await page.keyboard.press("Escape");

      // Active Problems highlight and Warnings filter auto-reset when their count drops to zero.
      const highlightButton = page.getByRole("button", { name: "Highlight on map" });
      await highlightButton.click();
      await page.locator('[data-filtering="true"]').waitFor();
      await filterGroup.getByRole("button", { name: /^Warnings 1$/ }).click();
      await page
        .getByRole("button", { name: /^Dismiss:/ })
        .first()
        .click();

      await page.locator('[data-filtering="false"]').waitFor();
      check(
        (await highlightButton.count()) === 0,
        "Highlight control hidden when no problems remain",
      );
      check(
        (await page.getByRole("group", { name: "Show findings of" }).count()) === 0,
        "severity filter row hidden when only one severity remains",
      );
      await page
        .getByRole("button", { name: /^Dismiss:/ })
        .first()
        .waitFor();
      await page.getByText("No errors or warnings. 1 note open.", { exact: true }).waitFor();
      await checkNoZeroCounts(page, "after last warning dismissed");
      for (const theme of ["dark", "light"] as const) {
        await setTheme(page, theme);
        await shoot(`quiet-${theme}`);
        await page.setViewportSize({ width: 390, height: 844 });
        await shoot(`quiet-mobile-${theme}`);
        await page.setViewportSize({ width: 1440, height: 900 });
      }
      await setTheme(page, "dark");

      // Dismiss the final note and verify dismissed findings stay reachable, including at 390 px.
      await page
        .getByRole("button", { name: /^Dismiss:/ })
        .first()
        .click();
      await page.getByText("No open findings.").waitFor();
      const dismissedSwitch = page.getByRole("switch", { name: /^Show dismissed \(\d+\)$/ });
      await dismissedSwitch.waitFor();
      check(
        (await page.locator("[data-ledger-lane]").count()) === 5 &&
          (await page.locator("[data-ledger-lane] button").count()) === 0 &&
          (await page.locator("[data-ledger-lane]").getByText("Nothing open").count()) === 5,
        "with nothing open, every lane is one quiet line with a tick, and the empty lane is gone",
      );
      await checkNoZeroCounts(page, "with no open findings");
      await shoot("clear-dark");

      await page.setViewportSize({ width: 390, height: 844 });
      await dismissedSwitch.scrollIntoViewIfNeeded();
      check(await dismissedSwitch.isVisible(), "the dismissed switch at 390 px");
      check(
        (await highlightButton.count()) === 0,
        "Highlight button stays hidden at 390 px when no problems remain",
      );
      await page.setViewportSize({ width: 1440, height: 900 });
    },
  },
  {
    name: "dismiss",
    isolated: async (app) => {
      await app.start();
    },
    run: async (page, app) => {
      const dismiss = page.getByRole("button", { name: /^Dismiss: Registry lists a skill/ });
      await card(page, "skill:alpha").waitFor();
      await openLane(page, "doc");
      await dismiss.click();
      await dismiss.waitFor({ state: "detached" });
      await page.keyboard.press("Control+z");
      await dismiss.waitFor();
      await dismiss.click();
      await dismiss.waitFor({ state: "detached" });
      await app.until(
        async () => (await app.atlas()).findings.some((finding) => finding.dismissed),
        "the dismissal to be stored",
      );
      await app.stop();
      await app.start();
      const kept = (await app.atlas()).findings.filter((finding) => finding.dismissed);
      check(kept.length === 1, "one dismissal after a restart");
    },
  },
  {
    name: "browser-error",
    isolated: async (app) => {
      await app.start();
    },
    run: async (page, app) => {
      await card(page, "skill:alpha").waitFor();
      await page.evaluate(() => {
        setTimeout(() => {
          throw new Error("thrown by the proof script");
        });
      });
      await app.until(
        async () => /error browser .*thrown by the proof script/.test(app.log),
        "the browser error to reach the server log",
      );
    },
  },
  {
    name: "damaged-data",
    isolated: async (app) => {
      await fs.mkdir(app.fixture.roots.dataDir, { recursive: true });
      const valid = JSON.stringify(
        {
          version: 1,
          dismissed: { "registry-stale-row:doc:REGISTRY.md": "2026-12-10T00:00:00.000Z" },
        },
        null,
        2,
      );
      await fs.writeFile(
        path.join(app.fixture.roots.dataDir, "state.json"),
        valid.slice(0, -20),
        "utf8",
      );
      await app.fixture.write(".codex/config.toml", `[broken\nkey = "${SECRETS[0]}"\n`);
      await app.start();
    },
    run: async (page, app) => {
      await page.getByRole("alert").getByText("Your saved dismissals could not be read").waitFor();
      await page.getByRole("button", { name: /^Config file could not be read/ }).waitFor();
      const folder = (await app.atlas()).damagedCopy ?? "";
      const saved = await fs.readFile(path.join(folder, "state.json"), "utf8");
      check(saved.includes('"dismissed"'), "the old dismissals in the folder set aside");
      check(/error read-saved-dismissals/.test(app.log), "the damaged data in the log");
      check(/error read-config/.test(app.log), "the unreadable config in the log");
      check(!app.log.includes(SECRETS[0] ?? ""), "no token in the log");
    },
  },
  {
    name: "preferences",
    isolated: async (app) => {
      await app.start();
    },
    run: async (page, app, shoot) => {
      const prefs = page.getByRole("dialog", { name: "Preferences" });
      const theme = page.locator('[aria-label^="Theme:"]');
      const configFile = path.join(app.fixture.roots.dataDir, "config.json");
      const disabledRules = async () => {
        const text = await fs.readFile(configFile, "utf8").catch(() => "{}");
        const config = JSON.parse(text) as { audit?: { disabledRules?: string[] } };
        return config.audit?.disabledRules ?? [];
      };
      await card(page, "skill:alpha").waitFor();

      // Ctrl+, opens it; Checks tab shows optional checks right away, a switch saves at once, Undo puts it back, Esc returns focus.
      await theme.focus();
      await page.keyboard.press("Control+,");
      await prefs.waitFor();
      await prefs.locator('[data-prefs-nav="checks"]').click();
      const toggle = prefs.locator("[data-rule-switch]").first();
      await toggle.waitFor();
      const rule = (await toggle.getAttribute("data-rule-switch")) ?? "";
      check(
        rule !== "" && (await toggle.getAttribute("aria-checked")) === "true",
        "an optional check starts on",
      );
      await toggle.scrollIntoViewIfNeeded();
      await toggle.click();
      await app.until(
        async () => (await disabledRules()).includes(rule),
        "the switch to turn the check off in config.json",
      );
      await prefs.locator(`[data-rule-switch="${rule}"][aria-checked="false"]`).waitFor();
      await shoot("check-off");
      await prefs.locator("[data-prefs-undo]").getByRole("button", { name: "Undo" }).click();
      await app.until(
        async () => !(await disabledRules()).includes(rule),
        "Undo to turn the check back on",
      );
      await prefs.locator(`[data-rule-switch="${rule}"][aria-checked="true"]`).waitFor();
      await toggle.click();
      await prefs.locator("[data-prefs-undo]").waitFor();
      await page.keyboard.press("Control+z");
      await prefs.locator(`[data-rule-switch="${rule}"][aria-checked="true"]`).waitFor();
      check(!(await disabledRules()).includes(rule), "Ctrl+Z inside Preferences undoes too");
      await page.keyboard.press("Escape");
      await prefs.waitFor({ state: "detached" });
      await page.locator('[aria-label^="Theme:"]:focus').waitFor();

      // The map toolbar and Search open it too (no duplicate Preferences in the sidebar or Theme menu), and Appearance controls theme.
      check(
        (await page.locator('aside [aria-label="Preferences"]').count()) === 0,
        "summary sidebar does not duplicate the map toolbar Preferences button",
      );
      await theme.click();
      check(
        (await page.getByRole("menuitem", { name: /^Preferences/ }).count()) === 0,
        "Theme menu does not duplicate the map toolbar Preferences button",
      );
      await page.keyboard.press("Escape");
      await page.locator('[data-map-toolbar] [aria-label="Preferences"]').click();
      await prefs.waitFor();
      await prefs.locator('[data-prefs-nav="appearance"]').click();
      await prefs.getByRole("group", { name: "Theme" }).waitFor();
      await shoot("desktop");
      await page.keyboard.press("Escape");
      await prefs.waitFor({ state: "detached" });
      await page.locator('[data-map-toolbar] [aria-label="Preferences"]:focus').waitFor();
      await page.keyboard.press("Control+k");
      const search = page.getByRole("dialog", { name: "Search" });
      await search.waitFor();
      await page.keyboard.type("Preferences");
      await search
        .getByRole("option", { name: /^Preferences/ })
        .first()
        .click();
      await prefs.waitFor();
      await page.keyboard.press("Escape");
      await prefs.waitFor({ state: "detached" });

      // A phone gets a sheet from the bottom.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.keyboard.press("Control+,");
      await prefs.waitFor();
      check(
        (await prefs.locator('[data-prefs-section="desktop"]').count()) === 0,
        "browser mode hides Desktop preferences",
      );
      await settleLayout(page);
      const sheet = await prefs.boundingBox();
      check(
        sheet !== null &&
          Math.round(sheet.width) === 390 &&
          Math.abs(sheet.y + sheet.height - 844) <= 1,
        `390 px: Preferences is a sheet from the bottom (${JSON.stringify(sheet)})`,
      );
      await setTheme(page, "dark");
      await shoot("390-dark");
      await setTheme(page, "light");
      await shoot("390-light");
      await page.keyboard.press("Escape");
      await prefs.waitFor({ state: "detached" });

      // Broken config: Reset two-step confirm restores focus on open, cancel, and reset completion.
      await page.setViewportSize({ width: 1280, height: 800 });
      await fs.writeFile(configFile, "{ invalid json\n", "utf8");
      await page.reload();
      await card(page, "skill:alpha").waitFor();
      await page.keyboard.press("Control+,");
      await prefs.waitFor();
      const healthBanner = prefs.locator("[data-config-broken-banner]");
      await healthBanner.waitFor();
      const resetTrigger = healthBanner.getByRole("button", { name: /^Reset to defaults/ });
      await resetTrigger.click();
      await app.until(
        async () => (await healthBanner.locator('button:focus:has-text("Cancel")').count()) === 1,
        "opening Reset to defaults moves focus to Cancel",
      );
      await healthBanner.getByRole("button", { name: "Cancel" }).click();
      await app.until(
        async () =>
          (await healthBanner.locator('button:focus:has-text("Reset to defaults")').count()) === 1,
        "cancelling Reset to defaults restores focus to trigger button",
      );
      await resetTrigger.click();
      await healthBanner.getByRole("button", { name: "Confirm reset" }).click();
      await prefs.locator("[data-config-reset-notice]").waitFor();
      await app.until(
        async () => (await prefs.locator("[data-config-reset-notice]:focus").count()) === 1,
        "completing Reset focuses the reset notice",
      );
    },
  },
  {
    name: "desktop-tray",
    isolated: async (app) => {
      await app.start();
    },
    run: async (page, app, shoot) => {
      await page.addInitScript(`(() => {
        let state = {
          ownsServer: false,
          serverRunning: true,
          keepInTray: false,
          startAtLogin: false,
          standaloneAutostart: true,
        };
        let connections = {
          cli: {
            installed: false,
            onPath: false,
            commandPath: "C:\\\\Users\\\\demo\\\\AppData\\\\Local\\\\Skill Atlas\\\\bin\\\\skill-atlas.cmd",
          },
          providers: [
            { id: "agents", detected: true, targetDir: "~/.agents/skills/skill-atlas-setup", status: "not-connected" },
            { id: "claude", detected: true, targetDir: "~/.claude/skills/skill-atlas-setup", status: "not-connected" },
            { id: "codex", detected: true, targetDir: "~/.codex/skills/skill-atlas-setup", status: "not-connected" },
            { id: "cursor", detected: false, targetDir: "~/.cursor/skills/skill-atlas-setup", status: "not-connected" },
            { id: "opencode", detected: false, targetDir: "~/.config/opencode/skills/skill-atlas-setup", status: "not-connected" },
            { id: "antigravity", detected: false, targetDir: "~/.gemini/antigravity/skills/skill-atlas-setup", status: "modified" },
          ],
        };
        let failFirstSwitch = true;
        const snapshot = () => ({ ...state });
        const connSnapshot = () => ({
          cli: { ...connections.cli },
          providers: connections.providers.map((item) => ({ ...item })),
        });
        Object.defineProperty(window, "__SKILL_ATLAS_DESKTOP__", {
          configurable: false,
          writable: false,
          value: Object.freeze({
            platform: "windows",
            get url() {
              return location.origin;
            },
            minimize: async () => undefined,
            toggleMaximize: async () => undefined,
            isMaximized: async () => false,
            close: async () => undefined,
            startDragging: async () => undefined,
            openInBrowser: async () => undefined,
            pickFolder: async () => null,
            desktopState: async () => snapshot(),
            setKeepInTray: async (enabled) => {
              state = { ...state, keepInTray: enabled };
              return snapshot();
            },
            setStartAtLogin: async (enabled) => {
              state = {
                ...state,
                startAtLogin: enabled,
                keepInTray: enabled ? true : state.keepInTray,
              };
              return snapshot();
            },
            startLocalServer: async () => {
              state = { ...state, ownsServer: true, serverRunning: true };
              return snapshot();
            },
            switchToTrayOwner: async () => {
              if (failFirstSwitch) {
                failFirstSwitch = false;
                state = {
                  ownsServer: false,
                  serverRunning: false,
                  keepInTray: false,
                  startAtLogin: false,
                  standaloneAutostart: true,
                };
                throw "Simulated sidecar start failure";
              }
              state = {
                ownsServer: true,
                serverRunning: true,
                keepInTray: true,
                startAtLogin: true,
                standaloneAutostart: false,
              };
              return snapshot();
            },
            agentConnections: async () => connSnapshot(),
            connectAgent: async (provider) => {
              connections = {
                ...connections,
                providers: connections.providers.map((item) =>
                  provider === "all"
                    ? item.detected
                      ? { ...item, status: "connected" }
                      : item
                    : item.id === provider
                      ? { ...item, status: "connected" }
                      : item,
                ),
              };
              return connSnapshot();
            },
            disconnectAgent: async (provider) => {
              connections = {
                ...connections,
                providers: connections.providers.map((item) =>
                  item.id === provider ? { ...item, status: "not-connected" } : item,
                ),
              };
              return connSnapshot();
            },
            setCliInPath: async (enabled) => {
              connections = {
                ...connections,
                cli: { ...connections.cli, installed: enabled, onPath: enabled },
              };
              return connSnapshot();
            },
            checkForUpdate: async () => ({
              configured: true,
              currentVersion: "0.1.0",
              available: {
                version: "0.2.0",
                notes: "Faster scans and signed updates.",
                pubDate: "2026-12-29T00:00:00Z",
              },
            }),
            installUpdate: async () => {
              window.__INSTALLED_UPDATE__ = true;
            },
          }),
        });
      })();`);
      await page.reload();
      await card(page, "skill:alpha").waitFor();

      await page.keyboard.press("Control+,");
      const prefs = page.getByRole("dialog", { name: "Preferences" });
      await prefs.waitFor();
      // Optional CLI & external agents tab: Add to PATH is top-level, skill installer starts collapsed.
      await prefs.locator('[data-prefs-nav="agent"]').click();
      const agentSection = prefs.locator('[data-prefs-section="agent"]');
      await agentSection.waitFor();
      await agentSection
        .locator("[data-cli-path-card]")
        .getByRole("button", { name: "Add to PATH" })
        .click();
      await agentSection.locator("[data-cli-path-card]").getByText("Ready in terminals").waitFor();
      const skillsToggle = agentSection.locator("[data-connect-skills-toggle]");
      check(
        (await skillsToggle.getAttribute("aria-expanded")) === "false",
        "reusable skill installer starts collapsed by default",
      );
      await skillsToggle.click();
      await agentSection.getByRole("button", { name: "Connect all found" }).click();
      await agentSection.locator('[data-connect-agent="claude"]').getByText("Connected").waitFor();

      // Replace with ours two-step confirm restores focus cleanly on open and cancel.
      const antiRow = agentSection.locator('[data-connect-agent="antigravity"]');
      await antiRow.getByRole("button", { name: /^Replace with ours/ }).click();
      await app.until(
        async () => (await antiRow.locator('button:focus:has-text("Cancel")').count()) === 1,
        "opening Replace with ours moves focus to Cancel",
      );
      await antiRow.getByRole("button", { name: "Cancel" }).click();
      await app.until(
        async () =>
          (await antiRow.locator('button:focus:has-text("Replace with ours")').count()) === 1,
        "cancelling Replace with ours restores focus to trigger button",
      );

      await prefs.locator('[data-prefs-nav="desktop"]').click();
      const desktopSection = prefs.locator('[data-prefs-section="desktop"]');
      await desktopSection.waitFor();

      const banner = desktopSection.locator("[data-desktop-standalone]");
      await banner.waitFor();
      const traySwitch = desktopSection.locator('[data-desktop-switch="keepInTray"]');
      const loginSwitch = desktopSection.locator('[data-desktop-switch="startAtLogin"]');
      check(
        (await traySwitch.getAttribute("aria-checked")) === "false" &&
          (await loginSwitch.getAttribute("aria-checked")) === "false" &&
          (await loginSwitch.isDisabled()),
        "attached standalone state disables Start at login and offers Switch to tray app",
      );
      await shoot("standalone");

      // A mid-switch failure surfaces the stopped-server recovery card instead of an external-server note.
      await banner.getByRole("button", { name: "Switch to tray app" }).click();
      const stoppedBanner = desktopSection.locator("[data-desktop-stopped]");
      await stoppedBanner.waitFor();
      await desktopSection.locator("[data-desktop-error]").waitFor();
      check(
        (await desktopSection.locator("[data-desktop-external]").count()) === 0,
        "failed switch shows recovery card rather than external-server note",
      );
      await shoot("stopped-recovery");

      // Even outside Preferences, the live-status popover exposes Start local server when the server is down.
      await page.keyboard.press("Escape");
      await prefs.waitFor({ state: "detached" });
      await page.locator("[data-live-status]").click();
      const stoppedPopover = page.locator("[data-live-status-popover]");
      await stoppedPopover.waitFor();
      check(
        await stoppedPopover.getByRole("button", { name: "Start local server" }).isVisible(),
        "live-status popover offers Start local server when the server is stopped",
      );
      await page.keyboard.press("Escape");
      await stoppedPopover.waitFor({ state: "detached" });

      await page.keyboard.press("Control+,");
      await prefs.waitFor();
      await prefs.locator('[data-prefs-nav="desktop"]').click();
      await stoppedBanner.waitFor();

      // Retrying Switch to tray app completes the switch and moves keyboard focus onto the tray switch.
      await stoppedBanner.getByRole("button", { name: "Switch to tray app" }).click();
      await stoppedBanner.waitFor({ state: "detached" });
      await desktopSection
        .locator('[data-desktop-switch="keepInTray"][aria-checked="true"]')
        .waitFor();
      await desktopSection
        .locator('[data-desktop-switch="startAtLogin"][aria-checked="true"]')
        .waitFor();
      check(
        (await page.evaluate(
          `document.activeElement?.getAttribute("data-desktop-switch") === "keepInTray"`,
        )) === true,
        "completing the switch moves focus to Keep running in tray",
      );
      check(!(await loginSwitch.isDisabled()), "switching to tray owner enables Start at login");
      await setTheme(page, "light");
      await shoot("owned-light");
      await setTheme(page, "dark");
      await shoot("owned-dark");

      await loginSwitch.click();
      await desktopSection
        .locator('[data-desktop-switch="startAtLogin"][aria-checked="false"]')
        .waitFor();
      check(
        (await traySwitch.getAttribute("aria-checked")) === "true",
        "turning off Start at login keeps tray mode enabled",
      );
      await traySwitch.click();
      await desktopSection
        .locator('[data-desktop-switch="keepInTray"][aria-checked="false"]')
        .waitFor();
      await loginSwitch.click();
      await desktopSection
        .locator('[data-desktop-switch="startAtLogin"][aria-checked="true"]')
        .waitFor();
      check(
        (await traySwitch.getAttribute("aria-checked")) === "true",
        "turning on Start at login also enables Keep running in tray",
      );

      // Verify the App updates card shows the available update and triggers installUpdate.
      const updatesCard = desktopSection.locator("[data-desktop-updates]");
      await updatesCard.waitFor();
      await updatesCard.getByRole("button", { name: "Update to v0.2.0 & restart" }).click();
      check(
        (await page.evaluate(`Boolean(window.__INSTALLED_UPDATE__)`)) === true,
        "Update & restart invokes the desktop installUpdate bridge",
      );

      // Verify the live-status popover summarizes ownership and surfaces the available update.
      await page.keyboard.press("Escape");
      await prefs.waitFor({ state: "detached" });
      await page.locator("[data-live-status]").click();
      const statusPopover = page.locator("[data-live-status-popover]");
      await statusPopover.waitFor();
      check(
        (await statusPopover.innerText()).includes("Running in tray"),
        "live-status popover summarizes tray ownership and close behavior",
      );
      check(
        await statusPopover.locator("[data-live-update-available]").isVisible(),
        "live-status popover surfaces available desktop updates",
      );
      await page.keyboard.press("Escape");
      await statusPopover.waitFor({ state: "detached" });
    },
  },
  {
    name: "workspace",
    isolated: async (app) => {
      await app.fixture.write("code/app/AGENTS.md", "# App\n");
      await app.fixture.write(
        "code/app/.claude/skills/app-skill/SKILL.md",
        "---\nname: app-skill\ndescription: Builds the app.\n---\n\n# App skill\n",
      );
      await fs.mkdir(app.fixture.roots.dataDir, { recursive: true });
      await fs.writeFile(
        path.join(app.fixture.roots.dataDir, "config.json"),
        JSON.stringify({
          version: 1,
          workspaces: [
            { id: "app", name: "app", path: path.join(app.fixture.home, "code", "app") },
          ],
        }),
        "utf8",
      );
      await app.start();
    },
    run: async (page, app, shoot) => {
      const scoped: string[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname === "/api/atlas" || url.pathname === "/api/events") {
          scoped.push(`${url.pathname}${url.search}`);
        }
      });
      const menu = page.locator("[data-workspace-menu]");
      const projectSkill = page.locator('[data-card-main="skill:@app/app-skill"]');
      await card(page, "skill:alpha").waitFor();
      await menu.waitFor();
      check(
        (await menu.getAttribute("aria-label")) === "Workspace: Global",
        "the map starts on the global workspace",
      );
      check((await projectSkill.count()) === 0, "the global map leaves the project's skill out");
      await menu.click();
      await page.getByRole("menuitemradio", { name: /^app/ }).click();
      await projectSkill.waitFor();
      check(
        new URL(page.url()).searchParams.get("workspace") === "app",
        "the address names the workspace",
      );
      check(
        scoped.includes("/api/atlas?workspace=app") && scoped.includes("/api/events?workspace=app"),
        `the map reads and follows the project workspace (${scoped.join(", ")})`,
      );
      await shoot("project");
      await page.reload();
      await projectSkill.waitFor();
      check(
        (await menu.getAttribute("aria-label")) === "Workspace: app",
        "a reload keeps the workspace",
      );
      const search = page.getByRole("dialog", { name: "Search" });
      const lookUp = async (found: Locator) => {
        await page.keyboard.press("Control+k");
        await search.waitFor();
        await page.keyboard.type("zanzibar");
        await found.first().waitFor();
        await page.keyboard.press("Escape");
        await search.waitFor({ state: "detached" });
      };
      await lookUp(search.getByText(/^Nothing matches/));
      await menu.click();
      await page.getByRole("menuitemradio", { name: /^Global/ }).click();
      await projectSkill.waitFor({ state: "detached" });
      check(
        !new URL(page.url()).searchParams.has("workspace"),
        "the global map drops the workspace from the address",
      );

      // Nothing watches the project now; reopening it, without a reload, still finds the edit.
      await app.fixture.write("code/app/AGENTS.md", "# App\n\nThe zanzibar rule.\n");
      await menu.click();
      await page.getByRole("menuitemradio", { name: /^app/ }).click();
      await projectSkill.waitFor();
      await lookUp(search.getByRole("option", { name: /zanzibar/ }));
      await menu.click();
      await page.getByRole("menuitemradio", { name: /^Global/ }).click();
      await projectSkill.waitFor({ state: "detached" });
      await page.setViewportSize({ width: 390, height: 844 });
      await menu.waitFor();
      const box = await menu.boundingBox();
      check(
        box !== null && box.width <= 48,
        `390 px: the workspace menu is an icon (${JSON.stringify(box)})`,
      );
      await shoot("390");
    },
  },
  {
    name: "default-workspace",
    isolated: async (app) => {
      await app.fixture.write("code/app/AGENTS.md", "# App\n\nThe zanzibar rule.\n");
      await app.fixture.write(
        "code/app/.claude/skills/app-skill/SKILL.md",
        "---\nname: app-skill\ndescription: Builds the app.\n---\n\n# App skill\n",
      );
      await app.fixture.write(
        "atlas-data/config.json",
        JSON.stringify({
          version: 1,
          workspaces: [{ id: "app", name: "app", path: "~/code/app" }],
          preferences: { defaultWorkspace: "app" },
        }),
      );
      await app.start();
    },
    run: async (page, app, shoot) => {
      const menu = page.locator("[data-workspace-menu]");
      const projectSkill = card(page, "skill:@app/app-skill");
      const stored = () => page.evaluate(`localStorage.getItem("skill-atlas-workspace")`);
      const showing = async (name: string) => {
        await card(page, "skill:alpha").waitFor();
        await page.locator(`[data-workspace-menu][aria-label="Workspace: ${name}"]`).waitFor();
        await projectSkill.waitFor({ state: name === "app" ? "visible" : "detached" });
      };
      await showing("app");
      check((await stored()) === null, "opening the default is not saved as a choice");

      await page.keyboard.press("Control+k");
      const search = page.getByRole("dialog", { name: "Search" });
      await search.waitFor();
      await page.keyboard.type("zanzibar");
      await search
        .getByRole("option", { name: /zanzibar/ })
        .first()
        .waitFor();
      await shoot("search");
      await page.keyboard.press("Escape");
      await search.waitFor({ state: "detached" });

      await menu.click();
      await page.getByRole("menuitemradio", { name: /^Global/ }).click();
      await showing("Global");
      await page.reload();
      await showing("Global");
      check((await stored()) === "global", "choosing Global is remembered over the default");
      await page.keyboard.press("Control+k");
      await search.waitFor();
      await page.keyboard.type("zanzibar");
      await search.getByText(/^Nothing matches/).waitFor();
      await page.keyboard.press("Escape");
      await search.waitFor({ state: "detached" });
      await page.evaluate(`localStorage.removeItem("skill-atlas-workspace")`);
      await page.reload();
      await showing("app");

      const prefs = page.getByRole("dialog", { name: "Preferences" });
      const remove = prefs.getByRole("button", { name: "Remove app" });
      await page.keyboard.press("Control+,");
      await prefs.locator('[data-prefs-nav="workspaces"]').click();
      await remove.waitFor();
      await page.route("**/api/config", (route) =>
        route.request().method() === "PATCH"
          ? route.fulfill({ status: 400, json: { error: "The disk is full" } })
          : route.continue(),
      );
      await remove.click();
      const alert = prefs.locator('[data-prefs-section="workspaces"]').getByRole("alert");
      await alert.getByText("Could not remove app. The disk is full").waitFor();
      await showing("app");
      await shoot("remove-refused");
      await page.unroute("**/api/config");
      await remove.click();
      await remove.waitFor({ state: "detached" });
      await projectSkill.waitFor({ state: "detached" });
      check((await alert.count()) === 0, "a removal that works clears the alert");
      const saved = JSON.parse(
        await fs.readFile(path.join(app.fixture.roots.dataDir, "config.json"), "utf8"),
      ) as { workspaces?: unknown[]; preferences?: { defaultWorkspace?: string } };
      check(
        saved.workspaces?.length === 0 && saved.preferences?.defaultWorkspace === undefined,
        `one write removed the project and the default naming it (${JSON.stringify(saved)})`,
      );
      await page.reload();
      await card(page, "skill:alpha").waitFor();
      check((await projectSkill.count()) === 0, "a reload stays on the global map");
    },
  },
  {
    name: "chat-agents",
    run: async (page, app, shoot) => {
      let installed = true;
      let refreshes = 0;
      const info = (id: string, label: string) => ({
        id,
        label,
        installed,
        supported: installed,
        version: installed ? "1.0.0" : null,
        testedVersion: null,
        source: installed ? "path" : null,
        command: installed ? id : null,
        readOnly: "enforced",
        keepsLocalLogs: id === "codex",
        models: "list",
      });
      const backends = () => ({
        backends: [info("claude", "Claude Code"), info("codex", "Codex")],
        active: { backend: installed ? "claude" : null, model: null },
      });
      await page.route("**/api/chat/backends", (route) => route.fulfill({ json: backends() }));
      await page.route("**/api/chat/backends/refresh", (route) => {
        refreshes += 1;
        return route.fulfill({ json: backends() });
      });
      await page.route("**/api/chat/backends/*/models", (route) =>
        route.fulfill({
          json: {
            models: [
              { id: "fast", label: "Fast" },
              { id: "deep", label: "Deep" },
            ],
            default: "fast",
          },
        }),
      );
      const toggle = page.locator(CHAT_TOGGLE);
      const chatPanel = page.locator("[data-chat-panel]");
      const input = chatPanel.locator("[data-chat-input]");
      const picker = chatPanel.locator("[data-agent-picker]");
      await card(page, "skill:alpha").waitFor();
      check((await toggle.getAttribute("aria-label")) === "Chat", "Chat has no agent name yet");

      await toggle.click();
      await picker.waitFor();
      await app.until(
        async () => (await picker.getAttribute("aria-label")) === "Chat agent: Claude · Fast",
        "the picker names the agent and model",
      );
      check(
        (await toggle.getAttribute("aria-label")) === "Chat with Claude",
        "the map's Chat button names the agent once known",
      );
      await input.fill("where is the guide?");
      await page.keyboard.press("Enter");
      const replies = chatPanel.locator('[data-chat-role="assistant"]');
      await replies.first().getByRole("button", { name: "Copy" }).waitFor();
      await picker.click();
      await page.getByRole("menuitemradio", { name: "Codex" }).click();
      await page.getByText("Next reply from Codex, with this chat so far").waitFor();
      check(
        (await toggle.getAttribute("aria-label")) === "Chat with Codex",
        "switching names the new agent",
      );
      check(
        (await replies.count()) === 1 &&
          (await chatPanel.locator('[data-chat-role="user"]').count()) === 1,
        "the transcript stays after a switch",
      );
      await shoot("switched");
      await chatPanel.getByRole("button", { name: "New chat" }).click();
      const note = chatPanel.locator("[data-agent-note]");
      await note.waitFor();
      check(
        (await note.innerText()).includes("Codex keeps local session logs"),
        "a fresh chat says Codex keeps local logs",
      );

      // A reload forgets the tab's choice; no CLI at all leaves the composer up but closed.
      installed = false;
      await page.reload();
      await card(page, "skill:alpha").waitFor();
      check(
        (await toggle.getAttribute("aria-label")) === "Chat with Claude",
        "a reload names the server's agent, not the tab's last choice",
      );
      await toggle.click();
      const none = chatPanel.locator("[data-chat-no-agent]");
      await none.waitFor();
      check(
        (await input.getAttribute("aria-disabled")) === "true" &&
          (await input.getAttribute("readonly")) !== null &&
          (await input.isVisible()),
        "the composer stays visible but closed without an agent",
      );
      check(
        await none.getByRole("link", { name: "Get Claude Code" }).isVisible(),
        "the empty state leads with official agent install links",
      );
      await none.getByRole("button", { name: "Install from a terminal" }).click();
      check(
        (await none.innerText()).includes("npm install -g @anthropic-ai/claude-code"),
        "expanding Install from a terminal lists install commands",
      );
      check((await toggle.getAttribute("aria-label")) === "Chat", "no agent, plain Chat");
      await setTheme(page, "dark");
      await shoot("no-agent-dark");
      await setTheme(page, "light");
      installed = true;
      await none.locator("[data-chat-check-again]").click();
      await none.waitFor({ state: "detached" });
      check(refreshes === 1, "Check again asks the server to look again");
      check(
        (await input.getAttribute("aria-disabled")) === null,
        "a found agent opens the composer",
      );
      await page.setViewportSize({ width: 390, height: 844 });
      await shoot("390");
    },
  },
  {
    name: "setup-card",
    isolated: async (app) => {
      for (const entry of await fs.readdir(app.fixture.home)) {
        await fs.rm(path.join(app.fixture.home, entry), { recursive: true, force: true });
      }
      await app.start();
    },
    run: async (page, app, shoot) => {
      const setupCard = page.locator("[data-setup-card]");
      await setupCard.waitFor();
      check((await app.atlas()).nodes.length === 0, "the empty home has nothing to map");
      check(
        (await page.locator("aside").count()) === 0,
        "empty first-run hides the empty Findings sidebar so setup centers in the window",
      );
      const cardBox = await setupCard.boundingBox();
      check(
        cardBox !== null && Math.abs(cardBox.x + cardBox.width / 2 - 720) < 20,
        `setup card is centered in the 1440px window (center ${cardBox ? (cardBox.x + cardBox.width / 2).toFixed(1) : "null"})`,
      );
      check(
        (await page.locator("[data-map-notice]").count()) === 0,
        "the empty map shows the card, not the banner",
      );
      await setupCard.getByRole("button", { name: "See where Skill Atlas looked" }).click();
      await setupCard.getByRole("list", { name: "Places Skill Atlas looked" }).waitFor();
      check(
        await setupCard.getByRole("button", { name: /Ask .* to set this up/ }).isVisible(),
        "the card offers the agent while one is installed",
      );
      await shoot("light");
      await page.setViewportSize({ width: 390, height: 844 });
      await setTheme(page, "dark");
      await shoot("390-dark");
      await page.setViewportSize({ width: 1440, height: 900 });

      await app.fixture.write(
        "my-skills/mine/SKILL.md",
        "---\nname: mine\ndescription: A skill added from the setup card.\n---\n\n# Mine\n",
      );
      const folder = path.join(app.fixture.home, "my-skills");
      await setupCard.getByRole("button", { name: "Add a folder or project…" }).click();
      await setupCard.getByLabel("Folder or project path").fill(folder);
      await setupCard
        .getByRole("status")
        .getByText(/Adds a skill folder/)
        .waitFor();
      await setupCard.getByRole("button", { name: "Add", exact: true }).click();
      await page.locator('[data-card-main^="skill:"]').first().waitFor();
      await setupCard.waitFor({ state: "detached" });
      const config = JSON.parse(
        await fs.readFile(path.join(app.fixture.roots.dataDir, "config.json"), "utf8"),
      ) as { roots?: { skills?: string[] } };
      check(config.roots?.skills?.includes(folder) ?? false, "the folder is saved to config.json");
    },
  },
  {
    name: "proposal",
    isolated: async (app) => {
      await app.fixture.write(
        "work/skills/extra/SKILL.md",
        "---\nname: extra\ndescription: A skill discovered after applying a Chat proposal.\n---\n\n# Extra\n",
      );
      await app.start();
    },
    run: async (page, app, shoot) => {
      const chatPanel = page.locator("[data-chat-panel]");
      await card(page, "skill:alpha").waitFor();
      check(
        (await page.locator('[data-card-main="skill:extra"]').count()) === 0,
        "extra skill is not mapped before the proposal is applied",
      );
      await page.locator(CHAT_TOGGLE).click();
      await chatPanel.locator("[data-chat-input]").fill("Please propose a better setup");
      await page.keyboard.press("Enter");
      const proposal = chatPanel.locator("[data-proposal-card]").first();
      await proposal.waitFor();
      const text = await proposal.innerText();
      check(
        text.includes("Your work skills live outside the hub.") && text.includes("~/work/skills"),
        "the card shows why and what changes",
      );
      await setTheme(page, "dark");
      await shoot("pending-dark");
      await setTheme(page, "light");
      await proposal.locator("[data-proposal-apply]").click();
      await chatPanel.locator('[data-proposal-state="applied"]').waitFor();
      await chatPanel.locator("[data-proposal-revert]:focus").waitFor();
      await card(page, "skill:extra").waitFor();
      const configPath = path.join(app.fixture.roots.dataDir, "config.json");
      const applied = JSON.parse(await fs.readFile(configPath, "utf8")) as {
        roots?: { skills?: string[] };
        chat?: { backend?: string };
      };
      check(
        (applied.roots?.skills?.includes("~/work/skills") ?? false) &&
          applied.chat?.backend === "codex",
        `real apply saved ~/work/skills and codex (${JSON.stringify(applied)})`,
      );
      await shoot("applied");
      await page.keyboard.press("Control+z");
      await chatPanel.locator('[data-proposal-state="reverted"]').waitFor();
      await page.locator('[data-card-main="skill:extra"]').waitFor({ state: "detached" });
      check(
        !(await fs.stat(configPath).catch(() => null)),
        "Ctrl+Z reverted config.json back to absent",
      );
    },
  },
  {
    name: "stale-proposal",
    isolated: async (app) => {
      const skill = (name: string) => `---\nname: ${name}\ndescription: A skill.\n---\n`;
      await app.fixture.write("work/skills/extra/SKILL.md", skill("extra"));
      await app.fixture.write("local-skills/local/SKILL.md", skill("local"));
      app.env = {
        SKILL_ATLAS_CHAT_BACKEND: "",
        SKILL_ATLAS_CODEX: path.join(ROOT, "test", "fakeCodex.ts"),
        FAKE_CLAUDE_STEP_MS: "50",
      };
      await app.start();
    },
    run: async (page, app, shoot) => {
      const chatPanel = page.locator("[data-chat-panel]");
      const cards = chatPanel.locator("[data-proposal-card]");
      const configPath = path.join(app.fixture.roots.dataDir, "config.json");
      const ask = async (text: string) => {
        await chatPanel.locator("[data-chat-input]").fill(text);
        await page.keyboard.press("Enter");
      };
      const readConfig = async () =>
        JSON.parse(await fs.readFile(configPath, "utf8")) as Record<string, unknown>;
      await card(page, "skill:alpha").waitFor();
      await page.locator(CHAT_TOGGLE).click();

      // The config changes between the proposal and Apply: nothing is replaced.
      await ask("Please propose a better setup");
      await cards.first().locator("[data-proposal-apply]").waitFor();
      const local = { version: 1, roots: { skills: ["~/local-skills"] } };
      await fs.writeFile(configPath, JSON.stringify(local), "utf8");
      await card(page, "skill:local").waitFor();
      await cards.first().locator("[data-proposal-apply]").click();
      await chatPanel.locator('[data-proposal-state="stale"]').waitFor();
      check(
        (await cards.first().locator("[data-proposal-apply]").count()) === 0,
        "a stale proposal cannot be applied later",
      );
      check(
        JSON.stringify(await readConfig()) === JSON.stringify(local),
        "the folder added meanwhile stays",
      );

      // The config changes between Apply and Revert: neither Revert nor Ctrl+Z touches it.
      await ask("Please propose a better setup again");
      const second = cards.nth(1);
      await second.locator("[data-proposal-apply]").click();
      await chatPanel.locator('[data-proposal-state="applied"]').waitFor();
      const newer = { ...(await readConfig()), groups: { alpha: "Mine" } };
      await fs.writeFile(configPath, `${JSON.stringify(newer, null, 2)}\n`, "utf8");
      await second.locator("[data-proposal-revert]").click();
      await second
        .getByRole("alert")
        .getByText(/^Config changed since then/)
        .waitFor();
      check(
        (await second.getAttribute("data-proposal-state")) === "applied",
        "a refused Revert leaves the card applied",
      );
      await shoot("revert-refused");
      await page.locator("[data-workspace-menu], [data-map-toolbar]").first().focus();
      await page.keyboard.press("Control+z");
      await page.getByText("Could not undo the change").first().waitFor();
      check(
        JSON.stringify(await readConfig()) === JSON.stringify(newer),
        "the newer group and the applied settings both stay",
      );

      // The agent the proposal chose answers next, and the picker says so.
      await chatPanel.locator('[data-agent-picker][aria-label^="Chat agent: Codex"]').waitFor();
      await ask("recap");
      await chatPanel.getByText(/Seen 2 earlier user turns/).waitFor();
      check(/info chat .*backend="codex"/.test(app.log), "Codex answered the turn after Apply");

      // The same proposal again changes nothing, so there is nothing of it to revert or undo.
      await ask("Please propose a better setup once more");
      const third = cards.nth(2);
      await third.locator("[data-proposal-apply]").focus();
      await page.keyboard.press("Enter");
      await chatPanel.locator('[data-proposal-state="unchanged"]').waitFor();
      await third
        .locator("[data-proposal-status]:focus")
        .getByText("Already in config.json")
        .waitFor();
      check(
        (await third.locator("[data-proposal-revert]").count()) === 0,
        "a proposal that changed nothing offers no Revert",
      );
      await shoot("unchanged");
      await page.keyboard.press("Control+z");
      await settleLayout(page);
      check(
        (await page.getByText("Change undone").count()) === 0 &&
          JSON.stringify(await readConfig()) === JSON.stringify(newer),
        "Ctrl+Z after it leaves the group added by hand",
      );
    },
  },
];

interface JourneyResult {
  name: string;
  problem: string | null;
  log: string;
  ms: number;
}

async function runJourney(
  journey: Journey,
  browser: Browser,
  sharedApp: Instance | null,
  evidence: string,
): Promise<JourneyResult> {
  const started = Date.now();
  const problems: string[] = [];
  let isolatedFixture: Fixture | null = null;
  let isolatedApp: Instance | null = null;
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(WAIT_MS);
  page.on("pageerror", (error) => {
    if (journey.name !== "browser-error") problems.push(error.message);
  });
  // A resize observer that loops raises no page error, but the app reports it as one.
  let expectedLoadPanelErrors = 0;
  let expectedDesktopErrors = 0;
  page.on("request", (request) => {
    if (journey.name === "browser-error" || !request.url().endsWith("/api/client-errors")) return;
    const body = request.postData() ?? "";
    if (
      journey.name === "early-open" &&
      body.includes('"operation":"load-panel"') &&
      expectedLoadPanelErrors < 1
    ) {
      expectedLoadPanelErrors += 1;
      return;
    }
    if (
      journey.name === "desktop-tray" &&
      body.includes('"operation":"desktop-settings"') &&
      expectedDesktopErrors < 1
    ) {
      expectedDesktopErrors += 1;
      return;
    }
    problems.push(`Browser error reported: ${body}`);
  });
  const picture = async (name: string) => {
    // Reduced motion still eases each change for 1 ms, and an inherited one level by level.
    await page.evaluate(`(async () => {
      const easing = () => document.getAnimations().some(({ playState }) => playState === "running");
      for (let frame = 0; frame < 30 && easing(); frame += 1) {
        await new Promise(requestAnimationFrame);
      }
    })()`);
    await page.screenshot({ path: path.join(evidence, `${name}.png`) });
  };
  try {
    if (journey.isolated) {
      isolatedFixture = await createFixture();
      isolatedApp = new Instance(isolatedFixture);
      await journey.isolated(isolatedApp);
    }
    const app = isolatedApp ?? sharedApp;
    if (!app) throw new Error("Shared instance not started");
    await page.goto(app.url);
    await journey.run(page, app, async (label) => {
      await picture(`${journey.name}-${label}`);
    });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  } finally {
    await picture(journey.name).catch(() => undefined);
    const aria = await page
      .locator("body")
      .ariaSnapshot()
      .catch(() => null);
    if (aria !== null) {
      const file = path.join(evidence, `${journey.name}.aria.yml`);
      await fs.writeFile(file, aria).catch(() => undefined);
    }
    await page.close().catch(() => undefined);
    if (isolatedApp) await isolatedApp.stop().catch(() => undefined);
    if (isolatedFixture) await isolatedFixture.remove().catch(() => undefined);
  }
  return {
    name: journey.name,
    problem: problems.length === 0 ? null : problems.join("\n"),
    log: isolatedApp ? isolatedApp.log : "",
    ms: Date.now() - started,
  };
}

async function serve(): Promise<void> {
  const fixture = await createFixture();
  const app = new Instance(fixture);
  try {
    await app.start();
    console.log(`url       ${app.url}`);
    console.log(`home      ${app.fixture.home}`);
    console.log(`data      ${app.fixture.roots.dataDir}`);
    console.log(`stop      end process ${app.pid}; the home folder is then deleted`);
    await app.ended();
  } finally {
    await app.stop();
    await fixture.remove();
  }
}

function selectJourneys(args: readonly string[]): Journey[] | null {
  const wanted = args.filter((arg) => arg !== "--");
  if (wanted.length === 0) return [...JOURNEYS];
  const known = new Set(JOURNEYS.map((journey) => journey.name));
  const unknown = wanted.filter((name) => !known.has(name));
  if (unknown.length > 0) {
    console.error(`Unknown journey: ${unknown.join(", ")}`);
    console.error(`Available: ${JOURNEYS.map((journey) => journey.name).join(", ")}`);
    process.exitCode = 1;
    return null;
  }
  const picked = new Set(wanted);
  return JOURNEYS.filter((journey) => picked.has(journey.name));
}

async function prove(journeys: readonly Journey[]): Promise<void> {
  const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
  const evidence = path.join(ROOT, ".evidence", stamp);
  await fs.mkdir(evidence, { recursive: true });
  const needsShared = journeys.some((journey) => !journey.isolated);
  const sharedFixture = needsShared ? await createFixture() : null;
  const sharedApp = sharedFixture ? new Instance(sharedFixture) : null;
  let browser: Browser | null = null;
  try {
    const [launched] = await Promise.all([
      chromium.launch({ ignoreDefaultArgs: ["--hide-scrollbars"] }),
      sharedApp ? sharedApp.start() : Promise.resolve(),
    ]);
    browser = launched;
    const workers = Math.min(journeys.length, os.availableParallelism() >= 8 ? 6 : 2);
    const results: JourneyResult[] = Array.from({ length: journeys.length });
    // Start the slowest journeys (`ask`, `grouped-findings`) first so they don't extend the tail.
    const priority = new Map([
      ["ask", 0],
      ["grouped-findings", 1],
    ]);
    const queue = journeys
      .map((journey, index) => ({ index, rank: priority.get(journey.name) ?? 2 }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map((item) => item.index);
    let next = 0;
    const settled = await Promise.allSettled(
      Array.from({ length: workers }, async () => {
        while (next < queue.length) {
          const index = queue[next];
          next += 1;
          const journey = index === undefined ? undefined : journeys[index];
          if (journey && index !== undefined) {
            results[index] = await runJourney(journey, launched, sharedApp, evidence);
          }
        }
      }),
    );
    const workerError = settled.find((item) => item.status === "rejected");
    if (workerError) throw workerError.reason;
    const logs: string[] = [];
    if (sharedApp?.log) logs.push(sharedApp.log);
    for (const result of results) {
      if (!result) continue;
      if (result.log) logs.push(`--- ${result.name} ---\n${result.log}`);
      console.log(
        `${result.problem === null ? "pass" : "FAIL"}  ${result.name} (${(result.ms / 1000).toFixed(1)}s)`,
      );
      if (result.problem === null) continue;
      console.log(result.problem);
      process.exitCode = 1;
    }
    await fs.writeFile(path.join(evidence, "server.log"), logs.join("\n"));
    await fs.writeFile(path.join(evidence, "contrast.txt"), `${contrastLog.join("\n")}\n`);
    console.log(`evidence  ${evidence}`);
  } finally {
    await browser?.close().catch(() => undefined);
    if (sharedApp) await sharedApp.stop().catch(() => undefined);
    if (sharedFixture) await sharedFixture.remove().catch(() => undefined);
  }
}

const args = process.argv.slice(2);
if (args.includes("--serve")) {
  await serve();
} else {
  const selected = selectJourneys(args);
  if (selected) await prove(selected);
}
