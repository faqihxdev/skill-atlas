type MermaidModules = readonly [typeof import("mermaid"), typeof import("./mermaidOrganic.ts")];

export const ORGANIC_LAYOUT = "organic";

let modulesPromise: Promise<MermaidModules> | null = null;

/** Loads Mermaid and the organic layout renderer once, retrying if a previous load failed. */
export function loadMermaidModules(): Promise<MermaidModules> {
  if (modulesPromise === null) {
    modulesPromise = Promise.all([import("mermaid"), import("./mermaidOrganic.ts")]).catch(
      (error: unknown) => {
        modulesPromise = null;
        throw error;
      },
    );
  }
  return modulesPromise;
}

/** Warms the dynamic Mermaid and organic-layout chunks ahead of render without throwing on failure. */
export function preloadMermaid(): Promise<void> {
  return loadMermaidModules().then(
    () => undefined,
    () => undefined,
  );
}
