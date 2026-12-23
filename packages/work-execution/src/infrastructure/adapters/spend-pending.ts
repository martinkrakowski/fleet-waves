/**
 * The spend ledger's pending markers: one empty file per append under
 * `<stateDir>/telemetry/spend-ledger-<month>.pending/`, named by the SHA-256 of
 * the row's `attemptId`. It is written before the month write and removed only
 * once the row is known to be stored, so an entry that remains means a row may
 * be missing. An append still in flight therefore reads as a gap. An operator
 * clears a gap by removing the entries. No entry is ever opened for reading.
 * Every call makes a fixed number of filesystem attempts and never throws.
 */

import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import { join } from 'node:path';

const PROBE_PREFIX = 'probe-';
const CREATE_FLAGS = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY;

export function spendPendingPath(stateDir: string, month: string): string {
  return join(stateDir, 'telemetry', `spend-ledger-${month}.pending`);
}

function entryName(attemptId: string): string {
  return createHash('sha256').update(attemptId).digest('hex');
}

async function syncAndClose(path: string, flags: number): Promise<void> {
  const handle = await fs.open(path, flags);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Write one marker durably; `false` when the entry or one of its directories could not be. */
export async function armSpendPending(
  stateDir: string,
  month: string,
  attemptId: string,
): Promise<boolean> {
  const directory = spendPendingPath(stateDir, month);
  try {
    await fs.mkdir(directory, { recursive: true });
    try {
      await syncAndClose(join(directory, entryName(attemptId)), CREATE_FLAGS);
    } catch (error: unknown) {
      if ((error as { code?: unknown } | null)?.code !== 'EEXIST') {
        return false;
      }
    }
    // Without these a power loss could keep the month write and lose the marker.
    for (const parent of [directory, join(stateDir, 'telemetry'), stateDir]) {
      await syncAndClose(parent, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
    }
    return true;
  } catch {
    return false;
  }
}

export async function disarmSpendPending(
  stateDir: string,
  month: string,
  attemptId: string,
): Promise<void> {
  try {
    await fs.unlink(join(spendPendingPath(stateDir, month), entryName(attemptId)));
  } catch {
    // An entry that stays is excluded once its attempt id is passed as settled.
  }
}

/** Throws unless a file can be created, written and removed in the directory. */
async function probeWritable(directory: string): Promise<void> {
  const probe = join(directory, `${PROBE_PREFIX}${randomUUID()}`);
  const handle = await fs.open(probe, CREATE_FLAGS);
  try {
    await handle.write('1');
  } finally {
    await handle.close();
    await fs.unlink(probe);
  }
}

/**
 * Whether the month's markers report a gap: an entry that belongs to no settled
 * attempt, or a directory that cannot be trusted to record one. An append that
 * arms after the listing may be missed: it is later than the check.
 */
export async function hasSpendPending(
  stateDir: string,
  month: string,
  settledAttemptIds: readonly string[],
): Promise<boolean> {
  const directory = spendPendingPath(stateDir, month);
  try {
    await fs.mkdir(directory, { recursive: true });
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory()) {
      return true;
    }
    await probeWritable(directory);
    let settled: Set<string> | null = null;
    for await (const entry of await fs.opendir(directory)) {
      if (entry.name.startsWith(PROBE_PREFIX)) {
        continue;
      }
      settled ??= new Set(settledAttemptIds.map(entryName));
      if (!settled.has(entry.name)) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}
