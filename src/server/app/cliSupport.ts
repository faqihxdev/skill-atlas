/** The server features the CLI uses, reached through the app layer as `serve` reaches the server. */
import { ConfigStore } from "../features/config/store.ts";
import { configFileFor } from "../shared/plan.ts";

export { backendInfo, detectBackends } from "../features/ask/adapters/detect.ts";
export { configChecks } from "../features/config/checks.ts";
export {
  mergePatch,
  validateConfig,
  type ConfigSnapshot,
  type LocatedIssue,
  type WriteResult,
} from "../features/config/store.ts";
export type { ConfigStore };

/** The config.json a server on `dataDir` reads, through the same store and history. */
export function openConfigStore(dataDir: string, env: NodeJS.ProcessEnv): ConfigStore {
  const { file, managed } = configFileFor(dataDir, env);
  return new ConfigStore(file, managed);
}
