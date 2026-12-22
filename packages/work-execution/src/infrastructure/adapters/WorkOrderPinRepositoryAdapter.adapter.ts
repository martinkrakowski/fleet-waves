/**
 * File-backed owner work-order pin storage. Pins live in memory when no state
 * directory is configured. A configured state directory stores one bounded,
 * versioned record list at `<stateDir>/work-ordering/pins.json`; every write is
 * read, changed and atomically replaced while holding the store lock.
 *
 * The reader fails closed. A missing file is an empty list, but a corrupt,
 * unsupported, duplicated, non-regular or oversized file is unreadable and is
 * never quarantined, truncated or overwritten. A plain save inserts or replaces
 * a pin unconditionally. A conditional write compares the whole stored record
 * under the same lock and writes nothing on a conflict.
 */

import * as path from 'node:path';
import { types } from 'node:util';

import type { IsProxy } from '@fleet/shared';

import type {
  WorkOrderPinCompareAndRemoveResult,
  WorkOrderPinCompareAndSaveResult,
  WorkOrderPinFindResult,
  WorkOrderPinListResult,
  WorkOrderPinRemoveResult,
  WorkOrderPinRepositoryPort,
  WorkOrderPinSaveResult,
  WorkOrderPinStoreReadRefusalCode,
  WorkOrderPinStoreWriteRefusalCode,
} from '../../application/ports/out/WorkOrderPinRepositoryPort.out-port.js';
import {
  MAX_WORK_ORDER_PINS,
  PIN_ID_PATTERN,
  parseWorkOrderPinRecord,
  type WorkOrderPinRecord,
} from '../../domain/work-order-pins.js';
import {
  FileLockTimeoutError,
  ReadOnlyStateStoreError,
  assertStoreWritable,
  assertValidSchemaVersionPolicy,
  inspectVersionedRecordListBytes,
  readBoundedStoreBytes,
  readStoreRecordSchemaVersion,
  STORE_FILE_MAX_BYTES,
  withFileLock,
  writeJsonAtomically,
  type VersionedRecordParseResult,
} from './file-store.js';

const DIRECTORY_NAME = 'work-ordering';
export const WORK_ORDER_PINS_FILE = 'pins.json';

const WORK_ORDER_PINS_STORE_VERSION_POLICY = assertValidSchemaVersionPolicy(
  WORK_ORDER_PINS_FILE,
  {
    writerVersion: 1,
    acceptedVersions: [1],
  },
);

const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface WorkOrderPinRepositoryAdapterOptions {
  /** Directory for file-backed persistence; omitted or blank means in-memory storage. */
  readonly stateDir?: string;
  /** Refuse every write without changing the file or the in-memory map. */
  readonly readOnly?: boolean;
  /** Maximum wait for the store lock, in milliseconds. */
  readonly lockTimeoutMs?: number;
  /** Maximum bytes accepted for the pins file. */
  readonly maxFileBytes?: number;
  /** Trusted proxy detector used at the input boundary. */
  readonly isProxy?: IsProxy;
}

type PinValidation =
  | { readonly ok: true; readonly record: WorkOrderPinRecord }
  | {
      readonly ok: false;
      readonly code: 'hostile-input' | 'invalid-input';
    };

type LoadedPins =
  | { readonly ok: true; readonly records: readonly WorkOrderPinRecord[] }
  | {
      readonly ok: false;
      readonly code: WorkOrderPinStoreReadRefusalCode;
    };

type Mutation<T> = {
  readonly result: T;
  readonly next?: readonly WorkOrderPinRecord[];
};

type MutationOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly code: WorkOrderPinStoreWriteRefusalCode;
    };

function pinKey(projectId: string, pinId: string): string {
  return `${projectId}\0${pinId}`;
}

function isValidProjectId(value: unknown): value is string {
  return typeof value === 'string' && PROJECT_ID_PATTERN.test(value);
}

function isValidPinId(value: unknown): value is string {
  return typeof value === 'string' && PIN_ID_PATTERN.test(value);
}

function freezePin(record: WorkOrderPinRecord): WorkOrderPinRecord {
  return Object.freeze({
    ...record,
    lockedWorkOrderIds: Object.freeze([...record.lockedWorkOrderIds]),
  });
}

function clonePin(record: WorkOrderPinRecord): WorkOrderPinRecord {
  return {
    ...record,
    lockedWorkOrderIds: [...record.lockedWorkOrderIds],
  };
}

function validatePin(raw: unknown, isProxy: IsProxy): PinValidation {
  try {
    const parsed = parseWorkOrderPinRecord(raw, isProxy);
    if (parsed.ok) {
      return { ok: true, record: freezePin(clonePin(parsed.record)) };
    }
    return {
      ok: false,
      code: parsed.code === 'hostile-input' ? 'hostile-input' : 'invalid-input',
    };
  } catch {
    return { ok: false, code: 'invalid-input' };
  }
}

function samePin(left: WorkOrderPinRecord, right: WorkOrderPinRecord): boolean {
  return (
    left.pinId === right.pinId &&
    left.projectId === right.projectId &&
    left.pinKind === right.pinKind &&
    left.workOrderId === right.workOrderId &&
    left.targetWorkOrderId === right.targetWorkOrderId &&
    left.lockedWorkOrderIds.length === right.lockedWorkOrderIds.length &&
    left.lockedWorkOrderIds.every((id, index) => id === right.lockedWorkOrderIds[index]) &&
    left.actor === right.actor &&
    left.createdAtIso === right.createdAtIso &&
    left.expiresAtIso === right.expiresAtIso &&
    left.reason === right.reason
  );
}

function projectPinCount(
  records: readonly WorkOrderPinRecord[],
  projectId: string,
): number {
  return records.reduce(
    (count, record) => count + (record.projectId === projectId ? 1 : 0),
    0,
  );
}

function validStoreShape(records: readonly WorkOrderPinRecord[]): boolean {
  const keys = new Set<string>();
  const projectCounts = new Map<string, number>();
  for (const record of records) {
    const key = pinKey(record.projectId, record.pinId);
    if (keys.has(key)) {
      return false;
    }
    keys.add(key);
    const projectCount = (projectCounts.get(record.projectId) ?? 0) + 1;
    if (projectCount > MAX_WORK_ORDER_PINS) {
      return false;
    }
    projectCounts.set(record.projectId, projectCount);
  }
  return true;
}

function storedRows(records: readonly WorkOrderPinRecord[]): Record<string, unknown>[] {
  return records.map((record) => ({
    ...record,
    schemaVersion: WORK_ORDER_PINS_STORE_VERSION_POLICY.writerVersion,
  }));
}

function storedFileBytes(records: readonly WorkOrderPinRecord[]): number {
  return Buffer.byteLength(`${JSON.stringify(storedRows(records), null, 2)}\n`, 'utf8');
}

export function parseVersionedWorkOrderPinStateRecord(
  raw: unknown,
  isProxy: IsProxy = types.isProxy,
): VersionedRecordParseResult<WorkOrderPinRecord> {
  const version = readStoreRecordSchemaVersion(raw, WORK_ORDER_PINS_STORE_VERSION_POLICY);
  if (version.status !== 'ok') {
    return version;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { status: 'invalid' };
  }
  const body: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(raw)) {
    if (key !== 'schemaVersion') {
      body[key] = value;
    }
  }
  const parsed = validatePin(body, isProxy);
  return parsed.ok
    ? { status: 'ok', record: parsed.record, schemaVersion: version.schemaVersion }
    : { status: 'invalid' };
}

export class WorkOrderPinRepositoryAdapter implements WorkOrderPinRepositoryPort {
  private readonly stateDir: string | undefined;
  private readonly readOnly: boolean;
  private readonly lockTimeoutMs: number | undefined;
  private readonly maxFileBytes: number;
  private readonly isProxy: IsProxy;
  private memory = new Map<string, WorkOrderPinRecord>();

  constructor(options?: WorkOrderPinRepositoryAdapterOptions) {
    const stateDir = options?.stateDir?.trim();
    this.stateDir = stateDir === undefined || stateDir === '' ? undefined : stateDir;
    this.readOnly = options?.readOnly ?? false;
    this.lockTimeoutMs = options?.lockTimeoutMs;
    const maxFileBytes = options?.maxFileBytes ?? STORE_FILE_MAX_BYTES;
    this.maxFileBytes = Number.isInteger(maxFileBytes) && maxFileBytes >= 1 ? maxFileBytes : 0;
    this.isProxy = options?.isProxy ?? types.isProxy;
  }

  async save(pin: WorkOrderPinRecord): Promise<WorkOrderPinSaveResult> {
    const validated = validatePin(pin, this.isProxy);
    if (!validated.ok) {
      return { outcome: 'refused', code: validated.code };
    }
    const outcome = await this.mutate<WorkOrderPinSaveResult>((records) => {
      const index = records.findIndex(
        (record) =>
          record.projectId === validated.record.projectId &&
          record.pinId === validated.record.pinId,
      );
      if (index >= 0) {
        const updated = [...records];
        updated[index] = validated.record;
        return { result: { outcome: 'saved' }, next: updated };
      }
      if (projectPinCount(records, validated.record.projectId) >= MAX_WORK_ORDER_PINS) {
        return { result: { outcome: 'refused', code: 'too-many-pins' } };
      }
      return {
        result: { outcome: 'saved' },
        next: [...records, validated.record],
      };
    });
    return outcome.ok ? outcome.value : { outcome: 'refused', code: outcome.code };
  }

  async remove(projectId: string, pinId: string): Promise<WorkOrderPinRemoveResult> {
    if (!isValidProjectId(projectId) || !isValidPinId(pinId)) {
      return { outcome: 'refused', code: 'invalid-input' };
    }
    const outcome = await this.mutate<WorkOrderPinRemoveResult>((records) => {
      const index = records.findIndex(
        (record) => record.projectId === projectId && record.pinId === pinId,
      );
      if (index < 0) {
        return { result: { outcome: 'not-found' } };
      }
      const pin = records[index];
      return {
        result: { outcome: 'removed', pin },
        next: records.filter((_, recordIndex) => recordIndex !== index),
      };
    });
    return outcome.ok ? outcome.value : { outcome: 'refused', code: outcome.code };
  }

  async findById(projectId: string, pinId: string): Promise<WorkOrderPinFindResult> {
    if (!isValidProjectId(projectId) || !isValidPinId(pinId)) {
      return { outcome: 'unreadable', code: 'invalid-input' };
    }
    const loaded = await this.readAll();
    if (!loaded.ok) {
      return { outcome: 'unreadable', code: loaded.code };
    }
    const pin = loaded.records.find(
      (record) => record.projectId === projectId && record.pinId === pinId,
    );
    return pin === undefined ? { outcome: 'not-found' } : { outcome: 'found', pin };
  }

  async list(projectId?: string): Promise<WorkOrderPinListResult> {
    if (projectId !== undefined && !isValidProjectId(projectId)) {
      return { outcome: 'unreadable', code: 'invalid-input' };
    }
    const loaded = await this.readAll();
    if (!loaded.ok) {
      return { outcome: 'unreadable', code: loaded.code };
    }
    const pins =
      projectId === undefined
        ? loaded.records
        : loaded.records.filter((record) => record.projectId === projectId);
    return { outcome: 'listed', pins };
  }

  async compareAndSave(
    expected: WorkOrderPinRecord | null,
    next: WorkOrderPinRecord,
  ): Promise<WorkOrderPinCompareAndSaveResult> {
    const validatedNext = validatePin(next, this.isProxy);
    if (!validatedNext.ok) {
      return { outcome: 'refused', code: validatedNext.code };
    }
    let validatedExpected: WorkOrderPinRecord | null = null;
    if (expected !== null) {
      const parsed = validatePin(expected, this.isProxy);
      if (!parsed.ok) {
        return { outcome: 'refused', code: parsed.code };
      }
      validatedExpected = parsed.record;
      if (
        validatedExpected.projectId !== validatedNext.record.projectId ||
        validatedExpected.pinId !== validatedNext.record.pinId
      ) {
        return { outcome: 'refused', code: 'invalid-input' };
      }
    }

    const outcome = await this.mutate<WorkOrderPinCompareAndSaveResult>((records) => {
      const index = records.findIndex(
        (record) =>
          record.projectId === validatedNext.record.projectId &&
          record.pinId === validatedNext.record.pinId,
      );
      const current = index < 0 ? undefined : records[index];
      if (validatedExpected === null) {
        if (current !== undefined) {
          return { result: { outcome: 'conflict' } };
        }
        if (
          projectPinCount(records, validatedNext.record.projectId) >= MAX_WORK_ORDER_PINS
        ) {
          return { result: { outcome: 'refused', code: 'too-many-pins' } };
        }
        return {
          result: { outcome: 'saved' },
          next: [...records, validatedNext.record],
        };
      }
      if (current === undefined || !samePin(current, validatedExpected)) {
        return { result: { outcome: 'conflict' } };
      }
      const updated = [...records];
      updated[index] = validatedNext.record;
      return { result: { outcome: 'saved' }, next: updated };
    });
    return outcome.ok ? outcome.value : { outcome: 'refused', code: outcome.code };
  }

  async compareAndRemove(
    expected: WorkOrderPinRecord,
  ): Promise<WorkOrderPinCompareAndRemoveResult> {
    const validated = validatePin(expected, this.isProxy);
    if (!validated.ok) {
      return { outcome: 'refused', code: validated.code };
    }
    const outcome = await this.mutate<WorkOrderPinCompareAndRemoveResult>((records) => {
      const index = records.findIndex(
        (record) =>
          record.projectId === validated.record.projectId && record.pinId === validated.record.pinId,
      );
      if (index < 0) {
        return { result: { outcome: 'not-found' } };
      }
      const current = records[index];
      if (!samePin(current, validated.record)) {
        return { result: { outcome: 'conflict' } };
      }
      return {
        result: { outcome: 'removed', pin: current },
        next: records.filter((_, recordIndex) => recordIndex !== index),
      };
    });
    return outcome.ok ? outcome.value : { outcome: 'refused', code: outcome.code };
  }

  private async readAll(): Promise<LoadedPins> {
    if (this.stateDir === undefined) {
      return { ok: true, records: [...this.memory.values()].map(clonePin) };
    }
    return this.readFile(this.targetPath());
  }

  private async readFile(target: string): Promise<LoadedPins> {
    try {
      const read = await readBoundedStoreBytes(target, this.maxFileBytes);
      if (read.status === 'missing') {
        return { ok: true, records: [] };
      }
      if (read.status === 'too-large') {
        return { ok: false, code: 'store-too-large' };
      }
      if (read.status !== 'ok') {
        return { ok: false, code: 'store-unreadable' };
      }
      const inspection = inspectVersionedRecordListBytes(
        read.bytes,
        (raw) => parseVersionedWorkOrderPinStateRecord(raw, this.isProxy),
      );
      if (inspection.status !== 'ok' || !validStoreShape(inspection.records)) {
        return { ok: false, code: 'store-unreadable' };
      }
      return { ok: true, records: inspection.records };
    } catch {
      return { ok: false, code: 'store-unreadable' };
    }
  }

  private async mutate<T>(
    apply: (records: readonly WorkOrderPinRecord[]) => Mutation<T>,
  ): Promise<MutationOutcome<T>> {
    try {
      assertStoreWritable(this.readOnly, WORK_ORDER_PINS_FILE);
    } catch (error: unknown) {
      return {
        ok: false,
        code: error instanceof ReadOnlyStateStoreError ? 'read-only' : 'store-unreadable',
      };
    }

    if (this.stateDir === undefined) {
      try {
        const outcome = apply([...this.memory.values()].map(clonePin));
        if (outcome.next !== undefined) {
          this.memory = new Map(
            outcome.next.map((record) => [
              pinKey(record.projectId, record.pinId),
              freezePin(clonePin(record)),
            ]),
          );
        }
        return { ok: true, value: outcome.result };
      } catch {
        return { ok: false, code: 'store-unreadable' };
      }
    }

    const target = this.targetPath();
    try {
      return await withFileLock(
        `${target}.lock`,
        async () => {
          const loaded = await this.readFile(target);
          if (!loaded.ok) {
            return { ok: false, code: loaded.code } as const;
          }
          const outcome = apply(loaded.records);
          if (outcome.next !== undefined) {
            if (!validStoreShape(outcome.next)) {
              return { ok: false, code: 'too-many-pins' } as const;
            }
            if (storedFileBytes(outcome.next) > this.maxFileBytes) {
              return { ok: false, code: 'store-too-large' } as const;
            }
            await writeJsonAtomically(target, storedRows(outcome.next));
          }
          return { ok: true, value: outcome.result } as const;
        },
        { timeoutMs: this.lockTimeoutMs },
      );
    } catch (error: unknown) {
      return {
        ok: false,
        code: error instanceof FileLockTimeoutError ? 'lock-timeout' : 'store-unreadable',
      };
    }
  }

  private targetPath(): string {
    if (this.stateDir === undefined) {
      throw new Error('the in-memory pin store has no file path');
    }
    return path.join(this.stateDir, DIRECTORY_NAME, WORK_ORDER_PINS_FILE);
  }
}
