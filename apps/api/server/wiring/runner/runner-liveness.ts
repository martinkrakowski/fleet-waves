// Last-seen store for authenticated runners. Each authenticated pull records the runner's
// identifier and the injected clock; the store holds at most MAX_TRACKED_RUNNERS entries and
// drops the oldest slot when a new runner arrives at capacity. Only identifiers and ages leave
// this module: no credential, digest, path or host scope is ever stored or returned.
import { RUNNER_ID_PATTERN } from "./runner-credentials.js";

export const MAX_TRACKED_RUNNERS = 256;

export interface RunnerLivenessEntry {
  readonly runnerId: string;
  readonly ageMs: number;
}

export interface RunnerLivenessStoreOptions {
  readonly now?: () => number;
}

export class RunnerLivenessStore {
  private readonly lastSeen = new Map<string, number>();
  private readonly now: () => number;

  constructor(options: RunnerLivenessStoreOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  record(runnerId: string): void {
    if (typeof runnerId !== "string" || !RUNNER_ID_PATTERN.test(runnerId)) {
      return;
    }
    const current = this.now();
    if (!Number.isFinite(current)) {
      return;
    }
    const existing = this.lastSeen.get(runnerId);
    if (existing !== undefined) {
      const next = Math.max(existing, current);
      this.lastSeen.delete(runnerId);
      this.lastSeen.set(runnerId, next);
      return;
    }
    if (this.lastSeen.size >= MAX_TRACKED_RUNNERS) {
      const oldest = this.lastSeen.keys().next().value;
      if (oldest !== undefined) {
        this.lastSeen.delete(oldest);
      }
    }
    this.lastSeen.set(runnerId, current);
  }

  ageMs(runnerId: string): number | null {
    if (typeof runnerId !== "string") {
      return null;
    }
    const seenAt = this.lastSeen.get(runnerId);
    if (seenAt === undefined) {
      return null;
    }
    const now = this.now();
    if (!Number.isFinite(now)) {
      return null;
    }
    return Math.max(0, now - seenAt);
  }

  list(): RunnerLivenessEntry[] {
    const now = this.now();
    if (!Number.isFinite(now)) {
      return [];
    }
    return [...this.lastSeen.entries()].map(([runnerId, seenAt]) => ({ runnerId, ageMs: Math.max(0, now - seenAt) }));
  }

  clear(): void {
    this.lastSeen.clear();
  }
}

let store = new RunnerLivenessStore();
export function getRunnerLivenessStore(): RunnerLivenessStore {
  return store;
}
/** Replace the process store (tests and startup); returns the new one. */
export function resetRunnerLivenessStore(options?: RunnerLivenessStoreOptions): RunnerLivenessStore {
  store = new RunnerLivenessStore(options);
  return store;
}
