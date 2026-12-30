type Fields = Record<string, string | number | boolean>;

const REPEAT_MS = 10 * 60 * 1000;
const REMEMBERED = 200;
const lastReported = new Map<string, number>();

function line(level: "info" | "error", event: string, fields: Fields): string {
  const details = Object.entries(fields).map(([key, value]) => `${key}=${JSON.stringify(value)}`);
  return [new Date().toISOString(), level, event, ...details].join(" ");
}

let infoToStderr = false;

/** Leaves stdout to the one machine-readable line that `serve --json-ready` promises. */
export function sendLogsToStderr(): void {
  infoToStderr = true;
}

export function log(event: string, fields: Fields = {}): void {
  if (infoToStderr) console.error(line("info", event, fields));
  else console.log(line("info", event, fields));
}

/**
 * A failure that repeats with every scan is written once per interval. Never pass on what a
 * config file contains: those hold tokens.
 */
export function reportError(operation: string, error: unknown, fields: Fields = {}): void {
  const message = error instanceof Error ? error.message : String(error);
  const key = JSON.stringify([operation, message, fields]);
  const now = Date.now();
  if (now - (lastReported.get(key) ?? Number.NEGATIVE_INFINITY) < REPEAT_MS) return;
  if (lastReported.size >= REMEMBERED) lastReported.clear();
  lastReported.set(key, now);
  console.error(line("error", operation, { ...fields, message }));
  if (!(error instanceof Error)) return;
  if (error.stack) console.error(error.stack);
  if (error.cause) console.error("Caused by:", error.cause);
}

const MISSING = new Set(["ENOENT", "ENOTDIR"]);

export function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && MISSING.has(String(error.code));
}

/** For reads where a missing file is normal and anything else is a failure worth a line. */
export function reportUnlessMissing(operation: string, error: unknown, fields: Fields = {}): void {
  if (!isMissing(error)) reportError(operation, error, fields);
}
