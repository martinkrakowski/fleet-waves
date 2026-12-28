// Implemented for lane SR4a2 — the read-only seat preview (plan §3.5.7).
/**
 * PreviewSeatSelectionUseCase answers the seat the next seat commit would
 * take for one (project, role, kind). It orchestrates the shared
 * `gatherSeatSelectionFacts` (plan, history, ticket, cooling, busy, review
 * pins) and the domain's pure selectors (`selectSeat`, `selectReviewSeat`,
 * `selectPreMergeSeat`), then labels every seat with its billing (§3.5.8):
 * `billingOf(seat.tool)`, and a known `costClass` that disagrees with the
 * billing on a runner seat reads as `billing: 'unknown'` with both values in
 * `billingMismatch` (D17). The answer is advisory and nothing is ever
 * written: the ticket is read, never taken. Every failure path — a malformed
 * request, an absent or unreadable catalogue, an unknown work order, an
 * unreadable store, a corrupt ticket store, a missing family comparison — is
 * a typed result, never a throw, and `execute` never throws on any input.
 */

import { billingOf } from '@fleet/shared';
import type { SeatBilling } from '@fleet/shared';
import {
  implementerModelsOf as strictImplementerModelsOf,
  selectPreMergeSeat,
  selectReviewSeat,
  selectSeat,
  lookupSeatUnavailability,
  type SameModelFamily,
} from '../../domain/seat-selection.js';
import type { SeatPlanSeat } from '../../domain/value-objects/SeatPlan.vo.js';
import type {
  PreviewSeatCostClass,
  PreviewSeatPinReason,
  PreviewSeatReviewKind,
  PreviewSeatSelectionPort,
  PreviewSeatSelectionRequest,
  PreviewSeatSelectionResult,
  PreviewSeatSkipped,
  PreviewSeatSummary,
  PreviewSeatTicket,
} from '../ports/in/PreviewSeatSelectionPort.in-port.js';
import { PREVIEW_SEAT_REVIEW_KINDS } from '../ports/in/PreviewSeatSelectionPort.in-port.js';
import {
  gatherSeatSelectionFacts,
  seatTicketRoleOf,
  type GatherSeatSelectionDependencies,
  type SeatSelectionFacts,
} from './gather-seat-selection-facts.js';

export type PreviewSeatSelectionDependencies = {
  /** Model-family comparison for review and pre-merge selection; absent fails closed. */
  readonly sameModelFamily?: SameModelFamily;
} & GatherSeatSelectionDependencies;

/** The implementer roles: `selectSeat` over the lane's history. */
const IMPLEMENTER_ROLES: ReadonlySet<string> = new Set(['first-pass', 'fix']);

const PREVIEW_KINDS: ReadonlySet<string> = new Set(PREVIEW_SEAT_REVIEW_KINDS);
const PREVIEW_ROLES: ReadonlySet<string> = new Set(['first-pass', 'fix', 'review']);

/** An identifier: non-empty after trim, never `.` or `..`, bounded length. */
function isUsableId(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed !== '.' && trimmed !== '..' && trimmed.length <= 128;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  try {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  } catch {
    // Array.isArray throws on a revoked Proxy: that is not a plain object.
    return false;
  }
}

type ValidatedRequest =
  | { readonly ok: true; readonly request: PreviewSeatSelectionRequest }
  | { readonly ok: false; readonly reason: string };

/** Validate the untrusted input into the typed request; every violation is a reason, never a throw. */
export function validateSeatPreviewRequest(input: unknown): ValidatedRequest {
  try {
    return validateSeatPreviewRequestUnguarded(input);
  } catch {
    // A throwing getter or a hostile proxy is a malformed request, not a crash.
    return { ok: false, reason: 'invalid-request' };
  }
}

function validateSeatPreviewRequestUnguarded(input: unknown): ValidatedRequest {
  if (!isPlainObject(input)) {
    return { ok: false, reason: 'invalid-request' };
  }
  const record = input as Record<string, unknown>;
  const knownKeys = ['projectId', 'role', 'kind', 'workOrderId', 'attemptId', 'round', 'nowIso'];
  if (Object.keys(record).some((key) => !knownKeys.includes(key))) {
    return { ok: false, reason: 'invalid-request' };
  }
  if (!isUsableId(record.projectId)) {
    return { ok: false, reason: 'invalid-request' };
  }
  const role = record.role;
  if (typeof role !== 'string' || !PREVIEW_ROLES.has(role)) {
    return { ok: false, reason: 'invalid-request' };
  }
  let kind: PreviewSeatReviewKind | undefined;
  if (record.kind !== undefined) {
    if (typeof record.kind !== 'string' || !PREVIEW_KINDS.has(record.kind)) {
      return { ok: false, reason: 'invalid-request' };
    }
    if (role !== 'review') {
      return { ok: false, reason: 'invalid-request' };
    }
    kind = record.kind as PreviewSeatReviewKind;
  }
  let workOrderId: string | undefined;
  if (record.workOrderId !== undefined) {
    if (!isUsableId(record.workOrderId)) {
      return { ok: false, reason: 'invalid-request' };
    }
    workOrderId = record.workOrderId;
  }
  let attemptId: string | undefined;
  if (record.attemptId !== undefined) {
    if (!isUsableId(record.attemptId)) {
      return { ok: false, reason: 'invalid-request' };
    }
    attemptId = record.attemptId;
  }
  let round: number | undefined;
  if (record.round !== undefined) {
    if (typeof record.round !== 'number' || !Number.isInteger(record.round) || record.round < 0) {
      return { ok: false, reason: 'invalid-request' };
    }
    round = record.round;
  }
  let nowIso: string | undefined;
  if (record.nowIso !== undefined) {
    if (typeof record.nowIso !== 'string' || Number.isNaN(new Date(record.nowIso).getTime())) {
      return { ok: false, reason: 'invalid-request' };
    }
    nowIso = record.nowIso;
  }
  return {
    ok: true,
    request: {
      projectId: record.projectId,
      role: role as PreviewSeatSelectionRequest['role'],
      ...(kind !== undefined ? { kind } : {}),
      ...(workOrderId !== undefined ? { workOrderId } : {}),
      ...(attemptId !== undefined ? { attemptId } : {}),
      ...(round !== undefined ? { round } : {}),
      ...(nowIso !== undefined ? { nowIso } : {}),
    },
  };
}

/** The summary of one plan seat, with its billing labels (§3.5.8, D17). */
function seatSummaryOf(
  seat: SeatPlanSeat,
  costClassOf: (seatId: string) => PreviewSeatCostClass | undefined,
): PreviewSeatSummary {
  const billing: SeatBilling = billingOf(seat.tool);
  const costClass = costClassOf(seat.id);
  const mismatches =
    costClass !== undefined &&
    ((costClass === 'plan-quota' && billing === 'metered') ||
      ((costClass === 'paid' || costClass === 'free') && billing === 'plan'));
  return {
    id: seat.id,
    model: seat.model,
    tool: seat.tool ?? null,
    variant: seat.variant ?? null,
    agent: seat.agent ?? null,
    ...(seat.on !== undefined ? { on: seat.on } : {}),
    ...(costClass !== undefined ? { costClass } : {}),
    billing,
    ...(mismatches && costClass !== undefined ? { billingMismatch: { costClass, billing } } : {}),
  };
}

/** The role's remaining seats in rotation order after `fromIndex` (cyclic), the chosen one excluded. */
function fallbackChainOf(
  seats: readonly SeatPlanSeat[],
  fromIndex: number,
  costClassOf: (seatId: string) => PreviewSeatCostClass | undefined,
): PreviewSeatSummary[] {
  const chain: PreviewSeatSummary[] = [];
  for (let step = 1; step < seats.length; step += 1) {
    const seat = seats[(fromIndex + step) % seats.length]!;
    chain.push(seatSummaryOf(seat, costClassOf));
  }
  return chain;
}

/** The brief's "Starting seat" line for implementer roles. */
function startingSeatLineOf(seat: SeatPlanSeat): string {
  return 'Starting seat: ' + seat.id + ' (' + seat.model + ' on ' + (seat.tool ?? 'opencode') + ')';
}

function refusal(
  request: PreviewSeatSelectionRequest,
  reason: string,
  asOfIso: string,
): PreviewSeatSelectionResult {
  return {
    outcome: 'refused',
    asOfIso,
    input: request,
    reason,
    seat: null,
    fallbackChain: [],
    skipped: [],
    ticket: null,
    busyUnknown: false,
    startingSeatLine: null,
  };
}

/** The pinned answer when the pinned seat is usable (§3.5.7). */
function pinnedAnswer(
  request: PreviewSeatSelectionRequest,
  base: {
    readonly asOfIso: string;
    readonly skipped: readonly PreviewSeatSkipped[];
    readonly ticket: PreviewSeatTicket | null;
    readonly busyUnknown: boolean;
  },
  seats: readonly SeatPlanSeat[],
  seatIndex: number,
  pinReason: PreviewSeatPinReason,
  costClassOf: (seatId: string) => PreviewSeatCostClass | undefined,
): PreviewSeatSelectionResult {
  const seat = seats[seatIndex]!;
  return {
    ...base,
    input: request,
    outcome: 'pinned',
    pinReason,
    seatIndex,
    seat: seatSummaryOf(seat, costClassOf),
    fallbackChain: fallbackChainOf(seats, seatIndex, costClassOf),
    startingSeatLine: null,
  };
}

/** The exhausted answer, with the pin's reason kept when a pin was the cause (§3.5.7). */
function exhaustedAnswer(
  request: PreviewSeatSelectionRequest,
  base: {
    readonly asOfIso: string;
    readonly skipped: readonly PreviewSeatSkipped[];
    readonly ticket: PreviewSeatTicket | null;
    readonly busyUnknown: boolean;
  },
  seats: readonly SeatPlanSeat[],
  reason: string,
  costClassOf: (seatId: string) => PreviewSeatCostClass | undefined,
  pinReason?: PreviewSeatPinReason,
): PreviewSeatSelectionResult {
  return {
    ...base,
    input: request,
    outcome: 'exhausted',
    reason,
    ...(pinReason !== undefined ? { pinReason } : {}),
    seat: null,
    fallbackChain: fallbackChainOf(seats, 0, costClassOf),
    startingSeatLine: null,
  };
}

/** One picked seat, from any of the pure selectors (they differ in the ok variant's extra fields). */
type SeatPick =
  | { readonly ok: true; readonly seatIndex: number; readonly seat: SeatPlanSeat }
  | { readonly ok: false; readonly reason: string };

export class PreviewSeatSelectionUseCase implements PreviewSeatSelectionPort {
  constructor(private readonly deps?: PreviewSeatSelectionDependencies) {}

  async execute(input?: unknown): Promise<PreviewSeatSelectionResult> {
    const validated = validateSeatPreviewRequest(input);
    if (!validated.ok) {
      return refusal({ projectId: '', role: 'first-pass' }, validated.reason, '');
    }
    const request = validated.request;
    if (this.deps === undefined) {
      return refusal(request, 'not-wired', request.nowIso ?? '');
    }
    const deps = this.deps;
    const gathered = await gatherSeatSelectionFacts(deps, {
      projectId: request.projectId,
      role: request.role,
      ...(request.kind !== undefined ? { kind: request.kind } : {}),
      ...(request.workOrderId !== undefined ? { workOrderId: request.workOrderId } : {}),
      ...(request.nowIso !== undefined ? { nowIso: request.nowIso } : {}),
    });
    if (gathered.outcome === 'refused') {
      return refusal(request, gathered.reason, request.nowIso ?? '');
    }
    const { facts, pin, exhaustedSeatIndexes: spentSeatIndexes, unavailableSeatIndexes, unusableSeatIndexes, seatNoneSeatIndexes } = gathered;
    // PF7: an unavailable seat is skipped like a spent one while another seat remains.
    const exhaustedSeatIndexes: ReadonlySet<number> = new Set([...spentSeatIndexes, ...unavailableSeatIndexes]);
    // RSF1: a seat that answered `seat-none` no longer exists, so the fallback keeps it excluded.
    const fallbackExcludedSeatIndexes: ReadonlySet<number> = new Set([...spentSeatIndexes, ...seatNoneSeatIndexes]);
    const costClassOf = (seatId: string): PreviewSeatCostClass | undefined => deps.seatCostClasses?.get(seatId);
    const seats = facts.plan.getSeats(request.role);
    const base = {
      asOfIso: facts.asOfIso,
      skipped: facts.skipped as readonly PreviewSeatSkipped[],
      ticket:
        facts.ticket === null
          ? null
          : { read: facts.ticket.read, revision: facts.ticket.revision, advisory: true as const },
      busyUnknown: facts.busyUnknown,
    };

    // Review and pre-merge honour the pin first (§3.5.7): a pinned seat is the
    // answer unless it is unavailable or (RM2) spent at this head.
    if (request.role === 'review' && pin !== null && !spentSeatIndexes.has(pin.seatIndex)) {
      const seat = seats[pin.seatIndex];
      const unavailableNow =
        seat === undefined ||
        facts.unhealthySeatIds.includes(seat.id) ||
        lookupSeatUnavailability(facts.unavailable, seat) !== undefined;
      if (request.kind === 'pre-merge') {
        // PMR1: the pinned pre-merge seat is re-checked against every
        // implementer attempt; a conflict, a fallback (`on`) seat, an
        // unavailable seat or an unbound family comparison never selects the
        // stale pin (parity with the conductor's pre-merge seat fact).
        const sameFamily = deps.sameModelFamily;
        if (
          seat === undefined ||
          seat.on !== undefined ||
          unavailableNow ||
          sameFamily === undefined
        ) {
          return exhaustedAnswer(request, base, seats, 'pinned-seat-unavailable', costClassOf, pin.pinReason);
        }
        const models = strictImplementerModelsOf(facts.attempts);
        if (!models.ok || models.models.some((model) => sameFamily(seat.model, model))) {
          return exhaustedAnswer(request, base, seats, 'pinned-seat-family-conflict', costClassOf, pin.pinReason);
        }
        return pinnedAnswer(request, base, seats, pin.seatIndex, pin.pinReason, costClassOf);
      }
      if (unavailableNow) {
        return exhaustedAnswer(request, base, seats, 'pinned-seat-unavailable', costClassOf, pin.pinReason);
      }
      return pinnedAnswer(request, base, seats, pin.seatIndex, pin.pinReason, costClassOf);
    }

    // Normal selection. Review and pre-merge fail closed without a family
    // comparison; implementer roles select over the lane's history.
    if (request.role === 'review' && deps.sameModelFamily === undefined) {
      return refusal(request, 'same-model-family-required', facts.asOfIso);
    }
    let selected: SeatPick = selectSeatFor(request, facts, deps, seats, new Set([...exhaustedSeatIndexes, ...unusableSeatIndexes]));
    if (!selected.ok && unusableSeatIndexes.size > 0) {
      selected = selectSeatFor(request, facts, deps, seats, exhaustedSeatIndexes);
    }
    if (!selected.ok && unavailableSeatIndexes.size > 0) {
      // Every remaining seat is unavailable: choose as the conductor does, without that skip
      // (a `seat-none` seat stays excluded).
      selected = selectSeatFor(request, facts, deps, seats, fallbackExcludedSeatIndexes);
    }
    if (!selected.ok) {
      return exhaustedAnswer(request, base, seats, selected.reason, costClassOf);
    }
    return {
      ...base,
      input: request,
      outcome: 'selected',
      seatIndex: selected.seatIndex,
      seat: seatSummaryOf(selected.seat, costClassOf),
      fallbackChain: fallbackChainOf(seats, selected.seatIndex, costClassOf),
      startingSeatLine:
        IMPLEMENTER_ROLES.has(request.role) ? startingSeatLineOf(selected.seat) : null,
    };
  }
}

/** The pure selector for the request's role over the gathered facts. */
function selectSeatFor(
  request: PreviewSeatSelectionRequest,
  facts: SeatSelectionFacts,
  deps: PreviewSeatSelectionDependencies,
  seats: readonly SeatPlanSeat[],
  exhaustedSeatIndexes: ReadonlySet<number>,
): SeatPick {
  if (request.role === 'review') {
    const sameFamily = deps.sameModelFamily!;
    if (request.kind === 'pre-merge') {
      return selectPreMergeSeat({
        seats,
        attempts: facts.attempts,
        sameFamily,
        unhealthySeatIds: facts.unhealthySeatIds,
        unavailable: facts.unavailable,
        excludedSeatIndexes: exhaustedSeatIndexes,
        ...(facts.rotationStart !== null && facts.policy.rotate.includes('pre-merge')
          ? { rotationStart: facts.rotationStart }
          : {}),
      });
    }
    return selectReviewSeat({
      plan: facts.plan,
      round: request.round ?? 0,
      implementerModels: facts.implementerModels,
      sameFamily,
      unhealthySeatIds: facts.unhealthySeatIds,
      unavailable: facts.unavailable,
      excludedSeatIndexes: exhaustedSeatIndexes,
      ...(facts.rotationStart !== null && facts.policy.rotate.includes('review')
        ? { rotationStart: facts.rotationStart }
        : {}),
    });
  }
  return selectSeat({
    plan: facts.plan,
    role: request.role,
    history: facts.history,
    unhealthySeatIds: facts.unhealthySeatIds,
    ineligibleSeatIds: facts.ineligibleSeatIds,
    unavailable: facts.unavailable,
    ...(facts.rotationStart !== null && facts.policy.rotate.includes(seatTicketRoleOf(request.role))
      ? { rotationStart: facts.rotationStart }
      : {}),
  });
}
