import type { ProviderId, Visibility } from "../../../shared/atlas.ts";
import { CATALOG } from "../../shared/catalog.ts";
import { pathKey, tildePath } from "../../shared/files.ts";
import type { ProviderSkillEntry, ScanPlan } from "../../shared/model.ts";
import type { AntigravitySkills } from "./providers.ts";
import { listSkillDir, type ScannedSkill, type SkillDirEntry } from "./skills.ts";

export interface VisibilityInput {
  plan: ScanPlan;
  skills: readonly ScannedSkill[];
  /** Listings already made, keyed by `pathKey`; listings made here are added. */
  listings: Map<string, SkillDirEntry[]>;
  antigravity: AntigravitySkills;
  /** Names Gemini CLI's settings turn off. */
  geminiDisabled: readonly string[];
}

export interface VisibilityResult {
  /** Entries of each provider's own skills folder. */
  providerSkills: Partial<Record<ProviderId, ProviderSkillEntry[]>>;
  /** Skills each provider loads, from any folder. */
  visible: Partial<Record<ProviderId, number>>;
  /** Hub skills each provider loads. */
  hubVisible: Partial<Record<ProviderId, number>>;
}

function modeFor(provider: ProviderId, skill: ScannedSkill): Visibility {
  if (provider === "codex") return skill.codexImplicit === false ? "manual" : "auto";
  if (!skill.node.userInvoked) return "auto";
  return provider === "antigravity" ? "hidden" : "manual";
}

/**
 * Sets how each enabled provider sees each skill: it loads a skill when one of the folders it
 * reads holds an entry that leads to the skill's real folder, after the provider's own rules.
 */
export async function applyVisibility(input: VisibilityInput): Promise<VisibilityResult> {
  const { plan, skills, listings } = input;
  const byName = new Map<string, ScannedSkill>();
  const byIdentity = new Map<string, ScannedSkill>();
  for (const skill of skills) {
    if (!byName.has(skill.node.name)) byName.set(skill.node.name, skill);
    byIdentity.set(skill.identity, skill);
  }
  const pending = new Map<string, Promise<SkillDirEntry[]>>();
  const listingOf = (dir: string, managed: readonly string[]): Promise<SkillDirEntry[]> => {
    const key = pathKey(dir);
    const done = listings.get(key);
    if (done) return Promise.resolve(done);
    let running = pending.get(key);
    if (!running) {
      running = listSkillDir(dir, { managed, checkSkillFile: true, known: byName }).then(
        (entries) => {
          listings.set(key, entries);
          return entries;
        },
      );
      pending.set(key, running);
    }
    return running;
  };
  const hasSkillFile = (entry: SkillDirEntry): boolean => {
    if (entry.hasSkillFile !== null) return entry.hasSkillFile;
    const skill = entry.identity === null ? undefined : byIdentity.get(entry.identity);
    return skill?.node.files.some((file) => file.kind === "skill") ?? false;
  };

  const result: VisibilityResult = { providerSkills: {}, visible: {}, hubVisible: {} };
  const sharedIdentities = new Set(
    skills
      .filter((skill) => skill.rootOrigin === "hub" || skill.rootOrigin === "config")
      .map((skill) => skill.identity),
  );

  for (const spec of CATALOG) {
    if (!plan.enabled.has(spec.id)) continue;
    const dirs = [...(plan.providerSkillDirs[spec.id] ?? [])];
    const exclude = new Map<string, ReadonlySet<string>>();
    if (spec.id === "antigravity") {
      for (const entry of input.antigravity.entries) {
        dirs.push(entry.path);
        exclude.set(pathKey(entry.path), new Set(entry.exclude));
      }
    }
    const disabled = new Set(spec.id === "gemini" ? input.geminiDisabled : []);
    const seen = new Set<string>();
    const unique = dirs.filter((dir) => {
      const key = pathKey(dir);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const listed = await Promise.all(unique.map((dir) => listingOf(dir, spec.managed)));
    const loads = new Set<string>();
    for (const [index, entries] of listed.entries()) {
      const excluded = exclude.get(pathKey(unique[index] ?? "")) ?? new Set<string>();
      for (const entry of entries) {
        if (entry.identity === null || excluded.has(entry.name) || disabled.has(entry.name)) {
          continue;
        }
        if (spec.realFoldersOnly && (entry.isLink || !hasSkillFile(entry))) continue;
        loads.add(entry.identity);
      }
    }
    let visible = 0;
    let hubVisible = 0;
    for (const skill of skills) {
      const sees = loads.has(skill.identity);
      skill.node.visibility[spec.id] = sees ? modeFor(spec.id, skill) : "missing";
      if (sees) {
        visible += 1;
        if (skill.rootOrigin === "hub") hubVisible += 1;
      }
    }
    result.visible[spec.id] = visible;
    result.hubVisible[spec.id] = hubVisible;

    const own = plan.ownSkillDirs[spec.id];
    if (own !== undefined) {
      const entries = await listingOf(own, spec.managed);
      result.providerSkills[spec.id] = entries
        .filter((entry) => entry.isLink || hasSkillFile(entry))
        .map((entry) => ({
          name: entry.name,
          isLink: entry.isLink,
          target: entry.target,
          shown: tildePath(entry.entryPath, plan.roots.home),
          shared: entry.identity !== null && sharedIdentities.has(entry.identity),
        }));
    }
  }
  return result;
}
