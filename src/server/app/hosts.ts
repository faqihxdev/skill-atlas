const NAMES = ["127.0.0.1", "localhost", "[::1]"];

/**
 * The Host and Origin values this server answers. A server on port 0 learns its port only once it
 * listens, and no request can arrive before then, so the guard is filled in the listening callback.
 */
export class HostGuard {
  private readonly hosts = new Set<string>();

  constructor(ports: readonly number[] = []) {
    for (const port of ports) this.allowPort(port);
  }

  allowPort(port: number): void {
    for (const name of NAMES) this.hosts.add(`${name}:${port}`);
  }

  has(host: string): boolean {
    return this.hosts.has(host);
  }

  hasOrigin(origin: string): boolean {
    return origin.startsWith("http://") && this.hosts.has(origin.slice("http://".length));
  }
}
