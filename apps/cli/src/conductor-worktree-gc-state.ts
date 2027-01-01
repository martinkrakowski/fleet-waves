/**
 * The worktree sweep's schedule, kept across driver passes (GC1).
 *
 * A driver may restart at any time, and the hourly `conductor worktrees gc` is a
 * process of its own, so an in-memory time gate would start fresh each time and
 * no cadence could hold. (`conductor run --once` schedules no sweep at all.) This file stores the gate's two timestamps in the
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
  /** Per run: when gc first refused its worktree, when it last did, why, and the reason already raised to the owner. */
  readonly refusedHistory?: Readonly<Record<string, RefusedWorktreeHistoryEntry>>;
}

/** One run's refusal history (keyed by run id in the schedule). */
export interface RefusedWorktreeHistoryEntry {
  readonly firstRefusedAtMs: number;
  readonly lastRefusedAtMs: number;
  readonly reason: string;
  readonly alertedReason?: string | null;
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

/** The fields this reader understands; an unknown field makes the whole schedule unreadable. */
const WORKTREE_GC_SCHEDULE_FIELDS = new Set([
  'nextDueMs', 'lastRunMs', 'runningUntilMs', 'ownerToken', 'cursor', 'refusedMemo', 'refusedHistory',
]);

function validCursor(value: unknown): value is string {
  // eslint-disable-next-line no-control-regex
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_STATE_KEY_CHARS && !/[\u0000-\u001f\u007f]/.test(value);
}

function validHistoryEntry(key: string, raw: unknown): RefusedWorktreeHistoryEntry | null {
  if (
    key.length === 0 ||
    key.length > MAX_STATE_KEY_CHARS ||
    key === '__proto__' ||
    key === 'constructor' ||
    key === 'prototype' ||
    typeof raw !== 'object' ||
    raw === null ||
    Array.isArray(raw)
  ) {
    return null;
  }
  const { firstRefusedAtMs, lastRefusedAtMs, reason, alertedReason } = raw as Record<string, unknown>;
  if (
    !finite(firstRefusedAtMs) ||
    !finite(lastRefusedAtMs) ||
    firstRefusedAtMs < 0 ||
    lastRefusedAtMs < firstRefusedAtMs ||
    typeof reason !== 'string' ||
    reason.length === 0 ||
    (alertedReason !== undefined &&
      alertedReason !== null &&
      (typeof alertedReason !== 'string' || alertedReason.length === 0 || alertedReason.length > 40))
  ) {
    return null;
  }
  return { firstRefusedAtMs, lastRefusedAtMs, reason, ...(alertedReason !== undefined ? { alertedReason } : {}) };
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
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
        // A newer writer may rely on a field this reader does not know. Refuse the
        // whole record rather than rewrite it without that field.
        if (Object.keys(parsed).some((key) => !WORKTREE_GC_SCHEDULE_FIELDS.has(key))) {
          throw new WorktreeGcStateUnreadableError();
        }
        const { nextDueMs, lastRunMs, runningUntilMs, ownerToken, cursor, refusedMemo, refusedHistory } = parsed as Record<string, unknown>;
        // A `lastRunMs` of exactly null is what an earlier build wrote for its initial
        // negative infinity; it reads as "never ran". Every other non-finite value,
        // and a missing field, stays unreadable.
        const lastRun = lastRunMs === null ? 0 : lastRunMs;
        // A missing or malformed lease end is unreadable, never an expired lease.
        if (!finite(nextDueMs) || !finite(lastRun) || !finite(runningUntilMs)) {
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
          let memoCount = 0;
          for (const [key, expiry] of Object.entries(refusedMemo)) {
            if (memoCount >= WORKTREE_GC_MAX_MEMO_ENTRIES) {
              break;
            }
            if (
              key.length > 0 &&
              key.length <= MAX_STATE_KEY_CHARS &&
              key !== '__proto__' &&
              key !== 'constructor' &&
              key !== 'prototype' &&
              typeof expiry === 'number' &&
              Number.isSafeInteger(expiry) &&
              expiry >= 0 &&
              !Object.hasOwn(memo, key)
            ) {
              memo[key] = expiry;
              memoCount += 1;
            }
          }
        }
        let history: Record<string, RefusedWorktreeHistoryEntry> | undefined;
        if (refusedHistory !== undefined) {
          if (typeof refusedHistory !== 'object' || refusedHistory === null || Array.isArray(refusedHistory)) {
            throw new WorktreeGcStateUnreadableError();
          }
          history = {};
          let historyCount = 0;
          for (const [key, raw] of Object.entries(refusedHistory)) {
            if (historyCount >= WORKTREE_GC_MAX_MEMO_ENTRIES) {
              break;
            }
            const entry = validHistoryEntry(key, raw);
            if (entry !== null && !Object.hasOwn(history, key)) {
              history[key] = entry;
              historyCount += 1;
            }
          }
        }
        return {
          nextDueMs,
          lastRunMs: lastRun,
          runningUntilMs,
          ownerToken: typeof ownerToken === 'string' ? ownerToken : '',
          ...(cursor !== undefined ? { cursor } : {}),
          ...(memo !== undefined ? { refusedMemo: memo } : {}),
          ...(history !== undefined ? { refusedHistory: history } : {}),
        };
      } catch {
        throw new WorktreeGcStateUnreadableError();
      }
    },
    save: (schedule) => {
      // A time that is not finite would serialise as null and make the next read refuse
      // the file, so it is refused before it is written and the stored file stays as it was.
      // The lease end counts: a lease that does not end would write a null the next read refuses.
      if (!finite(schedule.nextDueMs) || !finite(schedule.lastRunMs) || !finite(schedule.runningUntilMs)) {
        throw new WorktreeGcStateUnwritableError();
      }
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
      // The shared lock takes over a gone holder's lock itself. A lock it refuses (a live holder, an
      // unattributed or malformed token, another host, a stale takeover guard) ends the wait in a
      // FileLockTimeoutError carrying a `reason`: the caller treats it as `lock` and skips.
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
