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

/** The gate's persisted schedule. */
export interface WorktreeGcSchedule {
  readonly nextDueMs: number;
  readonly lastRunMs: number;
}

/** Where a gate keeps its schedule. */
export interface WorktreeGcScheduleStore {
  load(): WorktreeGcSchedule | null;
  save(schedule: WorktreeGcSchedule): void;
}

export const WORKTREE_GC_STATE_FILE = 'worktree-gc-state.json';

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** The schedule store backed by `<stateDir>/worktree-gc-state.json` (write is atomic, errors are swallowed). */
export function fileWorktreeGcScheduleStore(stateDir: string): WorktreeGcScheduleStore {
  const path = join(stateDir, WORKTREE_GC_STATE_FILE);
  return {
    load: () => {
      try {
        const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
        if (typeof parsed !== 'object' || parsed === null) {
          return null;
        }
        const { nextDueMs, lastRunMs } = parsed as Record<string, unknown>;
        return finite(nextDueMs) && finite(lastRunMs) ? { nextDueMs, lastRunMs } : null;
      } catch {
        return null;
      }
    },
    save: (schedule) => {
      try {
        mkdirSync(stateDir, { recursive: true });
        const temp = `${path}.${process.pid}.tmp`;
        writeFileSync(temp, `${JSON.stringify(schedule)}\n`, { mode: 0o600 });
        renameSync(temp, path);
      } catch {
        // a schedule that cannot be saved only costs an early sweep
      }
    },
  };
}
