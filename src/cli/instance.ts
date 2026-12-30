import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import * as z from "zod/mini";
import { processAlive } from "../server/shared/lock.ts";
import { isMissing } from "../server/shared/log.ts";
import { urlHost } from "../shared/ports.ts";

/**
 * One server per data folder. The server holds `server.lock` while it runs and describes itself in
 * `instance.json`, so the CLI, the desktop app and autostart join it instead of starting another.
 */
const INSTANCE_FILE = "instance.json";
const LOCK_FILE = "server.lock";
/** A lock younger than this belongs to a server that may still be scanning before it listens. */
const STARTING_MS = 15_000;

const pidSchema = z.int().check(z.gte(1));

const instanceSchema = z
  .object({
    app: z.literal("skill-atlas"),
    version: z.string(),
    apiVersion: z.number(),
    pid: pidSchema,
    port: z.int().check(z.gte(1), z.lte(65_535)),
    url: z.string(),
    startedAt: z.string(),
    controlToken: z.string(),
    dataDirId: z.string(),
  })
  // The control token is sent to this address, so it may only name this computer.
  .check(
    z.refine(({ url, port }) =>
      ["127.0.0.1", "::1"].some((host) => url === `http://${urlHost(host)}:${port}`),
    ),
  );
export type Instance = z.infer<typeof instanceSchema>;

const lockSchema = z.object({ pid: z.number(), at: z.number() });

const healthSchema = z.object({
  app: z.literal("skill-atlas"),
  dataDirId: z.optional(z.string()),
  apiVersion: z.optional(z.number()),
  version: z.optional(z.string()),
  commit: z.optional(z.nullable(z.string())),
  pid: z.optional(pidSchema),
});
export type Health = z.infer<typeof healthSchema>;

/** Names a data folder in `/api/health` without saying where it is. */
export function dataDirId(dataDir: string): string {
  const resolved = path.resolve(dataDir);
  const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  return createHash("sha256").update(key).digest("hex").slice(0, 12);
}

export function instanceFile(dataDir: string): string {
  return path.join(dataDir, INSTANCE_FILE);
}

async function readJson<T>(file: string, schema: z.ZodMiniType<T>): Promise<T | null> {
  try {
    const parsed = schema.safeParse(JSON.parse(await fs.readFile(file, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch (error) {
    if (isMissing(error) || error instanceof SyntaxError) return null;
    throw error;
  }
}

export function readInstance(dataDir: string): Promise<Instance | null> {
  return readJson(instanceFile(dataDir), instanceSchema);
}

/** Written to a temporary name first, so a reader never sees half a file. Only the user may read it. */
export async function writeInstance(dataDir: string, instance: Instance): Promise<void> {
  const file = instanceFile(dataDir);
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(instance, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temp, file);
}

export async function health(url: string, timeoutMs = 1500): Promise<Health | null> {
  try {
    const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return null;
    const parsed = healthSchema.safeParse(await response.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The server described by `instance.json`, if that same process is up and serves this data folder. */
export async function liveInstance(dataDir: string): Promise<Instance | null> {
  const instance = await readInstance(dataDir);
  if (instance === null || instance.dataDirId !== dataDirId(dataDir)) return null;
  if (!processAlive(instance.pid)) return null;
  const answer = await health(instance.url);
  return answer?.pid === instance.pid && answer.dataDirId === instance.dataDirId ? instance : null;
}

export type LockResult = { held: true; release: () => Promise<void> } | { held: false };

/**
 * Takes `server.lock` with an exclusive create. A lock left by a process that is gone, or one old
 * enough that its server should be listening but no live `instance.json` names it, is stale and
 * replaced. `held: false` means another server owns, or is starting on, this data folder.
 */
export async function acquireLock(
  dataDir: string,
  now: () => number = Date.now,
): Promise<LockResult> {
  const file = path.join(dataDir, LOCK_FILE);
  await fs.mkdir(dataDir, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await fs.writeFile(file, JSON.stringify({ pid: process.pid, at: now() }), { flag: "wx" });
      return {
        held: true,
        release: async () => {
          const current = await readJson(file, lockSchema);
          if (current?.pid === process.pid) await fs.rm(file, { force: true });
          const instance = await readInstance(dataDir);
          if (instance?.pid === process.pid) await fs.rm(instanceFile(dataDir), { force: true });
        },
      };
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
    const lock = await readJson(file, lockSchema);
    if (lock !== null && processAlive(lock.pid)) {
      if (now() - lock.at < STARTING_MS) return { held: false };
      if ((await liveInstance(dataDir))?.pid === lock.pid) return { held: false };
    }
    await fs.rm(file, { force: true });
  }
  return { held: false };
}

/** Waits for a server that holds the lock but is still starting to write a live `instance.json`. */
export async function waitForInstance(
  dataDir: string,
  timeoutMs = STARTING_MS,
): Promise<Instance | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const instance = await liveInstance(dataDir);
    if (instance !== null) return instance;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return null;
}

/** Asks a server to stop through `/api/shutdown` with its control token. */
export async function requestShutdown(instance: Instance, timeoutMs = 5000): Promise<boolean> {
  try {
    const response = await fetch(`${instance.url}/api/shutdown`, {
      method: "POST",
      headers: { authorization: `Bearer ${instance.controlToken}`, "x-skill-atlas": "1" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return false;
  } catch {
    return false;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processAlive(instance.pid) && (await health(instance.url, 500)) === null) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}
