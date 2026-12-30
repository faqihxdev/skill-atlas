export const EXIT = { ok: 0, usage: 1, failed: 2, blocked: 3 } as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export class UsageError extends Error {}

/** A refusal with a stable code for `--json` callers and an exit code of 3. */
export class BlockedError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** One JSON document on stdout, for agents and scripts. */
export function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

export function print(text: string): void {
  console.log(text);
}

/** Progress and warnings go to stderr, so stdout stays one parsable answer. */
export function note(text: string): void {
  console.error(text);
}

const SECRET_KEY = /token|secret|passw|api[-_]?key|authorization|credential|cookie/i;

/** True when any key on the way to a value looks like it names a secret. */
export function isSecretPointer(pointer: string): boolean {
  return pointer.split("/").some((key) => SECRET_KEY.test(key));
}

/** Config holds paths and names only, but a value under a secret-looking key is never printed. */
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      SECRET_KEY.test(key) ? "[redacted]" : redact(item),
    ]),
  );
}
