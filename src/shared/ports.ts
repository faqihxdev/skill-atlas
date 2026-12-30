/** The owner's running copy, and the port `serve --port auto` tries first. */
export const API_PORT = 4717;
export const DEV_WEB_PORT = 4718;
export const DEV_API_PORT = 4719;

/** A host as a URL or a Host header writes it: an IPv6 address goes in brackets. */
export function urlHost(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
}

/** Accepts 0, which asks the system for a free port, or 1024 to 65535. */
export function portFrom(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65535))) {
    throw new Error(`${name} must be 0 or a whole number from 1024 to 65535, not "${raw}".`);
  }
  return port;
}
