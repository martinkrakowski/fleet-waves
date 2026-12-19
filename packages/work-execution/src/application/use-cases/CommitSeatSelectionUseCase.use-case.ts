// Implemented for lane SR5a — the seat commit (plan §3.5.3).
/**
 * CommitSeatSelectionUseCase takes the next seat for one (project, role) for
 * real. It reuses the SR4a2 `gatherSeatSelectionFacts` for the plan, the
 * unhealthy seats and the unavailability map (cooling, cooling-observed,
 * busy), refuses a corrupt ticket store before anything is written, owns the
 * rotation ticket through exactly one compare-and-swap per commit and then
 * selects through the domain's pure selectors (`selectSeat`,
 * `selectReviewSeat`, `selectPreMergeSeat`).
 *
 * The owned ticket is the counter the CAS read: the store's saved record
 * carries `ticket + 1`, so a commit that crashes after the CAS leaves the
 * next commit on the following ticket and never rewinds. A taken ticket is
 * consumed even when the selection is exhausted. Every failure path — a
 * malformed request, an absent catalogue, an unreadable store, a corrupt
 * ticket store, a persistent CAS conflict — is a typed result, never a
 * throw, and nothing here logs.
 */

import { SEAT_TICKET_ROLES } from '../../domain/execution-records.js';
import type { AttemptRecord, SeatTicketRecord, SeatTicketRole } from '../../domain/execution-records.js';
import {
  FREE_SEATS_NOT_ALLOWED_REASON,
  selectPreMergeSeat,
  selectReviewSeat,
  seatPlanNamesCatalogueSeats,
  selectSeat,
  type SameModelFamily,
} from '../../domain/seat-selection.js';
import { selectFanOutSeats } from '../../domain/fan-out.js';
import { snapshotPlainDataRecord } from '../../domain/plain-record-reads.js';
import { MODEL_REFUSAL_CLASSES, type StopReasonValue } from '../../domain/value-objects/StopReason.vo.js';
import { SeatPlan, type SeatPlanSeat } from '../../domain/value-objects/SeatPlan.vo.js';
import { isPlainRecordObject } from '../../domain/record-schema-version.js';
import { underlyingModelFamily } from '@fleet/evidence-and-acceptance';
import { snapshotPlainData, type IsProxy } from '@fleet/shared';
import type {
  CommitFanOutSeatEntry,
  CommitFanOutSeatSelectionRequest,
  CommitFanOutSeatSelectionResult,
  CommitSeatRefusalCode,
  CommitSeatSelectionPort,
  CommitSeatSelectionRequest,
  CommitSeatSelectionResult,
} from '../ports/in/CommitSeatSelectionPort.in-port.js';
import type { SeatCatalogPort } from '../ports/out/SeatCatalogPort.out-port.js';
import type { SeatTicketRepositoryPort } from '../ports/out/SeatTicketRepositoryPort.out-port.js';
import type { SeatObservationRepositoryPort } from '../ports/out/SeatObservationRepositoryPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { SeatPlanRole } from '../../domain/value-objects/SeatPlan.vo.js';
import {
  gatherSeatSelectionFacts,
  seatTicketRoleOf,
  type GatherSeatSelectionDependencies,
  type SeatSelectionFacts,
} from './gather-seat-selection-facts.js';

/** The installation's `policy.seats`, as a structural snapshot (no installation import). */
export interface SeatsPolicySnapshot {
  readonly rotate: readonly SeatTicketRole[];
  readonly cooldownMinutes: number;
  readonly observationCooldownMinutes: number;
}

/** The defaults (§3.5.2): fixed order, 60-minute cooling, observations off. */
export const DEFAULT_SEATS_POLICY_SNAPSHOT: SeatsPolicySnapshot = Object.freeze({
  rotate: Object.freeze([]) as readonly SeatTicketRole[],
  cooldownMinutes: 60,
  observationCooldownMinutes: 0,
});

/** One attention item for a corrupt ticket store (§3.5.3): ids and codes only. */
export interface CommitSeatAttentionBody {
  readonly projectId: string;
  readonly key: string;
  readonly subject: string;
  readonly kind: string;
}

export interface CommitSeatSelectionDependencies {
  readonly seatTicketRepo: Pick<SeatTicketRepositoryPort, 'findSeatTicket' | 'saveSeatTicket'>;
  readonly seatCatalog: SeatCatalogPort;
  readonly workOrderRepo: Pick<WorkOrderRepositoryPort, 'findWorkOrderById' | 'listWorkOrdersByProject'>;
  readonly attemptRepo: Pick<AttemptRepositoryPort, 'listAttemptsByWorkOrder' | 'listAllAttempts'>;
  readonly seatObservationRepo: Pick<SeatObservationRepositoryPort, 'listSeatObservations'>;
  readonly nowIso: () => string;
  /** The installation's `policy.seats`; omitted reads as the defaults. */
  readonly seatsPolicy?: SeatsPolicySnapshot;
  /** Raise one attention item for a corrupt ticket store; absent raises nothing. */
  readonly recordAttentionItem?: (
    body: CommitSeatAttentionBody,
    actor: string,
  ) => Promise<unknown>;
  /** Model-family comparison for review and pre-merge selection; absent fails closed. */
  readonly sameModelFamily?: SameModelFamily;
  /**
   * The trusted Proxy detector (`types.isProxy`), injected by the composition
   * root. It is optional on the type so the single-seat commit stays valid
   * without it, but the fan-out commit REQUIRES it: a request cannot be proven
   * plain without the detector (a transparent Proxy passes every structural
   * check), so without it every fan-out request is refused unread. When it is
   * wired, a Proxy request is refused before any reflection runs.
   */
  readonly isProxy?: IsProxy;
  /** Further fact-gathering wiring, passed through to `gatherSeatSelectionFacts`. */
  readonly executionJournal?: GatherSeatSelectionDependencies['executionJournal'];
  readonly hosts?: GatherSeatSelectionDependencies['hosts'];
  readonly reviewRequest?: GatherSeatSelectionDependencies['reviewRequest'];
  readonly acceptanceReceiptRead?: GatherSeatSelectionDependencies['acceptanceReceiptRead'];
  readonly laneRunJournal?: GatherSeatSelectionDependencies['laneRunJournal'];
  readonly runId?: GatherSeatSelectionDependencies['runId'];
  readonly seatCostClasses?: GatherSeatSelectionDependencies['seatCostClasses'];
  readonly profileRead?: GatherSeatSelectionDependencies['profileRead'];
}

const MAX_CAS_RETRIES = 16;
const SEAT_TICKET_ROLE_SET: ReadonlySet<string> = new Set(SEAT_TICKET_ROLES);
/** The review kinds a review request may name (plan §3.5.7); anything else is refused. */
const REVIEW_KIND_SET: ReadonlySet<string> = new Set(['brief-check', 'code-review', 'pre-merge']);

/** An identifier: non-empty after trim, never `.` or `..`, bounded length. */
function isUsableId(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed !== '.' && trimmed !== '..' && trimmed.length <= 128;
}

/**
 * The corrupt ticket store (§3.5.3): an attempt of the project whose recorded
 * selection for `ticketRole` carries a ticket at or above the stored counter.
 * The counter is never rewound or repaired.
 */
function isCorruptTicketStore(
  attempts: readonly AttemptRecord[],
  projectWorkOrderIds: ReadonlySet<string>,
  ticketRole: SeatTicketRole,
  storedTicket: number,
): boolean {
  for (const attempt of attempts) {
    if (!projectWorkOrderIds.has(attempt.workOrderId)) {
      continue;
    }
    const selection = attempt.seatSelection;
    if (
      selection !== null &&
      selection !== undefined &&
      selection.role === ticketRole &&
      typeof selection.ticket === 'number' &&
      selection.ticket >= storedTicket
    ) {
      return true;
    }
  }
  return false;
}

/** The count of in-rotation seats the selectors could still pick. */
function availableCountOf(input: {
  readonly seats: readonly SeatPlanSeat[];
  readonly facts: SeatSelectionFacts;
  readonly reviewKind: boolean;
  readonly sameFamily: SameModelFamily | undefined;
}): number {
  let count = 0;
  for (const seat of input.seats) {
    if (seat.on !== undefined) {
      continue;
    }
    if (
      input.facts.ineligibleSeatIds.includes(seat.id) ||
      input.facts.unhealthySeatIds.includes(seat.id) ||
      input.facts.unavailable.has(seat.id)
    ) {
      continue;
    }
    if (input.reviewKind) {
      if (input.sameFamily === undefined) {
        continue;
      }
      if (
        input.facts.implementerModels.some((model) => input.sameFamily!(seat.model, model))
      ) {
        continue;
      }
    }
    count += 1;
  }
  return count;
}

/**
 * The first-pass seats a fan-out start may take, in plan order: the seats
 * `selectSeat` would consider. An unhealthy seat, an unavailable seat
 * (cooling, cooling-observed, busy), a seat barred for the project (a free
 * seat the project may not use) and a seat whose model the lane refused
 * earlier are skipped, and a trigger-gated seat joins only once one of its
 * triggers was seen in the lane's history. A seat whose model yields an empty
 * family is skipped too: it cannot prove a distinct family for a fan-out.
 */
function eligibleFirstPassSeats(facts: SeatSelectionFacts): readonly SeatPlanSeat[] {
  const unhealthy = new Set(facts.unhealthySeatIds);
  const ineligible = new Set(facts.ineligibleSeatIds);
  const seenReasons = new Set<StopReasonValue>();
  const refusedModels = new Set<string>();
  for (const entry of facts.history) {
    seenReasons.add(entry.stopReason);
    if (entry.model !== null && MODEL_REFUSAL_CLASSES.includes(entry.stopReason)) {
      refusedModels.add(entry.model.trim());
    }
  }
  const eligible: SeatPlanSeat[] = [];
  for (const seat of facts.plan.getSeats('first-pass')) {
    if (ineligible.has(seat.id) || unhealthy.has(seat.id) || facts.unavailable.has(seat.id)) {
      continue;
    }
    if (refusedModels.has(seat.model.trim())) {
      continue;
    }
    if (underlyingModelFamily(seat.model) === '') {
      continue;
    }
    if (seat.on !== undefined && !seat.on.some((trigger) => seenReasons.has(trigger))) {
      continue;
    }
    eligible.push(seat);
  }
  return eligible;
}

/** The eligible seats in the order the rotation policy starts at. */
function rotatedBy(seats: readonly SeatPlanSeat[], ticket: number): readonly SeatPlanSeat[] {
  if (seats.length === 0) {
    return seats;
  }
  const start = Number.isSafeInteger(ticket) && ticket >= 0 ? ticket % seats.length : 0;
  return [...seats.slice(start), ...seats.slice(0, start)];
}

/**
 * The eligible seats as the fan-out selector's plain record: a positional key
 * (`s0`, `s1`, ...) → the seat's tool and model. The keys are positional, not
 * the seat ids, because an object lists integer-like keys first in ascending
 * order whatever their insertion order, which would reorder a plan whose seat
 * ids are numbers; the selector's choice is then mapped back by position. A
 * seat without a runner tool cannot serve a start, so the record is refused
 * rather than guessed.
 */
function fanOutSeatRecord(
  seats: readonly SeatPlanSeat[],
): Record<string, { readonly tool: string; readonly model: string }> | null {
  const record: Record<string, { readonly tool: string; readonly model: string }> = {};
  for (const [position, seat] of seats.entries()) {
    const tool = seat.tool;
    if (typeof tool !== 'string' || tool.trim() === '') {
      return null;
    }
    record['s' + String(position)] = { tool, model: seat.model };
  }
  return record;
}

/**
 * How many distinct model families the eligible seats hold. The fan-out
 * selector picks one seat per family, so a pick of two seats proves two
 * families; the count is only needed on the exhausted path, where it is
 * smaller than the wanted seat count.
 */
function distinctFamilyCount(
  record: Record<string, unknown>,
  detector: IsProxy,
  sameFamily: SameModelFamily,
): number {
  if (Object.keys(record).length === 0) {
    return 0;
  }
  const two = selectFanOutSeats(record, detector, 2, sameFamily);
  return 'kind' in two && two.kind === 'ok' ? 2 : 1;
}

/** The request's own seat plan, or null when it is not a usable plan. */
function seatPlanOf(raw: unknown): SeatPlan | null {
  try {
    const created = SeatPlan.create(raw);
    return created.success && created.value !== undefined ? created.value : null;
  } catch {
    // A hostile plan (a throwing getter) is no plan at all.
    return null;
  }
}

export class CommitSeatSelectionUseCase implements CommitSeatSelectionPort {
  constructor(private readonly deps?: CommitSeatSelectionDependencies) {}

  async commitSeatSelection(request: CommitSeatSelectionRequest): Promise<CommitSeatSelectionResult> {
    // The request is validated, never thrown on; a non-plain object is a refusal.
    if (!isPlainRecordObject(request)) {
      return refused('invalid-request', 'request must be a plain object');
    }
    if (!isUsableId(request.projectId)) {
      return refused('invalid-request', 'projectId must be a non-empty identifier');
    }
    if (typeof request.role !== 'string' || !SEAT_TICKET_ROLE_SET.has(request.role)) {
      return refused('invalid-request', 'role must be one of first-pass, fix, review, pre-merge');
    }
    if (request.kind !== undefined) {
      if (request.role !== 'review') {
        return refused('invalid-request', 'kind is only valid for the review role');
      }
      // A review request's kind must be one of the declared review kinds; an
      // unknown kind is refused here, before any store is read or ticket taken.
      if (typeof request.kind !== 'string' || !REVIEW_KIND_SET.has(request.kind)) {
        return refused('invalid-request', 'kind must be one of brief-check, code-review, pre-merge');
      }
    }
    if (
      request.round !== undefined &&
      (typeof request.round !== 'number' || !Number.isInteger(request.round) || request.round < 0)
    ) {
      return refused('invalid-request', 'round must be a non-negative integer');
    }
    const deps = this.deps;
    if (deps === undefined) {
      return refused('invalid-request', 'not-wired');
    }
    const role = request.role as SeatTicketRole;
    const kind = request.kind;
    const ticketRole = seatTicketRoleOf(role as SeatPlanRole, kind);
    const policy = deps.seatsPolicy ?? DEFAULT_SEATS_POLICY_SNAPSHOT;

    const raiseCorruption = async (reason: string): Promise<CommitSeatSelectionResult> => {
      if (deps.recordAttentionItem !== undefined) {
        try {
          await deps.recordAttentionItem(
            {
              projectId: request.projectId,
              key: 'seat-ticket-corruption/' + request.projectId + '/' + ticketRole,
              subject: 'seat-ticket-corrupt',
              kind: 'corrupt-ticket-store',
            },
            'work-execution',
          );
        } catch {
          // The refusal stands whatever the attention sink answers.
        }
      }
      return refused('corrupt-ticket-store', reason);
    };

    // The corrupt-store check runs before any write: a store that cannot be
    // read is corruption for this answer, never silence, and a project attempt
    // whose ticket reached the stored counter is corruption too. The counter
    // is never rewound or repaired.
    let storedRead: SeatTicketRecord | null;
    try {
      storedRead = await deps.seatTicketRepo.findSeatTicket(request.projectId, ticketRole);
    } catch {
      return raiseCorruption('seat ticket store is unreadable');
    }
    const storedTicket = storedRead?.ticket ?? 0;
    let ordersRead: readonly { readonly id: string }[];
    try {
      ordersRead = await deps.workOrderRepo.listWorkOrdersByProject(request.projectId);
    } catch {
      return raiseCorruption('work order store is unreadable');
    }
    let attemptsRead: readonly AttemptRecord[];
    try {
      attemptsRead = await deps.attemptRepo.listAllAttempts();
    } catch {
      return raiseCorruption('attempt store is unreadable');
    }
    const projectWorkOrderIds = new Set(ordersRead.map((order) => order.id));
    if (isCorruptTicketStore(attemptsRead, projectWorkOrderIds, ticketRole, storedTicket)) {
      return raiseCorruption('a stored attempt already holds a ticket at or above the stored counter');
    }
    // The pre-merge selection must see every implementer attempt of the
    // project, not just the requested work order's: gatherSeatSelectionFacts
    // scopes `facts.attempts` to the lane, which could miss an implementer
    // model from another work order and select a same-family reviewer seat.
    const projectAttempts = attemptsRead
      .filter((attempt) => projectWorkOrderIds.has(attempt.workOrderId))
      .sort((left, right) => left.createdAtIso.localeCompare(right.createdAtIso));

    // The gathered facts: the plan, the unhealthy seats and the unavailability
    // map (cooling, cooling-observed, busy). The corruption attention is this
    // use case's own duty, so the gather raises nothing. The gather runs
    // before the CAS: a plan the catalogue cannot answer consumes no ticket.
    const gatherRole: SeatPlanRole = role === 'pre-merge' ? 'review' : (role as SeatPlanRole);
    const gatherKind = kind ?? (role === 'pre-merge' ? 'pre-merge' : undefined);
    const gathered = await gatherSeatSelectionFacts(
      {
        seatCatalog: deps.seatCatalog,
        workOrderRepo: deps.workOrderRepo,
        attemptRepo: deps.attemptRepo,
        seatTicketRepo: deps.seatTicketRepo,
        seatObservationRepo: deps.seatObservationRepo,
        ...(deps.executionJournal !== undefined ? { executionJournal: deps.executionJournal } : {}),
        ...(deps.hosts !== undefined ? { hosts: deps.hosts } : {}),
        ...(deps.reviewRequest !== undefined ? { reviewRequest: deps.reviewRequest } : {}),
        ...(deps.acceptanceReceiptRead !== undefined
          ? { acceptanceReceiptRead: deps.acceptanceReceiptRead }
          : {}),
        ...(deps.laneRunJournal !== undefined ? { laneRunJournal: deps.laneRunJournal } : {}),
        ...(deps.runId !== undefined ? { runId: deps.runId } : {}),
        ...(deps.seatCostClasses !== undefined ? { seatCostClasses: deps.seatCostClasses } : {}),
        ...(deps.profileRead !== undefined ? { profileRead: deps.profileRead } : {}),
        seatsPolicy: policy,
      },
      {
        projectId: request.projectId,
        role: gatherRole,
        ...(gatherKind !== undefined ? { kind: gatherKind } : {}),
        ...(request.workOrderId !== undefined ? { workOrderId: request.workOrderId } : {}),
        nowIso: deps.nowIso(),
      },
    );
    if (gathered.outcome === 'refused') {
      if (gathered.reason === 'store-unreadable') {
        return raiseCorruption('seat store is unreadable');
      }
      if (gathered.reason === 'journal-unreadable') {
        return raiseCorruption('journal store is unreadable');
      }
      if (gathered.reason === 'seat-catalog-not-wired' || gathered.reason === 'seat-catalog-unreadable') {
        return refused('no-seat-plan', gathered.reason);
      }
      return refused('no-seat-plan', gathered.reason);
    }
    let facts = gathered.facts;
    // The request's seat plan (a custom `--seatPlan`) overrides the gathered
    // catalogue plan: the frozen manifest carries the request plan, so the
    // commit must select from that same plan or the committed seat could be
    // absent from it. An invalid override is a refusal, never a fallback.
    if (request.seatPlan !== undefined) {
      const planCreated = SeatPlan.create(request.seatPlan);
      if (!planCreated.success || planCreated.value === undefined) {
        return refused('no-seat-plan', 'request seat plan is invalid');
      }
      facts = { ...facts, plan: planCreated.value };
      // CB17: a request plan cannot name a seat of its own: every implementer seat must be the
      // catalogue's seat (same id, tool and model), so its cost class is the catalogue's.
      if (!seatPlanNamesCatalogueSeats(planCreated.value, facts.catalog)) {
        return refused('no-seat-plan', 'request seat plan names a seat that is not in the catalogue');
      }
    }
    // CB17: a start that no seat may serve takes no rotation ticket.
    if (gatherRole !== 'review') {
      const planSeats = facts.plan.getSeats(gatherRole);
      if (planSeats.length > 0 && planSeats.every((seat) => facts.ineligibleSeatIds.includes(seat.id))) {
        return refused('free-seats-not-allowed', FREE_SEATS_NOT_ALLOWED_REASON);
      }
    }

    // One CAS per commit: the owned ticket is the counter the CAS read, and
    // the saved record carries ticket + 1 with the next revision. A conflict
    // re-reads and retries; past the bounded retries the commit refuses.
    let ownedTicket: number | undefined;
    for (let casAttempt = 0; casAttempt < MAX_CAS_RETRIES; casAttempt += 1) {
      let current: SeatTicketRecord | null;
      try {
        current = await deps.seatTicketRepo.findSeatTicket(request.projectId, ticketRole);
      } catch {
        return raiseCorruption('seat ticket store is unreadable');
      }
      const ticket = current?.ticket ?? 0;
      const nextRevision = (current?.revision ?? 0) + 1;
      let outcome: 'saved' | 'conflict' | null = null;
      try {
        outcome = await deps.seatTicketRepo.saveSeatTicket({
          version: 1,
          projectId: request.projectId,
          role: ticketRole,
          ticket: ticket + 1,
          revision: nextRevision,
          updatedAtIso: deps.nowIso(),
        });
      } catch {
        return raiseCorruption('seat ticket store is unreadable');
      }
      if (outcome === 'saved') {
        ownedTicket = ticket;
        break;
      }
    }
    if (ownedTicket === undefined) {
      return refused('ticket-conflict', 'seat ticket compare-and-swap kept conflicting past the retry bound');
    }
    const ticket = ownedTicket;

    const seats = facts.plan.getSeats(gatherRole);
    if (seats.length === 0) {
      return {
        outcome: 'exhausted',
        role,
        ticket,
        availableCount: 0,
        reason: 'Seat plan has no ' + gatherRole + ' seats',
      };
    }
    const rotateForRole = policy.rotate.includes(ticketRole);
    const rotationStart = rotateForRole ? ticket : undefined;
    const reviewKind = gatherRole === 'review';
    const sameFamily = deps.sameModelFamily;
    if (reviewKind && sameFamily === undefined) {
      return {
        outcome: 'exhausted',
        role,
        ticket,
        availableCount: 0,
        reason: 'same-model-family-required',
      };
    }
    const availableCount = availableCountOf({ seats, facts, reviewKind, sameFamily });
    if (availableCount === 0) {
      return {
        outcome: 'exhausted',
        role,
        ticket,
        availableCount: 0,
        reason:
          !reviewKind && seats.every((seat) => facts.ineligibleSeatIds.includes(seat.id))
            ? FREE_SEATS_NOT_ALLOWED_REASON
            : 'no available ' + gatherRole + ' seat',
      };
    }
    // The journal's seat state, as the preview reads it: a spent (RM2) or
    // unavailable (PF7) review seat is skipped while another remains, and a
    // seat that answered `seat-none` (RSF1) is never selected again.
    const spentSeatIndexes = gathered.exhaustedSeatIndexes;
    const unavailableSeatIndexes = gathered.unavailableSeatIndexes;
    const seatNoneSeatIndexes = gathered.seatNoneSeatIndexes;
    const selectReview = (excluded: ReadonlySet<number>) =>
      gatherKind === 'pre-merge'
        ? selectPreMergeSeat({
            seats,
            attempts: projectAttempts,
            sameFamily: sameFamily!,
            unhealthySeatIds: facts.unhealthySeatIds,
            unavailable: facts.unavailable,
            excludedSeatIndexes: excluded,
            ...(rotationStart !== undefined ? { rotationStart } : {}),
          })
        : selectReviewSeat({
            plan: facts.plan,
            round: request.round ?? 0,
            implementerModels: facts.implementerModels,
            sameFamily: sameFamily!,
            unhealthySeatIds: facts.unhealthySeatIds,
            unavailable: facts.unavailable,
            excludedSeatIndexes: excluded,
            ...(rotationStart !== undefined ? { rotationStart } : {}),
          });
    let selected;
    if (gatherRole === 'review') {
      selected = selectReview(new Set([...spentSeatIndexes, ...unavailableSeatIndexes]));
      if (!selected.ok && unavailableSeatIndexes.size > 0) {
        selected = selectReview(new Set([...spentSeatIndexes, ...seatNoneSeatIndexes]));
      }
    } else {
      selected = selectSeat({
        plan: facts.plan,
        role: gatherRole as 'first-pass' | 'fix',
        // The gathered lane history advances the cursor past the seat this
        // role used last, rotation on or off; an empty history would
        // re-select the first seat every commit.
        history: facts.history,
        unhealthySeatIds: facts.unhealthySeatIds,
        ineligibleSeatIds: facts.ineligibleSeatIds,
        unavailable: facts.unavailable,
        ...(rotationStart !== undefined ? { rotationStart } : {}),
      });
    }
    if (!selected.ok) {
      return {
        outcome: 'exhausted',
        role,
        ticket,
        availableCount: 0,
        reason: selected.reason,
      };
    }
    return {
      outcome: 'selected',
      role,
      seatIndex: selected.seatIndex,
      seat: selected.seat,
      ticket,
      availableCount,
    };
  }

  /**
   * The fan-out commit: take `count` eligible first-pass seats of pairwise
   * distinct model families for real, in ONE compare-and-swap, so no other
   * lane interleaves between the seats of one start. The rotation ticket
   * advances by `count` and every seat owns a consecutive ticket. A start
   * that cannot take `count` distinct-family seats takes no ticket at all and
   * never falls back to a smaller count.
   *
   * The seats are picked by the domain's pure fan-out selector
   * (`selectFanOutSeats`), which the use case feeds with the seats
   * `selectSeat` would consider: the plan's first-pass seats that are
   * healthy, available, allowed for the project, not a model the lane
   * refused, and a trigger-gated seat only once its trigger was seen. The
   * selector compares the seats' model families and asks the installation's
   * own comparator, which answers on families too, so two seats of one family
   * never serve the same start.
   */
  async commitFanOutSeatSelection(
    request: CommitFanOutSeatSelectionRequest,
  ): Promise<CommitFanOutSeatSelectionResult> {
    const deps = this.deps;
    if (deps === undefined) {
      return fanOutRefused('invalid-request', 'not-wired');
    }
    // The request is untrusted. The trusted detector answers first, so no
    // trap of a hostile request runs; the request is then snapshotted once and
    // every field below is read from that copy, never from the original.
    // Without the detector nothing can prove the request plain (a transparent
    // Proxy passes every structural check), so the commit fails closed and
    // reads nothing.
    const detector = deps.isProxy;
    if (detector === undefined) {
      return fanOutRefused('invalid-request', 'request cannot be verified as plain data');
    }
    let plainRequest = false;
    try {
      plainRequest = detector(request) === false;
    } catch {
      plainRequest = false;
    }
    if (!plainRequest) {
      return fanOutRefused('invalid-request', 'request must be a plain object');
    }
    let fields: Record<string, unknown> | null = null;
    try {
      fields = snapshotPlainDataRecord(request);
    } catch {
      fields = null;
    }
    if (fields === null) {
      return fanOutRefused('invalid-request', 'request must be a plain object');
    }
    const projectId = fields['projectId'];
    if (!isUsableId(projectId)) {
      return fanOutRefused('invalid-request', 'projectId must be a non-empty identifier');
    }
    if (fields['role'] !== 'first-pass') {
      return fanOutRefused('invalid-request', 'role must be first-pass');
    }
    const rawCount = fields['count'];
    if (
      typeof rawCount !== 'number' ||
      !Number.isInteger(rawCount) ||
      (rawCount !== 2 && rawCount !== 3)
    ) {
      return fanOutRefused('invalid-request', 'count must be 2 or 3');
    }
    const count = rawCount;
    const workOrderId = fields['workOrderId'];
    if (workOrderId !== undefined && !isUsableId(workOrderId)) {
      return fanOutRefused('invalid-request', 'workOrderId must be a non-empty identifier');
    }
    // The request's seat plan is read once, deeply, now: the commit awaits
    // stores below, and a caller must not be able to change the plan (or run
    // a getter or a trap in it) between the check and the use.
    let seatPlan: unknown;
    let seatPlanInvalid = false;
    if (fields['seatPlan'] !== undefined) {
      const planSnapshot = snapshotPlainData(fields['seatPlan'], detector);
      if (planSnapshot.ok) {
        seatPlan = planSnapshot.value;
      } else {
        seatPlanInvalid = true;
      }
    }
    const ticketRole = 'first-pass' as const;

    const raiseCorruption = async (reason: string): Promise<CommitFanOutSeatSelectionResult> => {
      if (deps.recordAttentionItem !== undefined) {
        try {
          await deps.recordAttentionItem(
            {
              projectId,
              key: 'seat-ticket-corruption/' + projectId + '/' + ticketRole,
              subject: 'seat-ticket-corrupt',
              kind: 'corrupt-ticket-store',
            },
            'work-execution',
          );
        } catch {
          // The refusal stands whatever the attention sink answers.
        }
      }
      return fanOutRefused('corrupt-ticket-store', reason);
    };

    // The corrupt-store check runs before any write, exactly as the
    // single-seat commit does: a store that cannot be read is corruption for
    // this answer, never silence, and a project attempt whose ticket reached
    // the stored counter is corruption too. The counter is never rewound.
    let storedRead: SeatTicketRecord | null;
    try {
      storedRead = await deps.seatTicketRepo.findSeatTicket(projectId, ticketRole);
    } catch {
      return raiseCorruption('seat ticket store is unreadable');
    }
    const storedTicket = storedRead?.ticket ?? 0;
    let ordersRead: readonly { readonly id: string }[];
    try {
      ordersRead = await deps.workOrderRepo.listWorkOrdersByProject(projectId);
    } catch {
      return raiseCorruption('work order store is unreadable');
    }
    let attemptsRead: readonly AttemptRecord[];
    try {
      attemptsRead = await deps.attemptRepo.listAllAttempts();
    } catch {
      return raiseCorruption('attempt store is unreadable');
    }
    const projectWorkOrderIds = new Set(ordersRead.map((order) => order.id));
    if (isCorruptTicketStore(attemptsRead, projectWorkOrderIds, ticketRole, storedTicket)) {
      return raiseCorruption('a stored attempt already holds a ticket at or above the stored counter');
    }

    // The family comparison decides which seats may serve the same start. An
    // unbound comparison cannot prove two families apart, so the commit fails
    // closed and takes no ticket.
    const sameFamily = deps.sameModelFamily;
    if (sameFamily === undefined) {
      return {
        outcome: 'exhausted',
        role: 'first-pass',
        ticket: storedTicket,
        availableCount: 0,
        reason: 'same-model-family-required',
      };
    }

    // The detector the domain selector asks about the values it is handed:
    // the trusted one when the installation injects it, and otherwise the
    // never-detecting one, which is exact for the record this use case
    // builds and for the injected comparator.
    const selectorDetector = detector;

    const policy = deps.seatsPolicy ?? DEFAULT_SEATS_POLICY_SNAPSHOT;
    const gathered = await gatherSeatSelectionFacts(
      {
        seatCatalog: deps.seatCatalog,
        workOrderRepo: deps.workOrderRepo,
        attemptRepo: deps.attemptRepo,
        seatTicketRepo: deps.seatTicketRepo,
        seatObservationRepo: deps.seatObservationRepo,
        ...(deps.executionJournal !== undefined ? { executionJournal: deps.executionJournal } : {}),
        ...(deps.hosts !== undefined ? { hosts: deps.hosts } : {}),
        ...(deps.reviewRequest !== undefined ? { reviewRequest: deps.reviewRequest } : {}),
        ...(deps.acceptanceReceiptRead !== undefined
          ? { acceptanceReceiptRead: deps.acceptanceReceiptRead }
          : {}),
        ...(deps.laneRunJournal !== undefined ? { laneRunJournal: deps.laneRunJournal } : {}),
        ...(deps.runId !== undefined ? { runId: deps.runId } : {}),
        ...(deps.seatCostClasses !== undefined ? { seatCostClasses: deps.seatCostClasses } : {}),
        ...(deps.profileRead !== undefined ? { profileRead: deps.profileRead } : {}),
        seatsPolicy: policy,
      },
      {
        projectId,
        role: 'first-pass',
        ...(workOrderId !== undefined ? { workOrderId } : {}),
        nowIso: deps.nowIso(),
      },
    );
    if (gathered.outcome === 'refused') {
      if (gathered.reason === 'store-unreadable') {
        return raiseCorruption('seat store is unreadable');
      }
      if (gathered.reason === 'journal-unreadable') {
        return raiseCorruption('journal store is unreadable');
      }
      return fanOutRefused('no-seat-plan', gathered.reason);
    }
    let facts = gathered.facts;
    // The request's seat plan overrides the gathered catalogue plan, exactly
    // as the single-seat commit does: the frozen manifest carries the request
    // plan, so the committed seats must be seats of that same plan.
    if (seatPlanInvalid || seatPlan !== undefined) {
      const planCreated = seatPlanInvalid ? null : seatPlanOf(seatPlan);
      if (planCreated === null) {
        return fanOutRefused('no-seat-plan', 'request seat plan is invalid');
      }
      facts = { ...facts, plan: planCreated };
      if (!seatPlanNamesCatalogueSeats(planCreated, facts.catalog)) {
        return fanOutRefused('no-seat-plan', 'request seat plan names a seat that is not in the catalogue');
      }
    }
    const planSeats = facts.plan.getSeats('first-pass');
    // A start that no seat may serve takes no rotation ticket.
    if (planSeats.length > 0 && planSeats.every((seat) => facts.ineligibleSeatIds.includes(seat.id))) {
      return fanOutRefused('free-seats-not-allowed', FREE_SEATS_NOT_ALLOWED_REASON);
    }
    const eligible = eligibleFirstPassSeats(facts);
    const planSeatIndexes = new Map<string, number>();
    for (const [index, seat] of planSeats.entries()) {
      planSeatIndexes.set(seat.id, index);
    }
    const rotate = policy.rotate.includes(ticketRole);

    // One CAS for the whole start: the saved record carries ticket + count,
    // so the seats of one start own consecutive tickets and no other lane can
    // interleave between them. A conflict re-reads the counter and selects
    // the seats again; past the bounded retries the commit refuses.
    for (let casAttempt = 0; casAttempt < MAX_CAS_RETRIES; casAttempt += 1) {
      let current: SeatTicketRecord | null;
      try {
        current = await deps.seatTicketRepo.findSeatTicket(projectId, ticketRole);
      } catch {
        return raiseCorruption('seat ticket store is unreadable');
      }
      const ticket = current?.ticket ?? 0;
      const nextRevision = (current?.revision ?? 0) + 1;
      // The order the selector considers: the eligible seats, started at the
      // ticket when the installation's policy rotates the role.
      const ordered = rotate ? rotatedBy(eligible, ticket) : eligible;
      if (ordered.length === 0) {
        return {
          outcome: 'exhausted',
          role: 'first-pass',
          ticket,
          availableCount: 0,
          reason: 'fewer than ' + String(count) + ' distinct-family first-pass seats available',
        };
      }
      const record = fanOutSeatRecord(ordered);
      if (record === null) {
        return fanOutRefused('no-seat-plan', 'the seat plan holds a seat the fan-out selection cannot use');
      }
      const picked = selectFanOutSeats(record, selectorDetector, count, sameFamily);
      if (!('kind' in picked)) {
        // The family comparison itself was refused (a proxy or a non-function).
        return fanOutRefused('no-seat-plan', 'the model-family comparison cannot be used');
      }
      if (picked.kind === 'invalid-input') {
        return fanOutRefused('no-seat-plan', 'the seat plan holds a seat the fan-out selection cannot use');
      }
      if (picked.kind === 'fan-out-seats-exhausted') {
        // Fewer than `count` distinct families are eligible: the start takes
        // no ticket and never falls back to a smaller count.
        return {
          outcome: 'exhausted',
          role: 'first-pass',
          ticket,
          availableCount: distinctFamilyCount(record, selectorDetector, sameFamily),
          reason: 'fewer than ' + String(count) + ' distinct-family first-pass seats available',
        };
      }
      let outcome: 'saved' | 'conflict' | null = null;
      try {
        outcome = await deps.seatTicketRepo.saveSeatTicket({
          version: 1,
          projectId,
          role: ticketRole,
          ticket: ticket + count,
          revision: nextRevision,
          updatedAtIso: deps.nowIso(),
        });
      } catch {
        return raiseCorruption('seat ticket store is unreadable');
      }
      if (outcome !== 'saved') {
        continue;
      }
      const seats: CommitFanOutSeatEntry[] = [];
      for (const [offset, key] of picked.seats.entries()) {
        // The selector names the positional keys of the record it read.
        const seat = key.startsWith('s') ? ordered[Number(key.slice(1))] : undefined;
        const seatIndex = seat === undefined ? undefined : planSeatIndexes.get(seat.id);
        if (seat === undefined || seatIndex === undefined) {
          // Unreachable: the selector only names seats of the record it read.
          continue;
        }
        seats.push({ seatIndex, seat, ticket: ticket + offset });
      }
      return {
        outcome: 'selected',
        role: 'first-pass',
        seats,
        ticket,
        availableCount: eligible.length,
      };
    }
    return fanOutRefused('ticket-conflict', 'seat ticket compare-and-swap kept conflicting past the retry bound');
  }
}

function refused(
  code: CommitSeatRefusalCode,
  reason: string,
): CommitSeatSelectionResult {
  return { outcome: 'refused', code, reason };
}

/** The fan-out commit's refusal: the same codes the single-seat commit uses. */
function fanOutRefused(
  code: CommitSeatRefusalCode,
  reason: string,
): CommitFanOutSeatSelectionResult {
  return { outcome: 'refused', code, reason };
}
