// @generated adapter scaffold — refined for lane K1b-3.
/**
 * LaneRunJournalAdapter implements LaneRunJournalPort over a local JSON store:
 * an in-process list that optionally persists to `<stateDir>/run-journal.json`
 * under an exclusive lock with an atomic rename, exactly as the other
 * work-execution stores do. Every append runs K1b-2's pure append decision
 * (`prepareLaneRunJournalAppend`) under the store's guard — the file lock, or
 * a synchronous check-and-push in memory — so two appends racing for one key,
 * or two stops racing for one run, never both pass. A refusal writes nothing.
 * Like journal.json, the run journal emits no change signal: the API watches
 * only signalled stores. With `readOnly` the store never writes: an
 * unreadable file is a read error with no quarantine copy, and every append is
 * refused.
 */

import { constants as fsConstants, promises as fs } from 'node:fs';
import * as path from 'node:path';
import { types } from 'node:util';

import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import {
  LANE_RUN_JOURNAL_SCHEMA_VERSION,
  prepareLaneRunJournalAppend,
  readLaneRunJournalEntry,
  snapshotLiveJournalEntry,
} from '../../domain/lane-run-journal.js';
import type { FenceRefusal, FenceToken } from '../../domain/fence-token.js';
import { readFenceToken } from '../../domain/fence-token.js';
import { readExactPlainRecord, snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import {
  isTerminalLaneRunState,
  type LaneRunStateValue,
} from '../../domain/value-objects/LaneRunState.vo.js';
import type {
  LaneRunJournalAppendResult,
  LaneRunJournalPort,
} from '../../application/ports/out/LaneRunJournalPort.out-port.js';
import {
  assertStoreWritable,
  assertValidSchemaVersionPolicy,
  inspectVersionedRecordListBytes,
  readBoundedStoreBytes,
  readStoreRecordSchemaVersion,
  rejectUnreadableStateFile,
  StateFileUnreadableError,
  StateFileUnreadableReadOnlyError,
  StateFileUnknownVersionError,
  withFileLock,
  writeBytesAtomically,
  writeJsonAtomically,
  type VersionedRecordParseResult,
} from './file-store.js';
import { noteStateRead, timeLockWait, timeStateWrite } from './PassPhaseRecorder.adapter.js';
import {
  appendRunJournalTailLine,
  readRunJournalTail,
  relateRunJournalTail,
  removeRunJournalTail,
  RUN_JOURNAL_TAIL_COMPACT_BYTES,
  RUN_JOURNAL_TAIL_COMPACT_ENTRIES,
  RUN_JOURNAL_TAIL_MAX_LINE_BYTES,
  RUN_JOURNAL_TAIL_SUFFIX,
  type RunJournalTailRead,
} from './run-journal-tail.js';

/** The schema-version policy of `run-journal.json` (Q5a, D6). */
export const LANE_RUN_JOURNAL_STORE_VERSION_POLICY = assertValidSchemaVersionPolicy('run-journal.json', {
  writerVersion: LANE_RUN_JOURNAL_SCHEMA_VERSION,
  acceptedVersions: [1],
});

export interface LaneRunJournalStateSummary {
  readonly state: LaneRunStateValue;
  readonly updatedAtIso: string;
}

export interface LaneRunJournalAdapterOptions {
  /** Directory for file-backed JSON persistence; in-memory only when omitted. */
  readonly stateDir?: string;
  /** File name inside the state directory; defaults to `run-journal.json`. */
  readonly fileName?: string;
  /**
   * Read-only (telemetry plan §3.3): an unreadable file is a read error with no quarantine copy
   * (`StateFileUnreadableReadOnlyError`), and every write throws `ReadOnlyStateStoreError`.
   */
  readonly readOnly?: boolean;
  /**
   * FT2: verifies one `FenceToken` against the run's own lease (typically
   * `LaneRunRepositoryPort.verifyFence`). Required only for fenced
   * appends; legacy unfenced appends never consult it.
   */
  readonly verifyFence?: FenceVerifier;
  /**
   * STATUSCOST1b: the validated-parse read cache. On by default for local filesystems; `false`
   * (or the environment variable `FLEET_RUN_JOURNAL_READ_CACHE=0`, the setting for a network
   * filesystem whose identity fields are not trustworthy) reads and validates the file every call.
   */
  readonly readCache?: boolean;
  /** Per-file byte bound of the cached read and of the grown-file re-read; defaults to 128 MiB. */
  readonly maxFileBytes?: number;
  /**
   * Tail appends (CB4): append one durable line to `<journal>.tail` instead of rewriting the snapshot.
   * Off by default; `FLEET_RUN_JOURNAL_TAIL_APPEND=1` turns it on for an adapter that does not say.
   * Reading and compacting a tail never depend on it.
   */
  readonly tailAppend?: boolean;
  /**
   * How long an append waits for the journal lock before `FileLockTimeoutError`; defaults to
   * `RUN_JOURNAL_DEFAULT_LOCK_WAIT_MS`. Reads never take the lock.
   */
  readonly lockTimeoutMs?: number;
  /** Test seam: the clock the racy-window rule compares file times against; defaults to `Date.now`. */
  readonly nowMs?: () => number;
}

interface MergedView {
  readonly entries: readonly LaneRunJournalEntryRecord[];
  readonly tail: RunJournalTailRead | null;
  readonly tailState: 'none' | 'applied' | 'consumed';
  readonly snapshotCount?: number;
}

/** FT2: verifies one token; null when the token names the current, unexpired lease. */
export type FenceVerifier = (
  token: FenceToken,
  nowIso: string,
  runId: string | null,
) => Promise<FenceRefusal | null>;

/** The `FenceRefusal` tokens a verifier may legitimately return; anything else is malformed. */
const VERIFIER_REFUSALS: readonly string[] = [
  'stale-fence', 'fence-ahead', 'holder-mismatch', 'lease-expired', 'no-lease', 'no-lease-readable',
];

function fenceRefusal(detail: string): LaneRunJournalAppendResult {
  return { outcome: 'refused', reason: 'stale-fence', detail };
}

const DEFAULT_FILE_NAME = 'run-journal.json';
/** Snapshot plus tail, read whole: the bound of the pair (the snapshot alone is bounded by the store cap). */
const RUN_JOURNAL_COMBINED_MAX_BYTES = 256 * 1024 * 1024;

async function tailExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(`${target}${RUN_JOURNAL_TAIL_SUFFIX}`);
    return true;
  } catch (error: unknown) {
    if ((error as { code?: string } | null)?.code === 'ENOENT') {
      return false;
    }
    return true; // anything else: let the locked read report it
  }
}

/** The adapter's default wait for the journal lock (the file-store default). */
export const RUN_JOURNAL_DEFAULT_LOCK_WAIT_MS = 10_000;

/**
 * The wait the conductor driver's wiring passes for its appends. Each append re-reads and rewrites the
 * whole journal under the lock, so a hold lasts seconds on a large journal and queued appenders can
 * outwait the default. Only the driver passes this: the daemon's job lease is shorter than this wait.
 */
export const RUN_JOURNAL_LOCK_WAIT_MS = 60_000;
/** The other work-execution stores own their own files; never those. */
const OTHER_STORE_FILE_NAMES = [
  'work-orders.json',
  'attempts.json',
  'journal.json',
  'reservations.json',
];

/**
 * STATUSCOST1b read cache. One validated snapshot per resolved path, process-wide, because one pass
 * builds several adapters over the same file. The invariant is file IDENTITY, taken from the handle
 * the bytes are read from: (dev, ino, size, mtime ns, ctime ns). A writer always replaces the file by
 * an atomic rename (new inode) or changes ctime, so a changed file is never served from a stale
 * snapshot; dropping the snapshot after this adapter's own append is only a courtesy. A file that is
 * not a regular file, is a symlink, is over the size cap, or was changed too recently to be trusted
 * (racy window of 100 ms, ext4/xfs/btrfs kernel tick (10 ms or less), on max(mtime, ctime), and never when either is ahead of the clock) is not retained.
 * Local filesystems only.
 */
const READ_CACHE_MAX_ENTRIES = 4;
const READ_CACHE_DEFAULT_MAX_FILE_BYTES = 128 * 1024 * 1024;
const READ_CACHE_DEFAULT_MAX_TOTAL_BYTES = 192 * 1024 * 1024;
let readCacheMaxTotalBytes = READ_CACHE_DEFAULT_MAX_TOTAL_BYTES;
const READ_CACHE_RACY_WINDOW_MS = 100;

interface ReadCacheSnapshot {
  readonly identity: string;
  readonly bytes: number;
  readonly entries: readonly LaneRunJournalEntryRecord[];
}

/** What one cached read actually consumed: the byte count, and whether the file grew past its stat. */
interface ReadProbe {
  bytes: number;
  grew: boolean;
}

interface ReadCacheInflight {
  readonly identity: string;
  readonly readOnly: boolean;
  readonly promise: Promise<readonly LaneRunJournalEntryRecord[]>;
}

/** Insertion order is recency order (a hit re-inserts). */
const readCacheSnapshots = new Map<string, ReadCacheSnapshot>();
const readCacheInflight = new Map<string, ReadCacheInflight>();

/** Test-only: forget every retained snapshot and shared in-flight read, and restore the default total bound. */
export function resetRunJournalReadCache(): void {
  readCacheMaxTotalBytes = READ_CACHE_DEFAULT_MAX_TOTAL_BYTES;
  readCacheSnapshots.clear();
  readCacheInflight.clear();
}

/** Test-only: lower the total source-byte bound (restored by `resetRunJournalReadCache`). */
export function setRunJournalReadCacheTotalBytesForTest(bytes: number): void {
  readCacheMaxTotalBytes = bytes;
}

function dropRunJournalReadSnapshot(target: string): void {
  readCacheSnapshots.delete(path.resolve(target));
}

function readCacheEnabled(options: LaneRunJournalAdapterOptions | undefined): boolean {
  if (options?.readCache === false) {
    return false;
  }
  return process.env['FLEET_RUN_JOURNAL_READ_CACHE'] !== '0';
}

function retainReadSnapshot(key: string, snapshot: ReadCacheSnapshot): void {
  readCacheSnapshots.delete(key);
  readCacheSnapshots.set(key, snapshot);
  let total = 0;
  for (const held of readCacheSnapshots.values()) {
    total += held.bytes;
  }
  for (const oldest of readCacheSnapshots.keys()) {
    if (readCacheSnapshots.size <= READ_CACHE_MAX_ENTRIES && total <= readCacheMaxTotalBytes) {
      break;
    }
    if (oldest === key) {
      continue;
    }
    total -= readCacheSnapshots.get(oldest)?.bytes ?? 0;
    readCacheSnapshots.delete(oldest);
  }
}

function freezeEntries(
  records: readonly LaneRunJournalEntryRecord[],
): readonly LaneRunJournalEntryRecord[] {
  for (const record of records) {
    Object.freeze(record);
  }
  return Object.freeze([...records]);
}

/** Reads from offset 0 up to `limit` bytes; null when the file holds more than `limit`. */
async function readUpTo(handle: Awaited<ReturnType<typeof fs.open>>, limit: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.alloc(Math.min(1024 * 1024, limit + 1 - total));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, total);
    if (bytesRead === 0) {
      return Buffer.concat(chunks, total);
    }
    total += bytesRead;
    if (total > limit) {
      return null;
    }
    chunks.push(chunk.subarray(0, bytesRead));
  }
}

/** Runs `work` with the journal's lock held; a conductor pass records the wait for it. */
async function withJournalLock<T>(
  target: string,
  work: () => Promise<T>,
  options?: { readonly timeoutMs: number },
): Promise<T> {
  return timeLockWait('run-journal', (acquired) =>
    withFileLock(
      `${target}.lock`,
      async () => {
        acquired();
        return work();
      },
      options,
    ),
  );
}

/**
 * The snapshot, written as a plain JSON array with one entry per line. The indentation of the other
 * stores is about a fifth of this file, which every reader parses whole.
 */
async function writeSnapshot(target: string, entries: readonly LaneRunJournalEntryRecord[]): Promise<void> {
  const body = entries.length === 0 ? '[]\n' : `[\n${entries.map((entry) => JSON.stringify(entry)).join(',\n')}\n]\n`;
  await writeBytesAtomically(target, Buffer.from(body, 'utf8'));
}

/** A configured file name may not escape the state directory it belongs to. */
const SAFE_FILE_NAME = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * A valid key prefix for `listForKeyPrefix`: a lowercase key family (`merge/`)
 * optionally followed by a 12-hex repository digest and its slash.
 */
const KEY_PREFIX_PATTERN = /^[a-z][a-z0-9-]{0,31}\/([0-9a-f]{12}\/)?$/;

/** Fresh copies: entries hold only primitives, so a spread is a full copy. */
function copyEntry(entry: LaneRunJournalEntryRecord): LaneRunJournalEntryRecord {
  return { ...entry, schemaVersion: LANE_RUN_JOURNAL_STORE_VERSION_POLICY.writerVersion };
}

function updateRunStateSummary(
  states: Map<string, LaneRunJournalStateSummary>,
  runId: string,
  entry: LaneRunJournalEntryRecord,
): void {
  const existing = states.get(runId);
  const state = entry.kind === 'conduct' && entry.state !== null
    ? entry.state
    : existing?.state ?? 'ready';
  states.set(runId, { state, updatedAtIso: entry.recordedAtIso });
}

/**
 * The versioned run journal reader's record parser, shared with
 * `fleet-v2 state check`: the `schemaVersion` check runs first, then the
 * full `readLaneRunJournalEntry` body validation. Never throws.
 */
export function parseVersionedLaneRunJournalStateRecord(raw: unknown): VersionedRecordParseResult<LaneRunJournalEntryRecord> {
  const versionCheck = readStoreRecordSchemaVersion(raw, LANE_RUN_JOURNAL_STORE_VERSION_POLICY);
  if (versionCheck.status !== 'ok') {
    return versionCheck;
  }
  try {
    const read = readLaneRunJournalEntry(raw);
    if (!read.ok) {
      return { status: 'invalid' };
    }
    return { status: 'ok', record: copyEntry(read.entry), schemaVersion: versionCheck.schemaVersion };
  } catch {
    return { status: 'invalid' };
  }
}

/** The run journal reader's record parser, shared with `fleet-v2 state check`. Never throws. */
export function parseLaneRunJournalStateRecord(raw: unknown): LaneRunJournalEntryRecord | undefined {
  const parsed = parseVersionedLaneRunJournalStateRecord(raw);
  return parsed.status === 'ok' ? parsed.record : undefined;
}

export class LaneRunJournalAdapter implements LaneRunJournalPort {
  private readonly inMemoryEntries: LaneRunJournalEntryRecord[] = [];
  /** FT2: the in-memory high-water marks, one per run; they never go down. */
  private readonly highWaterFences = new Map<string, number>();
  /** FT2: promise-chain mutex serializing fenced in-memory appends. */
  private fencedAppendChain: Promise<unknown> = Promise.resolve();

  constructor(private readonly options?: LaneRunJournalAdapterOptions) {}

  async append(
    entry: LaneRunJournalEntryRecord,
    fence?: FenceToken,
    options?: { readonly precondition?: (entries: readonly LaneRunJournalEntryRecord[]) => boolean },
  ): Promise<LaneRunJournalAppendResult> {
    const precondition = options?.precondition;
    assertStoreWritable(this.options?.readOnly === true, 'LaneRunJournalAdapter');
    if (fence !== undefined) {
      const target = this.statePath;
      if (target === null) {
        // FT2: serialize fenced in-memory appends on a promise-chain mutex so
        // `await verifyFence(...)` plus the high-water check and update are
        // atomic against every other fenced append in this process.
        const run = this.fencedAppendChain.then(() => this.appendFencedInMemory(entry, fence));
        this.fencedAppendChain = run.then(
          () => undefined,
          () => undefined,
        );
        return run;
      }
      // In file mode the whole decide-verify-check-update runs under the
      // store's file lock, so it is atomic against every process.
      await this.warmReadCache(target);
      return withJournalLock(target, async () => this.appendFenced(target, entry, fence), {
        timeoutMs: this.lockTimeoutMs,
      });
    }
    // The caller still holds `entry`: it is copied once here, before any await.
    const submitted = snapshotLiveJournalEntry(entry, types.isProxy);
    const target = this.statePath;
    if (target === null) {
      // In-memory branch: the whole decide-then-push runs synchronously (no
      // await between reading the held entries and pushing), so two appends
      // racing for one key, or two stops racing for one run, can never both
      // pass within one process.
      if (precondition !== undefined && !precondition(this.inMemoryEntries)) {
        return { outcome: 'refused', reason: 'precondition-failed', detail: null };
      }
      const decision = prepareLaneRunJournalAppend(this.inMemoryEntries, submitted);
      if (!decision.ok) {
        return { outcome: 'refused', reason: decision.reason, detail: decision.detail };
      }
      const stamped = copyEntry(decision.entry);
      this.inMemoryEntries.push(stamped);
      return { outcome: 'appended', entry: copyEntry(stamped) };
    }

    await this.warmReadCache(target);
    return withJournalLock(target, async () => {
      const view = await this.readMergedForWrite(target);
      if (precondition !== undefined && !precondition(view.entries)) {
        return { outcome: 'refused', reason: 'precondition-failed', detail: null };
      }
      const decision = prepareLaneRunJournalAppend(view.entries, submitted);
      if (!decision.ok) {
        return { outcome: 'refused', reason: decision.reason, detail: decision.detail };
      }
      const stamped = copyEntry(decision.entry);
      await this.persistAppend(target, view, stamped);
      return { outcome: 'appended', entry: copyEntry(stamped) };
    }, { timeoutMs: this.lockTimeoutMs });
  }

  /**
   * FT2, in memory: the fence checks run before the pure append decision; the
   * decide-then-push tail is synchronous, so no interleaving can slip between
   * the high-water check and the push.
   */
  private async appendFencedInMemory(
    entry: LaneRunJournalEntryRecord,
    fence: FenceToken,
  ): Promise<LaneRunJournalAppendResult> {
    return this.appendFenced(null, entry, fence);
  }

  /**
   * FT2: one fenced append under the caller's guard (`target === null` is the
   * in-memory store, already serialized by the caller's promise-chain mutex).
   *
   * Takeover window: a stale holder writing in the interval after takeover and
   * before the new holder's first accepted write is ordered before the
   * takeover and is accepted; once the new holder makes its first accepted
   * write, the high-water mark rises above the stale holder's fence and the
   * stale holder is refused here. Every refusal below writes nothing.
   */
  private async appendFenced(
    target: string | null,
    entry: LaneRunJournalEntryRecord,
    fence: FenceToken,
  ): Promise<LaneRunJournalAppendResult> {
    // 1. Token shape, read through FT1's validator (property descriptors only,
    //    no getter ever runs; hostile Proxies and wrong primitives fail closed).
    const token = readFenceToken(fence);
    if (token === null) {
      return fenceRefusal('invalid-fence-token');
    }
    // 2. A token without a verifier configured cannot be verified: fail closed.
    const verifyFence = this.options?.verifyFence;
    if (verifyFence === undefined) {
      return fenceRefusal('no-verifier');
    }
    // 3. The entry is read once into a snapshot; nothing below touches the
    //    caller's object again, so it cannot change under the awaits.
    const read = readLaneRunJournalEntry(snapshotLiveJournalEntry(entry, types.isProxy));
    if (!read.ok) {
      return { outcome: 'refused', reason: 'invalid-entry', detail: read.error };
    }
    const normalized = read.entry;
    const runId = normalized.runId;
    if (typeof runId !== 'string' || runId.length === 0 || runId === '__proto__') {
      return fenceRefusal('no-lease');
    }
    // 4. The run's high-water mark: in memory, the map; on disk, the sidecar
    //    under the same lock. An unreadable mark is a refusal, never a pass as 0.
    const mark: FenceMarkRead = target === null
      ? { ok: true, version: 2, currentMark: this.highWaterFences.get(runId) ?? 0, runs: {} }
      : await readFenceMarks(target, runId);
    if (!mark.ok) {
      return fenceRefusal('unreadable-fence-mark');
    }
    // A fence below the mark is stale, whatever the lease says now.
    if (token.fence < mark.currentMark) {
      return fenceRefusal('stale-fence');
    }
    // 5. Verify the token against the current lease. A throw, a rejection or a
    //    non-`FenceRefusal` result is a refusal, never a pass.
    const nowIso = typeof normalized.recordedAtIso === 'string' ? normalized.recordedAtIso : '';
    let refusal: unknown;
    try {
      refusal = await verifyFence(token, nowIso, runId);
    } catch {
      return fenceRefusal('verifier-threw');
    }
    if (refusal !== null && !(typeof refusal === 'string' && VERIFIER_REFUSALS.includes(refusal))) {
      return fenceRefusal('malformed-verifier-result');
    }
    if (refusal !== null) {
      return fenceRefusal(refusal as string);
    }
    // 6. The pure append decision; a refusal raises no mark and writes nothing.
    const view = target === null ? null : await this.readMergedForWrite(target);
    const entries = view === null ? this.inMemoryEntries : view.entries;
    const decision = prepareLaneRunJournalAppend(entries, normalized);
    if (!decision.ok) {
      return { outcome: 'refused', reason: decision.reason, detail: decision.detail };
    }
    const stamped = copyEntry(decision.entry);
    // 7. Write the entry, then raise the mark (a mark that would go down is
    //    never written).
    if (target === null) {
      this.inMemoryEntries.push(stamped);
      if (token.fence > mark.currentMark) {
        this.highWaterFences.set(runId, token.fence);
      }
      return { outcome: 'appended', entry: copyEntry(stamped) };
    }
    // The mark is raised BEFORE the entry is written: a crash or write failure
    // between the two leaves a raised mark with no entry (safe: the holder was
    // verified current and the mark only ever refuses lower fences), never an
    // entry recorded under a mark that did not rise.
    // A v1 sidecar migrates to v2 on any accepted append.
    if (mark.version === 1 || token.fence > mark.currentMark) {
      const next = nextFenceMarks(mark.runs, runId, Math.max(token.fence, mark.currentMark), entries);
      // Never write a sidecar the reader would refuse for size. Its own reason, not `stale-fence`: the
      // token is good, and only runs that are not finished are left holding marks.
      if (fenceMarkBytes(next) > FENCE_MARK_MAX_BYTES) {
        return {
          outcome: 'refused',
          reason: 'fence-mark-full',
          detail: `unfinished-run-marks-${Object.keys(next.runs).length}`,
        };
      }
      await timeStateWrite('run-journal', () => writeJsonAtomically(`${target}.fence.json`, next));
    }
    await this.persistAppend(target, view as MergedView, stamped);
    return { outcome: 'appended', entry: copyEntry(stamped) };
  }

  async listForRun(runId: string): Promise<readonly LaneRunJournalEntryRecord[]> {
    if (typeof runId !== 'string') {
      return [];
    }
    const entries = await this.entriesForScan();
    return entries.filter((entry) => entry.runId === runId).map(copyEntry);
  }

  async listForRuns(
    runIds: readonly string[],
  ): Promise<ReadonlyMap<string, readonly LaneRunJournalEntryRecord[]>> {
    const wanted = new Set(runIds.filter((runId): runId is string => typeof runId === 'string'));
    const grouped = new Map<string, LaneRunJournalEntryRecord[]>();
    for (const runId of wanted) {
      grouped.set(runId, []);
    }
    if (wanted.size > 0) {
      const entries = await this.entriesForScan();
      for (const entry of entries) {
        const list = typeof entry.runId === 'string' ? grouped.get(entry.runId) : undefined;
        if (list !== undefined) {
          list.push(copyEntry(entry));
        }
      }
    }
    return grouped;
  }

  async readRunStates(
    runIds: readonly string[],
  ): Promise<ReadonlyMap<string, LaneRunJournalStateSummary>> {
    const wanted = new Set(runIds.filter((runId): runId is string => typeof runId === 'string'));
    const entries = await this.entriesForScan();
    const states = new Map<string, LaneRunJournalStateSummary>();
    if (wanted.size === 0) {
      return states;
    }
    for (const entry of entries) {
      if (typeof entry.runId === 'string' && wanted.has(entry.runId)) {
        updateRunStateSummary(states, entry.runId, entry);
      }
    }
    return states;
  }

  /** One read of the store for a scan: the in-memory list, or one file read. */
  private async entriesForScan(): Promise<readonly LaneRunJournalEntryRecord[]> {
    const target = this.statePath;
    return target === null ? this.inMemoryEntries : (await this.readMerged(target)).entries;
  }

  async listForKey(key: string): Promise<readonly LaneRunJournalEntryRecord[]> {
    if (typeof key !== 'string') {
      return [];
    }
    const entries = await this.entriesForScan();
    return entries.filter((entry) => entry.key === key).map(copyEntry);
  }

  async listForKeyPrefix(prefix: string): Promise<readonly LaneRunJournalEntryRecord[]> {
    if (typeof prefix !== 'string' || !KEY_PREFIX_PATTERN.test(prefix)) {
      return [];
    }
    const entries = await this.entriesForScan();
    return entries
      .filter((entry) => typeof entry.key === 'string' && entry.key.startsWith(prefix))
      .map(copyEntry);
  }

  async listAll(): Promise<readonly LaneRunJournalEntryRecord[]> {
    return (await this.entriesForScan()).map(copyEntry);
  }

  /** How long an append waits for the journal lock (wiring tests read it; nothing else should). */
  get appendLockWaitMs(): number {
    return this.lockTimeoutMs;
  }

  private get lockTimeoutMs(): number {
    return this.options?.lockTimeoutMs ?? RUN_JOURNAL_DEFAULT_LOCK_WAIT_MS;
  }

  private get statePath(): string | null {
    const { stateDir, fileName } = this.options ?? {};
    if (stateDir === undefined || stateDir.trim().length === 0) {
      return null;
    }
    const name = fileName ?? DEFAULT_FILE_NAME;
    if (OTHER_STORE_FILE_NAMES.includes(name)) {
      throw new Error(
        'LaneRunJournalAdapter refuses a fileName that collides with another store',
      );
    }
    if (!SAFE_FILE_NAME.test(name) || name === '.' || name === '..') {
      throw new Error(
        'LaneRunJournalAdapter refuses unsafe state file name',
      );
    }
    return path.join(stateDir, name);
  }

  private get tailAppendEnabled(): boolean {
    return this.options?.tailAppend ?? process.env['FLEET_RUN_JOURNAL_TAIL_APPEND'] === '1';
  }

  /** Warms the validated snapshot cache outside the lock (a failure is the locked read's to report). */
  private async warmReadCache(target: string): Promise<void> {
    // Only a tail-append adapter keeps the snapshot untouched between appends, so only there can the cache
    // survive to the locked read; otherwise a warm parse is pure extra work.
    if (!this.tailAppendEnabled || !readCacheEnabled(this.options)) {
      return;
    }
    try {
      await new LaneRunJournalAdapter({ ...this.options, readOnly: true }).readEntriesCached(target);
    } catch {
      // The locked read reports it.
    }
  }

  /**
   * The merged view of snapshot and tail. The tail is read first, then the snapshot, so a compaction
   * landing between them shows up as a consumed tail, never as lost records. A pair that does not relate
   * is retried; when it still does not, the read fails closed (nothing is written, nothing quarantined).
   */
  private async readMerged(target: string): Promise<MergedView> {
    let lastDetail = 'the tail does not match the snapshot';
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const tail = await readRunJournalTail(target, parseVersionedLaneRunJournalStateRecord);
      if (tail !== null) {
        // The pair is read whole; bound it together, not only each half.
        const snapshotBytes = await fs.lstat(target).then((stat) => (stat.isFile() ? stat.size : 0), () => 0);
        if (snapshotBytes + tail.size > RUN_JOURNAL_COMBINED_MAX_BYTES) {
          throw new StateFileUnreadableReadOnlyError(`${target}.tail`, 'the snapshot and its tail are over the combined size bound');
        }
      }
      const snapshot = await this.readEntriesCached(target);
      if (tail === null) {
        return { entries: snapshot, tail: null, tailState: 'none' };
      }
      const relation = relateRunJournalTail(snapshot, tail);
      if (relation === 'applied') {
        return { entries: [...snapshot, ...tail.records], tail, tailState: 'applied', snapshotCount: snapshot.length };
      }
      if (relation === 'consumed') {
        return { entries: snapshot, tail, tailState: 'consumed' };
      }
      lastDetail = `the tail (base ${tail.header.baseCount}) does not match the snapshot (${snapshot.length} entries)`;
      await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)));
    }
    throw new StateFileUnreadableReadOnlyError(
      `${target}.tail`,
      `${lastDetail}; recovery: stop writers, review ${path.basename(target)}.tail, and if its entries are not wanted move it aside (mv ${path.basename(target)}.tail ${path.basename(target)}.tail.orphan); nothing was changed`,
    );
  }

  /** The merged view for a writer holding the lock; an unreadable pair is an error, never a rewrite. */
  private async readMergedForWrite(target: string): Promise<MergedView> {
    return this.readMerged(target);
  }

  /**
   * One accepted append, durable before it returns. With tail appends on, one line goes to the tail;
   * otherwise the snapshot is rewritten (folding any tail first, so the layout never drifts).
   * A line the tail's own bound refuses goes to the snapshot instead: the append succeeds, the tail
   * is folded away, and no entry is lost to a bound.
   * Compaction runs after the append is durable and can never change its outcome.
   */
  private async persistAppend(target: string, view: MergedView, stamped: LaneRunJournalEntryRecord): Promise<void> {
    const line = JSON.stringify(stamped);
    const fitsTailLine = Buffer.byteLength(line, 'utf8') <= RUN_JOURNAL_TAIL_MAX_LINE_BYTES;
    if (this.tailAppendEnabled && fitsTailLine) {
      await this.appendTailLine(target, view, line);
      await this.compactWhenFull(target, view, stamped);
      return;
    }
    await this.rewriteSnapshot(target, view, stamped);
  }

  /** One line into the tail. The snapshot file is untouched, so its cached validation stays valid. */
  private async appendTailLine(target: string, view: MergedView, line: string): Promise<void> {
    if (view.tailState === 'consumed') {
      await removeRunJournalTail(target);
    }
    const existing = view.tailState === 'applied' ? view.tail : null;
    const snapshotView = view.tailState === 'applied' ? view.entries.slice(0, view.snapshotCount) : view.entries;
    await timeStateWrite('run-journal', () => appendRunJournalTailLine(target, existing, snapshotView, line));
  }

  /** The atomic snapshot rewrite: the entry lands in the snapshot and any tail is folded away. */
  private async rewriteSnapshot(target: string, view: MergedView, stamped: LaneRunJournalEntryRecord): Promise<void> {
    try {
      await timeStateWrite('run-journal', () => writeSnapshot(target, [...view.entries, stamped]));
      if (view.tail !== null) {
        await removeRunJournalTail(target).catch(() => undefined);
      }
    } finally {
      dropRunJournalReadSnapshot(target);
    }
  }

  /** Compaction once the tail is full. The append is already durable; a failed fold is retried later. */
  private async compactWhenFull(target: string, view: MergedView, stamped: LaneRunJournalEntryRecord): Promise<void> {
    const pending = view.tailState === 'applied' && view.tail !== null ? view.tail.records.length + 1 : 1;
    const pendingBytes = view.tailState === 'applied' && view.tail !== null ? view.tail.size : 0;
    if (pending < RUN_JOURNAL_TAIL_COMPACT_ENTRIES && pendingBytes < RUN_JOURNAL_TAIL_COMPACT_BYTES) {
      return;
    }
    try {
      await this.compactLocked(target, [...view.entries, stamped]);
    } catch {
      // The append is durable and acknowledged; a failed compaction is retried by the next one.
    }
  }

  /** Folds the tail into the snapshot. The caller holds the lock. */
  private async compactLocked(
    target: string,
    known?: readonly LaneRunJournalEntryRecord[],
  ): Promise<{ readonly outcome: 'none' | 'compacted'; readonly folded: number }> {
    // `known` is the merged list the caller just made durable: no re-read under the lock.
    const view = known === undefined ? await this.readMerged(target) : null;
    if (view !== null && view.tail === null) {
      // A tail file that reads as absent holds no complete header: a creation torn before it was ever
      // acknowledged. It is empty; remove it so nothing (state restore included) trips over it.
      if (await tailExists(target)) {
        await removeRunJournalTail(target);
        return { outcome: 'compacted', folded: 0 };
      }
      return { outcome: 'none', folded: 0 };
    }
    const entries = known ?? (view as MergedView).entries;
    try {
      if (known !== undefined || view?.tailState === 'applied') {
        await timeStateWrite('run-journal', () => writeSnapshot(target, entries));
      }
      await removeRunJournalTail(target);
    } finally {
      dropRunJournalReadSnapshot(target);
    }
    return {
      outcome: 'compacted',
      folded: view?.tailState === 'applied' ? (view.tail?.records.length ?? 0) : 0,
    };
  }

  /**
   * Folds the pending tail into `run-journal.json` under the lock, leaving the layout older builds read.
   * The release swap and rollback call this before the served build changes; `state compact-run-journal`
   * is the operator's form. A failure throws: the caller refuses, it never proceeds on a failed fold.
   */
  async compactTail(): Promise<{ readonly outcome: 'none' | 'compacted'; readonly folded: number }> {
    assertStoreWritable(this.options?.readOnly === true, 'LaneRunJournalAdapter');
    const target = this.statePath;
    if (target === null) {
      return { outcome: 'none', folded: 0 };
    }
    // The answer is taken under the journal lock: a "no tail" seen outside it could be overtaken by an
    // append that creates one before the caller proceeds. With no tail the snapshot is still never read,
    // validated or quarantined.
    return withJournalLock(target, async () =>
      (await tailExists(target)) ? this.compactLocked(target) : { outcome: 'none' as const, folded: 0 },
    );
  }

  /**
   * Folds the pending tail, then runs `work` with the journal lock still held, so no append can create a
   * tail in between (release swap and rollback run their repoint inside it). `{ ok: false }` when the fold
   * failed: `work` is not run. An error from `work` itself propagates.
   */
  async withTailFolded<T>(
    work: () => Promise<T>,
    options?: { readonly lockTimeoutMs?: number },
  ): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false }> {
    assertStoreWritable(this.options?.readOnly === true, 'LaneRunJournalAdapter');
    const target = this.statePath;
    if (target === null) {
      return { ok: true, value: await work() };
    }
    let entered = false;
    try {
      return await withJournalLock(target, async () => {
        entered = true;
        try {
          if (await tailExists(target)) {
            await this.compactLocked(target);
          }
        } catch {
          return { ok: false as const };
        }
        return { ok: true as const, value: await work() };
      }, options?.lockTimeoutMs === undefined ? undefined : { timeoutMs: options.lockTimeoutMs });
    } catch (error: unknown) {
      if (!entered) {
        // The lock was never acquired (timeout, unreadable lock): the fold did not happen, `work` never ran.
        return { ok: false };
      }
      throw error;
    }
  }

  /**
   * Refuses a journal path that is not a regular file, before any byte is read or written.
   * A writable store leaves `quarantinePath` null and attempts no quarantine copy.
   */
  private refuseNonRegularSnapshot(target: string): never {
    if (this.options?.readOnly === true) {
      throw new StateFileUnreadableReadOnlyError(target, 'not a regular file');
    }
    throw new StateFileUnreadableError(target, null, 'not a regular file', undefined, undefined, false);
  }

  /**
   * Opens the snapshot without following a symlink, returning null when it is absent. Symlinks,
   * dangling symlinks and other non-regular entries are refused before any byte is read; every
   * other open error propagates unchanged.
   */
  private async openSnapshotNoFollow(
    target: string,
  ): Promise<Awaited<ReturnType<typeof fs.open>> | null> {
    let handle: Awaited<ReturnType<typeof fs.open>>;
    try {
      handle = await fs.open(
        target,
        fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0),
      );
    } catch (error: unknown) {
      const code = (error as { code?: string } | null)?.code;
      if (code === 'ENOENT') {
        return null;
      }
      if (code === 'ELOOP' || code === 'EMLINK' || code === 'EISDIR' || code === 'ENXIO') {
        this.refuseNonRegularSnapshot(target);
      }
      throw error;
    }
    let stat: Awaited<ReturnType<Awaited<ReturnType<typeof fs.open>>['stat']>>;
    try {
      stat = await handle.stat({ bigint: true });
    } catch (error: unknown) {
      await handle.close();
      throw error;
    }
    if (!stat.isFile()) {
      await handle.close();
      this.refuseNonRegularSnapshot(target);
    }
    return handle;
  }

  /**
   * STATUSCOST1b: the scan read. Opens the file without following a symlink, takes the handle's
   * identity, and serves the retained snapshot when it matches; otherwise reads and validates from
   * that same handle (sharing one in-flight read per identity). A non-regular entry is refused;
   * an oversized regular file still reads uncached from the opened handle.
   */
  private async readEntriesCached(target: string): Promise<readonly LaneRunJournalEntryRecord[]> {
    const key = path.resolve(target);
    const maxFileBytes = this.options?.maxFileBytes ?? READ_CACHE_DEFAULT_MAX_FILE_BYTES;
    const handle = await this.openSnapshotNoFollow(target);
    if (handle === null) {
      // A missing snapshot is still one timed store read.
      return await this.readEntriesFromDisk(target);
    }
    try {
      const stat = await handle.stat({ bigint: true });
      if (!readCacheEnabled(this.options) || stat.size > BigInt(maxFileBytes)) {
        return await this.readEntriesFromDisk(target, handle);
      }
      const identity = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
      const held = readCacheSnapshots.get(key);
      if (held !== undefined && held.identity === identity) {
        readCacheSnapshots.delete(key);
        readCacheSnapshots.set(key, held);
        return held.entries;
      }
      const readOnly = this.options?.readOnly === true;
      const shared = readCacheInflight.get(key);
      if (shared !== undefined && shared.identity === identity && shared.readOnly === readOnly) {
        return await shared.promise;
      }
      const clockMs = (this.options?.nowMs ?? Date.now)();
      const newestMs = Number((stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs) / 1_000_000n);
      const trusted = newestMs <= clockMs && clockMs - newestMs >= READ_CACHE_RACY_WINDOW_MS;
      const probe: ReadProbe = { bytes: 0, grew: false };
      const promise = this.readEntriesFromDisk(target, handle, { expectedSize: Number(stat.size), maxBytes: maxFileBytes, probe }).then((records) => {
        // A writer that grew the file after the stat: the identity no longer describes these bytes.
        if (!trusted || probe.grew || probe.bytes > maxFileBytes) {
          return records;
        }
        const entries = freezeEntries(records);
        retainReadSnapshot(key, { identity, bytes: probe.bytes, entries });
        return entries;
      });
      const inflight: ReadCacheInflight = { identity, readOnly, promise };
      readCacheInflight.set(key, inflight);
      try {
        return await promise;
      } finally {
        if (readCacheInflight.get(key) === inflight) {
          readCacheInflight.delete(key);
        }
      }
    } finally {
      await handle.close();
    }
  }

  private async inspectEntries(target: string, buffer: Buffer): Promise<LaneRunJournalEntryRecord[]> {
    const inspection = inspectVersionedRecordListBytes(buffer, parseVersionedLaneRunJournalStateRecord);
    if (inspection.status === 'unknown-version') {
      throw new StateFileUnknownVersionError(target, inspection.recordIndex);
    }
    if (inspection.status === 'unreadable') {
      return await rejectUnreadableStateFile(target, inspection.detail, buffer, this.options?.readOnly === true);
    }
    return [...inspection.records];
  }

  private async readEntriesFromDisk(
    target: string,
    handle?: Awaited<ReturnType<typeof fs.open>>,
    bound?: { readonly expectedSize: number; readonly maxBytes: number; readonly probe: ReadProbe },
  ): Promise<LaneRunJournalEntryRecord[]> {
    const finishRead = noteStateRead('run-journal');
    let owned: Awaited<ReturnType<typeof fs.open>> | null = null;
    try {
      let source = handle;
      if (source === undefined) {
        owned = await this.openSnapshotNoFollow(target);
        if (owned === null) {
          return [];
        }
        source = owned;
      }
      let buffer: Buffer;
      try {
        if (bound === undefined) {
          buffer = await source.readFile();
        } else {
          // At most the stat'd size plus one byte; one byte more means the file grew since the stat.
          const head = Buffer.alloc(bound.expectedSize + 1);
          let filled = 0;
          while (filled < head.length) {
            const { bytesRead } = await source.read(head, filled, head.length - filled, filled);
            if (bytesRead === 0) {
              break;
            }
            filled += bytesRead;
          }
          if (filled > bound.expectedSize) {
            bound.probe.grew = true;
            // The file grew after the stat: read it again, but never past the per-file bound.
            const regrown = await readUpTo(source, bound.maxBytes);
            if (regrown === null) {
              throw new StateFileUnreadableReadOnlyError(
                target,
                'the file grew past the read bound while it was being read',
              );
            }
            buffer = regrown;
          } else {
            buffer = head.subarray(0, filled);
          }
          bound.probe.bytes = buffer.length;
        }
      } catch (error: unknown) {
        if (
          typeof error === 'object' &&
          error !== null &&
          (error as { code?: string }).code === 'ENOENT'
        ) {
          return [];
        }
        throw error;
      }
      return await this.inspectEntries(target, buffer);
    } finally {
      if (owned !== null) {
        await owned.close();
      }
      finishRead();
    }
  }
}

/** The most a run journal's fence sidecar may hold; a larger one is refused, never read. */
export const FENCE_MARK_MAX_BYTES = 65536;

/**
 * How full the fence sidecar of the run journal in `stateDir` is. A missing file is empty; anything that is
 * not a plain file, or cannot be read, throws.
 */
export async function readRunJournalFenceUsage(
  stateDir: string,
): Promise<{ readonly usedBytes: number; readonly maxBytes: number }> {
  try {
    const stat = await fs.lstat(path.join(stateDir, `${DEFAULT_FILE_NAME}.fence.json`));
    if (!stat.isFile()) {
      throw new Error('the run journal fence sidecar is not a plain file');
    }
    return { usedBytes: stat.size, maxBytes: FENCE_MARK_MAX_BYTES };
  } catch (error: unknown) {
    if ((error as { code?: string } | null)?.code === 'ENOENT') {
      return { usedBytes: 0, maxBytes: FENCE_MARK_MAX_BYTES };
    }
    throw error;
  }
}

/** Past this size a sidecar write first drops the marks of finished runs. */
const FENCE_MARK_PRUNE_BYTES = FENCE_MARK_MAX_BYTES / 2;

interface FenceMarks {
  readonly version: 2;
  readonly runs: Readonly<Record<string, number>>;
}

/** The sidecar's size exactly as `writeJsonAtomically` writes it. */
function fenceMarkBytes(marks: FenceMarks): number {
  return Buffer.byteLength(`${JSON.stringify(marks, null, 2)}\n`, 'utf8');
}

/**
 * The marks to write once `runId` is raised to `fence`. A large sidecar is pruned of the runs whose last
 * conduct entry, in the journal the caller read under its lock, is a terminal state. Every other run keeps
 * its mark: live, parked, brought back after a stop, or not in the journal at all. A pruned run is still
 * guarded by the lease check every fenced append makes, and its next accepted append raises a new mark.
 */
function nextFenceMarks(
  runs: Readonly<Record<string, number>>,
  runId: string,
  fence: number,
  entries: readonly LaneRunJournalEntryRecord[],
): FenceMarks {
  const next: FenceMarks = { version: 2, runs: { ...runs, [runId]: fence } };
  if (fenceMarkBytes(next) <= FENCE_MARK_PRUNE_BYTES) {
    return next;
  }
  const finished = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== 'conduct' || entry.runId === null || entry.state === null) {
      continue;
    }
    if (isTerminalLaneRunState(entry.state)) {
      finished.add(entry.runId);
    } else {
      finished.delete(entry.runId);
    }
  }
  const kept = Object.fromEntries(Object.entries(runs).filter(([id]) => !finished.has(id)));
  return { version: 2, runs: { ...kept, [runId]: fence } };
}

type FenceMarkRead =
  | {
    readonly ok: true;
    readonly version: 1 | 2;
    readonly currentMark: number;
    readonly runs: Readonly<Record<string, number>>;
  }
  | { readonly ok: false };

/**
 * FT2: read the run's high-water fence mark from the sidecar next to the
 * journal (`<journal>.fence.json`). ENOENT is a fresh mark of `0`. The sidecar
 * is either v2, exactly `{ version: 2, runs: { <runId>: <fence> } }`, or an
 * existing v1 `{ version: 1, highWaterFence }`, whose global value stays the
 * floor for every run until an accepted append migrates it to v2. Anything
 * else (unreadable bytes, corrupt JSON, wrong shape or version, an extra key,
 * a `__proto__` run key, a symbol or accessor key, a negative or non-safe
 * integer value, a symlink or non-regular file) is refused, never treated as
 * `0`. Cost bound: the sidecar is read through `readBoundedStoreBytes` with
 * `FENCE_MARK_MAX_BYTES`, so nothing beyond the bound is ever opened into
 * memory.
 */
async function readFenceMarks(target: string, runId: string): Promise<FenceMarkRead> {
  const bounded = await readBoundedStoreBytes(`${target}.fence.json`, FENCE_MARK_MAX_BYTES);
  if (bounded.status === 'missing') {
    return { ok: true, version: 2, currentMark: 0, runs: {} };
  }
  if (bounded.status !== 'ok') {
    return { ok: false };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(bounded.bytes.toString('utf8')) as unknown;
  } catch {
    return { ok: false };
  }
  const v1 = readExactPlainRecord(raw, ['version', 'highWaterFence']);
  if (v1 !== null) {
    const floor = v1['highWaterFence'];
    if (v1['version'] !== 1 || !isMarkValue(floor)) {
      return { ok: false };
    }
    return { ok: true, version: 1, currentMark: floor, runs: {} };
  }
  const v2 = readExactPlainRecord(raw, ['version', 'runs']);
  if (v2 === null || v2['version'] !== 2) {
    return { ok: false };
  }
  const snapshot = snapshotPlainDataRecord(v2['runs']);
  if (snapshot === null) {
    return { ok: false };
  }
  const runs: Record<string, number> = {};
  for (const key of Object.keys(snapshot)) {
    const value = snapshot[key];
    if (key.length === 0 || key === '__proto__' || !isMarkValue(value)) {
      return { ok: false };
    }
    Object.defineProperty(runs, key, { value, enumerable: true, writable: true, configurable: true });
  }
  const own = Object.getOwnPropertyDescriptor(runs, runId);
  return { ok: true, version: 2, currentMark: own === undefined ? 0 : (own.value as number), runs };
}

function isMarkValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
