import {
  MERGE_KEY_ONE_WAY_ACTIONS,
  MERGE_SETTLE_MS,
  isValidMergeKeySequence,
  mayHaveBeenSent,
  mergeQueueRepositoryDigest,
  mergeWriteMayStillLand,
  parseLaneRunKey,
  type DaemonLeaseRecord,
  type LaneRunJournalEntryRecord,
  type MergePolicyAnswer,
} from '@fleet/work-execution';

/** After the end of a lease the process of its pass may still end a write. */
export const MERGE_LEASE_SETTLE_MS = 60_000;
/** The longest wait after the end of a lease for a write whose result is not known. */
export const MERGE_LATE_WRITE_MS = MERGE_SETTLE_MS;

export interface PlatformMergeIdleOptions {
  /** True when the shell folder is configured. Without it, no stop can have been written from there. */
  readonly shellFolderConfigured: boolean;
  readonly readMergePolicy: () => Promise<MergePolicyAnswer>;
  /** Must throw on an unreadable file. */
  readonly readLease: (scope: string) => Promise<DaemonLeaseRecord | null>;
  readonly listMergeEntries: (prefix: string) => Promise<readonly LaneRunJournalEntryRecord[]>;
  readonly nowIso: () => string;
}

export type PlatformMergeIdleStatus = 'idle' | 'busy' | 'unknown';

export interface PlatformMergeIdleResult {
  readonly status: PlatformMergeIdleStatus;
}

/** The reasons of a result that one later read of the forge gave. A write still under way looks the same to that read. */
const READ_TOO_EARLY_REASONS: readonly unknown[] = ['absent', 'status-present'];

/**
 * True for a key whose action writes at the forge: a merge, a branch update or a status post. The shell train merges on
 * the newest status, so a late post counts too. A key that cannot be parsed counts as a write.
 */
function isForgeWriteKey(key: string): boolean {
  const parsed = parseLaneRunKey(key);
  return parsed?.kind !== 'merge' || (MERGE_KEY_ONE_WAY_ACTIONS as readonly string[]).includes(parsed.action);
}

/** True while the write of one key may still take effect. `entries` are the entries of that key, in journal order. */
function isOpenWrite(entries: readonly LaneRunJournalEntryRecord[], nowIso: string): boolean {
  const intent = entries.find((entry) => entry.kind === 'intent');
  // A damaged sequence cannot say what was sent: it counts like a journal that cannot be read.
  if (intent === undefined || !isValidMergeKeySequence(entries)) {
    return true;
  }
  // As in the journal, `ambiguous` and `uncertain` do not close a key.
  const final = entries.find(
    (entry) => entry.kind === 'result' && entry.outcome !== 'ambiguous' && entry.outcome !== 'uncertain',
  );
  if (final === undefined) {
    return true;
  }
  const provesNothing = READ_TOO_EARLY_REASONS.includes(final.reasonCode) || mayHaveBeenSent([intent], final);
  return provesNothing && mergeWriteMayStillLand(intent.recordedAtIso, nowIso);
}

/** The rule without a lease: `isOpenWrite` decides which keys count, and a young intent bounds the wait. */
function isYoungOpenWrite(entries: readonly LaneRunJournalEntryRecord[], nowIso: string): boolean {
  if (!isOpenWrite(entries, nowIso)) {
    return false;
  }
  // A damaged sequence may hold more than one intent; any of them may still land a write.
  const intents = entries.filter((entry) => entry.kind === 'intent');
  const timed = intents.length > 0 ? intents : entries;
  return timed.some((entry) => mergeWriteMayStillLand(entry.recordedAtIso, nowIso));
}

function hasOpenForgeWrite(entries: readonly LaneRunJournalEntryRecord[], nowIso: string, isOpen: typeof isOpenWrite = isOpenWrite): boolean {
  const byKey = new Map<string, LaneRunJournalEntryRecord[]>();
  for (const entry of entries) {
    if (entry.key === null || !isForgeWriteKey(entry.key)) {
      continue;
    }
    const ofKey = byKey.get(entry.key);
    if (ofKey === undefined) {
      byKey.set(entry.key, [entry]);
    } else {
      ofKey.push(entry);
    }
  }
  return [...byKey.values()].some((ofKey) => isOpen(ofKey, nowIso));
}

function parseIsoMs(value: string): number | null {
  if (typeof value !== 'string') {
    return null;
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    return null;
  }
  return ms;
}

/** The clock as text and as a number; null when it cannot be read. */
function readNow(options: PlatformMergeIdleOptions): { readonly iso: string; readonly ms: number } | null {
  try {
    const iso = options.nowIso();
    const ms = parseIsoMs(iso);
    return ms === null ? null : { iso, ms };
  } catch {
    return null;
  }
}

async function readPolicy(
  options: PlatformMergeIdleOptions,
): Promise<MergePolicyAnswer | null> {
  try {
    return await options.readMergePolicy();
  } catch {
    return null;
  }
}

/**
 * Answers whether the platform has stopped merging: no merge pass runs in a repository of the merge policy, and none can
 * have left a write at the forge that may still take effect. Reads only and never throws. The answer is from one read, so
 * the caller asks again before each use.
 */
export async function createPlatformMergeIdle(
  options: PlatformMergeIdleOptions,
): Promise<PlatformMergeIdleResult> {
  try {
    if (options.shellFolderConfigured !== true) {
      return { status: 'idle' };
    }

    const policy = await readPolicy(options);
    if (policy === null || policy.outcome !== 'known') {
      return { status: 'unknown' };
    }

    const now = readNow(options);
    if (now === null) {
      return { status: 'unknown' };
    }

    let sawBusy = false;

    for (const repository of policy.repositories) {
      const repoDigest = mergeQueueRepositoryDigest(repository);
      const scope = `merge/${repoDigest}`;

      let leaseRecord: DaemonLeaseRecord | null;
      try {
        leaseRecord = await options.readLease(scope);
      } catch {
        return { status: 'unknown' };
      }

      if (leaseRecord === null) {
        let entries: readonly LaneRunJournalEntryRecord[];
        try {
          entries = await options.listMergeEntries(`merge/${repoDigest}/`);
        } catch {
          return { status: 'unknown' };
        }
        if (hasOpenForgeWrite(entries, now.iso, isYoungOpenWrite)) {
          sawBusy = true;
        }
        continue;
      }

      const leaseEndMs = parseIsoMs(leaseRecord.leaseUntilIso);
      if (leaseEndMs === null) {
        return { status: 'unknown' };
      }

      const deltaMs = now.ms - leaseEndMs;
      if (deltaMs < MERGE_LEASE_SETTLE_MS) {
        sawBusy = true;
        continue;
      }
      if (deltaMs >= MERGE_LATE_WRITE_MS) {
        continue;
      }

      let entries: readonly LaneRunJournalEntryRecord[];
      try {
        entries = await options.listMergeEntries(`merge/${repoDigest}/`);
      } catch {
        sawBusy = true;
        continue;
      }

      if (hasOpenForgeWrite(entries, now.iso)) {
        sawBusy = true;
      }
    }

    if (sawBusy) {
      return { status: 'busy' };
    }
    return { status: 'idle' };
  } catch {
    return { status: 'unknown' };
  }
}
