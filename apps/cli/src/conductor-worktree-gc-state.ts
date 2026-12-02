/**
 * The worktree sweep's schedule, kept across driver passes (GC1).
 *
 * The live driver runs one `conductor run --live --once` process per pass, so an
 * in-memory time gate starts every pass fresh: it is due at once, every pass,
 * and no cadence can hold. This file stores the gate's two timestamps in the
 * state directory so the hourly, terminal-spacing and retry rules hold across
 * processes. A missing or unreadable file is "never swept" (due), never a
 * failure, and a write failure never reaches the driver.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { withFileLock } from './file-store.js';

/** The gate's persisted schedule. */
export interface WorktreeGcSchedule {
  readonly nextDueMs: number;
  readonly lastRunMs: number;
  /** While a sweep holds the schedule (a lease): another process's claim answers `lock` until then. */
  readonly runningUntilMs: number;
  /** Who holds the lease ('' when nobody): release and renewal compare this before they write. */
  readonly ownerToken: string;
}

/** The schedule could not be written: a claim that cannot be recorded is not a claim. */
export class WorktreeGcStateUnwritableError extends Error {
  constructor() {
    super('worktree gc schedule is not writable');
    this.name = 'WorktreeGcStateUnwritableError';
  }
}

/** Where a gate keeps its schedule. */
export interface WorktreeGcScheduleStore {
  load(): WorktreeGcSchedule | null;
  save(schedule: WorktreeGcSchedule): void;
  /**
   * Read-modify-write under an exclusive lock, so two processes cannot both
   * claim one due sweep. `decide` gets the stored schedule (null: never swept).
   */
  update<T>(decide: (current: WorktreeGcSchedule | null) => { readonly next: WorktreeGcSchedule | null; readonly result: T }): Promise<T>;
}

export const WORKTREE_GC_STATE_FILE = 'worktree-gc-state.json';

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** The schedule store backed by `<stateDir>/worktree-gc-state.json` (write is atomic; a failed write throws). */
export function fileWorktreeGcScheduleStore(stateDir: string): WorktreeGcScheduleStore {
  const path = join(stateDir, WORKTREE_GC_STATE_FILE);
  const store: WorktreeGcScheduleStore = {
    load: () => {
      try {
        const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
        if (typeof parsed !== 'object' || parsed === null) {
          return null;
        }
        const { nextDueMs, lastRunMs } = parsed as Record<string, unknown>;
        const { runningUntilMs, ownerToken } = parsed as Record<string, unknown>;
        return finite(nextDueMs) && finite(lastRunMs)
          ? {
              nextDueMs,
              lastRunMs,
              runningUntilMs: finite(runningUntilMs) ? runningUntilMs : 0,
              ownerToken: typeof ownerToken === 'string' ? ownerToken : '',
            }
          : null;
      } catch {
        return null;
      }
    },
    save: (schedule) => {
      // Atomic temp + rename; a failure propagates (a claim that was not recorded must not look claimed).
      mkdirSync(stateDir, { recursive: true });
      const temp = `${path}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify(schedule)}\n`, { mode: 0o600 });
      renameSync(temp, path);
    },
    update: async (decide) => {
      // A lock that cannot be taken in time is a thrown error: the caller treats it as `lock` and skips.
      return await withFileLock(`${path}.lock`, () => {
        const { next, result } = decide(store.load());
        if (next !== null) {
          try {
            store.save(next);
          } catch {
            throw new WorktreeGcStateUnwritableError();
          }
        }
        return result;
      }, { timeoutMs: 2_000 });
    },
  };
  return store;
}
