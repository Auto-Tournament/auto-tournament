/**
 * Which vetoes wait for a free server right now (./serverGate.ts works it
 * out). No imports, so the integration object can answer without loading the
 * database layer.
 */

let waiting: ReadonlySet<string> = new Set();

/** Whether `slug`'s veto is waiting for a free server. */
export function vetoWaitsForServer(slug: string): boolean {
  return waiting.has(slug);
}

export function waitingForServer(): ReadonlySet<string> {
  return waiting;
}

export function setWaitingForServer(slugs: Iterable<string>): void {
  waiting = new Set(slugs);
}
