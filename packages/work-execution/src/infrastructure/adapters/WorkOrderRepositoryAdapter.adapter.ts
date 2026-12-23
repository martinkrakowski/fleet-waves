// @generated adapter scaffold — implemented for migration step 2 (local transactional store).
/**
 * WorkOrderRepositoryAdapter implements WorkOrderRepositoryPort
 * (local-transactional-store). Records live in an in-memory map by default;
 * when `stateDir` is configured each mutation is persisted as JSON via an
 * atomic temp-file-then-rename write under an exclusive lock. Optimistic concurrency refuses stale
 * revisions evaluated against the freshly read record.
 * With `readOnly` the store never writes: an unreadable file is a read
 * error with no quarantine copy, and every save is refused.
 * A read is bounded (`WORK_ORDER_STORE_MAX_BYTES`) and never follows a link; a save
 * that the next read would refuse is refused before anything is written.
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import type { WorkOrderRecord } from '../../domain/execution-records.js';
import { isSafeWorkOrderBranchName } from '../../domain/base-branch.js';
import { WORK_ORDER_STATES } from '../../domain/value-objects/WorkOrderState.vo.js';
import {
  StaleWorkOrderRevisionError,
  type WorkOrderRepositoryPort,
} from '../../application/ports/out/WorkOrderRepositoryPort.out-port.js';
import type { ChangeSignal, ChangeSignalPort } from '../../application/ports/out/ChangeSignalPort.out-port.js';
import { NoopChangeSignalAdapter } from './NoopChangeSignalAdapter.adapter.js';
import {
  assertStoreWritable,
  inspectRecordListBytes,
  readBoundedStoreBytes,
  rejectUnreadableStateFile,
  StateFileUnreadableError,
  StateFileUnreadableReadOnlyError,
  withFileLock,
  writeBytesAtomically,
} from './file-store.js';

/** The most bytes `work-orders.json` may have, on a read and on a save (64 MiB). */
export const WORK_ORDER_STORE_MAX_BYTES = 64 * 1024 * 1024;

export interface WorkOrderRepositoryAdapterOptions {
  /** Directory for file-backed JSON persistence; in-memory only when omitted. */
  readonly stateDir?: string;
  /** Emitter for post-save change signals; defaults to a no-op adapter. */
  readonly changeSignal?: ChangeSignalPort;
  /**
   * Read-only (telemetry plan §3.3): an unreadable file is a read error with no quarantine copy
   * (`StateFileUnreadableReadOnlyError`), and every write throws `ReadOnlyStateStoreError`.
   */
  readonly readOnly?: boolean;
  /** The most bytes the store file may have, a positive whole number; defaults to `WORK_ORDER_STORE_MAX_BYTES`. */
  readonly maxBytes?: number;
}

const RESERVED_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const KNOWN_STATES: ReadonlySet<unknown> = new Set(WORK_ORDER_STATES);
const FINISHED_STATES: ReadonlySet<unknown> = new Set(['merged', 'stopped']);

const isString = (value: unknown): boolean => typeof value === 'string';

function isNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value !== '';
}

function isStringList(value: unknown): boolean {
  return Array.isArray(value) && value.every(isString);
}

function isPlanRef(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const ref = value as Record<string, unknown>;
  return isString(ref.projectId) && isString(ref.planId) && isString(ref.laneId);
}

/**
 * The keys that may be absent, each with the rule its value meets when the key is there. The expiry pass reads
 * the project, task, lane, plan, supersession, prerequisite and time keys to follow successors; an unparseable
 * timestamp text passes, as the expiry rule itself never releases on one.
 */
const OPTIONAL_KEY_RULES: readonly (readonly [string, (value: unknown) => boolean])[] = [
  ['baseBranch', isSafeWorkOrderBranchName],
  ['repository', isNonEmptyString],
  ['ownedPaths', isStringList],
  ['state', (value) => KNOWN_STATES.has(value)],
  ['projectId', isString],
  ['taskId', isString],
  ['laneId', isString],
  ['planRef', isPlanRef],
  ['supersedesWorkOrderId', isString],
  ['prerequisiteWorkOrderIds', isStringList],
  ['createdAtIso', isString],
  ['updatedAtIso', isString],
];

/** Unfinished work must say what it owns: the overlap checks compare its repository and its owned paths. */
function namesItsWork(record: Record<string, unknown>): boolean {
  if (!Object.hasOwn(record, 'state') || FINISHED_STATES.has(record.state)) return true;
  return Object.hasOwn(record, 'repository') && Object.hasOwn(record, 'ownedPaths');
}

/**
 * Whether a parsed JSON value is a stored work order. Only `id` and `revision` are always required; an
 * unknown key is kept, so that an older build can read what a newer one wrote.
 */
function isWorkOrderRecord(value: unknown): value is WorkOrderRecord {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (RESERVED_KEYS.some((key) => Object.hasOwn(candidate, key))) return false;
  if (!Object.hasOwn(candidate, 'id') || typeof candidate.id !== 'string') return false;
  if (!Object.hasOwn(candidate, 'revision') || !Number.isInteger(candidate.revision)) return false;
  if ((candidate.revision as number) < 0) return false;
  const optionalKeysHold = OPTIONAL_KEY_RULES.every(
    ([key, holds]) => !Object.hasOwn(candidate, key) || holds(candidate[key]),
  );
  return optionalKeysHold && namesItsWork(candidate);
}

/** The reader's record parser, shared with `fleet-v2 state check`. */
export function parseWorkOrderStateRecord(raw: unknown): WorkOrderRecord | undefined {
  return isWorkOrderRecord(raw) ? raw : undefined;
}

export class WorkOrderRepositoryAdapter implements WorkOrderRepositoryPort {
  private readonly inMemoryRecords = new Map<string, WorkOrderRecord>();
  private readonly changeSignal: ChangeSignalPort;
  private readonly maxBytes: number;
  private signalEmitFailuresCount = 0;

  constructor(private readonly options?: WorkOrderRepositoryAdapterOptions) {
    this.maxBytes = options?.maxBytes ?? WORK_ORDER_STORE_MAX_BYTES;
    // The bounded reader refuses every file under any other limit, so a save under one could never be read back.
    if (!Number.isInteger(this.maxBytes) || this.maxBytes < 1) {
      throw new RangeError('WorkOrderRepositoryAdapter: maxBytes must be a positive whole number');
    }
    this.changeSignal = options?.changeSignal ?? new NoopChangeSignalAdapter();
  }

  get signalEmitFailures(): number {
    return this.signalEmitFailuresCount;
  }

  private signal(sig: ChangeSignal): void {
    try {
      this.changeSignal.emit(sig);
    } catch {
      this.signalEmitFailuresCount += 1;
    }
  }

  async saveWorkOrder(record: WorkOrderRecord): Promise<void> {
    assertStoreWritable(this.options?.readOnly === true, 'WorkOrderRepositoryAdapter');
    const stateDir = this.options?.stateDir;
    if (stateDir === undefined) {
      const existing = this.inMemoryRecords.get(record.id);
      if (existing !== undefined && existing.revision >= record.revision) {
        throw new StaleWorkOrderRevisionError(record.id, existing.revision, record.revision);
      }
      this.inMemoryRecords.set(record.id, record);
      this.signal({ kind: 'work-order', id: record.id, stateFile: null, before: null, written: null });
      return;
    }

    const target = path.join(stateDir, 'work-orders.json');
    const lockPath = path.join(stateDir, 'work-orders.json.lock');

    let before: ChangeSignal['before'] = null;
    let written: ChangeSignal['written'] = null;

    await withFileLock(lockPath, async () => {
      try {
        const stat = await fs.stat(target);
        before = { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino };
      } catch {
        before = null;
      }
      const records = await this.readRecordsFromDisk(target);
      // Checked before the revisions are compared: a comparison would read a null revision as 0.
      const stored = this.storedForm(record);
      const existing = records.get(record.id);
      if (existing !== undefined && existing.revision >= record.revision) {
        throw new StaleWorkOrderRevisionError(record.id, existing.revision, record.revision);
      }
      records.set(record.id, stored);
      const bytes = Buffer.from(`${JSON.stringify([...records.values()], null, 2)}\n`, 'utf8');
      if (bytes.length > this.maxBytes) {
        throw new Error(`work-orders.json would exceed ${this.maxBytes} bytes: work order ${record.id} was not saved`);
      }
      await writeBytesAtomically(target, bytes);
      try {
        const stat = await fs.stat(target);
        written = { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino };
      } catch {
        written = null;
      }
    });

    this.signal({
      kind: 'work-order',
      id: record.id,
      stateFile: path.resolve(target),
      before,
      written,
    });
  }

  async findWorkOrderById(workOrderId: string): Promise<WorkOrderRecord | null> {
    const stateDir = this.options?.stateDir;
    if (stateDir === undefined) {
      return this.inMemoryRecords.get(workOrderId) ?? null;
    }
    const target = path.join(stateDir, 'work-orders.json');
    const records = await this.readRecordsFromDisk(target);
    return records.get(workOrderId) ?? null;
  }

  async listWorkOrdersByProject(projectId?: string): Promise<readonly WorkOrderRecord[]> {
    const stateDir = this.options?.stateDir;
    if (stateDir === undefined) {
      const records = [...this.inMemoryRecords.values()];
      if (projectId === undefined) return records;
      return records.filter((record) => record.projectId === projectId);
    }
    const target = path.join(stateDir, 'work-orders.json');
    const records = await this.readRecordsFromDisk(target);
    const list = [...records.values()];
    if (projectId === undefined) return list;
    return list.filter((record) => record.projectId === projectId);
  }

  /** The record as the next read will see it: the serialised form is checked, and that form is what is written. */
  private storedForm(record: WorkOrderRecord): WorkOrderRecord {
    const stored = parseWorkOrderStateRecord(JSON.parse(JSON.stringify(record)));
    if (stored === undefined) {
      throw new Error(`work order ${record.id} failed validation and was not saved`);
    }
    return stored;
  }

  /** A file that was not read at all: no quarantine copy is made of it, and nothing overwrites it. */
  private refuseUnread(target: string, detail: string): never {
    if (this.options?.readOnly === true) {
      throw new StateFileUnreadableReadOnlyError(target, detail);
    }
    throw new StateFileUnreadableError(target, null, detail, undefined, undefined, false);
  }

  private async readRecordsFromDisk(target: string): Promise<Map<string, WorkOrderRecord>> {
    const map = new Map<string, WorkOrderRecord>();
    const read = await readBoundedStoreBytes(target, this.maxBytes);
    if (read.status === 'missing') {
      return map;
    }
    if (read.status !== 'ok') {
      return this.refuseUnread(
        target,
        read.status === 'too-large' ? `exceeds ${this.maxBytes} bytes` : 'not a regular file',
      );
    }
    const inspection = inspectRecordListBytes(read.bytes, parseWorkOrderStateRecord);
    if (inspection.status === 'unreadable') {
      return rejectUnreadableStateFile(target, inspection.detail, read.bytes, this.options?.readOnly === true);
    }
    for (const item of inspection.records) {
      map.set(item.id, item);
    }
    return map;
  }
}
