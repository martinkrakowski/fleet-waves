/**
 * The periodic forge sync journal: `<stateDir>/forge-sync-journal.json`,
 * one record with the time of the last run, what it did and how many
 * repositories and problems it touched. A missing file means the sync never
 * ran. A link, an oversized file, unparsable text or any other shape throws,
 * so the tick fails closed instead of reading the forge.
 *
 * The journal holds the time of the last run, so a write that arrives out of
 * order must not replace a newer run with an older one. A stored time the
 * clock has not reached is the other case: the clock was set back, and the
 * tick's own time then replaces it, so the next tick waits for the interval
 * again instead of reading the forge on every tick until the clock catches up.
 *
 * Beside it, `<stateDir>/forge-sync-attempt.json` holds the time of the last
 * attempt: the tick records it before it reads the forge and removes it once
 * the journal holds that run. It stands in for the journal while the journal
 * does not hold the run, so a journal write that fails, or a process that
 * dies mid-read, still leaves a durable trace of the attempt. The trace is on
 * disk, not in a process: the next invocation is a new process, and it must
 * skip the interval instead of reading the forge again.
 */

import { constants as fsConstants, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { types } from 'node:util';

import { createCodec, decodeJsonDocument } from '@fleet/shared';
import { isZonedIsoDateTime } from '@fleet/work-execution';

import { withFileLock, writeJsonAtomically } from './file-store.js';

export const FORGE_SYNC_JOURNAL_FILE = 'forge-sync-journal.json';
export const FORGE_SYNC_JOURNAL_MAX_BYTES = 4096;

/** The attempt record: the time of the last forge read the journal does not hold yet. */
export const FORGE_SYNC_ATTEMPT_FILE = 'forge-sync-attempt.json';
export const FORGE_SYNC_ATTEMPT_MAX_BYTES = 256;

export type ForgeSyncJournalOutcome = 'recorded' | 'unavailable' | 'refused' | 'threw';

export interface ForgeSyncJournalEntry {
  readonly atIso: string;
  readonly outcome: ForgeSyncJournalOutcome;
  readonly repositoryCount: number;
  readonly problemCount: number;
}

/** How a journal write reads the clock; the clock decides which time stays. */
export interface ForgeSyncJournalWriteOptions {
  /**
   * The clock as it reads when the write happens. A stored time ahead of it
   * means the clock was set back, so the tick's own time replaces the stored
   * one. Absent means the system clock.
   */
  readonly nowIso?: string;
}

const FORGE_SYNC_JOURNAL_SCHEMA = {
  kind: 'object',
  exact: true,
  fields: {
    schemaVersion: { kind: 'literal', value: 1 },
    atIso: { kind: 'string', maxLength: 64 },
    outcome: { kind: 'enum', values: ['recorded', 'unavailable', 'refused', 'threw'] },
    repositoryCount: { kind: 'integer', min: 0, max: Number.MAX_SAFE_INTEGER },
    problemCount: { kind: 'integer', min: 0, max: Number.MAX_SAFE_INTEGER },
  },
} as const;

const FORGE_SYNC_JOURNAL_CODEC = createCodec(
  'cli.forge-sync-journal',
  FORGE_SYNC_JOURNAL_SCHEMA,
  { isProxy: types.isProxy },
);

const FORGE_SYNC_ATTEMPT_SCHEMA = {
  kind: 'object',
  exact: true,
  fields: {
    schemaVersion: { kind: 'literal', value: 1 },
    atIso: { kind: 'string', maxLength: 64 },
  },
} as const;

const FORGE_SYNC_ATTEMPT_CODEC = createCodec(
  'cli.forge-sync-attempt',
  FORGE_SYNC_ATTEMPT_SCHEMA,
  { isProxy: types.isProxy },
);

function journalPath(stateDir: string): string {
  return join(stateDir, FORGE_SYNC_JOURNAL_FILE);
}

function attemptPath(stateDir: string): string {
  return join(stateDir, FORGE_SYNC_ATTEMPT_FILE);
}

/**
 * The text of a small record, or null when the file does not exist. The
 * `subject` names the record in the fixed error, never a path: a link, an
 * oversized file, unparsable text or any other shape throws.
 */
async function readBoundedText(
  filePath: string,
  subject: string,
  maxBytes: number,
): Promise<string | null> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(
      filePath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    );
  } catch (error: unknown) {
    if ((error as { code?: unknown } | null)?.code === 'ENOENT') {
      return null;
    }
    throw new Error(`${subject} is unreadable`);
  }
  try {
    if (!(await handle.stat()).isFile()) {
      throw new Error(`${subject} is not a regular file`);
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) {
        break;
      }
      length += bytesRead;
    }
    if (length > maxBytes) {
      throw new Error(`${subject} is too large`);
    }
    return buffer.toString('utf8', 0, length);
  } catch (error: unknown) {
    if (error instanceof Error && error.message.startsWith(`${subject} is`)) {
      throw error;
    }
    throw new Error(`${subject} is unreadable`);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * The last journal entry, or null when the file does not exist. Any unreadable,
 * oversized, linked or malformed file throws a fixed error that names no path.
 */
export async function readForgeSyncJournal(
  stateDir: string,
): Promise<ForgeSyncJournalEntry | null> {
  const text = await readBoundedText(
    journalPath(stateDir),
    'forge sync journal',
    FORGE_SYNC_JOURNAL_MAX_BYTES,
  );
  if (text === null) {
    return null;
  }
  const decoded = decodeJsonDocument(text, FORGE_SYNC_JOURNAL_CODEC, {
    maxBytes: FORGE_SYNC_JOURNAL_MAX_BYTES,
  });
  if (!decoded.ok || !isZonedIsoDateTime(decoded.value.atIso)) {
    throw new Error('forge sync journal is malformed');
  }
  return {
    atIso: decoded.value.atIso,
    outcome: decoded.value.outcome,
    repositoryCount: decoded.value.repositoryCount,
    problemCount: decoded.value.problemCount,
  };
}

/** The clock as it reads now; an unusable system clock reads as no instant. */
function systemClock(): string {
  try {
    return new Date().toISOString();
  } catch {
    return '';
  }
}

/**
 * The file time of the attempt record as an ISO string. No file, anything but
 * a plain file, or a time that is not finite throws the fixed error
 * "forge sync attempt is unreadable".
 */
async function attemptFileTimeIso(stateDir: string): Promise<string> {
  try {
    const info = await fs.lstat(attemptPath(stateDir));
    if (!info.isFile()) {
      throw new Error('forge sync attempt is unreadable');
    }
    const ms = info.mtimeMs;
    if (!Number.isFinite(ms)) {
      throw new Error('forge sync attempt is unreadable');
    }
    return new Date(ms).toISOString();
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'forge sync attempt is unreadable') {
      throw error;
    }
    throw new Error('forge sync attempt is unreadable');
  }
}

/**
 * The time of the last recorded attempt, or null when no attempt was
 * recorded. A link or a folder throws "forge sync attempt is unreadable" and
 * the tick refuses. Text that is too large, does not parse, has a missing or
 * wrong field, an unknown key, a reserved key, an array-like object, or an
 * invalid instant uses the file time instead. The file time is used as the
 * attempt time so the tick waits for the interval and then goes on; the next
 * attempt replaces the file.
 */
export async function readForgeSyncAttempt(stateDir: string): Promise<string | null> {
  let text: string | null;
  try {
    text = await readBoundedText(
      attemptPath(stateDir),
      'forge sync attempt',
      FORGE_SYNC_ATTEMPT_MAX_BYTES,
    );
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.message === 'forge sync attempt is too large'
    ) {
      // Text too large: use the file time
      return attemptFileTimeIso(stateDir);
    }
    // Link, folder, or other unreadable: throw as before
    throw error;
  }
  if (text === null) {
    return null;
  }
  const decoded = decodeJsonDocument(text, FORGE_SYNC_ATTEMPT_CODEC, {
    maxBytes: FORGE_SYNC_ATTEMPT_MAX_BYTES,
  });
  if (!decoded.ok || !isZonedIsoDateTime(decoded.value.atIso)) {
    // Damaged content: use the file time
    return attemptFileTimeIso(stateDir);
  }
  return decoded.value.atIso;
}

/**
 * Record the time of a tick's own forge read. The write is atomic, so a
 * reader never sees half a record, and a time that is not a zoned instant is
 * refused: a record nobody can read would fail every later tick.
 */
export async function writeForgeSyncAttempt(stateDir: string, atIso: string): Promise<void> {
  if (!isZonedIsoDateTime(atIso)) {
    throw new Error('forge sync attempt is not an instant');
  }
  await writeJsonAtomically(attemptPath(stateDir), { schemaVersion: 1, atIso });
}

/**
 * Remove the attempt record once the journal holds the run it stands for. A
 * record that stays behind is harmless: it says the same time as the journal,
 * so the next tick skips for the same reason.
 */
export async function clearForgeSyncAttempt(stateDir: string): Promise<void> {
  await fs.rm(attemptPath(stateDir), { force: true });
}

/**
 * True when the stored time is the run that must stay in the journal: it is
 * newer than the time being written and the clock has already reached it, so
 * an older write arrived last. A stored time the clock has not reached means
 * the clock was set back; the tick's own time then replaces it. A clock that
 * cannot be read proves no rollback, so the stored time stays.
 */
function keepsStoredTime(storedMs: number, entryMs: number, nowMs: number): boolean {
  if (!Number.isFinite(storedMs) || !Number.isFinite(entryMs)) return false;
  if (storedMs <= entryMs) return false;
  if (!Number.isFinite(nowMs)) return true;
  return storedMs <= nowMs;
}

/**
 * Acquire the journal's file lock once and run `work` while it is held, passing
 * a writer that stores one entry atomically under that same lock without
 * re-acquiring it. The entry replaces the stored one unless the stored time is
 * the later run; see {@link keepsStoredTime} for the clock rule.
 */
export async function withForgeSyncJournalLock<T>(
  stateDir: string,
  work: (
    writeLocked: (entry: ForgeSyncJournalEntry, options?: ForgeSyncJournalWriteOptions) => Promise<void>,
  ) => Promise<T>,
): Promise<T> {
  const filePath = journalPath(stateDir);
  return await withFileLock(`${filePath}.lock`, async () => {
    const writeLocked = async (
      entry: ForgeSyncJournalEntry,
      options: ForgeSyncJournalWriteOptions = {},
    ): Promise<void> => {
      const current = await readForgeSyncJournal(stateDir);
      const currentMs = current === null ? Number.NaN : Date.parse(current.atIso);
      const entryMs = Date.parse(entry.atIso);
      const nowMs = Date.parse(options.nowIso ?? systemClock());
      if (keepsStoredTime(currentMs, entryMs, nowMs)) {
        return;
      }
      await writeJsonAtomically(filePath, {
        schemaVersion: 1,
        atIso: entry.atIso,
        outcome: entry.outcome,
        repositoryCount: entry.repositoryCount,
        problemCount: entry.problemCount,
      });
    };
    return await work(writeLocked);
  });
}

/**
 * Store one journal entry atomically under the journal's file lock. The entry
 * replaces the stored one unless the stored time is the later run; see
 * {@link keepsStoredTime} for the clock rule.
 */
export async function writeForgeSyncJournal(
  stateDir: string,
  entry: ForgeSyncJournalEntry,
  options: ForgeSyncJournalWriteOptions = {},
): Promise<void> {
  await withForgeSyncJournalLock(stateDir, async (writeLocked) => {
    await writeLocked(entry, options);
  });
}
