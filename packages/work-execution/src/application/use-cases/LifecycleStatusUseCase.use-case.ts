// @generated use-case scaffold — implemented.
/**
 * LifecycleStatusUseCase implements LifecycleStatusPort. It reads the drain
 * marker, the lifecycle operations and the two halt markers, checks each
 * answer again on a copy of it and reports each one on its own: a source that
 * throws or does not parse as one of its declared states is unknown, and the
 * others are still reported. Never writes, never echoes a reason text.
 */

import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import { readConductorHaltRecord } from '../../domain/conductor-halt.js';
import { readDrainMarkerRecord } from '../../domain/drain-marker.js';
import {
  MAX_LIFECYCLE_OPERATIONS,
  readLifecycleOperationRecord,
  type LifecycleOperationRecord,
  type LifecycleScope,
} from '../../domain/lifecycle-operation.js';
import { readBoundedDenseArray, readExactPlainRecord } from '../../domain/plain-record-reads.js';
import type { ConductorHaltPort } from '../ports/out/ConductorHaltPort.out-port.js';
import type { DrainMarkerPort } from '../ports/out/DrainMarkerPort.out-port.js';
import type { KillallHaltMarkerPort } from '../ports/out/KillallHaltMarkerPort.out-port.js';
import type { LifecycleOperationRepositoryPort } from '../ports/out/LifecycleOperationRepositoryPort.out-port.js';
import type {
  LifecycleDrainStatus,
  LifecycleHaltStatus,
  LifecycleOperationSummary,
  LifecycleStatusPort,
  LifecycleStatusResult,
  LifecycleStatusSource,
} from '../ports/in/LifecycleStatusPort.in-port.js';

export interface LifecycleStatusDependencies {
  readonly drainMarker: Pick<DrainMarkerPort, 'read'>;
  readonly operations: Pick<LifecycleOperationRepositoryPort, 'list'>;
  readonly killallHalt: Pick<KillallHaltMarkerPort, 'read'>;
  readonly conductorHalt: Pick<ConductorHaltPort, 'read'>;
  readonly isProxy: IsProxy;
}

const UNKNOWN_DRAIN: LifecycleDrainStatus = Object.freeze({ state: 'unknown' });

/** UTF-16 code-unit order. */
function compareCodeUnits(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

/** The fraction digits below a millisecond, which `Date.parse` drops. */
function belowMillisecond(iso: string): string {
  const fraction = /\.(\d+)/.exec(iso)?.[1] ?? '';
  return fraction.slice(3).padEnd(6, '0');
}

/** Positive when `a` started after `b`; the same instant is decided by the operation id. */
function compareStarts(a: LifecycleOperationRecord, b: LifecycleOperationRecord): number {
  return (
    Date.parse(a.startedAtIso) - Date.parse(b.startedAtIso) ||
    compareCodeUnits(belowMillisecond(a.startedAtIso), belowMillisecond(b.startedAtIso)) ||
    compareCodeUnits(a.operationId, b.operationId)
  );
}

function summaryOf(record: LifecycleOperationRecord): LifecycleOperationSummary {
  return {
    scope: record.scope,
    operationId: record.operationId,
    kind: record.kind,
    status: record.status,
    startedAtIso: record.startedAtIso,
    stepsWithoutResult: record.steps.filter((step) => step.result === undefined).length,
  };
}

function lastOfEachScope(records: readonly LifecycleOperationRecord[]): readonly LifecycleOperationSummary[] {
  const last = new Map<LifecycleScope, LifecycleOperationRecord>();
  for (const record of records) {
    const current = last.get(record.scope);
    if (current === undefined || compareStarts(record, current) > 0) {
      last.set(record.scope, record);
    }
  }
  return [...last.values()].sort((a, b) => compareCodeUnits(a.scope, b.scope)).map(summaryOf);
}

export class LifecycleStatusUseCase implements LifecycleStatusPort {
  constructor(private readonly deps: LifecycleStatusDependencies) {}

  async readStatus(): Promise<LifecycleStatusResult> {
    const [drain, operations, killallHalt, conductorHalt] = await Promise.all([
      this.readDrain(),
      this.readOperations(),
      this.readKillallHalt(),
      this.readConductorHalt(),
    ]);
    const unknownByField: readonly (readonly [LifecycleStatusSource, boolean])[] = [
      ['drain', drain.state === 'unknown'],
      ['operations', operations === null],
      ['killallHalt', killallHalt === 'unknown'],
      ['conductorHalt', conductorHalt === 'unknown'],
    ];
    const unreadable = unknownByField.filter(([, unknown]) => unknown).map(([field]) => field);
    const fields = { drain, operations, killallHalt, conductorHalt, unreadable };
    return unreadable.length === 0
      ? { outcome: 'completed', exitCode: 0, ...fields }
      : { outcome: 'unknown', exitCode: 1, ...fields };
  }

  private async readDrain(): Promise<LifecycleDrainStatus> {
    try {
      const answer = this.copyOf(await this.deps.drainMarker.read());
      const fields = readExactPlainRecord(answer, ['state', 'record']);
      if (fields === null) {
        return UNKNOWN_DRAIN;
      }
      if (fields.state === 'clear') {
        return fields.record === null ? { state: 'clear' } : UNKNOWN_DRAIN;
      }
      const marker = readDrainMarkerRecord(fields.record, this.deps.isProxy);
      if (fields.state !== 'draining' || !marker.ok) {
        return UNKNOWN_DRAIN;
      }
      const { scope, operationId, writtenAtIso } = marker.record;
      return { state: 'draining', scope, operationId, writtenAtIso };
    } catch {
      return UNKNOWN_DRAIN;
    }
  }

  private async readOperations(): Promise<readonly LifecycleOperationSummary[] | null> {
    try {
      // The list can be larger than one copy may be, so the answer and its
      // length are checked here and each record is copied on its own.
      const answer: unknown = await this.deps.operations.list();
      if (this.deps.isProxy(answer)) {
        return null;
      }
      const fields = readExactPlainRecord(answer, ['status', 'operations']);
      if (fields?.status !== 'ok' || this.deps.isProxy(fields.operations)) {
        return null;
      }
      const list = readBoundedDenseArray(fields.operations, MAX_LIFECYCLE_OPERATIONS);
      if (list === null) {
        return null;
      }
      const records: LifecycleOperationRecord[] = [];
      for (const item of list.array) {
        const read = readLifecycleOperationRecord(item, this.deps.isProxy);
        if (!read.ok) {
          return null;
        }
        records.push(read.record);
      }
      return lastOfEachScope(records);
    } catch {
      return null;
    }
  }

  private async readKillallHalt(): Promise<LifecycleHaltStatus> {
    try {
      const fields = readExactPlainRecord(this.copyOf(await this.deps.killallHalt.read()), ['state']);
      return fields?.state === 'clear' || fields?.state === 'halted' ? fields.state : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  private async readConductorHalt(): Promise<LifecycleHaltStatus> {
    try {
      const answer = this.copyOf(await this.deps.conductorHalt.read());
      const fields = readExactPlainRecord(answer, ['state', 'record']);
      if (fields === null) {
        return 'unknown';
      }
      const { state, record } = fields;
      if (state === 'clear' && record === null) {
        return 'clear';
      }
      const marker = readConductorHaltRecord(record);
      if (!marker.ok) {
        return 'unknown';
      }
      const agrees = state === (marker.record.halted ? 'halted' : 'clear');
      return agrees ? (state as LifecycleHaltStatus) : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  /** A frozen plain copy of an answer, or undefined when it is not plain data. */
  private copyOf(answer: unknown): unknown {
    const snapshot = snapshotPlainData(answer, this.deps.isProxy);
    return snapshot.ok ? snapshot.value : undefined;
  }
}
