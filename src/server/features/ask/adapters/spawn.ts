import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { exists } from "../../../shared/files.ts";
import { reportError } from "../../../shared/log.ts";
import type { AgentExit, Command } from "./types.ts";

const STDERR_KEPT = 4000;
const SCRIPT = /\.(?:[cm]?js|ts)$/i;
const SHIM_BYTES = 4096;
/** A quoted target in an npm or pnpm `.cmd` shim: `"%dp0%\node_modules\…\codex.js"`. */
const CMD_TARGET = /"%~?dp0%?\\?([^"%]+?\.(?:exe|[cm]?js))"/gi;
/** A quoted absolute `.exe` in a launcher `.bat`. */
const BAT_TARGET = /"([a-z]:\\[^"]+?\.exe)"/i;

/** What a command file turns into once its shim is unwrapped. */
export type Unwrapped =
  | { kind: "ok"; command: Command }
  /** A launcher that points at a file that is gone, as self-updating CLIs leave behind. */
  | { kind: "stale" }
  | { kind: "unsupported" };

async function readHead(file: string): Promise<string> {
  const handle = await fs.open(file, "r");
  try {
    const buffer = Buffer.alloc(SHIM_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, SHIM_BYTES, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * Node cannot spawn a `.cmd` or `.bat` without a shell, and a shell rewrites quotes in JSON
 * arguments, so a shim is read to find the executable or script it starts.
 */
export async function unwrapShim(file: string): Promise<Unwrapped> {
  if (SCRIPT.test(file)) return { kind: "ok", command: { file: process.execPath, args: [file] } };
  const ext = path.extname(file).toLowerCase();
  if (ext !== ".cmd" && ext !== ".bat") {
    if (process.platform === "win32" && ext !== ".exe") return { kind: "unsupported" };
    return { kind: "ok", command: { file, args: [] } };
  }
  let text: string;
  try {
    text = await readHead(file);
  } catch {
    return { kind: "unsupported" };
  }
  const dir = path.dirname(file);
  if (ext === ".cmd") {
    const targets = [...text.matchAll(CMD_TARGET)]
      .map((match) => match[1] ?? "")
      .filter((target) => target !== "" && path.basename(target).toLowerCase() !== "node.exe");
    const target = targets.at(-1);
    if (target !== undefined) {
      const abs = path.resolve(dir, target);
      if (!(await exists(abs))) return { kind: "stale" };
      if (abs.toLowerCase().endsWith(".exe"))
        return { kind: "ok", command: { file: abs, args: [] } };
      const sibling = path.join(dir, "node.exe");
      const node = (await exists(sibling)) ? sibling : process.execPath;
      return { kind: "ok", command: { file: node, args: [abs] } };
    }
  }
  const exe = BAT_TARGET.exec(text)?.[1];
  if (exe !== undefined) {
    return (await exists(exe))
      ? { kind: "ok", command: { file: exe, args: [] } }
      : { kind: "stale" };
  }
  return { kind: "unsupported" };
}

/** A long-lived CLI speaking one JSON message per line on stdin and stdout. */
export interface StdioProcess {
  /** Writes one line; dropped once the process is closing. */
  write: (line: string) => void;
  /** Kills the process tree immediately. Idempotent. */
  close: () => void;
  readonly exited: Promise<AgentExit>;
}

interface SpawnStdioOptions {
  command: Command;
  args: readonly string[];
  cwd: string;
  /** Added to the server's environment. */
  env?: Readonly<Record<string, string>>;
  /** Each non-empty stdout line. */
  onLine: (line: string) => void;
}

/** Ends a CLI and every process it started. */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    const fallback = () => child.kill();
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    })
      .on("error", (error) => {
        reportError("ask-stop-agent", error);
        fallback();
      })
      .on("exit", (code) => {
        if (code !== 0) fallback();
      });
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

export function spawnStdio(options: SpawnStdioOptions): StdioProcess {
  // No shell: on Windows `cmd.exe` would rewrite quotes in JSON arguments. Shims are resolved first.
  const child = spawn(options.command.file, [...options.command.args, ...options.args], {
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    shell: false,
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  let pending = "";
  let closed = false;

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    pending += chunk;
    let end = pending.indexOf("\n");
    while (end !== -1) {
      const line = pending.slice(0, end).trim();
      pending = pending.slice(end + 1);
      if (line) options.onLine(line);
      end = pending.indexOf("\n");
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_KEPT);
  });
  child.stdin.on("error", () => undefined);

  const exited = new Promise<AgentExit>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      closed = true;
      if (pending.trim()) options.onLine(pending.trim());
      resolve({ code, stderr });
    });
  });

  return {
    write: (line) => {
      if (closed || child.stdin.destroyed) return;
      child.stdin.write(`${line}\n`);
    },
    close: () => {
      if (closed) return;
      closed = true;
      child.stdin.end();
      killTree(child);
    },
    exited,
  };
}

/** Runs a short command and returns the start of its stdout, or null when it fails or hangs. */
export function runBrief(
  command: Command,
  args: readonly string[],
  options: { timeoutMs: number; maxBytes: number; cwd?: string },
): Promise<string | null> {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    let child: ChildProcess;
    try {
      child = spawn(command.file, [...command.args, ...args], {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
        ...(options.cwd ? { cwd: options.cwd } : {}),
      });
    } catch {
      resolve(null);
      return;
    }
    const finish = (value: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killTree(child);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), options.timeoutMs);
    timer.unref();
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      out += chunk;
      if (out.length >= options.maxBytes) finish(out.slice(0, options.maxBytes));
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code === 0 ? out : null));
  });
}
