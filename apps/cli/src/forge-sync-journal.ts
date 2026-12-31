/**
 * The periodic forge sync journal: `<stateDir>/forge-sync-journal.json`,
 * one record with the time of the last run, what it did and how many
 * repositories and problems it touched. A missing file means the sync never
 * ran. A link, an oversized file, unparsable text or any other shape throws,
 * so the tick fails closed instead of reading the forge.
 */

import { constants as fsConstants, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { types } from 'node:util';

import { createCodec, decodeJsonDocument } from '@fleet/shared';
import { isZonedIsoDateTime } from '@fleet/work-execution';

import { withFileLock, writeJsonAtomically } from './file-store.js';

export const FORGE_SYNC_JOURNAL_FILE = 'forge-sync-journal.json';
export const FORGE_SYNC_JOURNAL_MAX_BYTES = 4096;

export type ForgeSyncJournalOutcome = 'recorded' | 'unavailable' | 'refused' | 'threw';

export interface ForgeSyncJournalEntry {
  readonly atIso: string;
  readonly outcome: ForgeSyncJournalOutcome;
  readonly repositoryCount: number;
  readonly problemCount: number;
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

function journalPath(stateDir: string): string {
  return join(stateDir, FORGE_SYNC_JOURNAL_FILE);
}

async function readBoundedText(filePath: string): Promise<string | null> {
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
    throw new Error('forge sync journal is unreadable');
  }
  try {
    if (!(await handle.stat()).isFile()) {
      throw new Error('forge sync journal is not a regular file');
    }
    const buffer = Buffer.alloc(FORGE_SYNC_JOURNAL_MAX_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) {
        break;
      }
      length += bytesRead;
    }
    if (length > FORGE_SYNC_JOURNAL_MAX_BYTES) {
      throw new Error('forge sync journal is too large');
    }
    return buffer.toString('utf8', 0, length);
  } catch (error: unknown) {
    if (error instanceof Error && error.message.startsWith('forge sync journal is')) {
      throw error;
    }
    throw new Error('forge sync journal is unreadable');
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
  const text = await readBoundedText(journalPath(stateDir));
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

/** Store one journal entry atomically under the journal's file lock. */
export async function writeForgeSyncJournal(
  stateDir: string,
  entry: ForgeSyncJournalEntry,
): Promise<void> {
  const filePath = journalPath(stateDir);
  await withFileLock(`${filePath}.lock`, async () => {
    const current = await readForgeSyncJournal(stateDir);
    const currentMs = current === null ? undefined : Date.parse(current.atIso);
    const entryMs = Date.parse(entry.atIso);
    if (
      currentMs !== undefined &&
      Number.isFinite(currentMs) &&
      Number.isFinite(entryMs) &&
      currentMs > entryMs
    ) {
      return;
    }
    await writeJsonAtomically(filePath, {
      schemaVersion: 1,
      atIso: entry.atIso,
      outcome: entry.outcome,
      repositoryCount: entry.repositoryCount,
      problemCount: entry.problemCount,
    });
  });
}
