/**
 * ListHeldWorkOrdersUseCase: the read-only listing of held registrations
 * (PT1ca). Only settled (`held`) records are listed, oldest first; a row
 * names ids, the blocker and an integer age, never a path. A store that cannot
 * be read, or a record whose timestamp cannot be read, is refused `unreadable`
 * rather than answered as a shorter or empty list.
 */

import {
  MAX_HELD_WORK_ORDERS,
  computeHeldAgeMinutes,
} from '../../domain/held-work-order.js';
import { isCanonicalIso } from '../../domain/lane-activity-records.js';
import { snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import type {
  HeldWorkOrderSummary,
  ListHeldWorkOrdersPort,
  ListHeldWorkOrdersRequest,
  ListHeldWorkOrdersResult,
} from '../ports/in/ListHeldWorkOrdersPort.in-port.js';
import type { HeldWorkOrderRepositoryPort } from '../ports/out/HeldWorkOrderRepositoryPort.out-port.js';

export interface ListHeldWorkOrdersDependencies {
  readonly heldRepo: HeldWorkOrderRepositoryPort;
}

type HeldWorkOrderRecord = Extract<
  Awaited<ReturnType<HeldWorkOrderRepositoryPort['listHeldWorkOrders']>>,
  { outcome: 'ok' }
>['records'][number];

const INVALID_REQUEST: ListHeldWorkOrdersResult = { outcome: 'refused', reason: 'invalid-request' };
const UNREADABLE: ListHeldWorkOrdersResult = { outcome: 'refused', reason: 'unreadable' };

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function hasUnexpectedRequestKey(snapshot: Record<string, unknown>): boolean {
  return Object.keys(snapshot).some((key) => key !== 'nowIso');
}

function resolveNowMs(request?: ListHeldWorkOrdersRequest): number | null {
  if (request === undefined) {
    return Date.now();
  }

  const snapshot = snapshotPlainDataRecord(request);
  if (snapshot === null || hasUnexpectedRequestKey(snapshot)) {
    return null;
  }

  const requestedNowIso: unknown = snapshot.nowIso;
  if (requestedNowIso === undefined) {
    return Date.now();
  }
  if (!isCanonicalIso(requestedNowIso)) {
    return null;
  }
  return Date.parse(requestedNowIso);
}

async function readHeldRecords(
  heldRepo: HeldWorkOrderRepositoryPort,
): Promise<readonly HeldWorkOrderRecord[] | null> {
  let listed;
  try {
    listed = await heldRepo.listHeldWorkOrders();
  } catch {
    return null;
  }
  if (listed.outcome !== 'ok' || listed.records.length > MAX_HELD_WORK_ORDERS) {
    return null;
  }
  return listed.records;
}

interface HeldRow {
  readonly heldMs: number;
  readonly summary: HeldWorkOrderSummary;
}

function toHeldRow(record: HeldWorkOrderRecord, nowMs: number): HeldRow | null {
  const ageMinutes = computeHeldAgeMinutes(record.heldAtIso, nowMs);
  if (ageMinutes === null) {
    return null;
  }
  return {
    heldMs: Date.parse(record.heldAtIso),
    summary: {
      workOrderId: record.workOrderId,
      blockerKind: record.blockerKind,
      blockerId: record.blockerId,
      ageMinutes,
    },
  };
}

function compareHeldRows(left: HeldRow, right: HeldRow): number {
  return left.heldMs - right.heldMs || compareCodeUnits(left.summary.workOrderId, right.summary.workOrderId);
}

function buildHeldSummaries(
  records: readonly HeldWorkOrderRecord[],
  nowMs: number,
): readonly HeldWorkOrderSummary[] | null {
  const rows: HeldRow[] = [];
  for (const record of records) {
    if (record.stage !== 'held') {
      continue;
    }
    const row = toHeldRow(record, nowMs);
    if (row === null) {
      return null;
    }
    rows.push(row);
  }
  rows.sort(compareHeldRows);
  return rows.map((row) => row.summary);
}

export class ListHeldWorkOrdersUseCase implements ListHeldWorkOrdersPort {
  constructor(private readonly deps?: ListHeldWorkOrdersDependencies) {}

  async listHeldWorkOrders(request?: ListHeldWorkOrdersRequest): Promise<ListHeldWorkOrdersResult> {
    if (!this.deps) {
      throw new Error('Not implemented: ListHeldWorkOrdersUseCase');
    }

    const nowMs = resolveNowMs(request);
    if (nowMs === null) {
      return INVALID_REQUEST;
    }

    const records = await readHeldRecords(this.deps.heldRepo);
    if (records === null) {
      return UNREADABLE;
    }

    const held = buildHeldSummaries(records, nowMs);
    if (held === null) {
      return UNREADABLE;
    }
    return { outcome: 'listed', held };
  }
}
