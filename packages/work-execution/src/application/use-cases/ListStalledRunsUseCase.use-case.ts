/**
 * ListStalledRunsUseCase (PT1a, SN3): the runs held for longer than
 * `policy.daemon.stallAfterMinutes` — parked runs with a park class, non-parked
 * runs with a state and a last advanced time — sorted oldest first, from the
 * same `stalledRunsOf` the conductor pass raises attention from, so the status
 * view and the attention items never disagree. With an execution journal wired,
 * held reservations no run lists are listed beside them. Read-only; total: a
 * store failure or a malformed clock is a typed refusal, never a throw.
 */

import type { IsProxy } from '@fleet/shared';

import { isCanonicalIso } from '../../domain/lane-activity-records.js';
import type { LaneRunRecord } from '../../domain/lane-run-records.js';
import {
  blockedReservationStallsOf,
  narrowRunsForReservations,
  stalledRunsOf,
} from '../../domain/stall-attention.js';
import { DEFAULT_STALL_THRESHOLDS } from '../../domain/stall-rules.js';
import type {
  BlockedReservationStallRow,
  ListStalledRunsPort,
  ListStalledRunsRequest,
  ListStalledRunsResult,
  StalledRunRow,
} from '../ports/in/ListStalledRunsPort.in-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { LaneRunRepositoryPort } from '../ports/out/LaneRunRepositoryPort.out-port.js';
import { journalsForRuns, type RunJournalRunReads } from './run-journal-reads.js';

export interface ListStalledRunsDependencies {
  readonly runRepo: Pick<LaneRunRepositoryPort, 'list'>;
  readonly runJournal: RunJournalRunReads;
  /** `policy.daemon.stallAfterMinutes`; absent reads as the default (30). */
  readonly stallAfterMinutes?: number;
  /** Absent leaves reservation rows out of the view. */
  readonly executionJournal?: Pick<ExecutionJournalPort, 'listActiveReservations'>;
  readonly isProxy?: IsProxy;
}

function ageOf(row: StalledRunRow): number {
  return 'ageMinutes' in row ? (row.ageMinutes ?? Number.MAX_SAFE_INTEGER) : row.blockedMinutes;
}

function idOf(row: StalledRunRow): string {
  return 'runId' in row ? row.runId : row.reservationId;
}

/** Oldest first, then id bytewise. */
function compareRows(a: StalledRunRow, b: StalledRunRow): number {
  if (ageOf(a) !== ageOf(b)) {
    return ageOf(b) - ageOf(a);
  }
  if (idOf(a) === idOf(b)) {
    return 0;
  }
  return idOf(a) < idOf(b) ? -1 : 1;
}

export class ListStalledRunsUseCase implements ListStalledRunsPort {
  constructor(private readonly deps: ListStalledRunsDependencies) {}

  async listStalledRuns(request: ListStalledRunsRequest): Promise<ListStalledRunsResult> {
    const nowIso: unknown = Object.getOwnPropertyDescriptor(request ?? {}, 'nowIso')?.value;
    if (!isCanonicalIso(nowIso)) {
      return { outcome: 'refused', reason: 'invalid-request' };
    }
    try {
      const records = await this.deps.runRepo.list();
      const journals = await journalsForRuns(
        this.deps.runJournal,
        records.map((record) => record.runId),
      );
      const stallAfterMinutes = this.deps.stallAfterMinutes ?? DEFAULT_STALL_THRESHOLDS.parkedMinutes;
      const stalled = stalledRunsOf({ records, journals, stallAfterMinutes, nowIso });
      const reservationRows = await this.reservationRows(records, stallAfterMinutes, nowIso);
      if (reservationRows === null) {
        return { outcome: 'refused', reason: 'unreadable' };
      }
      const runRows = stalled.map(
        (view): StalledRunRow =>
          'parkClass' in view
            ? {
                runId: view.runId,
                class: view.parkClass,
                ageMinutes: view.ageMinutes,
                workOrderId: view.workOrderId,
              }
            : {
                runId: view.runId,
                state: view.state,
                ageMinutes: view.state === 'unknown' ? null : view.ageMinutes,
                workOrderId: view.workOrderId,
                lastAdvancedAtIso: view.lastAdvancedAtIso,
              },
      );
      return {
        outcome: 'listed',
        stallAfterMinutes,
        stalled: [...runRows, ...reservationRows].sort(compareRows),
      };
    } catch {
      return { outcome: 'refused', reason: 'unreadable' };
    }
  }

  /** The reservation rows, empty with no journal wired; null when the reservations cannot be read. */
  private async reservationRows(
    records: readonly LaneRunRecord[],
    stallAfterMinutes: number,
    nowIso: string,
  ): Promise<BlockedReservationStallRow[] | null> {
    const { executionJournal, isProxy } = this.deps;
    if (executionJournal === undefined) {
      return [];
    }
    const narrowed = narrowRunsForReservations(await executionJournal.listActiveReservations(), records, isProxy);
    if (narrowed.outcome !== 'narrowed') {
      return null;
    }
    const derived = blockedReservationStallsOf(
      narrowed.reservations,
      narrowed.runs,
      stallAfterMinutes,
      nowIso,
      isProxy,
    );
    if (derived.outcome !== 'listed') {
      return null;
    }
    return derived.stalls.map(({ reservationId, slotIndex, attemptId, blockedMinutes, workOrderId }) => ({
      reservationId,
      slotIndex,
      attemptId,
      blockedMinutes,
      workOrderId,
    }));
  }
}
