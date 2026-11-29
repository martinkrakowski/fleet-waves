// Implemented for lane SR8 — the read-only seat-assignment read (plan §3.3,
// §3.5.5–§3.5.8); fix round 1.
/**
 * ReadSeatAssignmentsUseCase answers one work order's implementer seat
 * assignments and its review seats. The lane's attempts are read through the
 * repositories and the shared `gatherSeatSelectionFacts` (plan §3.5.7, SR4a2)
 * supplies the cooling facts (`coolingSeatIds`, so `cooling` and
 * `cooling-observed` with its `observationId` are visible). The gatherer is
 * called with a narrowed dependency object that carries no `attentionPort`:
 * a read-only use case raises nothing, even when the caller wired an
 * attention sink, and the whole gather call (clock included) is guarded, so a
 * throwing helper or clock is the typed `unavailable`, never a throw.
 *
 * Review rows exist where a receipt or a request exists at the attempt's
 * candidate head. A receipt comes from `findLatestReceiptOfKind`; when the
 * port answers `not-found` and the run journal is wired, the latest journal
 * review intent of that kind at that head carries the minted request id
 * (the same RV3 fallback the conductor reads), so a journalled request with
 * no receipt yet is a request-only row: `receiptId: null`, `verdict: null`.
 *
 * Billing is labelled per §3.5.8: `billingOf(tool)` and a known cost class
 * that disagrees with it on a runner seat read as `mismatch`; any spend
 * figure reads as unknown. The reviewer-never-implementer model-family
 * invariant is checked with `isSameModelFamily(underlyingModelFamily(a),
 * underlyingModelFamily(b))`; a row whose reviewer seat is missing, whose
 * model is missing, or whose comparison cannot be made is `unknown`, never a
 * pass. The use case never mutates a store and never invokes a runner; every
 * failure path is a typed result.
 */

import { isSameModelFamily, underlyingModelFamily } from '@fleet/evidence-and-acceptance';
import { billingOf, snapshotPlainData, type IsProxy, type SeatBilling } from '@fleet/shared';
import { historyEntryOf, implementerModelsOf, type SeatUnavailability } from '../../domain/seat-selection.js';
import { parseLaneRunKey } from '../../domain/lane-run-keys.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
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
  /** Fresh clock, read only by the guarded fact gathering, never before it. */
  readonly nowIso?: () => string;
  /** The owner's cost class per seat id (§3.5.8); absent means unknown. */
  readonly costClassBySeatId?: ReadonlyMap<string, ReadSeatAssignmentsCostClass>;
  /**
   * Required by `snapshotPlainData` and passed through, never defaulted:
   * `execute` refuses every input as `request must be a plain object` when no
   * detector is wired, because plainness cannot be proven without it.
   */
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

/** One promise read; a throw or rejection reads as not-read (null). */
async function readOrNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

/**
 * One review row's family check: a missing reviewer seat or model, or a
 * comparison that cannot be made, is `unknown` — never a pass.
 */
function reviewFamilyCheckOf(
  reviewModel: string | null,
  seatId: string | null,
  implementerModels: ReturnType<typeof implementerModelsOf>,
): SeatFamilyCheck {
  if (seatId === null) {
    return 'unknown';
  }
  const model = (reviewModel ?? '').trim();
  if (model.length === 0 || !implementerModels.ok) {
    return 'unknown';
  }
  if (
    implementerModels.models.some(
      (implModel) => isSameModelFamily(underlyingModelFamily(model), underlyingModelFamily(implModel)),
    )
  ) {
    return 'conflict';
  }
  return 'pass';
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

/**
 * The minted request id of the run journal's latest review intent of `kind`
 * at `head12` (the RV3 fallback), or null when the journal names none.
 * Pure over the entries; never throws.
 */
function latestReviewRequestIdOf(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  kind: ReviewSeatKind,
  head12: string,
): string | null {
  let minted: string | null = null;
  for (const entry of entries) {
    if (entry.kind !== 'intent' || entry.runId !== runId || entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'step' || parsed.step !== kind || parsed.head12 !== head12) {
      continue;
    }
    minted = typeof entry.mintedId === 'string' && entry.mintedId.length > 0 ? entry.mintedId : null;
  }
  return minted;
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

    // The gatherer receives a narrowed dependency object: the read-only read
    // never carries an attention sink, so a corrupt ticket store is a typed
    // refusal and nothing is raised. The clock is read inside the guarded
    // call, so a throwing helper or clock is `unavailable`, never a throw.
    const deps = this.deps;
    const gatherDeps: GatherSeatSelectionDependencies = {
      seatCatalog: deps.seatCatalog,
      workOrderRepo: deps.workOrderRepo,
      attemptRepo: deps.attemptRepo,
      seatTicketRepo: deps.seatTicketRepo,
      seatObservationRepo: deps.seatObservationRepo,
      executionJournal: deps.executionJournal,
      hosts: deps.hosts,
      reviewRequest: deps.reviewRequest,
      acceptanceReceiptRead: deps.acceptanceReceiptRead,
      laneRunJournal: deps.laneRunJournal,
      runId: deps.runId,
      seatsPolicy: deps.seatsPolicy,
      seatCostClasses: deps.seatCostClasses,
      nowIso: deps.nowIso,
    };
    let gathered: Awaited<ReturnType<typeof gatherSeatSelectionFacts>>;
    try {
      gathered = await gatherSeatSelectionFacts(gatherDeps, {
        projectId: workOrder.projectId,
        role: 'first-pass',
        workOrderId,
      });
    } catch {
      return { outcome: 'unavailable', reason: 'fact-gathering-unreadable' };
    }
    if (gathered.outcome === 'refused') {
      return { outcome: 'unavailable', reason: gathered.reason };
    }
    const facts = gathered.facts;
    const cooling = coolingMapOf(facts);
    const implementerModels = implementerModelsOf(sorted);

    // The journalled review requests, read once when the run journal is
    // wired: the request ids the conductor minted per (run, kind, head).
    let journalEntries: readonly LaneRunJournalEntryRecord[] | null = null;
    const journalPort = deps.laneRunJournal;
    const runId = deps.runId;
    if (journalPort !== undefined && typeof runId === 'string') {
      const journalRead = await readOrNull(() => journalPort.listForRun(runId));
      if (journalRead === null) {
        return { outcome: 'unavailable', reason: 'run-journal-unreadable' };
      }
      journalEntries = journalRead;
    }

    // Review rows only where a receipt (or a journalled request) exists at an
    // attempt's candidate head — never a synthetic row for an absent review.
    const reviews: ReviewSeatAssignment[] = [];
    const reviewPort = deps.reviewRequest;
    if (reviewPort !== undefined) {
      for (const attempt of sorted) {
        const rawHead = attempt.artifacts?.headCommit;
        const head = isHeadSha(rawHead) ? rawHead : null;
        if (head === null) {
          continue;
        }
        const seatId = attempt.reviewerSeat ?? null;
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
          if (receiptRead.outcome === 'found' && receiptRead.receipt.kind === kind) {
            const receipt = receiptRead.receipt;
            const reviewModel = receipt.reviewerModel.trim();
            reviews.push({
              attemptId: attempt.id,
              candidateHeadSha: head,
              kind,
              seatId,
              model: reviewModel.length > 0 ? receipt.reviewerModel : null,
              receiptId: receipt.receiptId,
              requestId: receipt.requestId,
              verdict: receipt.verdict,
              familyCheck: reviewFamilyCheckOf(reviewModel, seatId, implementerModels),
            });
            continue;
          }
          // No receipt: the journalled request, when one exists, is a
          // request-only row — the receipt has not landed yet, so the model
          // and the verdict are unknown, never a pass.
          const requestId =
            journalEntries !== null && runId !== undefined
              ? latestReviewRequestIdOf(journalEntries, runId, kind, head.slice(0, 12))
              : null;
          if (requestId !== null) {
            reviews.push({
              attemptId: attempt.id,
              candidateHeadSha: head,
              kind,
              seatId,
              model: null,
              receiptId: null,
              requestId,
              verdict: null,
              familyCheck: reviewFamilyCheckOf(null, seatId, implementerModels),
            });
          }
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
        billing: assignmentBilling(tool, seatId !== null ? deps.costClassBySeatId?.get(seatId) : undefined),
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
    if (isProxy === undefined) {
      // Plainness cannot be proven without the required detector: a Proxy,
      // an accessor and every other input are refused the same way.
      return { outcome: 'rejected', reason: 'request must be a plain object' };
    }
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
    return await this.readSeatAssignments(value as ReadSeatAssignmentsRequest);
  }
}
