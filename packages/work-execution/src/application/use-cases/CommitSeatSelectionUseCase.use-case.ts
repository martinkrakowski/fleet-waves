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
 * next commit on the following ticket and never rewinds. A caller that has to
 * check the seat first passes `beforeTicket`; it runs before the CAS. A taken ticket is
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
  lookupSeatUnavailability,
  type SameModelFamily,
} from '../../domain/seat-selection.js';
import { SeatPlan, type SeatPlanSeat } from '../../domain/value-objects/SeatPlan.vo.js';
import { isPlainRecordObject } from '../../domain/record-schema-version.js';
import type {
  BeforeSeatTicket,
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
  /** Further fact-gathering wiring, passed through to `gatherSeatSelectionFacts`. */
  readonly executionJournal?: GatherSeatSelectionDependencies['executionJournal'];
  readonly hosts?: GatherSeatSelectionDependencies['hosts'];
  readonly reviewRequest?: GatherSeatSelectionDependencies['reviewRequest'];
  readonly acceptanceReceiptRead?: GatherSeatSelectionDependencies['acceptanceReceiptRead'];
  readonly laneRunJournal?: GatherSeatSelectionDependencies['laneRunJournal'];
  readonly runId?: GatherSeatSelectionDependencies['runId'];
  readonly seatCostClasses?: GatherSeatSelectionDependencies['seatCostClasses'];
  readonly profileRead?: GatherSeatSelectionDependencies['profileRead'];
  readonly spendBudget?: GatherSeatSelectionDependencies['spendBudget'];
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
      lookupSeatUnavailability(input.facts.unavailable, seat) !== undefined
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

export class CommitSeatSelectionUseCase implements CommitSeatSelectionPort {
  constructor(private readonly deps?: CommitSeatSelectionDependencies) {}

  async commitSeatSelection(
    request: CommitSeatSelectionRequest,
    beforeTicket?: BeforeSeatTicket,
  ): Promise<CommitSeatSelectionResult> {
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
    // Read before the gather, so that the request plan's seats are checked too.
    const requested = request.seatPlan !== undefined ? SeatPlan.create(request.seatPlan) : undefined;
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
        ...(deps.spendBudget !== undefined ? { spendBudget: deps.spendBudget } : {}),
        seatsPolicy: policy,
      },
      {
        projectId: request.projectId,
        role: gatherRole,
        ...(gatherKind !== undefined ? { kind: gatherKind } : {}),
        ...(request.workOrderId !== undefined ? { workOrderId: request.workOrderId } : {}),
        nowIso: deps.nowIso(),
        ...(requested?.value !== undefined ? { requestSeats: requested.value.getSeats(gatherRole) } : {}),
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
    if (requested !== undefined) {
      if (!requested.success || requested.value === undefined) {
        return refused('no-seat-plan', 'request seat plan is invalid');
      }
      facts = { ...facts, plan: requested.value };
      // CB17: a request plan cannot name a seat of its own: every implementer seat must be the
      // catalogue's seat (same id, tool and model), so its cost class is the catalogue's.
      if (!seatPlanNamesCatalogueSeats(requested.value, facts.catalog)) {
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

    // The answer for a ticket: pure over the facts gathered above, so asking before the ticket is taken and after it
    // agree.
    const selectWith = (ticket: number): CommitSeatSelectionResult => {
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
      // The journal's seat state, as the preview reads it: a seat whose answer
      // was unusable, a spent (RM2) or an unavailable (PF7) review seat is skipped while another remains, and a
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
        selected = selectReview(new Set([...spentSeatIndexes, ...unavailableSeatIndexes, ...gathered.unusableSeatIndexes]));
        if (!selected.ok && gathered.unusableSeatIndexes.size > 0) {
          selected = selectReview(new Set([...spentSeatIndexes, ...unavailableSeatIndexes]));
        }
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
    };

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
      if (beforeTicket !== undefined) {
        const chosen = selectWith(ticket);
        let accepted = true;
        try {
          accepted = chosen.outcome !== 'selected' || (await beforeTicket(chosen));
        } catch {
          accepted = false;
        }
        if (!accepted) {
          return refused('seat-declined', 'the chosen seat was turned down before its ticket was taken');
        }
      }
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
    return selectWith(ownedTicket);
  }
}

function refused(
  code: CommitSeatRefusalCode,
  reason: string,
): CommitSeatSelectionResult {
  return { outcome: 'refused', code, reason };
}
