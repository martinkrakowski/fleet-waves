// Implemented for lane SR8 — the read-only seat-assignment read (plan §3.3,
// §3.5.5–§3.5.8).
/**
 * ReadSeatAssignmentsUseCase answers one work order's implementer seat
 * assignments and its review seats. The lane's attempts are read through the
 * repositories and the shared `gatherSeatSelectionFacts` (plan §3.5.7, SR4a2)
 * supplies the cooling facts (`coolingSeatIds`, so `cooling` and
 * `cooling-observed` with its `observationId` are visible); the review
 * receipts at each attempt's candidate head are read per kind. Billing is
 * labelled per §3.5.8: `billingOf(tool)` and a known cost class that
 * disagrees with it on a runner seat read as `mismatch`; any spend figure
 * reads as unknown. The reviewer-never-implementer model-family invariant is
 * checked with `isSameModelFamily(underlyingModelFamily(a),
 * underlyingModelFamily(b))`; an unknown comparison is never a pass. The use
 * case never mutates a store and never invokes a runner; every failure path
 * is a typed result.
 */

import { isSameModelFamily, underlyingModelFamily } from '@fleet/evidence-and-acceptance';
import { billingOf, snapshotPlainData, type IsProxy, type SeatBilling } from '@fleet/shared';
import { historyEntryOf, implementerModelsOf, type SeatUnavailability } from '../../domain/seat-selection.js';
import type { WorkOrderRecord } from '../../domain/execution-records.js';
import type { AttemptRecord } from '../../domain/execution-records.js';
import type {
  AssignmentBilling,
  ImplementerSeatAssignment,
  ReadSeatAssignmentsCostClass,
  ReadSeatAssignmentsPort,
  ReadSeatAssignmentsRequest,
  ReadSeatAssignmentsResult,
  ReviewSeatAssignment,
  ReviewSeatKind,
  SeatFamilyCheck,
} from '../ports/in/ReadSeatAssignmentsPort.in-port.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import {
  gatherSeatSelectionFacts,
  type GatherSeatSelectionDependencies,
} from './gather-seat-selection-facts.js';

const REVIEW_SEAT_KINDS: readonly ReviewSeatKind[] = ['brief-check', 'code-review', 'pre-merge'];

const MAX_ID_LENGTH = 256;

export interface ReadSeatAssignmentsDependencies extends Omit<GatherSeatSelectionDependencies, 'nowIso'> {
  readonly workOrderRepo: WorkOrderRepositoryPort;
  readonly attemptRepo: AttemptRepositoryPort;
  /** Fresh clock, read only when a request carries no `nowIso`. */
  readonly nowIso?: () => string;
  /** The owner's cost class per seat id (§3.5.8); absent means unknown. */
  readonly costClassBySeatId?: ReadonlyMap<string, ReadSeatAssignmentsCostClass>;
  /** Required by `snapshotPlainData`; absent refuses proxy and accessor input. */
  readonly isProxy?: IsProxy;
}

/** §3.5.8: label one attempt's billing against the owner's cost class. */
function assignmentBilling(tool: string | null, costClass: ReadSeatAssignmentsCostClass | undefined): AssignmentBilling {
  const billing: SeatBilling = billingOf(tool);
  if (costClass === undefined) {
    return { status: 'known', billing, costClass: null };
  }
  const disagrees =
    (costClass === 'plan-quota' && billing === 'metered') ||
    ((costClass === 'paid' || costClass === 'free') && billing === 'plan');
  if (disagrees) {
    return { status: 'mismatch', billing, costClass };
  }
  return { status: 'known', billing, costClass };
}

/** A stored 40-hex commit SHA. */
function isHeadSha(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
}

/** Attempts oldest first: `createdAtIso`, then `fixNumber`, then `id`. */
function sortAttempts(attempts: readonly AttemptRecord[]): AttemptRecord[] {
  return [...attempts].sort(
    (left, right) =>
      left.createdAtIso.localeCompare(right.createdAtIso) ||
      left.fixNumber - right.fixNumber ||
      left.id.localeCompare(right.id),
  );
}

/** The cooling facts only: `busy` is a capacity fact, not a cooling one. */
function coolingMapOf(facts: { readonly unavailable: ReadonlyMap<string, SeatUnavailability> }): ReadonlyMap<
  string,
  SeatUnavailability
> {
  const cooling = new Map<string, SeatUnavailability>();
  for (const [seatId, unavailability] of facts.unavailable) {
    if (unavailability.reason === 'cooling' || unavailability.reason === 'cooling-observed') {
      cooling.set(seatId, unavailability);
    }
  }
  return cooling;
}

/** The implementer row's family check against every emitted review row. */
function implementerFamilyCheckOf(
  attempt: AttemptRecord,
  reviews: readonly ReviewSeatAssignment[],
): SeatFamilyCheck {
  const model = (historyEntryOf(attempt).model ?? '').trim();
  if (model.length === 0) {
    return 'unknown';
  }
  for (const review of reviews) {
    const reviewModel = (review.model ?? '').trim();
    if (reviewModel.length > 0 && isSameModelFamily(underlyingModelFamily(reviewModel), underlyingModelFamily(model))) {
      return 'conflict';
    }
  }
  return 'pass';
}

function familyRuleHoldsOf(rows: readonly { readonly familyCheck: SeatFamilyCheck }[]): boolean | 'unknown' {
  let unknown = false;
  for (const row of rows) {
    if (row.familyCheck === 'conflict') {
      return false;
    }
    if (row.familyCheck === 'unknown') {
      unknown = true;
    }
  }
  return unknown ? 'unknown' : true;
}

export class ReadSeatAssignmentsUseCase implements ReadSeatAssignmentsPort {
  constructor(private readonly deps?: ReadSeatAssignmentsDependencies) {}

  async readSeatAssignments(request: ReadSeatAssignmentsRequest): Promise<ReadSeatAssignmentsResult> {
    if (!this.deps) {
      throw new Error('Not implemented: ReadSeatAssignmentsUseCase');
    }
    const workOrderId = request.workOrderId;
    if (typeof workOrderId !== 'string' || workOrderId.trim().length === 0 || workOrderId.trim().length > MAX_ID_LENGTH) {
      return { outcome: 'rejected', reason: 'workOrderId must be a non-empty string' };
    }

    let workOrder: WorkOrderRecord | null;
    try {
      workOrder = await this.deps.workOrderRepo.findWorkOrderById(workOrderId);
    } catch {
      return { outcome: 'unavailable', reason: 'work-order-store-unreadable' };
    }
    if (workOrder === null) {
      return { outcome: 'not-found', workOrderId };
    }

    let attempts: readonly AttemptRecord[];
    try {
      attempts = await this.deps.attemptRepo.listAttemptsByWorkOrder(workOrderId);
    } catch {
      return { outcome: 'unavailable', reason: 'attempt-store-unreadable' };
    }
    const sorted = sortAttempts(attempts);

    const gathered = await gatherSeatSelectionFacts(this.deps, {
      projectId: workOrder.projectId,
      role: 'first-pass',
      workOrderId,
      nowIso: this.deps.nowIso?.(),
    });
    if (gathered.outcome === 'refused') {
      return { outcome: 'unavailable', reason: gathered.reason };
    }
    const facts = gathered.facts;
    const cooling = coolingMapOf(facts);
    const implementerModels = implementerModelsOf(sorted);

    // Review rows only where a receipt (or request) exists at an attempt's
    // candidate head — never a synthetic row for an absent review.
    const reviews: ReviewSeatAssignment[] = [];
    const reviewPort = this.deps.reviewRequest;
    if (reviewPort !== undefined) {
      for (const attempt of sorted) {
        const rawHead = attempt.artifacts?.headCommit;
        const head = isHeadSha(rawHead) ? rawHead : null;
        if (head === null) {
          continue;
        }
        for (const kind of REVIEW_SEAT_KINDS) {
          let receiptRead: Awaited<ReturnType<typeof reviewPort.findLatestReceiptOfKind>>;
          try {
            receiptRead = await reviewPort.findLatestReceiptOfKind({
              attemptId: attempt.id,
              candidateHeadSha: head,
              kind,
            });
          } catch {
            return { outcome: 'unavailable', reason: 'review-receipt-store-unreadable' };
          }
          if (receiptRead.outcome === 'unavailable') {
            return { outcome: 'unavailable', reason: 'review-receipt-store-unreadable' };
          }
          if (receiptRead.outcome !== 'found') {
            continue;
          }
          const receipt = receiptRead.receipt;
          if (receipt.kind !== kind) {
            continue;
          }
          let familyCheck: SeatFamilyCheck;
          if (!implementerModels.ok || receipt.reviewerModel.trim().length === 0) {
            familyCheck = 'unknown';
          } else if (
            implementerModels.models.some(
              (implModel) => isSameModelFamily(underlyingModelFamily(receipt.reviewerModel.trim()), underlyingModelFamily(implModel)),
            )
          ) {
            familyCheck = 'conflict';
          } else {
            familyCheck = 'pass';
          }
          reviews.push({
            attemptId: attempt.id,
            candidateHeadSha: head,
            kind,
            seatId: attempt.reviewerSeat ?? null,
            model: receipt.reviewerModel.trim().length > 0 ? receipt.reviewerModel : null,
            receiptId: receipt.receiptId,
            requestId: receipt.requestId,
            verdict: receipt.verdict,
            familyCheck,
          });
        }
      }
    }

    const implementers: ImplementerSeatAssignment[] = sorted.map((attempt) => {
      const entry = historyEntryOf(attempt);
      const seatId = attempt.seatSelection?.seatId ?? null;
      const tool = attempt.runner?.kind ?? attempt.seatSelection?.tool ?? null;
      const coolingOfSeat = seatId !== null ? (cooling.get(seatId) ?? null) : null;
      return {
        attemptId: attempt.id,
        role: attempt.kind === 'fix' ? 'fix' : 'first-pass',
        round: attempt.kind === 'fix' ? attempt.fixNumber : 0,
        seatId,
        tool,
        model: entry.model,
        variant: attempt.runner?.variant ?? attempt.seatSelection?.variant ?? null,
        agent: attempt.runner?.agent ?? attempt.seatSelection?.agent ?? null,
        billing: assignmentBilling(tool, seatId !== null ? this.deps!.costClassBySeatId?.get(seatId) : undefined),
        cooling:
          coolingOfSeat === null
            ? null
            : {
                reason: coolingOfSeat.reason as 'cooling' | 'cooling-observed',
                ...(coolingOfSeat.until !== undefined ? { until: coolingOfSeat.until } : {}),
                ...(coolingOfSeat.observationId !== undefined ? { observationId: coolingOfSeat.observationId } : {}),
              },
        familyCheck: implementerFamilyCheckOf(attempt, reviews),
      };
    });

    return {
      outcome: 'found',
      workOrderId,
      projectId: workOrder.projectId,
      implementers,
      reviews,
      familyRuleHolds: familyRuleHoldsOf([...implementers, ...reviews]),
    };
  }

  async execute(input?: unknown): Promise<ReadSeatAssignmentsResult> {
    if (!this.deps) {
      // Unconfigured is 501 and is checked before any request validation.
      throw new Error('Not implemented: ReadSeatAssignmentsUseCase');
    }
    const isProxy = this.deps.isProxy;
    let request: ReadSeatAssignmentsRequest | undefined;
    if (isProxy !== undefined) {
      // One bounded `snapshotPlainData` pass refuses a Proxy, an accessor and
      // every other hostile shape; `isProxy` is a required parameter of
      // `snapshotPlainData` and is passed through, never defaulted.
      const snapshot = snapshotPlainData(input, isProxy);
      if (!snapshot.ok) {
        return { outcome: 'rejected', reason: 'request must be a plain object' };
      }
      const value = snapshot.value;
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return { outcome: 'rejected', reason: 'request must be a plain object' };
      }
      request = value as ReadSeatAssignmentsRequest;
    } else {
      // Without a wired detector the request is validated structurally and a
      // hostile property read is refused, never propagated as a throw.
      if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        return { outcome: 'rejected', reason: 'request must be a plain object' };
      }
      request = input as ReadSeatAssignmentsRequest;
    }
    try {
      return await this.readSeatAssignments(request);
    } catch {
      return { outcome: 'unavailable', reason: 'request-unreadable' };
    }
  }
}
