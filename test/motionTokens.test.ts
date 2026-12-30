import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DUR_BASE,
  DUR_FAST,
  DUR_LINK_DRAW,
  DUR_LINK_RETRACT,
  DUR_MID,
  DUR_SLOW,
  EASE_OUT_SOFT,
  easeOutSoft,
  STAGGER_LANE,
  STAGGER_ROW,
} from "../src/web/shared/utils/motion.ts";

const css = await readFile(path.join(import.meta.dirname, "../src/web/shared/styles.css"), "utf8");

/**
 * Raw durations in a stylesheet, skipping comments, quoted strings, custom-property definitions
 * (the tokens themselves) and the reduced-motion block.
 */
function rawDurations(source: string): string[] {
  let rest = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
  const start = rest.indexOf("@media (prefers-reduced-motion: reduce)");
  if (start !== -1) {
    let depth = 0;
    let end = rest.indexOf("{", start);
    for (; end < rest.length; end += 1) {
      if (rest[end] === "{") depth += 1;
      if (rest[end] === "}") depth -= 1;
      if (depth === 0) break;
    }
    rest = rest.slice(0, start) + rest.slice(end + 1);
  }
  return rest.split(/[;{}]/).flatMap((segment) => {
    const colon = segment.indexOf(":");
    if (colon === -1) return [];
    const prop = segment.slice(0, colon).trim();
    if (prop.startsWith("--") || !/^[a-z-]+$/i.test(prop)) return [];
    const value = segment.slice(colon + 1);
    return value.match(/(?<![\w.-])-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?m?s\b/gi) ?? [];
  });
}

const WEB_ROOT = path.join(import.meta.dirname, "../src/web");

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

/** Raw Tailwind `duration-150` or `duration-[180ms]` utilities in a source file. */
function rawTailwindDurations(source: string): string[] {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  return stripped.match(/\bduration-(?:\d+\b|\[\s*-?(?:\d+\.?\d*|\.\d+)m?s\s*\])/gi) ?? [];
}

/** Skips a JS string, template or comment starting at `i`; returns the index of its last char. */
function skipLiteral(source: string, i: number): number {
  const ch = source[i];
  if (ch === "/" && source[i + 1] === "/") {
    const end = source.indexOf("\n", i);
    return end === -1 ? source.length - 1 : end - 1;
  }
  if (ch === "/" && source[i + 1] === "*") {
    const end = source.indexOf("*/", i + 2);
    return end === -1 ? source.length - 1 : end + 1;
  }
  if (ch === '"' || ch === "'") {
    let j = i + 1;
    while (j < source.length && source[j] !== ch) j += source[j] === "\\" ? 2 : 1;
    return j;
  }
  if (ch === "`") {
    let j = i + 1;
    while (j < source.length && source[j] !== "`") {
      if (source[j] === "\\") j += 2;
      else if (source[j] === "$" && source[j + 1] === "{") j = skipExpression(source, j + 2) + 1;
      else j += 1;
    }
    return j;
  }
  return i;
}

/** From just inside a `{`, returns the index of the `}` that closes it. */
function skipExpression(source: string, i: number): number {
  let depth = 1;
  for (let j = i; j < source.length; j += 1) {
    const skipped = skipLiteral(source, j);
    if (skipped !== j) {
      j = skipped;
      continue;
    }
    if (source[j] === "{") depth += 1;
    if (source[j] === "}") depth -= 1;
    if (depth === 0) return j;
  }
  return source.length;
}

/**
 * The source with every comment blanked to spaces, so a tag named in a comment is not a button and a
 * class named in one does not count. Strings stay, so `//` in a URL is not a comment, and every
 * index stays where it was.
 */
function blankComments(source: string): string {
  return source.replace(
    /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`)|\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*/g,
    (match, literal: string | undefined) => literal ?? match.replace(/[^\n]/g, " "),
  );
}

/** Every opening tag that renders a button: raw `<button>` and Base UI triggers, closes and actions. */
function buttonTags(text: string): string[] {
  const source = blankComments(text);
  const tags: string[] = [];
  for (const match of source.matchAll(/<(?:button|[A-Z]\w*\.(?:Trigger|Close|Action))\b/g)) {
    const start = match.index;
    for (let j = start + 1; j < source.length; j += 1) {
      const skipped = skipLiteral(source, j);
      if (skipped !== j) {
        j = skipped;
        continue;
      }
      if (source[j] === "{") j = skipExpression(source, j + 1);
      else if (source[j] === ">") {
        tags.push(source.slice(start, j + 1));
        break;
      }
    }
  }
  return tags;
}

/** Buttons that do not press, each named by its file and a marker in its tag. */
const NOT_PRESSED = [
  // Map cards and group headers pan the map when dragged; their own lift and fill show the press.
  { file: "features/graph/AtlasCard.tsx", marker: "data-card-main" },
  { file: "features/graph/GroupFrame.tsx", marker: "data-group-toggle" },
  // A broken link is inline prose; a dip would jog the line it sits in.
  { file: "shared/ui/Markdown.tsx", marker: 'className="broken-link"' },
  // A tooltip trigger renders its child, which is checked where it is written.
  { file: "shared/ui/Tip.tsx", marker: "<Tooltip.Trigger" },
];

/**
 * `*_MS` constants that are waits, not motion: how long a state stands, a network back-off or a
 * stagger step. Every other one must come from the `DUR_*` scale.
 */
const WAITS = [
  "app/panels.ts:TAB_BAR_RETRY_MS",
  "app/panels.ts:WARM_AFTER_MS",
  "features/inspector/Inspector.tsx:CONFIRM_MS",
  "shared/api/live.ts:CONNECT_GRACE_MS",
  "shared/api/live.ts:RECONNECT_BASE_MS",
  "shared/api/live.ts:RECONNECT_MAX_MS",
  "shared/api/queries.ts:MAX_RETRY_MS",
  "shared/ui/CopyButton.tsx:CONFIRM_MS",
  "shared/ui/LiveStatus.tsx:CONFIRM_MS",
  "shared/ui/LiveStatus.tsx:MIN_SCAN_MS",
  "shared/ui/PathField.tsx:PROBE_DELAY_MS",
  "shared/ui/Toasts.tsx:UNDO_WINDOW_MS",
];

/** `NAME_MS` constants, and numbers passed straight in as a duration, that bypass the scale. */
function rawMsConstants(source: string): { name: string; value: string }[] {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const found: { name: string; value: string }[] = [];
  for (const match of stripped.matchAll(/\bconst\s+([A-Z][A-Z0-9_]*_MS)\s*=\s*([^;]+);/g)) {
    const [, name = "", value = ""] = match;
    if (!/\bDUR_(?:FAST|BASE|MID|SLOW)\b/.test(value)) {
      found.push({ name, value: value.trim() });
    }
  }
  for (const match of stripped.matchAll(
    /\b(?:duration|delay|animationDelay)\s*:\s*`?-?\d[\d_.]*|\bmotionMs\(\s*\d/g,
  )) {
    found.push({ name: "inline", value: match[0] });
  }
  return found;
}

function token(name: string): string | undefined {
  return new RegExp(`--${name}:\\s*([^;]+);`).exec(css)?.[1]?.trim();
}

describe("motion tokens", () => {
  it("names no raw duration outside the tokens and the reduced-motion block", () => {
    expect(rawDurations(css)).toEqual([]);
  });

  it("finds raw durations however they are written", () => {
    expect(rawDurations('.a::after { content: "173ms"; }')).toEqual([]);
    expect(rawDurations(".a { transition: opacity 200MS; }")).toEqual(["200MS"]);
    expect(rawDurations(".a { animation-delay: -120ms; }")).toEqual(["-120ms"]);
    expect(rawDurations(".a { --dur-x: 1ms; transition: opacity 90ms; }")).toEqual(["90ms"]);
    expect(rawDurations(".a { animation: spin 1.5s; }")).toEqual(["1.5s"]);
    expect(rawDurations(".fade-173ms { color: red; }")).toEqual([]);
    expect(rawDurations(".a { animation-delay: 1e2ms; }")).toEqual(["1e2ms"]);
    expect(
      rawDurations(
        "@media (prefers-reduced-motion: reduce) { * { transition-duration: 1ms; } } .b { color: red; }",
      ),
    ).toEqual([]);
  });

  it("names no raw Tailwind duration utilities in web components", async () => {
    const files = await webSources(WEB_ROOT);
    const hits: string[] = [];
    for (const file of files) {
      const found = rawTailwindDurations(await readFile(file, "utf8"));
      if (found.length > 0) hits.push(`${path.relative(WEB_ROOT, file)}: ${found.join(", ")}`);
    }
    expect(hits).toEqual([]);
    expect(rawTailwindDurations('className="transition-opacity duration-150"')).toEqual([
      "duration-150",
    ]);
    expect(rawTailwindDurations('className="duration-[180ms] duration-(--dur-base)"')).toEqual([
      "duration-[180ms]",
    ]);
  });

  it("presses every button in web components, apart from the few listed", async () => {
    const unpressed: string[] = [];
    const used = new Set<string>();
    for (const file of await webSources(WEB_ROOT)) {
      if (!file.endsWith(".tsx")) continue;
      const relative = path.relative(WEB_ROOT, file).replaceAll("\\", "/");
      for (const tag of buttonTags(await readFile(file, "utf8"))) {
        if (/\bpressable\b/.test(tag)) continue;
        const allowed = NOT_PRESSED.find(
          (entry) => entry.file === relative && tag.includes(entry.marker),
        );
        if (allowed) used.add(`${allowed.file}|${allowed.marker}`);
        else unpressed.push(`${relative}: ${tag.slice(0, 80).replaceAll(/\s+/g, " ")}`);
      }
    }
    expect(unpressed).toEqual([]);
    expect(NOT_PRESSED.map((entry) => `${entry.file}|${entry.marker}`).sort()).toEqual(
      [...used].sort(),
    );
  });

  it("finds button tags however their attributes are written", () => {
    expect(
      buttonTags(
        '<button type="button" onClick={() => go(a > b)} className={`x ${on ? "a" : "b"}`}>Go</button>',
      ),
    ).toEqual([
      '<button type="button" onClick={() => go(a > b)} className={`x ${on ? "a" : "b"}`}>',
    ]);
    expect(buttonTags('<Menu.Trigger\n  // it\'s a menu\n  className="pressable"\n>')).toEqual([
      `<Menu.Trigger\n  ${" ".repeat(14)}\n  className="pressable"\n>`,
    ]);
    // Comments name no buttons and lend a tag no classes, and one left open ends the scan.
    expect(buttonTags('/* <button> */ <a href="https://x.dev/b">')).toEqual([]);
    expect(buttonTags("<button // pressable\n>")).toEqual([`<button ${" ".repeat(12)}\n>`]);
    expect(buttonTags("<button // eof")).toEqual([]);
    expect(buttonTags("<button /* eof")).toEqual([]);
    expect(skipLiteral("a // eof", 2)).toBe(7);
    expect(skipLiteral("a /* eof", 2)).toBe(7);
    expect(skipLiteral("a /*/ b */", 2)).toBe(9);
    expect(buttonTags("<Tooltip.Trigger render={children} /><buttons />")).toEqual([
      "<Tooltip.Trigger render={children} />",
    ]);
  });

  it("names no raw JavaScript duration outside the scale and the listed waits", async () => {
    const hits: string[] = [];
    const seen = new Set<string>();
    for (const file of await webSources(WEB_ROOT)) {
      const relative = path.relative(WEB_ROOT, file).replaceAll("\\", "/");
      for (const { name, value } of rawMsConstants(await readFile(file, "utf8"))) {
        const key = `${relative}:${name}`;
        if (WAITS.includes(key)) seen.add(key);
        else hits.push(`${key} = ${value}`);
      }
    }
    expect(hits).toEqual([]);
    expect([...seen].sort()).toEqual([...WAITS].sort());
    expect(rawMsConstants("const ZOOM_MS = 220;\nconst MOVE_MS = DUR_SLOW;")).toEqual([
      { name: "ZOOM_MS", value: "220" },
    ]);
    expect(
      rawMsConstants("el.animate(k, { duration: 300 });\nmotionMs(180);\nmotionMs(DUR_MID);"),
    ).toEqual([
      { name: "inline", value: "duration: 300" },
      { name: "inline", value: "motionMs(1" },
    ]);
  });

  it("matches the scale motion.ts exports", () => {
    expect({
      fast: token("dur-fast"),
      base: token("dur-base"),
      mid: token("dur-mid"),
      slow: token("dur-slow"),
      linkDraw: token("dur-link-draw"),
      linkRetract: token("dur-link-retract"),
      staggerLane: token("stagger-lane"),
      staggerRow: token("stagger-row"),
    }).toEqual({
      fast: `${DUR_FAST}ms`,
      base: `${DUR_BASE}ms`,
      mid: `${DUR_MID}ms`,
      slow: `${DUR_SLOW}ms`,
      linkDraw: `${DUR_LINK_DRAW}ms`,
      linkRetract: `${DUR_LINK_RETRACT}ms`,
      staggerLane: `${STAGGER_LANE}ms`,
      staggerRow: `${STAGGER_ROW}ms`,
    });
  });

  it("points Tailwind's default transition at the scale", () => {
    expect(token("default-transition-duration")).toBe("var(--dur-base)");
    expect(token("default-transition-timing-function")).toBe("var(--ease-out-soft)");
  });

  it("eases in JavaScript along the same curve as --ease-out-soft", () => {
    expect(token("ease-out-soft")).toBe("cubic-bezier(0.22, 1, 0.36, 1)");
    expect(EASE_OUT_SOFT).toBe(token("ease-out-soft"));
    expect(easeOutSoft(0)).toBe(0);
    expect(easeOutSoft(1)).toBe(1);
    // Reference values from the same Bézier solved by bisection.
    expect(easeOutSoft(0.25)).toBeCloseTo(0.7649, 3);
    expect(easeOutSoft(0.5)).toBeCloseTo(0.9614, 3);
    for (let t = 0.05; t < 1; t += 0.05) {
      expect(easeOutSoft(t)).toBeGreaterThan(easeOutSoft(t - 0.05));
    }
  });
});
