/**
 * How many credit readings in a row the conductor pass could not use, kept in
 * `<stateDir>/credit-floor-unusable.json` so a driver restart continues the count. Without a state
 * directory it is in memory. Only the pass that holds the driver lease writes it.
 */
import { join } from 'node:path';

import { writeJsonAtomically } from './file-store.js';
import { readCurrentSingleRecord } from './SingleRecordStore.helper.js';

export const CREDIT_FLOOR_UNUSABLE_FILE = 'credit-floor-unusable.json';

export interface CreditFloorUnusableCount {
  /** The stored count, 0 when none is stored. Throws when the stored count cannot be read. */
  read(): Promise<number>;
  write(count: number): Promise<void>;
}

function parseCount(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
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
    read: async () => {
      const stored = await readCurrentSingleRecord(target, parseCount, true);
      if (stored.unreadable) {
        throw new Error('the stored count of unusable credit readings cannot be read');
      }
      return stored.record ?? 0;
    },
    write: (next) => writeJsonAtomically(target, [next]),
  };
}
