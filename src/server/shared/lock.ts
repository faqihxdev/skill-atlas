import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { isMissing } from "./log.ts";

/** A lock that names no process may be one still being written; an older one is damaged. */
const UNREADABLE_MS = 5_000;
const WAIT_MS = 5_000;
const RETRY_MS = 25;
/** Windows answers like this for a moment while another process deletes the same file. */
const BUSY = new Set(["EPERM", "EACCES", "EBUSY"]);
const BUSY_TRIES = 12;

const lockSchema = z.object({
  pid: z.number().int().positive(),
  at: z.number(),
  token: z.string(),
});

function codeOf(error: unknown): string {
  return error instanceof Error && "code" in error ? String(error.code) : "";
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return codeOf(error) === "EPERM";
  }
}

/** Another process kept the lock for the whole wait. */
export class LockBusyError extends Error {}

async function readIfPresent(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** Tries again while Windows holds the file, so a holder is sure to see and free its own lock. */
async function whileBusy<T>(op: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    try {
      return await op();
    } catch (error) {
      if (!BUSY.has(codeOf(error)) || Date.now() >= deadline) throw error;
      await setTimeout(RETRY_MS);
    }
  }
}

async function olderThan(file: string, ms: number): Promise<boolean> {
  const stat = await fs.stat(file).catch(() => null);
  return stat !== null && Date.now() - stat.mtimeMs > ms;
}

function remove(file: string): Promise<void> {
  return whileBusy(() => fs.rm(file, { force: true }));
}

function newLock(): string {
  return JSON.stringify({ pid: process.pid, at: Date.now(), token: randomUUID() });
}

function ownerPid(text: string): number | null {
  try {
    return lockSchema.parse(JSON.parse(text)).pid;
  } catch {
    return null;
  }
}

/** A live process keeps its lock however long it takes: it may only be paused, or the PC asleep. */
async function isStale(file: string): Promise<boolean> {
  const text = await readIfPresent(file).catch((error: unknown) => {
    if (BUSY.has(codeOf(error))) return null;
    throw error;
  });
  if (text === null) return false;
  const pid = ownerPid(text);
  return pid === null ? olderThan(file, UNREADABLE_MS) : !processAlive(pid);
}

/**
 * Removes a lock whose process is gone. Only the holder of the guard file may, and it looks again
 * first, so two waiting processes cannot delete each other's new lock.
 */
async function clearStale(file: string): Promise<void> {
  if (!(await isStale(file))) return;
  const guard = `${file}.stale`;
  try {
    await fs.writeFile(guard, newLock(), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (codeOf(error) !== "EEXIST" && !BUSY.has(codeOf(error))) throw error;
    if (await isStale(guard)) await remove(guard);
    return;
  }
  try {
    if (await isStale(file)) await remove(file);
  } finally {
    await remove(guard);
  }
}

/**
 * Runs `op` while holding `file`, created exclusively, so one process at a time runs it. `op` gets
 * `held`, which says whether the lock is still its own: someone may have deleted it by hand.
 */
export async function withFileLock<T>(
  file: string,
  op: (held: () => Promise<boolean>) => Promise<T>,
  waitMs = WAIT_MS,
): Promise<T> {
  const mine = newLock();
  const deadline = Date.now() + waitMs;
  await fs.mkdir(path.dirname(file), { recursive: true });
  for (let busy = 0; ;) {
    try {
      await fs.writeFile(file, mine, { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if (codeOf(error) !== "EEXIST") {
        busy += 1;
        if (!BUSY.has(codeOf(error)) || busy === BUSY_TRIES) throw error;
      }
    }
    await clearStale(file);
    if (Date.now() >= deadline) throw new LockBusyError("The lock is held by another process");
    await setTimeout(RETRY_MS + Math.random() * RETRY_MS);
  }
  const held = async () => (await whileBusy(() => readIfPresent(file))) === mine;
  try {
    return await op(held);
  } finally {
    if (await held()) await remove(file);
  }
}
