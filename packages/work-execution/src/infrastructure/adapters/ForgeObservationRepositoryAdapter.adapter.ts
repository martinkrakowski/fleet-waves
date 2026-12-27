// @generated adapter scaffold — implemented for a local versioned observation store.
/**
 * ForgeObservationRepositoryAdapter implements ForgeObservationRepositoryPort.
 * One observation is kept per (projectId, repository) in `forge-observations.json`
 * when `stateDir` is configured, or in an in-memory map otherwise. The file is
 * read once through the shared versioned reader and decoded by
 * `ForgeObservation.fromStored`; every later read uses that decoded value.
 * Writes are atomic under an exclusive lock, carry `schemaVersion`, and emit a
 * `forge-observation` change signal after a written save. With `readOnly` every
 * save is refused before any filesystem access and reads never quarantine.
 *
 * Every record the port hands out is deep-frozen, so a caller that mutates
 * what it received cannot change the stored state behind the compare-and-set
 * and the change signals. A store that cannot be read rejects with the port's
 * `ForgeObservationStoreError`, never with a shared file-store error, an
 * absent observation or an empty list.
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { types } from 'node:util';

import {
  ForgeObservation,
  FORGE_OBSERVATION_SCHEMA_VERSION,
  type ForgeObservationPullRequestRecord,
  type ForgeObservationRecord,
} from '../../domain/entities/ForgeObservation.js';
import {
  ForgeObservationStoreError,
  type ForgeObservationRepositoryPort,
  type ForgeObservationSaveOutcome,
  type ForgeObservationSaveRequest,
} from '../../application/ports/out/ForgeObservationRepositoryPort.out-port.js';
import type { ChangeSignal, ChangeSignalPort } from '../../application/ports/out/ChangeSignalPort.out-port.js';
import { NoopChangeSignalAdapter } from './NoopChangeSignalAdapter.adapter.js';
import {
  assertValidSchemaVersionPolicy,
  readOrQuarantineVersionedRecordList,
  readStoreRecordSchemaVersion,
  STORE_FILE_MAX_BYTES,
  StateFileUnknownVersionError,
  withFileLock,
  writeBytesAtomically,
  type VersionedRecordParseResult,
} from './file-store.js';

const FORGE_OBSERVATION_STORE_FILE = 'forge-observations.json';
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;

/** The schema-version policy of `forge-observations.json`. */
export const FORGE_OBSERVATION_STORE_VERSION_POLICY = assertValidSchemaVersionPolicy(
  FORGE_OBSERVATION_STORE_FILE,
  { writerVersion: FORGE_OBSERVATION_SCHEMA_VERSION, acceptedVersions: [1] },
);

/** `<projectId>:<lower-cased repository>`: the store key of one project's one repository. */
function forgeObservationKey(projectId: string, repository: string): string {
  return `${projectId}:${repository.toLowerCase()}`;
}

/**
 * A deep-frozen copy of one stored record. The store keeps frozen records and
 * hands out frozen records, so a caller that writes into what it received
 * cannot change the stored state behind the compare-and-set and the change
 * signals.
 */
function frozenForgeObservationRecord(record: ForgeObservationRecord): ForgeObservationRecord {
  const pullRequests = Object.freeze(record.pullRequests.map((entry) => Object.freeze({ ...entry })));
  return Object.freeze({ ...record, pullRequests });
}

/**
 * The port's typed failure: a store that cannot be read rejects with
 * `ForgeObservationStoreError`, never with a shared file-store error, an
 * absent observation or an empty list.
 */
function forgeObservationStoreError(error: unknown): ForgeObservationStoreError {
  if (error instanceof StateFileUnknownVersionError) {
    return new ForgeObservationStoreError('unknown-version');
  }
  return new ForgeObservationStoreError('unreadable');
}

/**
 * The versioned reader's record parser: check `schemaVersion` first, then
 * decode the stored record once through the entity's closed schema. Never throws.
 */
export function parseVersionedForgeObservationStateRecord(
  raw: unknown,
): VersionedRecordParseResult<ForgeObservationRecord> {
  try {
    const versionCheck = readStoreRecordSchemaVersion(raw, FORGE_OBSERVATION_STORE_VERSION_POLICY);
    if (versionCheck.status !== 'ok') {
      return versionCheck;
    }
    const loaded = ForgeObservation.fromStored(raw, types.isProxy);
    if (!loaded.success) {
      return { status: 'invalid' };
    }
    return { status: 'ok', record: loaded.value.toRecord(), schemaVersion: versionCheck.schemaVersion };
  } catch {
    return { status: 'invalid' };
  }
}

/** A detail naming duplicate stored keys, or undefined when every key is unique. */
export function forgeObservationListError(records: readonly ForgeObservationRecord[]): string | undefined {
  const seen = new Set<string>();
  for (const record of records) {
    const key = forgeObservationKey(record.projectId, record.repository);
    if (seen.has(key)) {
      return 'conflicting stored observation for one key';
    }
    seen.add(key);
  }
  return undefined;
}

function samePullRequest(
  left: ForgeObservationPullRequestRecord,
  right: ForgeObservationPullRequestRecord,
): boolean {
  return (
    left.number === right.number &&
    left.state === right.state &&
    left.headSha === right.headSha &&
    left.headRef === right.headRef &&
    left.baseRef === right.baseRef &&
    left.title === right.title &&
    left.mergedAtIso === right.mergedAtIso &&
    left.closedAtIso === right.closedAtIso &&
    left.ciState === right.ciState
  );
}

function sameContent(left: ForgeObservationRecord, right: ForgeObservationRecord): boolean {
  if (
    left.schemaVersion !== right.schemaVersion ||
    left.projectId !== right.projectId ||
    left.repository !== right.repository ||
    left.readAtIso !== right.readAtIso ||
    left.outcome !== right.outcome ||
    left.reason !== right.reason ||
    left.pullRequests.length !== right.pullRequests.length
  ) {
    return false;
  }
  for (let index = 0; index < left.pullRequests.length; index += 1) {
    if (!samePullRequest(left.pullRequests[index]!, right.pullRequests[index]!)) {
      return false;
    }
  }
  return true;
}

type ObservationDecision =
  | { readonly kind: 'saved'; readonly record: ForgeObservationRecord; readonly write: boolean }
  | { readonly kind: 'conflict'; readonly currentReadAtIso: string | null };

function decide(
  stored: ForgeObservationRecord | undefined,
  incoming: ForgeObservationRecord,
  expectedReadAtIso: string | null | undefined,
): ObservationDecision {
  // The idempotent exception holds whatever the expectation is.
  if (stored !== undefined && sameContent(stored, incoming)) {
    return { kind: 'saved', record: stored, write: false };
  }
  const currentReadAtIso = stored?.readAtIso ?? null;
  // Equal read time here means different content (identical content returned
  // above); a stored observation newer than the offered one also conflicts.
  if (stored !== undefined && (stored.readAtIso === incoming.readAtIso || stored.readAtIso > incoming.readAtIso)) {
    return { kind: 'conflict', currentReadAtIso };
  }
  if (
    (expectedReadAtIso === null && stored !== undefined) ||
    (typeof expectedReadAtIso === 'string' && expectedReadAtIso !== currentReadAtIso)
  ) {
    return { kind: 'conflict', currentReadAtIso };
  }
  return { kind: 'saved', record: incoming, write: true };
}

function readSaveRequest(request: ForgeObservationSaveRequest): ForgeObservationRecord | null {
  try {
    if (!(request.observation instanceof ForgeObservation)) {
      return null;
    }
    const expected = request.expectedReadAtIso;
    if (expected !== undefined && expected !== null) {
      if (typeof expected !== 'string' || new Date(expected).toISOString() !== expected) {
        return null;
      }
    }
    const loaded = ForgeObservation.fromStored(request.observation.toRecord(), types.isProxy);
    return loaded.success ? frozenForgeObservationRecord(loaded.value.toRecord()) : null;
  } catch {
    return null;
  }
}

export interface ForgeObservationRepositoryAdapterOptions {
  /** Directory for file-backed JSON persistence; in-memory only when omitted. */
  readonly stateDir?: string;
  /** Emitter for post-save change signals; defaults to a no-op adapter. */
  readonly changeSignal?: ChangeSignalPort;
  /** Read-only: every save is refused before filesystem access, and reads never quarantine. */
  readonly readOnly?: boolean;
  /** Bound on waiting for the exclusive store lock. */
  readonly lockTimeoutMs?: number;
}

const INVALID: ForgeObservationSaveOutcome = { outcome: 'refused', code: 'invalid' };
const READ_ONLY: ForgeObservationSaveOutcome = { outcome: 'refused', code: 'read-only' };

export class ForgeObservationRepositoryAdapter implements ForgeObservationRepositoryPort {
  private readonly changeSignal: ChangeSignalPort;
  private readonly lockTimeoutMs: number;
  private readonly inMemoryRecords = new Map<string, ForgeObservationRecord>();
  private signalEmitFailuresCount = 0;

  constructor(private readonly options?: ForgeObservationRepositoryAdapterOptions) {
    this.changeSignal = options?.changeSignal ?? new NoopChangeSignalAdapter();
    this.lockTimeoutMs = options?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  }

  get signalEmitFailures(): number {
    return this.signalEmitFailuresCount;
  }

  private emit(sig: ChangeSignal): void {
    try {
      this.changeSignal.emit(sig);
    } catch {
      this.signalEmitFailuresCount += 1;
    }
  }

  private async stamp(target: string): Promise<ChangeSignal['before']> {
    const stat = await fs.lstat(target).catch(() => null);
    return stat?.isFile() ? { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino } : null;
  }

  async saveObservation(request: ForgeObservationSaveRequest): Promise<ForgeObservationSaveOutcome> {
    if (this.options?.readOnly === true) {
      return READ_ONLY;
    }
    const incoming = readSaveRequest(request);
    if (incoming === null) {
      return INVALID;
    }
    const key = forgeObservationKey(incoming.projectId, incoming.repository);
    const stateDir = this.options?.stateDir;
    if (stateDir === undefined) {
      return this.saveInMemory(key, incoming, request.expectedReadAtIso);
    }
    return this.saveFile(key, stateDir, incoming, request.expectedReadAtIso);
  }

  private saveInMemory(
    key: string,
    incoming: ForgeObservationRecord,
    expectedReadAtIso: string | null | undefined,
  ): ForgeObservationSaveOutcome {
    const decision = decide(this.inMemoryRecords.get(key), incoming, expectedReadAtIso);
    if (decision.kind === 'conflict') {
      return { outcome: 'conflict', currentReadAtIso: decision.currentReadAtIso };
    }
    if (decision.write) {
      this.inMemoryRecords.set(key, frozenForgeObservationRecord(decision.record));
      this.emit({ kind: 'forge-observation', id: key, stateFile: null, before: null, written: null });
    }
    return { outcome: 'saved', observation: decision.record };
  }

  private async saveFile(
    key: string,
    stateDir: string,
    incoming: ForgeObservationRecord,
    expectedReadAtIso: string | null | undefined,
  ): Promise<ForgeObservationSaveOutcome> {
    const target = path.join(stateDir, FORGE_OBSERVATION_STORE_FILE);
    const lockPath = path.join(stateDir, `${FORGE_OBSERVATION_STORE_FILE}.lock`);
    let before: ChangeSignal['before'] = null;
    let written: ChangeSignal['written'] = null;
    let didWrite = false;

    const outcome = await withFileLock(
      lockPath,
      async (): Promise<ForgeObservationSaveOutcome> => {
        before = await this.stamp(target);
        const records = await this.readRecordsFromDisk(target, true);
        const decision = decide(records.get(key), incoming, expectedReadAtIso);
        if (decision.kind === 'conflict') {
          return { outcome: 'conflict', currentReadAtIso: decision.currentReadAtIso };
        }
        if (!decision.write) {
          return { outcome: 'saved', observation: decision.record };
        }
        records.set(key, decision.record);
        const payload = [...records.values()].map((stored) => ({
          ...stored,
          schemaVersion: FORGE_OBSERVATION_STORE_VERSION_POLICY.writerVersion,
        }));
        // `writeJsonAtomically` writes indented JSON plus a trailing newline; the
        // reader refuses any file above `STORE_FILE_MAX_BYTES`, so measure those
        // exact bytes and refuse before writing a store later reads would reject.
        const bytes = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8');
        if (bytes.length > STORE_FILE_MAX_BYTES) {
          return INVALID;
        }
        await writeBytesAtomically(target, bytes);
        written = await this.stamp(target);
        didWrite = true;
        return { outcome: 'saved', observation: decision.record };
      },
      { timeoutMs: this.lockTimeoutMs },
    );

    if (didWrite) {
      this.emit({ kind: 'forge-observation', id: key, stateFile: path.resolve(target), before, written });
    }
    return outcome;
  }

  async findObservation(projectId: string, repository: string): Promise<ForgeObservationRecord | null> {
    const key = forgeObservationKey(projectId, repository);
    const stateDir = this.options?.stateDir;
    if (stateDir === undefined) {
      return this.inMemoryRecords.get(key) ?? null;
    }
    const records = await this.readRecordsFromDisk(path.join(stateDir, FORGE_OBSERVATION_STORE_FILE));
    return records.get(key) ?? null;
  }

  async listObservations(projectId?: string): Promise<readonly ForgeObservationRecord[]> {
    const stateDir = this.options?.stateDir;
    const records =
      stateDir === undefined
        ? [...this.inMemoryRecords.values()]
        : [...(await this.readRecordsFromDisk(path.join(stateDir, FORGE_OBSERVATION_STORE_FILE))).values()];
    const selected = projectId === undefined ? records : records.filter((item) => item.projectId === projectId);
    return Object.freeze(selected);
  }

  private async readRecordsFromDisk(
    target: string,
    lockHeld = false,
  ): Promise<Map<string, ForgeObservationRecord>> {
    const map = new Map<string, ForgeObservationRecord>();
    let records: readonly ForgeObservationRecord[];
    try {
      records = await readOrQuarantineVersionedRecordList({
        filePath: target,
        parseRecord: parseVersionedForgeObservationStateRecord,
        findListError: forgeObservationListError,
        readOnly: this.options?.readOnly === true,
        lockHeld,
        lockTimeoutMs: this.lockTimeoutMs,
      });
    } catch (error: unknown) {
      // The port promises one typed error for a store that cannot be read: the
      // shared file-store errors never reach a caller of the port.
      throw forgeObservationStoreError(error);
    }
    for (const item of records) {
      map.set(forgeObservationKey(item.projectId, item.repository), frozenForgeObservationRecord(item));
    }
    return map;
  }
}
