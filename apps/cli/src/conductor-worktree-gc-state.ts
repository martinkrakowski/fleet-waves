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

import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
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
  /** The last run id the previous bounded scan evaluated; absent when the next scan starts from the beginning. */
  readonly cursor?: string | null;
  /** Refused run ids and the epoch ms until which later sweeps skip them. */
  readonly refusedMemo?: Readonly<Record<string, number>>;
}

/** The stored schedule exists but cannot be read or parsed: fail closed, never "never swept". */
export class WorktreeGcStateUnreadableError extends Error {
  constructor() {
    super('worktree gc schedule is not readable');
    this.name = 'WorktreeGcStateUnreadableError';
  }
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
  /** null only when no schedule was ever stored; an unreadable or corrupt one throws WorktreeGcStateUnreadableError. */
  load(): WorktreeGcSchedule | null;
  save(schedule: WorktreeGcSchedule): void;
  /**
   * Read-modify-write under an exclusive lock, so two processes cannot both
   * claim one due sweep. `decide` gets the stored schedule (null: never swept).
   */
  update<T>(decide: (current: WorktreeGcSchedule | null) => { readonly next: WorktreeGcSchedule | null; readonly result: T }): Promise<T>;
}

export const WORKTREE_GC_STATE_FILE = 'worktree-gc-state.json';

/** The longest cursor or memo key kept; one run id. */
const MAX_STATE_KEY_CHARS = 256;
/** The most refused-run memo entries kept. */
export const WORKTREE_GC_MAX_MEMO_ENTRIES = 4096;

function validCursor(value: unknown): value is string {
  // eslint-disable-next-line no-control-regex
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_STATE_KEY_CHARS && !/[\u0000-\u001f\u007f]/.test(value);
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * A lock file whose holder process is gone (token `<pid>-...`, same host) is
 * removed, so a crashed sweeper cannot block the schedule forever. A live or
 * unparseable holder is left alone.
 */
export function reclaimDeadLock(lockPath: string): void {
  try {
    const holder = readFileSync(lockPath, 'utf8');
    const pid = Number(/^(\d+)-/.exec(holder)?.[1]);
    if (!Number.isInteger(pid) || pid <= 0) {
      return;
    }
    try {
      process.kill(pid, 0);
      return; // alive (EPERM also throws, below)
    } catch (error) {
      if ((error as { code?: string }).code !== 'ESRCH') {
        return;
      }
    }
    if (readFileSync(lockPath, 'utf8') === holder) {
      unlinkSync(lockPath);
    }
  } catch {
    // no lock, or not ours to judge
  }
}

/** The schedule store backed by `<stateDir>/worktree-gc-state.json` (write is atomic; a failed write throws). */
export function fileWorktreeGcScheduleStore(stateDir: string): WorktreeGcScheduleStore {
  const path = join(stateDir, WORKTREE_GC_STATE_FILE);
  const store: WorktreeGcScheduleStore = {
    load: () => {
      let text: string;
      try {
        text = readFileSync(path, 'utf8');
      } catch (error) {
        if ((error as { code?: string }).code === 'ENOENT') {
          return null;
        }
        throw new WorktreeGcStateUnreadableError();
      }
      try {
        const parsed: unknown = JSON.parse(text);
        if (typeof parsed !== 'object' || parsed === null) {
          throw new WorktreeGcStateUnreadableError();
        }
        const { nextDueMs, lastRunMs, runningUntilMs, ownerToken, cursor, refusedMemo } = parsed as Record<string, unknown>;
        if (!finite(nextDueMs) || !finite(lastRunMs)) {
          throw new WorktreeGcStateUnreadableError();
        }
        // A present but malformed field is unreadable state, never silently dropped.
        if (cursor !== undefined && cursor !== null && !validCursor(cursor)) {
          throw new WorktreeGcStateUnreadableError();
        }
        let memo: Record<string, number> | undefined;
        if (refusedMemo !== undefined) {
          if (typeof refusedMemo !== 'object' || refusedMemo === null || Array.isArray(refusedMemo)) {
            throw new WorktreeGcStateUnreadableError();
          }
          memo = {};
          for (const [key, expiry] of Object.entries(refusedMemo)) {
            if (Object.keys(memo).length >= WORKTREE_GC_MAX_MEMO_ENTRIES) {
              break;
            }
            if (key.length > 0 && key.length <= MAX_STATE_KEY_CHARS && finite(expiry)) {
              memo[key] = expiry;
            }
          }
        }
        return {
          nextDueMs,
          lastRunMs,
          runningUntilMs: finite(runningUntilMs) ? runningUntilMs : 0,
          ownerToken: typeof ownerToken === 'string' ? ownerToken : '',
          ...(cursor !== undefined ? { cursor } : {}),
          ...(memo !== undefined ? { refusedMemo: memo } : {}),
        };
      } catch {
        throw new WorktreeGcStateUnreadableError();
      }
    },
    save: (schedule) => {
      // Atomic temp + rename; a failure propagates (a claim that was not recorded must not look claimed).
      mkdirSync(stateDir, { recursive: true });
      // An unpredictable name opened exclusively: nothing can pre-place a link at it.
      const temp = `${path}.${randomBytes(8).toString('hex')}.tmp`;
      try {
        writeFileSync(temp, `${JSON.stringify(schedule)}\n`, { mode: 0o600, flag: 'wx' });
        renameSync(temp, path);
      } catch (error) {
        try {
          unlinkSync(temp);
        } catch {
          // nothing to clean
        }
        throw error;
      }
    },
    update: async (decide) => {
      // A lock that cannot be taken in time is a thrown error: the caller treats it as `lock` and skips.
      reclaimDeadLock(`${path}.lock`);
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
