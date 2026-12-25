/**
 * The spend ledger's pending markers: one empty file per append under
 * `<stateDir>/telemetry/spend-ledger-<month>.pending/`, named by the SHA-256 of
 * the row's `attemptId`. It is written before the month write and removed only
 * once the row is known to be stored, so an entry that remains means a row may
 * be missing. An append still in flight therefore reads as a gap. An operator
 * clears a gap by removing an entry, and each such removal is recorded first in
 * `spend-ledger-<month>.cleared.jsonl`. No entry is ever opened for reading.
 * Every call makes a fixed number of filesystem attempts and never throws.
 */

import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import { join } from 'node:path';

import { withFileLock } from './file-store.js';

const PROBE_PREFIX = 'probe-';
const CREATE_FLAGS = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY;
const RECORD_FLAGS =
  fsConstants.O_CREAT | fsConstants.O_APPEND | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW;
/** How long a clear waits for another clear of the same month. */
const CLEAR_LOCK_TIMEOUT_MS = 5_000;
/** The suffix of an entry a clear has taken aside; it still counts as a gap. */
const CLAIM_SUFFIX = '.clearing';

export function spendPendingPath(stateDir: string, month: string): string {
  return join(stateDir, 'telemetry', `spend-ledger-${month}.pending`);
}

function entryName(attemptId: string): string {
  return createHash('sha256').update(attemptId).digest('hex');
}

/** An entry's name, the only form an operator may list or remove. */
export const SPEND_MARKER_PATTERN = /^[0-9a-f]{64}$/;

/** A marker younger than this may belong to an append still running and is not removed. */
const CLEAR_MIN_AGE_MS = 5 * 60 * 1000;

/** The listing's bound. */
const MAX_LISTED_ENTRIES = 1_000;

export function spendPendingMarker(attemptId: string): string {
  return entryName(attemptId);
}

export interface SpendPendingNames {
  readonly markers: readonly string[];
  /** Entries that are not marker names; they are a gap too, and are not removed here. */
  readonly otherEntries: number;
  readonly truncated: boolean;
}

/** True when the pending directory exists; throws when the path is anything else. */
async function hasPendingDirectory(directory: string): Promise<boolean> {
  try {
    if ((await fs.lstat(directory)).isDirectory()) {
      return true;
    }
  } catch (error: unknown) {
    if ((error as { code?: unknown } | null)?.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
  throw new Error('spend pending path is not a directory');
}

/** The month's entries, sorted, without creating anything. Throws when they cannot be listed. */
export async function listSpendPendingNames(stateDir: string, month: string): Promise<SpendPendingNames> {
  const directory = spendPendingPath(stateDir, month);
  const found = new Set<string>();
  let otherEntries = 0;
  let truncated = false;
  if (await hasPendingDirectory(directory)) {
    for await (const entry of await fs.opendir(directory)) {
      if (entry.name.startsWith(PROBE_PREFIX)) {
        continue;
      }
      if (found.size + otherEntries >= MAX_LISTED_ENTRIES) {
        truncated = true;
        break;
      }
      const name = entry.name.endsWith(CLAIM_SUFFIX)
        ? entry.name.slice(0, -CLAIM_SUFFIX.length)
        : entry.name;
      if (SPEND_MARKER_PATTERN.test(name)) {
        found.add(name);
      } else {
        otherEntries += 1;
      }
    }
  }
  const markers = [...found].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return { markers, otherEntries, truncated };
}

/** Sync a directory's entries to disk. Throws when it cannot. */
export async function syncDirectory(directory: string): Promise<void> {
  await syncAndClose(directory, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY);
}

/** Put a claimed entry back under its name, keeping a newer entry that is already there. */
async function restoreClaim(claim: string, entry: string): Promise<void> {
  try {
    await fs.link(claim, entry);
  } catch (error: unknown) {
    if ((error as { code?: unknown } | null)?.code !== 'EEXIST') {
      throw error;
    }
  }
  await fs.unlink(claim);
}

/** Append one durable line saying that a marker is being cleared. Throws when it cannot. */
export async function recordSpendClear(
  stateDir: string,
  month: string,
  record: { readonly marker: string; readonly recorded: boolean | null; readonly clearedAtIso: string },
): Promise<void> {
  const directory = join(stateDir, 'telemetry');
  const handle = await fs.open(join(directory, `spend-ledger-${month}.cleared.jsonl`), RECORD_FLAGS, 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(record)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(directory);
}

/**
 * Remove one entry durably, unless it is recent or `confirm` keeps it. The entry
 * is renamed aside before it is judged, so an append arming the same attempt
 * meanwhile writes a new entry that this removal cannot reach. Clears of one
 * month run one at a time, since they share the name set aside. Throws on any
 * failure but absence, leaving a gap in place.
 */
export async function removeSpendPending(
  stateDir: string,
  month: string,
  marker: string,
  confirm: () => Promise<boolean>,
): Promise<'removed' | 'absent' | 'recent' | 'kept'> {
  const directory = spendPendingPath(stateDir, month);
  if (!SPEND_MARKER_PATTERN.test(marker) || !(await hasPendingDirectory(directory))) {
    return 'absent';
  }
  return withFileLock(`${directory}.lock`, () => removeUnderLock(directory, marker, confirm), {
    timeoutMs: CLEAR_LOCK_TIMEOUT_MS,
  });
}

async function removeUnderLock(
  directory: string,
  marker: string,
  confirm: () => Promise<boolean>,
): Promise<'removed' | 'absent' | 'recent' | 'kept'> {
  const entry = join(directory, marker);
  const claim = `${entry}${CLAIM_SUFFIX}`;
  try {
    await fs.rename(entry, claim);
  } catch (error: unknown) {
    if ((error as { code?: unknown } | null)?.code !== 'ENOENT') {
      throw error;
    }
    // A claim left by an interrupted clear is judged like the entry.
  }
  let modifiedMs: number;
  try {
    modifiedMs = (await fs.lstat(claim)).mtimeMs;
  } catch (error: unknown) {
    if ((error as { code?: unknown } | null)?.code === 'ENOENT') {
      return 'absent';
    }
    throw error;
  }
  let verdict: 'removed' | 'recent' | 'kept' = 'recent';
  try {
    if (Date.now() - modifiedMs >= CLEAR_MIN_AGE_MS) {
      verdict = (await confirm()) ? 'removed' : 'kept';
    }
  } catch (error: unknown) {
    await restoreClaim(claim, entry);
    throw error;
  }
  if (verdict === 'removed') {
    await fs.unlink(claim);
  } else {
    await restoreClaim(claim, entry);
  }
  await syncDirectory(directory);
  return verdict;
}

async function syncAndClose(path: string, flags: number): Promise<void> {
  const handle = await fs.open(path, flags);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Create the entry, or make an existing one recent again. A clear may rename it
 * away between the two calls, so the creation is then tried again.
 */
async function createOrTouch(path: string): Promise<boolean> {
  for (let tries = 0; tries < 3; tries += 1) {
    try {
      await syncAndClose(path, CREATE_FLAGS);
      return true;
    } catch (error: unknown) {
      if ((error as { code?: unknown } | null)?.code !== 'EEXIST') {
        return false;
      }
    }
    try {
      const now = new Date();
      await fs.utimes(path, now, now);
      return true;
    } catch (error: unknown) {
      if ((error as { code?: unknown } | null)?.code !== 'ENOENT') {
        return false;
      }
    }
  }
  return false;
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
    if (!(await createOrTouch(join(directory, entryName(attemptId))))) {
      return false;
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
