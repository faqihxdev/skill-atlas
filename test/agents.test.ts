import { describe, expect, it } from "vitest";
import { configFixPrompt, setupPrompt } from "../src/web/shared/utils/agents.ts";

describe("agent prompts", () => {
  it("tailors the PATH fallback to desktop vs browser sessions", () => {
    const desktopPrompt = setupPrompt("C:/data/config.json", null, true);
    expect(desktopPrompt).toContain("click Add to PATH in Skill Atlas Preferences");
    expect(desktopPrompt).toContain("C:/data/config.json");

    const browserPrompt = setupPrompt("C:/data/config.json", null, false);
    expect(browserPrompt).toContain("node dist/cli.mjs");
    expect(browserPrompt).not.toContain("click Add to PATH in Skill Atlas Preferences");

    const explicitCli = setupPrompt("C:/data/config.json", "/opt/bin/skill-atlas", true);
    expect(explicitCli).not.toContain("not on PATH");
  });

  it("builds a broken-config repair prompt naming the config path without quoting file contents", () => {
    const desktopFix = configFixPrompt("C:/data/config.json", true);
    expect(desktopFix).toContain("`C:/data/config.json`");
    expect(desktopFix).toContain("skill-atlas config validate");
    expect(desktopFix).toContain("click Add to PATH in Skill Atlas Preferences");

    const browserFix = configFixPrompt("/tmp/config.json", false);
    expect(browserFix).toContain("`/tmp/config.json`");
    expect(browserFix).toContain("node dist/cli.mjs config validate");
  });
});
