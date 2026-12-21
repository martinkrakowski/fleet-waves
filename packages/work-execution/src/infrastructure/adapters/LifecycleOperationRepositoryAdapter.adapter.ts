// @generated adapter scaffold — refined for lane LCY2A24A.
/**
 * LifecycleOperationRepositoryAdapter implements LifecycleOperationRepositoryPort
 * over the LCY2A23 lifecycle operation domain record. Records live in memory by
 * default; with `stateDir` they persist in `lifecycle-operations.json`, a JSON
 * record list written atomically under the shared exclusive lock. Every record
 * is validated by the domain reader on the way in and on the way out, and the
 * same reader snapshots untrusted input before any field is read.
 *
 * A file that cannot be parsed or validated stays unreadable: in writable mode
 * its exact bytes are quarantined, in read-only mode nothing is written. Reads
 * answer `unknown` for such a store and writes refuse it with `store-unreadable`.
 * Caller-owned records and the arrays returned by `list`/`get` are always fresh
 * copies, so a caller can never mutate stored state through a reference.
 */

import { join } from 'node:path';
import { types } from 'node:util';

import type {
  LifecycleOperationRepositoryPort,
  LifecycleOperationWriteResult,
} from '../../application/ports/out/LifecycleOperationRepositoryPort.out-port.js';
import {
  MAX_LIFECYCLE_OPERATIONS,
  readLifecycleOperationRecord,
  type LifecycleOperationRecord,
} from '../../domain/lifecycle-operation.js';
import {
  StateFileUnreadableError,
  StateFileUnreadableReadOnlyError,
  inspectRecordListBytes,
  readBoundedStoreBytes,
  rejectUnreadableStateFile,
  STORE_FILE_MAX_BYTES,
  withFileLock,
  writeJsonAtomically,
} from './file-store.js';

export const LIFECYCLE_OPERATIONS_FILE = 'lifecycle-operations.json';

/** The other state stores own their own files; never those or their side files. */
const OTHER_STORE_FILE_NAMES = new Set(
  `admission.lock
archive-bundles.jsonl
assessments.json
assessments.json.delta
attempts.json
authority-events.jsonl
brief-reads.json
conductor-driver-lease.json
conductor-halt.json
conductor-pass-metrics.prom
conductor-passes.json
context-selections.json
coordination-requests.json
cutover-journal.json
cutover-shadow-attestations.json
cutover-shadow.json
cutover.json
doctor.lock
drain-marker.json
findings.jsonl
forge-installations.json
held-work-orders.json
incidents.index.json
incidents.jsonl
invariant-journal.jsonl
journal.json
journal.jsonl
keepers-shelf.json
killall-drill.json
killall-halt.json
killall-train-pause.json
knowledge-entries.json
land-adoptions
lane-declarations.json
lane-plans.json
lane-runs.json
lane-usage.jsonl
link-conflicts.json
membership.json
merge-queue.json
merge-records.json
organizations.json
orchestrator-requests.json
owner-questions.json
project-profiles.json
projects.json
pull-request-links.json
quarantine
relaunch-plans.json
reservations.json
run-journal.json
run-journal.json.tail
scorecard.jsonl
seat-observations.json
seat-tickets.json
shadow-intake-journal.json
shadow-park-journal.json
start-incomplete.json
telemetry-dispositions.json
ticks.lock
work-orders.json`.split('\n'),
);
/** A lock file belongs to the store it locks, never to this adapter. */
const LOCK_FILE_SUFFIX = '.lock';
/** A configured file name may not escape the state directory it belongs to. */
const SAFE_FILE_NAME = /^[A-Za-z0-9._-]{1,128}$/;

export interface LifecycleOperationRepositoryAdapterOptions {
  /** Directory for file-backed JSON persistence; in-memory only when omitted or blank. */
  readonly stateDir?: string;
  readonly fileName?: string;
  /** A read-only store never locks, quarantines or writes; every write is refused. */
  readonly readOnly?: boolean;
  /** Lock wait bound; defaults to the shared file-store default. Test seam for contention. */
  readonly lockTimeoutMs?: number;
}

/**
 * The reader's record parser, shared with state inspection. Never throws: any
 * malformed or hostile entry is `undefined`, which makes the file unreadable
 * rather than silently dropping that entry.
 */
export function parseLifecycleOperationRecord(raw: unknown): LifecycleOperationRecord | undefined {
  const result = readLifecycleOperationRecord(raw, types.isProxy);
  return result.ok ? result.record : undefined;
}

/**
 * A fresh, mutable deep copy of a validated record. The domain reader returns
 * frozen data; copying it again (for storage and for every read) means neither
 * the caller's input nor a previously returned record can alias stored state.
 */
function cloneRecord(record: LifecycleOperationRecord): LifecycleOperationRecord {
  return {
    ...record,
    steps: record.steps.map((step) => ({
      ...step,
      ...(step.result === undefined ? {} : { result: { ...step.result } }),
    })),
  };
}

function duplicateOperationIdError(records: readonly LifecycleOperationRecord[]): string | null {
  if (records.length > MAX_LIFECYCLE_OPERATIONS) {
    return 'too many lifecycle operations';
  }
  const ids = new Set<string>();
  for (const record of records) {
    if (ids.has(record.operationId)) {
      return 'duplicate lifecycle operation id';
    }
    ids.add(record.operationId);
  }
  return null;
}

type WriteKind = 'created' | 'saved';
type WriteMutation = {
  readonly result: LifecycleOperationWriteResult;
  readonly next?: readonly LifecycleOperationRecord[];
};

export class LifecycleOperationRepositoryAdapter implements LifecycleOperationRepositoryPort {
  private memory: readonly LifecycleOperationRecord[] = [];

  constructor(private readonly options: LifecycleOperationRepositoryAdapterOptions = {}) {
    const { fileName } = options;
    if (fileName !== undefined) {
      assertFileName(fileName);
    }
  }

  async list(): Promise<
    | { readonly status: 'ok'; readonly operations: readonly LifecycleOperationRecord[] }
    | { readonly status: 'unknown' }
  > {
    const records = await this.readAll();
    return records === null
      ? { status: 'unknown' }
      : { status: 'ok', operations: records.map(cloneRecord) };
  }

  async get(operationId: string): Promise<
    | { readonly status: 'found'; readonly operation: LifecycleOperationRecord }
    | { readonly status: 'missing' }
    | { readonly status: 'unknown' }
  > {
    // The lookup key is untrusted too: refuse a Proxy or a malformed id without
    // touching a trap and without ever matching a stored record.
    if (types.isProxy(operationId) || typeof operationId !== 'string' || operationId.length !== 26) {
      return { status: 'missing' };
    }
    const records = await this.readAll();
    if (records === null) {
      return { status: 'unknown' };
    }
    const found = records.find((record) => record.operationId === operationId);
    return found === undefined ? { status: 'missing' } : { status: 'found', operation: cloneRecord(found) };
  }

  async create(operation: LifecycleOperationRecord): Promise<LifecycleOperationWriteResult> {
    return this.write(operation, 'created');
  }

  async save(operation: LifecycleOperationRecord): Promise<LifecycleOperationWriteResult> {
    return this.write(operation, 'saved');
  }

  private async write(operation: LifecycleOperationRecord, kind: WriteKind): Promise<LifecycleOperationWriteResult> {
    // A read-only store never writes; refuse before any read or reflection.
    if (this.options.readOnly === true) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    // The Proxy detector runs BEFORE any trap-touching read, and is injected
    // into the domain reader as well, so a transparent Proxy makes zero trap
    // calls in the adapter and in `snapshotPlainData`.
    if (types.isProxy(operation)) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const parsed = readLifecycleOperationRecord(operation, types.isProxy);
    if (!parsed.ok) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    const valid = cloneRecord(parsed.record);

    const target = this.statePath;
    if (target === null) {
      const outcome = applyWrite(this.memory, valid, kind);
      if (outcome.next !== undefined) {
        this.memory = outcome.next;
      }
      return outcome.result;
    }

    try {
      return await withFileLock(
        `${target}.lock`,
        async () => {
          const records = await this.readRecordsFromDisk(target);
          const outcome = applyWrite(records, valid, kind);
          if (outcome.next !== undefined) {
            await writeJsonAtomically(target, outcome.next);
          }
          return outcome.result;
        },
        { timeoutMs: this.options.lockTimeoutMs },
      );
    } catch (error: unknown) {
      if (
        error instanceof StateFileUnreadableError ||
        error instanceof StateFileUnreadableReadOnlyError
      ) {
        return { outcome: 'refused', reason: 'store-unreadable' };
      }
      // A contended lock, an exhausted filesystem, and every other storage
      // failure are one typed refusal. Their native errors may name a path or
      // transport detail, so none of them crosses this port.
      return { outcome: 'refused', reason: 'store-unavailable' };
    }
  }

  private get statePath(): string | null {
    const { stateDir, fileName } = this.options;
    if (stateDir === undefined || stateDir.trim().length === 0) {
      return null;
    }
    const name = fileName ?? LIFECYCLE_OPERATIONS_FILE;
    assertFileName(name);
    return join(stateDir, name);
  }

  private async readAll(): Promise<readonly LifecycleOperationRecord[] | null> {
    const target = this.statePath;
    if (target === null) {
      return this.memory;
    }
    try {
      return await this.readRecordsFromDisk(target);
    } catch {
      // Native read and quarantine errors may name paths or transport details.
      // A read that cannot be completed has one typed outcome: `unknown`.
      return null;
    }
  }

  /** The records of the file; throws an unreadable error for bad bytes. Never silently empties. */
  private async readRecordsFromDisk(target: string): Promise<readonly LifecycleOperationRecord[]> {
    // The shared reader never follows a symlink or opens a non-regular file, checks
    // the size before reading, and caps the bytes read if the file grows. Cost is
    // therefore bounded by STORE_FILE_MAX_BYTES rather than by the file's size.
    const read = await readBoundedStoreBytes(target, STORE_FILE_MAX_BYTES);
    if (read.status === 'missing') {
      return [];
    }
    if (read.status !== 'ok') {
      const detail =
        read.status === 'too-large' ? `exceeds ${STORE_FILE_MAX_BYTES} bytes` : 'not a regular file';
      if (this.options.readOnly === true) {
        throw new StateFileUnreadableReadOnlyError(target, detail);
      }
      // There are no bounded bytes to quarantine for an oversized or non-regular
      // file. Refuse it without copying or modifying it.
      throw new StateFileUnreadableError(target, null, detail, undefined, undefined, false);
    }
    const buffer = read.bytes;

    // JSON decoding is bounded by the byte cap above. Domain validation is
    // bounded separately: the record after MAX_LIFECYCLE_OPERATIONS stops the
    // inspection before that record is handed to the domain reader.
    let recordsSeen = 0;
    let recordLimitExceeded = false;
    const inspection = inspectRecordListBytes(buffer, (raw) => {
      recordsSeen += 1;
      if (recordsSeen > MAX_LIFECYCLE_OPERATIONS) {
        recordLimitExceeded = true;
        return undefined;
      }
      return parseLifecycleOperationRecord(raw);
    });
    if (inspection.status === 'unreadable') {
      const detail = recordLimitExceeded ? 'too many lifecycle operations' : inspection.detail;
      return rejectUnreadableStateFile(target, detail, buffer, this.options.readOnly === true);
    }
    const listError = duplicateOperationIdError(inspection.records);
    if (listError !== null) {
      return rejectUnreadableStateFile(target, listError, buffer, this.options.readOnly === true);
    }
    return inspection.records;
  }
}

function assertFileName(name: string): void {
  const lockedStore = name.endsWith(LOCK_FILE_SUFFIX)
    ? name.slice(0, -LOCK_FILE_SUFFIX.length)
    : null;
  if (
    OTHER_STORE_FILE_NAMES.has(name) ||
    lockedStore !== null ||
    name === `${LIFECYCLE_OPERATIONS_FILE}${LOCK_FILE_SUFFIX}`
  ) {
    throw new Error('LifecycleOperationRepositoryAdapter refuses a fileName that collides with another store');
  }
  if (!SAFE_FILE_NAME.test(name) || name === '.' || name === '..') {
    throw new Error('LifecycleOperationRepositoryAdapter refuses unsafe state file name');
  }
}

function applyWrite(
  records: readonly LifecycleOperationRecord[],
  valid: LifecycleOperationRecord,
  kind: WriteKind,
): WriteMutation {
  const index = records.findIndex((record) => record.operationId === valid.operationId);
  if (index >= 0) {
    if (kind === 'created') {
      // A create must add a new operation; an existing id is not a new one.
      return { result: { outcome: 'refused', reason: 'invalid-request' } };
    }
    const next = records.map((record, position) => (position === index ? valid : record));
    return { result: { outcome: 'saved', operation: cloneRecord(valid) }, next };
  }
  if (records.length >= MAX_LIFECYCLE_OPERATIONS) {
    return { result: { outcome: 'refused', reason: 'store-budget-exceeded' } };
  }
  return { result: { outcome: kind, operation: cloneRecord(valid) }, next: [...records, valid] };
}
