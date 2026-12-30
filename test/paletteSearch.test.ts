import { describe, expect, it } from "vitest";
import {
  damerauLevenshteinAtMostOne,
  nameTokens,
  windowSnippet,
  wordMatchesWithTypo,
} from "../src/web/features/palette/paletteSearch.ts";

describe("paletteSearch 1-typo matching", () => {
  it("accepts equal strings, one transposition, one deletion, one insertion and one substitution", () => {
    expect(damerauLevenshteinAtMostOne("workflow", "workflow")).toBe(true);
    expect(damerauLevenshteinAtMostOne("worklfow", "workflow")).toBe(true);
    expect(damerauLevenshteinAtMostOne("browsr", "browser")).toBe(true);
    expect(damerauLevenshteinAtMostOne("browsser", "browser")).toBe(true);
    expect(damerauLevenshteinAtMostOne("browzer", "browser")).toBe(true);
  });

  it("rejects strings more than 1 edit apart", () => {
    expect(damerauLevenshteinAtMostOne("wrkflw", "workflow")).toBe(false);
    expect(damerauLevenshteinAtMostOne("brwsr", "browser")).toBe(false);
    expect(damerauLevenshteinAtMostOne("foo", "workflow")).toBe(false);
  });

  it("matches name tokens of at least 4 characters while skipping noisy short tokens", () => {
    const workflowTokens = nameTokens("workflow-hub");
    const browserTokens = nameTokens("browser-bridge");
    expect(wordMatchesWithTypo("worklfow", "workflow-hub", workflowTokens)).toBe(true);
    expect(wordMatchesWithTypo("browsr", "browser-bridge", browserTokens)).toBe(true);
    expect(wordMatchesWithTypo("hbu", "workflow-hub", workflowTokens)).toBe(false);
    expect(wordMatchesWithTypo("xyz", "workflow-hub", workflowTokens)).toBe(false);
  });
});

describe("windowSnippet", () => {
  it("keeps full leading context when the match fits within the 2-line budget and strips outer table pipes", () => {
    const raw = "| search | Use the dedicated tool for search queries |";
    const start = raw.indexOf("search queries");
    const result = windowSnippet(
      raw,
      [[start, start + "search queries".length]],
      ["search", "queries"],
      150,
    );
    expect(result.text).toBe("search | Use the dedicated tool for search queries");
    expect(result.highlights.map(([s, e]) => result.text.slice(s, e))).toEqual(["search queries"]);
  });

  it("trims only when the primary match falls past the visible budget and keeps as much lead as fits", () => {
    const raw =
      "A long prefix describing several configuration options across multiple workspaces before the loopback timeout occurs here.";
    const start = raw.indexOf("loopback timeout");
    const result = windowSnippet(
      raw,
      [[start, start + "loopback timeout".length]],
      ["loopback", "timeout"],
      75,
    );
    expect(result.text.startsWith("… ")).toBe(true);
    const [hs, he] = result.highlights[0]!;
    expect(result.text.slice(hs, he)).toBe("loopback timeout");
    expect(hs).toBeGreaterThan(25);
    expect(he).toBeLessThanOrEqual(75);
  });

  it("strips repeated pipe cells in linear time without backtracking", () => {
    const raw = `| Start ${"| ".repeat(40)}specialprobe |`;
    const start = raw.indexOf("specialprobe");
    const t0 = performance.now();
    const result = windowSnippet(
      raw,
      [[start, start + "specialprobe".length]],
      ["specialprobe"],
      150,
    );
    expect(performance.now() - t0).toBeLessThan(50);
    expect(result.highlights.map(([s, e]) => result.text.slice(s, e))).toEqual(["specialprobe"]);
  });
});
