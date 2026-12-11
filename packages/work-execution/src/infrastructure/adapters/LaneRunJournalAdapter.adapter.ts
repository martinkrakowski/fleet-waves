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

import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import {
  LANE_RUN_JOURNAL_SCHEMA_VERSION,
  prepareLaneRunJournalAppend,
  readLaneRunJournalEntry,
} from '../../domain/lane-run-journal.js';
import type { FenceRefusal, FenceToken } from '../../domain/fence-token.js';
import { readFenceToken } from '../../domain/fence-token.js';
import { readExactPlainRecord, snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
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
  StateFileUnknownVersionError,
  withFileLock,
  writeJsonAtomically,
  type VersionedRecordParseResult,
} from './file-store.js';
import { noteStateRead } from './PassPhaseRecorder.adapter.js';

/** The schema-version policy of `run-journal.json` (Q5a, D6). */
export const LANE_RUN_JOURNAL_STORE_VERSION_POLICY = assertValidSchemaVersionPolicy('run-journal.json', {
  writerVersion: LANE_RUN_JOURNAL_SCHEMA_VERSION,
  acceptedVersions: [1],
});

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
/** The other work-execution stores own their own files; never those. */
const OTHER_STORE_FILE_NAMES = [
  'work-orders.json',
  'attempts.json',
  'journal.json',
  'reservations.json',
];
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

  async append(entry: LaneRunJournalEntryRecord, fence?: FenceToken): Promise<LaneRunJournalAppendResult> {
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
      return withFileLock(`${target}.lock`, async () => this.appendFenced(target, entry, fence));
    }
    const target = this.statePath;
    if (target === null) {
      // In-memory branch: the whole decide-then-push runs synchronously (no
      // await between reading the held entries and pushing), so two appends
      // racing for one key, or two stops racing for one run, can never both
      // pass within one process.
      const decision = prepareLaneRunJournalAppend(this.inMemoryEntries, entry);
      if (!decision.ok) {
        return { outcome: 'refused', reason: decision.reason, detail: decision.detail };
      }
      const stamped = copyEntry(decision.entry);
      this.inMemoryEntries.push(stamped);
      return { outcome: 'appended', entry: copyEntry(stamped) };
    }

    const lockPath = `${target}.lock`;
    return withFileLock(lockPath, async () => {
      const entries = await this.readEntriesFromDisk(target);
      const decision = prepareLaneRunJournalAppend(entries, entry);
      if (!decision.ok) {
        return { outcome: 'refused', reason: decision.reason, detail: decision.detail };
      }
      const stamped = copyEntry(decision.entry);
      entries.push(stamped);
      await writeJsonAtomically(target, entries);
      return { outcome: 'appended', entry: copyEntry(stamped) };
    });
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
    const read = readLaneRunJournalEntry(entry);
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
    const entries = target === null ? this.inMemoryEntries : await this.readEntriesFromDisk(target);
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
      const next = {
        version: 2,
        runs: { ...mark.runs, [runId]: Math.max(token.fence, mark.currentMark) },
      };
      // Never write a sidecar the reader would refuse for size (measured as written: pretty-printed).
      if (Buffer.byteLength(`${JSON.stringify(next, null, 2)}\n`, 'utf8') > FENCE_MARK_MAX_BYTES) {
        return fenceRefusal('fence-mark-full');
      }
      await writeJsonAtomically(`${target}.fence.json`, next);
    }
    entries.push(stamped);
    await writeJsonAtomically(target, entries);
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

  /** One read of the store for a scan: the in-memory list, or one file read. */
  private async entriesForScan(): Promise<readonly LaneRunJournalEntryRecord[]> {
    const target = this.statePath;
    return target === null ? this.inMemoryEntries : await this.readEntriesFromDisk(target);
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

  private async readEntriesFromDisk(target: string): Promise<LaneRunJournalEntryRecord[]> {
    const finishRead = noteStateRead('run-journal');
    try {
      let buffer: Buffer;
      try {
        buffer = await fs.readFile(target);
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
      const inspection = inspectVersionedRecordListBytes(buffer, parseVersionedLaneRunJournalStateRecord);
      if (inspection.status === 'unknown-version') {
        throw new StateFileUnknownVersionError(target, inspection.recordIndex);
      }
      if (inspection.status === 'unreadable') {
        return rejectUnreadableStateFile(target, inspection.detail, buffer, this.options?.readOnly === true);
      }
      return [...inspection.records];
    } finally {
      finishRead();
    }
  }
}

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
const FENCE_MARK_MAX_BYTES = 65536;

type FenceMarkRead =
  | {
    readonly ok: true;
    readonly version: 1 | 2;
    readonly currentMark: number;
    readonly runs: Readonly<Record<string, number>>;
  }
  | { readonly ok: false };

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
