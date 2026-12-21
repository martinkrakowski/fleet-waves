/**
 * How many credit readings in a row the conductor pass could not use, kept in
 * `<stateDir>/credit-floor-unusable.json` so a driver restart continues the count. Without a state
 * directory it is in memory. Only the pass that holds the driver lease writes it.
 */
import { constants as fsConstants, promises as fs } from 'node:fs';
import { join } from 'node:path';

import { inspectRecordListBytes, writeJsonAtomically } from './file-store.js';

export const CREDIT_FLOOR_UNUSABLE_FILE = 'credit-floor-unusable.json';
const UNREADABLE = 'the stored count of unusable credit readings cannot be read';

/** The file holds one small number; anything larger is not a count. */
const MAX_COUNT_FILE_BYTES = 1024;

export interface CreditFloorUnusableCount {
  /** The stored count, 0 when none is stored. Throws when the stored count cannot be read. */
  read(): Promise<number>;
  write(count: number): Promise<void>;
}

function parseCount(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
}

/**
 * The stored count. A missing file is 0: a first start has none. A symlink, anything but a small regular
 * file, and any content but one count throw; the type and size are checked on the opened file itself.
 */
async function readStoredCount(target: string): Promise<number> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return 0;
    }
    throw new Error(UNREADABLE);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_COUNT_FILE_BYTES) {
      throw new Error(UNREADABLE);
    }
    const stored = inspectRecordListBytes(await handle.readFile(), parseCount);
    if (stored.status !== 'ok' || stored.records.length !== 1) {
      throw new Error(UNREADABLE);
    }
    return stored.records[0];
  } finally {
    await handle.close();
  }
}

export function creditFloorUnusableCount(stateDir?: string): CreditFloorUnusableCount {
  if (stateDir === undefined || stateDir.trim().length === 0) {
    let count = 0;
    return {
      read: async () => count,
      write: async (next) => {
        count = next;
      },
    };
  }
  const target = join(stateDir, CREDIT_FLOOR_UNUSABLE_FILE);
  return {
    read: () => readStoredCount(target),
    write: (next) => writeJsonAtomically(target, [next]),
  };
}
