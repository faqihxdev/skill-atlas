import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { isMissing, reportError } from "../../shared/log.ts";

const stateSchema = z.object({
  version: z.literal(1),
  /** Finding ID to the time it was dismissed. */
  dismissed: z.record(z.string(), z.string()),
});
type State = z.infer<typeof stateSchema>;

function emptyState(): State {
  return { version: 1, dismissed: {} };
}

function parseState(text: string): State | null {
  try {
    return stateSchema.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}

/**
 * Dismissed findings, kept in the app's own data folder.
 * Nothing here writes into the folders being audited.
 */
export class DismissalStore {
  private state: State = emptyState();
  /** Folder that holds saved data this run could not read, or null. */
  damagedCopy: string | null = null;
  private writing: Promise<void> = Promise.resolve();
  private readonly dataDir: string;
  private readonly stateFile: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.stateFile = path.join(dataDir, "state.json");
  }

  async load(): Promise<void> {
    await fs.mkdir(this.dataDir, { recursive: true });
    const text = await this.readState();
    const saved = text === null ? emptyState() : parseState(text);
    if (saved === null) await this.setAside();
    this.state = saved ?? emptyState();
  }

  /** Null before the first save. Any other failure stops the start, so nothing is overwritten. */
  private async readState(): Promise<string | null> {
    try {
      return await fs.readFile(this.stateFile, "utf8");
    } catch (error) {
      if (isMissing(error)) return null;
      throw new Error(`Could not read the saved dismissals in ${this.stateFile}`, { cause: error });
    }
  }

  private async setAside(): Promise<void> {
    const folder = path.join(
      this.dataDir,
      `damaged-${new Date().toISOString().replace(/\D/g, "")}`,
    );
    await fs.mkdir(folder);
    await fs.rename(this.stateFile, path.join(folder, "state.json"));
    this.damagedCopy = folder;
    reportError("read-saved-dismissals", "state.json is damaged and was set aside", { folder });
  }

  isDismissed(findingId: string): boolean {
    return findingId in this.state.dismissed;
  }

  setDismissed(findingId: string, dismissed: boolean): Promise<void> {
    const op = this.writing
      .catch(() => undefined)
      .then(async () => {
        const nextDismissed = { ...this.state.dismissed };
        if (dismissed) nextDismissed[findingId] = new Date().toISOString();
        else delete nextDismissed[findingId];
        const nextState: State = { version: 1, dismissed: nextDismissed };
        const temp = `${this.stateFile}.tmp`;
        await fs.writeFile(temp, JSON.stringify(nextState, null, 2), "utf8");
        await fs.rename(temp, this.stateFile);
        this.state = nextState;
      });
    this.writing = op;
    return op;
  }
}
