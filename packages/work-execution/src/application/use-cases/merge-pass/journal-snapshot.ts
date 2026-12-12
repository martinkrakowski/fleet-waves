/**
 * The merge pass's journal snapshot: one whole-journal read per pass, with
 * every keyed and prefix lookup of that pass answered from memory. A journal
 * without `listAll`, or one whose answer is not a clean array of plain rows,
 * is used exactly as before. Only the number of journal reads changes: each
 * answer equals the adapter's filter over the same rows in append order.
 * Rows the pass appends itself are added in place; a key another writer
 * touched (a refused append) is read from the journal for the rest of the pass.
 */

import type { IsProxy } from '@fleet/shared';
import type { FenceToken } from '../../../domain/fence-token.js';
import type { LaneRunJournalEntryRecord } from '../../../domain/lane-run-journal.js';
import type { LaneRunJournalAppendResult } from '../../ports/out/LaneRunJournalPort.out-port.js';
import type { RunMergePassDependencies } from '../RunMergePassUseCase.use-case.js';

type PassJournal = RunMergePassDependencies['journal'];

export const MERGE_PASS_SNAPSHOT_MAX_ROWS = 500_000;

const KEY_PREFIX_PATTERN = /^[a-z][a-z0-9-]{0,31}\/([0-9a-f]{12}\/)?$/;

interface Snapshot {
  readonly rows: LaneRunJournalEntryRecord[];
  readonly byKey: Map<string, LaneRunJournalEntryRecord[]>;
}

function readRow(value: unknown, isProxy: IsProxy): LaneRunJournalEntryRecord | null {
  if (typeof value !== 'object' || value === null || isProxy(value)) {
    return null;
  }
  try {
    const row = { ...value } as LaneRunJournalEntryRecord;
    if (
      (row.key !== null && typeof row.key !== 'string') ||
      (row.runId !== null && typeof row.runId !== 'string')
    ) {
      return null;
    }
    return row;
  } catch {
    return null;
  }
}

function indexRow(snapshot: Snapshot, row: LaneRunJournalEntryRecord): void {
  snapshot.rows.push(row);
  if (typeof row.key !== 'string') {
    return;
  }
  const list = snapshot.byKey.get(row.key);
  if (list === undefined) {
    snapshot.byKey.set(row.key, [row]);
  } else {
    list.push(row);
  }
}

function snapshotOf(raw: unknown, isProxy: IsProxy): Snapshot | null {
  try {
    if (!Array.isArray(raw) || isProxy(raw)) {
      return null;
    }
    const items: readonly unknown[] = raw;
    const length = items.length;
    if (length > MERGE_PASS_SNAPSHOT_MAX_ROWS) {
      return null;
    }
    const snapshot: Snapshot = { rows: [], byKey: new Map() };
    for (let index = 0; index < length; index += 1) {
      if (!Object.hasOwn(items, index)) {
        return null;
      }
      const row = readRow(items[index], isProxy);
      if (row === null) {
        return null;
      }
      indexRow(snapshot, row);
    }
    return snapshot;
  } catch {
    return null;
  }
}

function copyRow(row: LaneRunJournalEntryRecord): LaneRunJournalEntryRecord {
  return { ...row };
}

/**
 * The journal the pass reads through. Returns `journal` itself when it has no
 * readable `listAll`; otherwise a view that loads the whole journal once, on
 * its first lookup, and answers from that load. A failed load rethrows the
 * same error to every lookup, as the journal would; a malformed load sends
 * every lookup to the journal.
 */
export function scopeJournalForPass(journal: PassJournal, isProxy: IsProxy): PassJournal {
  let readAll: unknown;
  let runLookup: unknown;
  let prefixLookup: unknown;
  try {
    const probe = journal as { listAll?: unknown; listForRun?: unknown; listForKeyPrefix?: unknown };
    readAll = probe.listAll;
    runLookup = probe.listForRun;
    prefixLookup = probe.listForKeyPrefix;
  } catch {
    return journal;
  }
  if (typeof readAll !== 'function') {
    return journal;
  }
  const listAll = readAll as (this: PassJournal) => Promise<unknown>;
  const listForRun = typeof runLookup === 'function'
    ? (runLookup as (this: PassJournal, runId: string) => Promise<readonly LaneRunJournalEntryRecord[]>)
    : null;
  const listForKeyPrefix = typeof prefixLookup === 'function'
    ? (prefixLookup as (this: PassJournal, prefix: string) => Promise<readonly LaneRunJournalEntryRecord[]>)
    : null;

  let snapshot: Promise<Snapshot | null> | null = null;
  let bypassed = false;
  const refreshedKeys = new Set<string>();

  const current = async (): Promise<Snapshot | null> => {
    if (bypassed) {
      return null;
    }
    if (snapshot === null) {
      snapshot = (async (): Promise<Snapshot | null> => snapshotOf(await listAll.call(journal), isProxy))();
    }
    return snapshot;
  };

  return {
    append: async (entry: LaneRunJournalEntryRecord, fence?: FenceToken): Promise<LaneRunJournalAppendResult> => {
      const result = await journal.append(entry, fence);
      if (result.outcome === 'refused') {
        if (typeof entry.key === 'string') {
          refreshedKeys.add(entry.key);
        }
        return result;
      }
      if (snapshot !== null) {
        const loaded = await snapshot.catch(() => null);
        if (loaded !== null) {
          const row = readRow(result.entry, isProxy);
          if (row === null) {
            bypassed = true;
          } else {
            indexRow(loaded, row);
          }
        }
      }
      return result;
    },
    listForKey: async (key: string): Promise<readonly LaneRunJournalEntryRecord[]> => {
      if (typeof key !== 'string') {
        return [];
      }
      const loaded = refreshedKeys.has(key) ? null : await current();
      if (loaded === null) {
        return journal.listForKey(key);
      }
      return (loaded.byKey.get(key) ?? []).map(copyRow);
    },
    ...(listForKeyPrefix === null
      ? {}
      : {
        listForKeyPrefix: async (prefix: string): Promise<readonly LaneRunJournalEntryRecord[]> => {
          if (typeof prefix !== 'string' || !KEY_PREFIX_PATTERN.test(prefix)) {
            return [];
          }
          const loaded = await current();
          if (loaded === null) {
            return listForKeyPrefix.call(journal, prefix);
          }
          return loaded.rows
            .filter((row) => typeof row.key === 'string' && row.key.startsWith(prefix))
            .map(copyRow);
        },
      }),
    ...(listForRun === null
      ? {}
      : {
        listForRun: (runId: string): Promise<readonly LaneRunJournalEntryRecord[]> => listForRun.call(journal, runId),
      }),
  };
}
