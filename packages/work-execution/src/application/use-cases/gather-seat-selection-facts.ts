// Implemented for lane SR4a2 — the one seat-selection fact gathering (§3.5.7).
/**
 * gatherSeatSelectionFacts (plan §3.5.7): the one application-layer fact
 * gathering behind `PreviewSeatSelectionUseCase`, `CommitSeatSelectionUseCase`
 * and the conductor's K4/K5 seat facts. It reads — never writes — the seat
 * catalogue, the lane's attempts, the seat-rotation ticket, the seat
 * observations, the live capacity reservations and the per-(reviewer, kind)
 * review receipts at the head, and derives:
 *
 * - the plan: the latest lane attempt's frozen `seatPlan` when a lane exists,
 *   otherwise the plan the installation catalogue builds;
 * - the history: every lane attempt through `historyEntryOf` (the model that
 *   ran, else the bound model — covering agy rounds whose `runner` is null),
 *   with the run journal's timeout overrides and D10/RM2 review facts when the
 *   lane's run journal is wired;
 * - the ticket (read-only): one rotation counter per (project, role), with the
 *   corrupt-store refusal of §3.5.3 (a record whose ticket is at or above the
 *   stored counter is corruption; the counter is never rewound or repaired);
 * - cooling: `coolingSeatIds` over every stored attempt and observation under
 *   the installation's `policy.seats`;
 * - daily budget: a seat whose `budgetRestingSeats` sum of today reached its
 *   budget is reported as cooling until the next 00:00 UTC;
 * - limited provider: with both rest settings on, its free seats are cooling for an implementer role, unless
 *   the selection would then pick no seat;
 * - busy (D6): a seat is busy only when every host whose runner kind equals the
 *   seat's tool is at its `maxLanes`, counting live held reservations; when the
 *   reservations cannot be read or a matching host declares no `maxLanes`, no
 *   seat is marked busy and `busyUnknown` is reported instead;
 * - provider budget (first-pass only, when a `spendBudget` port is wired): a seat
 *   whose provider is not allowed is unavailable as `budget-exhausted` or
 *   `budget-unknown`;
 * - review pins (§3.5.7): a recorded fail pins its seat (`recorded-fail`),
 *   a no-receipt with `retries === 0` pins its seat once (`retry-once`).
 *
 * The lane-side helpers (`laneSeatHistoryOf`, `selectImplementerSeatFromLane`,
 * `pinnedReviewSeatIndex`, `laneReviewSeatOf`, `latestSeatPlanOf`,
 * `implementerModelsOfRecords`) are synchronous so the conductor's K4 and K5
 * callers — which already hold `record`, `entries`, `attemptRecords` and
 * `sameFamily` — share the exact same derivations the preview uses.
 *
 * Every failure path is a typed refusal; a store read that throws is
 * `store-unreadable`, never a partial answer. Nothing here logs or writes.
 */

import type {
  AttemptRecord,
  RunnerKind,
  SeatObservationRecord,
  SeatTicketRecord,
  SeatTicketRole,
} from '../../domain/execution-records.js';
import { SeatPlan } from '../../domain/value-objects/SeatPlan.vo.js';
import type {
  ImplementerSeatRole,
  SeatPlanProps,
  SeatPlanRole,
  SeatPlanSeat,
} from '../../domain/value-objects/SeatPlan.vo.js';
import {
  coolingSeatIds,
  accountLimitedSeatIds,
  historyEntryOf,
  stopReasonOf,
  implementerModelsOf as strictImplementerModelsOf,
  selectPreMergeSeat,
  selectReviewSeat,
  selectSeat,
  unhealthySeatIdsFromCatalog,
  freeSeatIdsFromCatalog,
  type SameModelFamily,
  type SeatCatalog,
  type SeatHistoryEntry,
  type SeatUnavailability,
  type SeatUnavailableReason,
  readSpendBudgetVerdict,
  lookupSeatUnavailability,
  seatUnavailabilityKey,
} from '../../domain/seat-selection.js';
import { providerOfModel } from '../../domain/spend-ledger.js';
import type { SpendBudgetPort } from '../ports/out/SpendBudgetPort.out-port.js';
import { budgetRestingSeats } from '../../domain/seat-daily-budget.js';
import {
  laneRunAttemptPlacement,
  laneRunAttemptPlacedBeforeLastResume,
  laneRunNoProgressSeatIndexes,
  laneRunTimedOut,
} from '../../domain/lane-run-step-facts.js';
import { laneRunReviewSeatAvailability, laneRunReviewSeatUsage, laneRunReviewFact, laneRunReviewLatestIntent, snapshotLaneRunJournalForSeats, type LaneRunReviewKind } from '../../domain/lane-run-review-facts.js';
import { parseLaneRunKey } from '../../domain/lane-run-keys.js';
import type { LaneRunJournalEntryRecord } from '../../domain/lane-run-journal.js';
import type { LaneRunSeatFact } from '../../domain/lane-run-decider.js';
import { decideStoredReviewOutcome } from '../../domain/stored-review-outcome.js';
import type { ProjectProfileReadPort } from '../ports/out/ProjectProfileReadPort.out-port.js';
import { freeSeatsBarredFor } from './free-seat-eligibility.js';
import type { SeatCatalogPort } from '../ports/out/SeatCatalogPort.out-port.js';
import type { WorkOrderRepositoryPort } from '../ports/out/WorkOrderRepositoryPort.out-port.js';
import type { AttemptRepositoryPort } from '../ports/out/AttemptRepositoryPort.out-port.js';
import type { SeatTicketRepositoryPort } from '../ports/out/SeatTicketRepositoryPort.out-port.js';
import type { SeatObservationRepositoryPort } from '../ports/out/SeatObservationRepositoryPort.out-port.js';
import type { ExecutionJournalPort } from '../ports/out/ExecutionJournalPort.out-port.js';
import type { LaneRunJournalPort } from '../ports/out/LaneRunJournalPort.out-port.js';
import type { ReviewReceiptOfKind } from '../ports/out/ReviewRequestPort.out-port.js';
import type { ReviewRequestPort } from '../ports/out/ReviewRequestPort.out-port.js';
import type { AcceptanceReceiptReadPort } from '../ports/out/AcceptanceReceiptReadPort.out-port.js';

/** The review kinds a seat preview may name (plan §3.5.7). */
export const SEAT_PREVIEW_REVIEW_KINDS: readonly LaneRunReviewKind[] = ['brief-check', 'code-review', 'pre-merge'];

/** The owner's cost class of a seat (plan §3.5.8); absent means unknown. */
export type SeatCostClass = 'free' | 'plan-quota' | 'paid';

/** The installation's `policy.seats` (plan §3.5.2), with every field defaulted. */
export interface SeatRotationPolicy {
  readonly rotate: readonly SeatTicketRole[];
  readonly cooldownMinutes: number;
  readonly observationCooldownMinutes: number;
}

/** The policy defaults (§3.5.2): fixed order, 60-minute attempt cooldown, observations off. */
export const DEFAULT_SEAT_ROTATION_POLICY: SeatRotationPolicy = Object.freeze({
  rotate: Object.freeze([]) as readonly SeatTicketRole[],
  cooldownMinutes: 60,
  observationCooldownMinutes: 0,
});

const SEAT_TICKET_ROLE_SET: ReadonlySet<string> = new Set(['first-pass', 'fix', 'review', 'pre-merge']);

/** Absent or invalid policy fields default field by field; nothing is guessed. */
export function seatRotationPolicyOf(raw: unknown): SeatRotationPolicy {
  if (typeof raw !== 'object' || raw === null) {
    return DEFAULT_SEAT_ROTATION_POLICY;
  }
  const record = raw as { rotate?: unknown; cooldownMinutes?: unknown; observationCooldownMinutes?: unknown };
  const rotate = Array.isArray(record.rotate)
    ? record.rotate.filter((role): role is SeatTicketRole => typeof role === 'string' && SEAT_TICKET_ROLE_SET.has(role))
    : DEFAULT_SEAT_ROTATION_POLICY.rotate;
  const minutes = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1440 ? value : fallback;
  return {
    rotate,
    cooldownMinutes: minutes(record.cooldownMinutes, DEFAULT_SEAT_ROTATION_POLICY.cooldownMinutes),
    observationCooldownMinutes: minutes(
      record.observationCooldownMinutes,
      DEFAULT_SEAT_ROTATION_POLICY.observationCooldownMinutes,
    ),
  };
}

/** One lane-runner host, as a structural subset (D6). `maxLanes` absent means undeclared. */
export interface SeatRunnerHost {
  readonly name: string;
  readonly kind: RunnerKind;
  readonly maxLanes?: number;
}

/** Why a seat is skipped right now (plan §3.5.4, D6). */
export interface SeatSkipped {
  readonly id: string;
  readonly reason: SeatUnavailableReason;
  readonly until?: string;
  readonly observationId?: string;
}

/** The seat a review preview is pinned to, and why (§3.5.7). */
export interface SeatSelectionPin {
  readonly seatIndex: number;
  readonly pinReason: 'recorded-fail' | 'retry-once';
}

/** One attention item request for the corrupt ticket store (§3.5.3). Ids and codes only. */
export interface SeatSelectionAttentionRequest {
  readonly key: string;
  readonly code: 'seat-ticket-corrupt';
  readonly projectId: string;
  readonly role: SeatTicketRole;
  readonly storedTicket: number | null;
}

export interface GatherSeatSelectionDependencies {
  /** The installation's seat catalogue and the plan it builds. */
  readonly seatCatalog?: SeatCatalogPort;
  readonly workOrderRepo?: Pick<WorkOrderRepositoryPort, 'findWorkOrderById' | 'listWorkOrdersByProject'>;
  readonly attemptRepo?: Pick<AttemptRepositoryPort, 'listAttemptsByWorkOrder' | 'listAllAttempts'>;
  /** Read-only: the preview never writes a ticket. */
  readonly seatTicketRepo?: Pick<SeatTicketRepositoryPort, 'findSeatTicket'>;
  readonly seatObservationRepo?: Pick<SeatObservationRepositoryPort, 'listSeatObservations'>;
  readonly executionJournal?: Pick<ExecutionJournalPort, 'listActiveReservations'>;
  /** The installation's lane-runner hosts (D6); absent means busy is unknown. */
  readonly hosts?: readonly SeatRunnerHost[];
  readonly reviewRequest?: Pick<ReviewRequestPort, 'findLatestReceiptOfKind'>;
  readonly acceptanceReceiptRead?: AcceptanceReceiptReadPort;
  /** The lane run's journal; wired together with `runId` only. */
  readonly laneRunJournal?: Pick<LaneRunJournalPort, 'listForRun'>;
  /** The lane's run id, when the preview is for a conducted lane. */
  readonly runId?: string;
  /** Raise one attention item for a corrupt ticket store; absent raises nothing. */
  readonly attentionPort?: { readonly raise: (request: SeatSelectionAttentionRequest) => Promise<unknown> };
  /** The installation's `policy.seats`; absent fields default. */
  readonly seatsPolicy?: unknown;
  /**
   * The project's profile, for its `allowFreeSeats`. Absent bars every free seat of the catalogue
   * for the implementer roles (fail closed); review roles are unaffected.
   */
  readonly profileRead?: Pick<ProjectProfileReadPort, 'readProjectProfile'>;
  /** The owner's cost class per seat id, from the installation's seats (§3.5.8). */
  readonly seatCostClasses?: ReadonlyMap<string, SeatCostClass>;
  /** The provider spend cap check, asked for a first pass only; absent skips no seat for budget. */
  readonly spendBudget?: SpendBudgetPort;
  /** Fresh clock, read only when the request carries no `nowIso`. */
  readonly nowIso?: () => string;
}

export interface GatherSeatSelectionRequest {
  readonly projectId: string;
  readonly role: SeatPlanRole;
  readonly kind?: LaneRunReviewKind;
  readonly workOrderId?: string;
  readonly nowIso?: string;
  /** Seats of a request's own plan for this role: they get the budget check too. */
  readonly requestSeats?: readonly SeatPlanSeat[];
}

/** The gathered seat facts, ready for a pure selector. */
export interface SeatSelectionFacts {
  readonly asOfIso: string;
  readonly role: SeatPlanRole;
  readonly ticketRole: SeatTicketRole;
  readonly plan: SeatPlan;
  readonly planSource: 'lane-attempt' | 'catalog';
  readonly catalog: SeatCatalog | null;
  readonly unhealthySeatIds: readonly string[];
  /** Free seats this project may not use (implementer roles only; empty for review). */
  readonly ineligibleSeatIds: readonly string[];
  readonly policy: SeatRotationPolicy;
  /** The lane's earlier attempts, oldest first, records without a plan included. */
  readonly attempts: readonly AttemptRecord[];
  readonly latestAttempt: AttemptRecord | null;
  /** 40-hex head of the latest attempt's collected artifacts, else null. */
  readonly headCommit: string | null;
  readonly history: readonly SeatHistoryEntry[];
  /** The models that ran or were bound for the lane's attempts, in record order (§3.5.6). */
  readonly implementerModels: readonly string[];
  readonly unavailable: ReadonlyMap<string, SeatUnavailability>;
  readonly skipped: readonly SeatSkipped[];
  readonly busyUnknown: boolean;
  /** The rotation ticket of `(projectId, ticketRole)`, used only when the role rotates. */
  readonly rotationStart: number | null;
  readonly ticket: { readonly read: number; readonly revision: number } | null;
  /** A review receipt of the requested kind at the head recorded a fail (informational). */
  readonly headReviewFail: boolean;
  /**
   * Review facts per (attempt, kind) at each attempt's own collected head
   * (§3.5.7): the receipts the request port answers and, when the run
   * journal is wired, the latest counted request id (RV3/RV4) per kind.
   */
  readonly reviewFacts: readonly GatheredReviewFact[];
}

/** One (attempt, kind) review fact the gatherer read at the attempt's head. */
export interface GatheredReviewFact {
  readonly attemptId: string;
  /** The attempt's collected 40-hex head the fact was read at. */
  readonly candidateHeadSha: string;
  readonly kind: LaneRunReviewKind;
  /** The latest receipt of exactly `kind` at the head, when the port answers one. */
  readonly receipt: ReviewReceiptOfKind | null;
  /** The journal's latest counted request id of `kind` at the head, or null. */
  readonly requestId: string | null;
  /** The request port could not be read: neither a receipt nor its absence is known. */
  readonly receiptStoreUnreadable: boolean;
}

export type GatherSeatSelectionFactsResult =
  | {
      readonly outcome: 'ok';
      readonly facts: SeatSelectionFacts;
      /** The review pin from the journal or the receipts, when one exists. */
      readonly pin: SeatSelectionPin | null;
      /** RM2: seats spent at this head (review kinds only); a pin on one yields. */
      readonly exhaustedSeatIndexes: ReadonlySet<number>;
      /** PF7: review seats with an unavailable result at this head (skipped while another seat remains). */
      readonly unavailableSeatIndexes: ReadonlySet<number>;
      /** Review seats that gave an unusable answer at this head: chosen only when no other seat is usable. */
      readonly unusableSeatIndexes: ReadonlySet<number>;
      /** RSF1: the subset of `unavailableSeatIndexes` that answered `seat-none`; never selected again, and a pin on one yields. */
      readonly seatNoneSeatIndexes: ReadonlySet<number>;
    }
  | { readonly outcome: 'refused'; readonly reason: string };

/** The ticket role a selection reads and rotates (§3.5.3): the review kind's own counter. */
export function seatTicketRoleOf(role: SeatPlanRole, kind?: LaneRunReviewKind): SeatTicketRole {
  return role === 'review' && kind === 'pre-merge' ? 'pre-merge' : role;
}

/** A stored 40-hex commit SHA. */
function isHeadSha(value: string): boolean {
  return /^[0-9a-f]{40}$/.test(value);
}

/** Read one promise, mapping a throw or rejection to null (typed refusals stay with the caller). */
async function readOrNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

/** One store read that separates a throw (`unreadable`) from a `null` answer (known absence). */
type StoreRead<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

async function readStore<T>(read: () => Promise<T>): Promise<StoreRead<T>> {
  try {
    return { ok: true, value: await read() };
  } catch {
    return { ok: false };
  }
}

// ---------------------------------------------------------------------------
// The lane-side synchronous helpers (K4/K5 callers that already hold the
// record, entries and attempt records).
// ---------------------------------------------------------------------------

/**
 * The lane's seat history (K4): every non-null attempt record oldest first
 * through `historyEntryOf`, with the run journal's timeout fact overriding a
 * turn's recorded stop reason to `timeout`. Pure and synchronous.
 */
export function laneSeatHistoryOf(
  attemptRecords: readonly (AttemptRecord | null)[],
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
): SeatHistoryEntry[] {
  return attemptRecords
    .filter((attempt): attempt is AttemptRecord => attempt !== null)
    .sort((left, right) => left.createdAtIso.localeCompare(right.createdAtIso))
    .map((attempt) => {
      const entry = historyEntryOf(attempt);
      const placement = laneRunAttemptPlacement(entries, runId, attempt.id);
      if (
        placement !== null &&
        laneRunTimedOut(entries, runId, placement.round, placement.seatIndex) &&
        !laneRunNoProgressSeatIndexes(entries, runId, placement.round).includes(placement.seatIndex)
      ) {
        return { ...entry, stopReason: 'timeout' as const };
      }
      return entry;
    });
}

/**
 * `selectSeat` over the lane's journal-adjusted history (K4). The caller owns
 * the G11a recorded-advance check and the review-seat family guard; this is
 * only the history assembly plus the pure selector, so the conductor's seat
 * fact and the preview derive the same seat from the same records.
 */
/**
 * CB53: stop reasons of a fix attempt cancelled before any work ran (a runner that could not take
 * it). They spend the seat for the round, but only until a resume: the cause may have passed.
 */
const TRANSIENT_FIX_STOP_REASONS: readonly string[] = ['runner-unavailable', 'runner-refused'];

/** CB53: what a fix round has spent: seats tried, seats that made no progress, and why. */
export interface FixRoundSpent {
  /** Every fix seat tried in the round (a transient failure before the latest resume is cleared). */
  readonly triedSeatIndexes: number[];
  /** The tried seats that no new attempt may re-pick: no progress, or a transient failure. */
  readonly spentSeatIndexes: number[];
  /** True when the round was spent by transient failures only (a resume may recover). */
  readonly transientOnly: boolean;
}

/**
 * CB42/CB53: the fix seats of `round` that are spent. A seat is spent when its attempt in that round
 * collected no commit (`no-commit`), was ended at the no-progress cap (`seat-no-progress`), or was
 * cancelled `runner-unavailable` / `runner-refused`. A transient failure placed before the run's
 * latest resume no longer counts. Each seat is tried at most once per round.
 * Empty for any role but `fix`: a first-pass seat is skipped only when it ended without commits
 * (`spentFirstPassSeatIndexesOf`).
 */
export function fixRoundSpentOf(
  attemptRecords: readonly (AttemptRecord | null)[],
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  round: number,
): FixRoundSpent {
  const noProgress = laneRunNoProgressSeatIndexes(entries, runId, round);
  const spent = new Set<number>(noProgress);
  const tried = new Set<number>(noProgress);
  let hard = noProgress.length > 0;
  let transient = 0;
  for (const attempt of attemptRecords) {
    if (attempt === null || attempt.seatSelection?.role !== 'fix') {
      continue;
    }
    const placement = laneRunAttemptPlacement(entries, runId, attempt.id);
    if (placement === null || placement.round !== round) {
      continue;
    }
    const reason = stopReasonOf(attempt);
    if (TRANSIENT_FIX_STOP_REASONS.includes(reason)) {
      if (laneRunAttemptPlacedBeforeLastResume(entries, runId, attempt.id)) {
        continue;
      }
      transient += 1;
      spent.add(placement.seatIndex);
      tried.add(placement.seatIndex);
    } else {
      tried.add(placement.seatIndex);
      if (reason === 'no-commit') {
        hard = true;
        spent.add(placement.seatIndex);
      }
    }
  }
  const sorted = (set: Set<number>): number[] => [...set].sort((left, right) => left - right);
  return { triedSeatIndexes: sorted(tried), spentSeatIndexes: sorted(spent), transientOnly: transient > 0 && !hard };
}

export function noOpFixSeatIndexesOf(
  attemptRecords: readonly (AttemptRecord | null)[],
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  round: number,
): number[] {
  return fixRoundSpentOf(attemptRecords, entries, runId, round).spentSeatIndexes;
}

/**
 * The first-pass seats whose attempt ended without a commit (outcome `no-commit` or stop reason
 * `no-commit`): they made no progress, so asking them again cannot help. Each such seat is tried
 * once, which ends the rotation at the end of the plan. A legacy record without either field is not
 * spent.
 */
function spentFirstPassSeatIndexesOf(attemptRecords: readonly (AttemptRecord | null)[]): number[] {
  const spent = new Set<number>();
  for (const attempt of attemptRecords) {
    if (attempt === null) {
      continue;
    }
    const seat = attempt.seatSelection;
    const endedWithoutCommit = attempt.outcome === 'no-commit' || stopReasonOf(attempt) === 'no-commit';
    if (
      seat?.role === 'first-pass' &&
      typeof seat.seatIndex === 'number' &&
      Number.isInteger(seat.seatIndex) &&
      seat.seatIndex >= 0 &&
      endedWithoutCommit
    ) {
      spent.add(seat.seatIndex);
    }
  }
  return [...spent].sort((left, right) => left - right);
}

/** The seats of `role` that no new attempt may re-pick: the round's spent fix seats, or the spent first-pass seats. */
export function spentImplementerSeatIndexesOf(
  role: ImplementerSeatRole,
  attemptRecords: readonly (AttemptRecord | null)[],
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  round: number | undefined,
): number[] {
  if (role === 'first-pass') {
    return spentFirstPassSeatIndexesOf(attemptRecords);
  }
  return round === undefined ? [] : noOpFixSeatIndexesOf(attemptRecords, entries, runId, round);
}

export function selectImplementerSeatFromLane(input: {
  readonly plan: SeatPlan;
  readonly role: ImplementerSeatRole;
  readonly attemptRecords: readonly (AttemptRecord | null)[];
  readonly entries: readonly LaneRunJournalEntryRecord[];
  readonly runId: string;
  readonly ineligibleSeatIds?: readonly string[];
  /** CB42: the run's current round; with a `fix` role the seats that no-op'd in it are skipped. */
  readonly round?: number;
}): ReturnType<typeof selectSeat> {
  const noOpSeatIndexes = spentImplementerSeatIndexesOf(
    input.role, input.attemptRecords, input.entries, input.runId, input.round,
  );
  return selectSeat({
    plan: input.plan,
    role: input.role,
    history: laneSeatHistoryOf(input.attemptRecords, input.entries, input.runId),
    ...(noOpSeatIndexes.length > 0 ? { noOpSeatIndexes } : {}),
    ...(input.ineligibleSeatIds !== undefined ? { ineligibleSeatIds: input.ineligibleSeatIds } : {}),
  });
}

/** The latest non-null attempt's seat plan; null without one or when it does not parse (K5). */
export function latestSeatPlanOf(attemptRecords: readonly (AttemptRecord | null)[]): SeatPlan | null {
  const latest = [...attemptRecords].reverse().find((attempt): attempt is AttemptRecord => attempt !== null) ?? null;
  if (latest === null) {
    return null;
  }
  const planResult = SeatPlan.create(latest.seatPlan);
  return planResult.success && planResult.value !== undefined ? planResult.value : null;
}

/**
 * The run's current seat plan: the plan of the latest attempt that carries one, provided the first
 * attempt's frozen plan is present and parses (a corrupt or missing first plan reads as no plan, as
 * it always did); null otherwise. Equal to the first attempt's plan until an operator refreshes the
 * remaining seats, after which the latest attempt holds the refreshed plan.
 */
export function runSeatPlanOf(attemptRecords: readonly (AttemptRecord | null)[]): SeatPlan | null {
  const first = attemptRecords[0] ?? null;
  if (first === null || first.seatPlan === null || first.seatPlan === undefined) {
    return null;
  }
  const frozen = SeatPlan.create(first.seatPlan);
  if (!frozen.success || frozen.value === undefined) {
    return null;
  }
  for (let index = attemptRecords.length - 1; index > 0; index -= 1) {
    const attempt = attemptRecords[index];
    if (attempt === null || attempt === undefined || attempt.seatPlan === null || attempt.seatPlan === undefined) {
      continue;
    }
    const planResult = SeatPlan.create(attempt.seatPlan);
    return planResult.success && planResult.value !== undefined ? planResult.value : null;
  }
  return frozen.value;
}

/** The models that ran or were bound for the run's attempts, in record order (K5, §3.5.6). */
export function implementerModelsOfRecords(attemptRecords: readonly (AttemptRecord | null)[]): string[] {
  const models: string[] = [];
  for (const attempt of attemptRecords) {
    const model = attempt === null ? null : historyEntryOf(attempt).model;
    if (model !== null) {
      models.push(model);
    }
  }
  return models;
}

/**
 * D10: the seat pinned by a recorded `review-failed` result of `kind` in this
 * run, on any head: the LATEST such result's seat index; null when none (K5).
 */
export function pinnedReviewSeatIndex(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
  kind: LaneRunReviewKind,
): number | null {
  let pinned: number | null = null;
  for (const entry of entries) {
    if (entry.kind !== 'result' || entry.runId !== runId || entry.reasonCode !== 'review-failed' || entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed !== null && parsed.kind === 'step' && parsed.step === kind) {
      pinned = parsed.seatIndex;
    }
  }
  return pinned;
}

/**
 * The review seat for `kind` over a plan the caller holds (K5, plan §3.4).
 * D10 first, independent of the family comparison: a recorded fail pins its
 * seat even when the comparison is unbound; a pinned index outside the plan
 * reads no seat (the run parks rather than switching seats). Without a pin,
 * `selectReviewSeat` (or `selectPreMergeSeat` for `kind: 'pre-merge'`) over
 * the run's implementer models; no plan or no comparison → no seat. Pure and
 * synchronous apart from the caller-supplied `sameFamily`.
 */
export function laneReviewSeatOf(input: {
  readonly plan: SeatPlan;
  readonly kind: LaneRunReviewKind;
  readonly entries: readonly LaneRunJournalEntryRecord[];
  readonly runId: string;
  readonly round: number;
  readonly attemptRecords: readonly (AttemptRecord | null)[];
  readonly head12: string | null;
  readonly sameFamily?: SameModelFamily;
  /** Review seats turned off now: never selected, and a pin on one yields. */
  readonly turnedOffSeatIds?: readonly string[];
}): LaneRunSeatFact {
  if (input.kind === 'pre-merge') {
    return lanePreMergeSeatOf(input);
  }
  // One snapshot of the journal feeds every read below, so a stateful input
  // cannot answer the usage read and the availability read differently; a
  // journal that cannot be snapshotted reads no seat.
  const journal = snapshotLaneRunJournalForSeats(input.entries);
  if (journal === null) {
    return { ok: false };
  }
  const seatInput = { ...input, entries: journal };
  // RM2: seats that gave two unparseable verdicts at this head are skipped, and
  // a D10 pin on such a seat yields to the next eligible seat.
  const usage = laneRunReviewSeatUsage(journal, input.runId, input.kind, input.head12);
  const spent = new Set(usage.exhaustedSeatIndexes);
  const unusable = usage.unusableSeatIndexes ?? [];
  for (const index of seatIndexesOf(input.plan, input.turnedOffSeatIds)) {
    spent.add(index);
  }
  // PF7: a seat that was UNAVAILABLE (transport, busy, timeout) at this head is
  // skipped the same way, so the review falls through to the next chain entry.
  // A review outcome never reaches this set. When every eligible seat is
  // unavailable the choice is made without that skip, so the transport retry
  // budget (not a seat count) decides when the run parks. RSF1: a seat that
  // answered `seat-none` no longer exists, so it stays excluded in that
  // fallback and a recorded-fail pin on it yields like a spent seat's.
  const availability = laneRunReviewSeatAvailability(journal, input.runId, input.kind, input.head12);
  const unavailable = new Set(availability.excludedSeatIndexes);
  const seatNone = new Set(availability.seatNoneSeatIndexes);
  const pinYields = new Set([...spent, ...seatNone]);
  // A seat whose answer was unusable is asked again only when no other one is usable; a pin on it yields until then.
  if (unusable.length > 0) {
    const other = reviewSeatChoice(seatInput, new Set([...spent, ...unavailable, ...unusable]), new Set([...pinYields, ...unusable]));
    if (other.ok) {
      return other;
    }
  }
  const first = reviewSeatChoice(seatInput, new Set([...spent, ...unavailable]), pinYields);
  if (first.ok || unavailable.size === 0) {
    return first;
  }
  return reviewSeatChoice(seatInput, pinYields, pinYields);
}

function reviewSeatChoice(
  input: {
    readonly plan: SeatPlan;
    readonly kind: LaneRunReviewKind;
    readonly entries: readonly LaneRunJournalEntryRecord[];
    readonly runId: string;
    readonly round: number;
    readonly attemptRecords: readonly (AttemptRecord | null)[];
    readonly sameFamily?: SameModelFamily;
  },
  exhausted: ReadonlySet<number>,
  pinYields: ReadonlySet<number>,
): LaneRunSeatFact {
  // PF7: a seat pinned by a recorded FAIL (D10) stays pinned through unavailability:
  // the same seat is retried with backoff and the run parks, never moving the
  // re-review to another seat. Only an RM2-spent seat or a seat that answered
  // `seat-none` (`pinYields`) yields the pin.
  const pinned = pinnedReviewSeatIndex(input.entries, input.runId, input.kind);
  if (pinned !== null && !pinYields.has(pinned)) {
    return pinned < input.plan.getSeats('review').length ? { ok: true, seatIndex: pinned } : { ok: false };
  }
  const sameFamily = input.sameFamily;
  if (sameFamily === undefined) {
    return { ok: false };
  }
  const selected = selectReviewSeat({
    plan: input.plan,
    round: input.round,
    implementerModels: implementerModelsOfRecords(input.attemptRecords),
    sameFamily,
    excludedSeatIndexes: exhausted,
  });
  return selected.ok ? { ok: true, seatIndex: selected.seatIndex } : { ok: false };
}

/** The indexes of the plan's review seats named in `seatIds`. */
function seatIndexesOf(plan: SeatPlan, seatIds: readonly string[] = []): number[] {
  return plan.getSeats('review').flatMap((seat, index) => (seatIds.includes(seat.id) ? [index] : []));
}

/**
 * PMR1: the independent pre-merge reviewer seat (K5). It fails closed where
 * the other kinds do not: an attempt with no known implementer model, or an
 * unbound family comparison, reads no seat, because a same-family reviewer
 * must never be drawn on a guess. No `high-risk-reviewer` chain is wired, so
 * the `review` seats are passed to `selectPreMergeSeat` explicitly, which
 * also excludes fallback (`on`) seats. A seat pinned by a recorded pre-merge
 * failure (D10) is re-checked against EVERY implementer attempt, because a
 * fix round after that failure may have added a same-family implementer; a
 * conflict, an out-of-range pin, a fallback (`on`) seat or an unknown model
 * reads no seat, never the stale pin.
 */
function lanePreMergeSeatOf(input: {
  readonly plan: SeatPlan;
  readonly entries: readonly LaneRunJournalEntryRecord[];
  readonly runId: string;
  readonly attemptRecords: readonly (AttemptRecord | null)[];
  readonly head12: string | null;
  readonly sameFamily?: SameModelFamily;
  readonly turnedOffSeatIds?: readonly string[];
}): LaneRunSeatFact {
  const sameFamily = input.sameFamily;
  if (sameFamily === undefined) {
    return { ok: false };
  }
  // One snapshot feeds the pin and the availability reads; an unreadable
  // journal reads no seat, never a seat that answered `seat-none`.
  const journal = snapshotLaneRunJournalForSeats(input.entries);
  if (journal === null) {
    return { ok: false };
  }
  const attempts: AttemptRecord[] = [];
  for (const attempt of input.attemptRecords) {
    if (attempt === null || historyEntryOf(attempt).model === null) {
      return { ok: false };
    }
    attempts.push(attempt);
  }
  const seats = input.plan.getSeats('review');
  const pinned = pinnedReviewSeatIndex(journal, input.runId, 'pre-merge');
  // RSF1: a seat that answered `seat-none` no longer exists; it yields a pin
  // and stays excluded even when every other seat is unavailable.
  const availability = laneRunReviewSeatAvailability(journal, input.runId, 'pre-merge', input.head12);
  const unavailable = new Set(availability.excludedSeatIndexes);
  const seatNone = new Set(availability.seatNoneSeatIndexes);
  // A spent seat is never asked again at this head, like one that is turned off.
  const usage = laneRunReviewSeatUsage(journal, input.runId, 'pre-merge', input.head12);
  for (const index of [...seatIndexesOf(input.plan, input.turnedOffSeatIds), ...usage.exhaustedSeatIndexes]) {
    unavailable.add(index);
    seatNone.add(index);
  }
  // A seat whose answer was unusable is asked again only when no other one is usable; a pin on it yields until then.
  if (usage.unusableSeatIndexes !== undefined) {
    const other = selectPreMergeSeat({
      seats, attempts, sameFamily, excludedSeatIndexes: new Set([...unavailable, ...usage.unusableSeatIndexes]),
    });
    if (other.ok && (pinned === null || seatNone.has(pinned) || usage.unusableSeatIndexes.includes(pinned))) {
      return { ok: true, seatIndex: other.seatIndex };
    }
  }
  if (pinned !== null && !seatNone.has(pinned)) {
    const seat = seats[pinned];
    const models = strictImplementerModelsOf(attempts);
    if (
      seat === undefined ||
      seat.on !== undefined ||
      !models.ok ||
      models.models.some((model) => sameFamily(seat.model, model))
    ) {
      return { ok: false };
    }
    return { ok: true, seatIndex: pinned };
  }
  let selected = selectPreMergeSeat({ seats, attempts, sameFamily, excludedSeatIndexes: unavailable });
  if (!selected.ok && unavailable.size > seatNone.size) {
    // Only seats that are busy or unreachable were skipped: choose among them
    // so the transport retry budget (AB-TP4B), not a seat count, parks the run.
    selected = selectPreMergeSeat({ seats, attempts, sameFamily, excludedSeatIndexes: seatNone });
  }
  return selected.ok ? { ok: true, seatIndex: selected.seatIndex } : { ok: false };
}

/** Add the seats whose daily budget is spent; an entry that ends later stays. */
function addBudgetResting(
  unavailable: Map<string, SeatUnavailability>,
  resting: ReadonlyMap<string, SeatUnavailability>,
): void {
  for (const [seatId, entry] of resting) {
    if ((unavailable.get(seatId)?.until ?? '') < (entry.until ?? '')) {
      unavailable.set(seatId, entry);
    }
  }
}

/** One provider's budget answer; a check that throws is `budget-unknown`. */
async function budgetVerdictOf(port: SpendBudgetPort, provider: string, nowIso: string) {
  try {
    return readSpendBudgetVerdict(await port.checkProvider({ provider, nowIso }));
  } catch {
    return readSpendBudgetVerdict(undefined);
  }
}

/**
 * Add the seats of a provider whose budget does not allow a new first pass. A seat that is
 * unhealthy or already unavailable keeps its reason and is not asked for; a provider is asked once.
 */
async function addBudgetUnavailable(
  unavailable: Map<string, SeatUnavailability>,
  input: {
    readonly port: SpendBudgetPort;
    readonly seats: readonly SeatPlanSeat[];
    readonly unhealthySeatIds: readonly string[];
    readonly nowIso: string;
  },
): Promise<void> {
  const verdicts = new Map<string, Awaited<ReturnType<typeof budgetVerdictOf>>>();
  for (const seat of input.seats) {
    if (lookupSeatUnavailability(unavailable, seat) !== undefined || input.unhealthySeatIds.includes(seat.id)) {
      continue;
    }
    const provider = providerOfModel(seat.model);
    const verdict = verdicts.get(provider) ?? (await budgetVerdictOf(input.port, provider, input.nowIso));
    verdicts.set(provider, verdict);
    if (!verdict.allowed) {
      unavailable.set(seatUnavailabilityKey(seat), { reason: verdict.reason });
    }
  }
}

/** Whether the free seats of a limited provider rest: both settings must be exactly `true`. */
function restsLimitedProvidersOf(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null) {
    return false;
  }
  const record = raw as { restRefusedSeats?: unknown; restAccountLimitedSeats?: unknown };
  return record.restRefusedSeats === true && record.restAccountLimitedSeats === true;
}

/**
 * Add the resting free seats of a limited provider as cooling; a seat that is already unavailable keeps its
 * entry. None is added unless `selectSeat` itself still picks a seat with all of them left out, from the role's
 * seats and from the seats of a request's own plan. Fallback (`on`) seats do not count as a seat left: the
 * committed choice answers `exhausted` when only those remain, whatever triggered them.
 */
function addLimitedProviderRest(
  unavailable: Map<string, SeatUnavailability>,
  input: {
    readonly resting: ReadonlyMap<string, string>;
    readonly plan: SeatPlan;
    readonly role: ImplementerSeatRole;
    readonly requestSeats: readonly SeatPlanSeat[] | undefined;
    readonly history: readonly SeatHistoryEntry[];
    readonly unhealthySeatIds: readonly string[];
    readonly ineligibleSeatIds: readonly string[];
  },
): void {
  const { plan, role, requestSeats } = input;
  const plans: (SeatPlan | undefined)[] = [plan];
  if (requestSeats !== undefined) {
    plans.push(SeatPlan.create({ ...plan.toJSON(), [role]: requestSeats }).value);
  }
  const rested = new Map(unavailable);
  for (const seat of [...plan.getSeats(role), ...(requestSeats ?? [])]) {
    const until = input.resting.get(seat.id);
    if (until !== undefined && lookupSeatUnavailability(rested, seat) === undefined) {
      rested.set(seatUnavailabilityKey(seat), { reason: 'cooling', until });
    }
  }
  const leavesSeat = (candidate: SeatPlan | undefined): boolean => {
    if (candidate === undefined) {
      return false;
    }
    const fallbackIds = candidate.getSeats(role).filter((seat) => seat.on !== undefined).map((seat) => seat.id);
    return selectSeat({
      plan: candidate,
      role,
      history: input.history,
      unhealthySeatIds: input.unhealthySeatIds,
      ineligibleSeatIds: [...input.ineligibleSeatIds, ...fallbackIds],
      unavailable: rested,
    }).ok;
  };
  if (plans.every(leavesSeat)) {
    rested.forEach((entry, key) => unavailable.set(key, entry));
  }
}

// ---------------------------------------------------------------------------
// The async gathering.
// ---------------------------------------------------------------------------

/**
 * Gather the seat-selection facts of one (project, role, kind) read-only
 * (plan §3.5.7). Never writes: the ticket is read, never taken. Every failure
 * path is the typed refusal `{ outcome: 'refused', reason }`; a store read
 * that throws is `store-unreadable`, never a partial answer.
 */
export async function gatherSeatSelectionFacts(
  deps: GatherSeatSelectionDependencies,
  request: GatherSeatSelectionRequest,
): Promise<GatherSeatSelectionFactsResult> {
  const nowIso = request.nowIso ?? deps.nowIso?.() ?? null;
  if (nowIso === null) {
    return { outcome: 'refused', reason: 'clock-unavailable' };
  }

  const catalogPort = deps.seatCatalog;
  if (catalogPort === undefined) {
    return { outcome: 'refused', reason: 'seat-catalog-not-wired' };
  }
  let catalogRead;
  try {
    catalogRead = catalogPort.readSeatCatalog();
  } catch {
    return { outcome: 'refused', reason: 'seat-catalog-unreadable' };
  }
  if (catalogRead.outcome !== 'ok') {
    return { outcome: 'refused', reason: catalogRead.reason };
  }
  const catalog = catalogRead.catalog;
  const unhealthySeatIds = unhealthySeatIdsFromCatalog(catalog);
  let ineligibleSeatIds: readonly string[] = [];
  if (request.role !== 'review') {
    const bar = await freeSeatsBarredFor({
      profileRead: deps.profileRead,
      projectId: request.projectId,
      freeSeatIds: freeSeatIdsFromCatalog(catalog),
    });
    if (!bar.ok) {
      return { outcome: 'refused', reason: 'project-profile-unreadable' };
    }
    ineligibleSeatIds = bar.ineligibleSeatIds;
  }

  // The lane's attempts (the work order's) and the installation's attempts
  // (cooling and the corruption scan) are separate reads.
  let laneAttempts: readonly AttemptRecord[] = [];
  if (request.workOrderId !== undefined) {
    const workOrderRepo = deps.workOrderRepo;
    if (workOrderRepo === undefined) {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
    const orderRead = await readStore(() => workOrderRepo.findWorkOrderById(request.workOrderId!));
    if (!orderRead.ok) {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
    if (orderRead.value === null) {
      return { outcome: 'refused', reason: 'work-order-not-found' };
    }
    if (orderRead.value.projectId !== request.projectId) {
      return { outcome: 'refused', reason: 'work-order-not-found' };
    }
    const attemptRepo = deps.attemptRepo;
    if (attemptRepo === undefined) {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
    const laneRead = await readStore(() => attemptRepo.listAttemptsByWorkOrder(request.workOrderId!));
    if (!laneRead.ok) {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
    laneAttempts = [...laneRead.value].sort((left, right) => left.createdAtIso.localeCompare(right.createdAtIso));
  }
  let allAttempts: readonly AttemptRecord[] = [];
  const attemptRepo = deps.attemptRepo;
  const restsLimitedProviders = request.role !== 'review' && restsLimitedProvidersOf(deps.seatsPolicy);
  if (attemptRepo === undefined && restsLimitedProviders) {
    // The rest is read from the attempts: without them the answer would silently leave it out.
    return { outcome: 'refused', reason: 'store-unreadable' };
  }
  if (attemptRepo !== undefined) {
    const allRead = await readStore(() => attemptRepo.listAllAttempts());
    if (!allRead.ok) {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
    allAttempts = allRead.value;
  }

  // The plan: the lane's frozen plan when the lane has one, else the catalogue's.
  const latestAttempt = laneAttempts.length > 0 ? laneAttempts[laneAttempts.length - 1]! : null;
  let plan: SeatPlan | null = null;
  let planSource: SeatSelectionFacts['planSource'] = 'catalog';
  if (latestAttempt !== null && latestAttempt.seatPlan !== null && latestAttempt.seatPlan !== undefined) {
    const planResult = SeatPlan.create(latestAttempt.seatPlan);
    if (!planResult.success || planResult.value === undefined) {
      return { outcome: 'refused', reason: 'seat-plan-invalid' };
    }
    plan = planResult.value;
    planSource = 'lane-attempt';
  } else {
    let planRead;
    try {
      planRead = catalogPort.readSeatPlan();
    } catch {
      return { outcome: 'refused', reason: 'seat-catalog-unreadable' };
    }
    if (!('plan' in planRead)) {
      return { outcome: 'refused', reason: planRead.reason };
    }
    const planResult = SeatPlan.create(planRead.plan as SeatPlanProps);
    if (!planResult.success || planResult.value === undefined) {
      return { outcome: 'refused', reason: 'seat-plan-invalid' };
    }
    plan = planResult.value;
  }

  const policy = seatRotationPolicyOf(deps.seatsPolicy);
  const ticketRole = seatTicketRoleOf(request.role, request.kind);

  // The rotation ticket, read-only (§3.5.3). The corruption scan is scoped to
  // the project: `AttemptRecord` carries no `projectId`, so the project's work
  // orders name its attempts.
  let ticketRecord: SeatTicketRecord | null = null;
  let projectWorkOrderIds: ReadonlySet<string> = new Set();
  if (deps.seatTicketRepo === undefined && policy.rotate.includes(ticketRole)) {
    // Rotation is on but its ticket cannot be read: the preview would answer
    // from a different start than the committed selection.
    return { outcome: 'refused', reason: 'store-unreadable' };
  }
  if (deps.seatTicketRepo !== undefined) {
    const ticketRead = await readStore(() => deps.seatTicketRepo!.findSeatTicket(request.projectId, ticketRole));
    if (!ticketRead.ok) {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
    ticketRecord = ticketRead.value;
    if (deps.workOrderRepo !== undefined) {
      const projectOrders = await readStore(() => deps.workOrderRepo!.listWorkOrdersByProject(request.projectId));
      if (!projectOrders.ok) {
        return { outcome: 'refused', reason: 'store-unreadable' };
      }
      projectWorkOrderIds = new Set(projectOrders.value.map((order) => order.id));
      const corrupt = findCorruptTicketRecord(allAttempts, projectWorkOrderIds, ticketRole, ticketRecord);
      if (corrupt) {
        await raiseTicketCorruption(deps, request.projectId, ticketRole, ticketRecord);
        return { outcome: 'refused', reason: 'corrupt-ticket-store' };
      }
    }
  }

  const rotationStart = policy.rotate.includes(ticketRole) && ticketRecord !== null ? ticketRecord.ticket : null;

  // Cooling (§3.5.2, §3.5.5).
  let observations: readonly SeatObservationRecord[] = [];
  const observationRepo = deps.seatObservationRepo;
  if (observationRepo !== undefined) {
    const observationRead = await readStore(() => observationRepo.listSeatObservations());
    if (!observationRead.ok) {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
    observations = observationRead.value;
  }
  const unavailable = new Map<string, SeatUnavailability>(
    coolingSeatIds({
      attempts: allAttempts,
      observations,
      nowIso,
      cooldownMinutes: policy.cooldownMinutes,
      observationCooldownMinutes: policy.observationCooldownMinutes,
    }),
  );

  addBudgetResting(unavailable, budgetRestingSeats({ seats: catalog.seats ?? [], attempts: allAttempts, nowIso }));

  // Busy (D6): every host of the seat's tool at its maxLanes, counting held reservations.
  const roleSeats = plan.getSeats(request.role);
  const { busySeats, busyUnknown } = await busySeatIdsOf(deps, [...roleSeats, ...(request.requestSeats ?? [])]);
  for (const seat of busySeats) {
    if (lookupSeatUnavailability(unavailable, seat) === undefined) {
      unavailable.set(seatUnavailabilityKey(seat), { reason: 'busy' });
    }
  }

  // Last, so that a cooling, resting or busy seat keeps its reason.
  if (request.role === 'first-pass' && deps.spendBudget !== undefined) {
    await addBudgetUnavailable(unavailable, {
      port: deps.spendBudget,
      seats: [...roleSeats, ...(request.requestSeats ?? [])],
      unhealthySeatIds,
      nowIso,
    });
  }

  // The lane's history, with the run journal's timeout overrides when wired.
  let entries: readonly LaneRunJournalEntryRecord[] = [];
  const journalWired = deps.laneRunJournal !== undefined && typeof deps.runId === 'string';
  if (journalWired) {
    const journalRead = await readStore(() => deps.laneRunJournal!.listForRun(deps.runId!));
    if (!journalRead.ok) {
      return { outcome: 'refused', reason: 'store-unreadable' };
    }
    entries = journalRead.value;
  }
  const history =
    journalWired && request.workOrderId !== undefined
      ? laneSeatHistoryOf(laneAttempts, entries, deps.runId!)
      : laneAttempts.map((attempt) => historyEntryOf(attempt));

  // After every other refusal and the history, so that the selection asked below sees what the callers see.
  if (restsLimitedProviders) {
    addLimitedProviderRest(unavailable, {
      resting: accountLimitedSeatIds({
        attempts: allAttempts,
        seats: catalog.seats ?? [],
        nowIso,
        restMinutes: policy.cooldownMinutes,
      }),
      plan,
      role: request.role,
      requestSeats: request.requestSeats,
      history,
      unhealthySeatIds,
      ineligibleSeatIds,
    });
  }

  const headCommit =
    latestAttempt !== null &&
    latestAttempt.artifacts !== null &&
    typeof latestAttempt.artifacts.headCommit === 'string' &&
    isHeadSha(latestAttempt.artifacts.headCommit)
      ? latestAttempt.artifacts.headCommit
      : null;
  const head12 = headCommit !== null ? headCommit.slice(0, 12) : null;

  // Review pins (§3.5.7): the run journal first, then the receipts at the head.
  let pin: SeatSelectionPin | null = null;
  let exhaustedSeatIndexes: ReadonlySet<number> = new Set();
  let unavailableSeatIndexes: ReadonlySet<number> = new Set();
  let unusableSeatIndexes: ReadonlySet<number> = new Set();
  let seatNoneSeatIndexes: ReadonlySet<number> = new Set();
  let headReviewFail = false;
  if (request.role === 'review') {
    const kind = request.kind ?? 'code-review';
    // ONE snapshot of the journal feeds the pin, usage, availability and
    // review-fact reads below, so a stateful input cannot pass a readability
    // check and then answer a later read differently. The history and the
    // latest-intent reads need fields the snapshot does not copy (attempt and
    // minted ids) and read the port's records instead. A journal that cannot
    // be snapshotted is a refusal, never every seat available.
    let journal: readonly LaneRunJournalEntryRecord[] = [];
    if (journalWired) {
      const snapshot = snapshotLaneRunJournalForSeats(entries);
      if (snapshot === null) {
        return { outcome: 'refused', reason: 'journal-unreadable' };
      }
      journal = snapshot;
    }
    if (journalWired && head12 !== null) {
      const usage = laneRunReviewSeatUsage(journal, deps.runId!, kind, head12);
      exhaustedSeatIndexes = new Set(usage.exhaustedSeatIndexes);
      unusableSeatIndexes = new Set(usage.unusableSeatIndexes ?? []);
      const availability = laneRunReviewSeatAvailability(journal, deps.runId!, kind, head12);
      unavailableSeatIndexes = new Set(availability.excludedSeatIndexes);
      seatNoneSeatIndexes = new Set(availability.seatNoneSeatIndexes);
    }
    if (journalWired) {
      const pinned = pinnedReviewSeatIndex(journal, deps.runId!, kind);
      if (
        pinned !== null &&
        !exhaustedSeatIndexes.has(pinned) &&
        !unusableSeatIndexes.has(pinned) &&
        !seatNoneSeatIndexes.has(pinned)
      ) {
        pin = { seatIndex: pinned, pinReason: 'recorded-fail' };
      } else if (pinned === null && head12 !== null) {
        const fact = laneRunReviewFact(journal, deps.runId!, kind, head12);
        if (
          fact.verdict === 'no-receipt' &&
          (fact.retries === 0 || fact.inputUnreadable !== undefined) &&
          fact.unusableAnswer !== true &&
          fact.seatIndex !== null &&
          !seatNoneSeatIndexes.has(fact.seatIndex)
        ) {
          pin = { seatIndex: fact.seatIndex, pinReason: 'retry-once' };
        }
      }
    }
    if (pin === null && deps.reviewRequest !== undefined && headCommit !== null && latestAttempt !== null) {
      const receiptRead = await readOrNull(() =>
        deps.reviewRequest!.findLatestReceiptOfKind({
          attemptId: latestAttempt.id,
          candidateHeadSha: headCommit,
          kind,
        }),
      );
      if (receiptRead !== null && receiptRead.outcome === 'found' && storedReviewFailed(receiptRead.receipt, deps.runId, entries)) {
        headReviewFail = true;
        pin = pinFromReviewerModel(roleSeats, receiptRead.receipt.reviewerModel, 'recorded-fail');
        // A receipt-path pin on a seat that answered `seat-none` yields too.
        if (pin !== null && seatNoneSeatIndexes.has(pin.seatIndex)) {
          pin = null;
        }
      }
      // §3.5.7: the receipts at the head are read even when the request port
      // answers nothing; a fail the request port could not attribute still
      // confirms the head's review state, but only a pin that names a seat
      // pins — the preview never guesses a seat from a receipt alone.
    }
    if (deps.acceptanceReceiptRead !== undefined && headCommit !== null && latestAttempt !== null) {
      const headReceipts = await readOrNull(() =>
        deps.acceptanceReceiptRead!.readReceiptsForHead(latestAttempt.id, headCommit),
      );
      if (headReceipts !== null && headReceipts.outcome === 'found') {
        const failOfKind = headReceipts.review.find((receipt) => receipt.kind === kind && receipt.result === 'fail');
        if (failOfKind !== undefined) {
          headReviewFail = true;
        }
      }
    }
  }

  // Review facts per (attempt, kind) at each attempt's own collected head
  // (§3.5.7): the receipt the request port answers — its `unavailable` and a
  // throw alike are `receiptStoreUnreadable`, never read as absence — and,
  // when the run journal is wired, the latest counted request id per kind
  // (RV3/RV4 via `laneRunReviewLatestIntent`), so a request-only review is a
  // fact the caller reads, not an intent it re-derives.
  const reviewFacts: GatheredReviewFact[] = [];
  const receiptPort = deps.reviewRequest;
  for (const attempt of laneAttempts) {
    const artifacts = attempt.artifacts;
    const head =
      artifacts !== null &&
      artifacts !== undefined &&
      typeof artifacts.headCommit === 'string' &&
      isHeadSha(artifacts.headCommit)
        ? artifacts.headCommit
        : null;
    if (head === null) {
      continue;
    }
    for (const kind of SEAT_PREVIEW_REVIEW_KINDS) {
      let receipt: ReviewReceiptOfKind | null = null;
      let receiptStoreUnreadable = false;
      if (receiptPort !== undefined) {
        const receiptRead = await readOrNull(() =>
          receiptPort.findLatestReceiptOfKind({
            attemptId: attempt.id,
            candidateHeadSha: head,
            kind,
          }),
        );
        if (receiptRead !== null && receiptRead.outcome === 'found' && receiptRead.receipt.kind === kind) {
          receipt = receiptRead.receipt;
        } else if (receiptRead === null || receiptRead.outcome === 'unavailable') {
          receiptStoreUnreadable = true;
        }
      }
      const intent = journalWired ? laneRunReviewLatestIntent(entries, deps.runId!, kind, head.slice(0, 12)) : null;
      reviewFacts.push({
        attemptId: attempt.id,
        candidateHeadSha: head,
        kind,
        receipt,
        requestId:
          intent !== null && typeof intent.mintedId === 'string' && intent.mintedId.length > 0 ? intent.mintedId : null,
        receiptStoreUnreadable,
      });
    }
  }

  const skipped = skippedSeatsOf(request.requestSeats ?? roleSeats, unhealthySeatIds, unavailable);

  return {
    outcome: 'ok',
    facts: {
      asOfIso: nowIso,
      role: request.role,
      ticketRole,
      plan,
      planSource,
      catalog,
      unhealthySeatIds,
      ineligibleSeatIds,
      policy,
      attempts: laneAttempts,
      latestAttempt,
      headCommit,
      history,
      implementerModels: implementerModelsOfRecords(laneAttempts),
      unavailable,
      skipped,
      busyUnknown,
      rotationStart,
      ticket:
        ticketRecord === null
          ? null
          : { read: ticketRecord.ticket, revision: ticketRecord.revision },
      headReviewFail,
      reviewFacts,
    },
    pin,
    exhaustedSeatIndexes,
    unavailableSeatIndexes,
    unusableSeatIndexes,
    seatNoneSeatIndexes,
  };
}

/**
 * The corrupt ticket store (§3.5.3): an attempt of the project whose recorded
 * selection for `ticketRole` carries a ticket at or above the stored counter.
 * A record stored with no counter is corrupt too when any attempt already
 * holds a ticket for the role. The counter is never rewound or repaired.
 */
function findCorruptTicketRecord(
  allAttempts: readonly AttemptRecord[],
  projectWorkOrderIds: ReadonlySet<string>,
  ticketRole: SeatTicketRole,
  ticketRecord: SeatTicketRecord | null,
): boolean {
  const storedTicket = ticketRecord?.ticket ?? 0;
  for (const attempt of allAttempts) {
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

/** Raise the corruption attention item; a failed raise never changes the refusal. */
async function raiseTicketCorruption(
  deps: GatherSeatSelectionDependencies,
  projectId: string,
  role: SeatTicketRole,
  ticketRecord: SeatTicketRecord | null,
): Promise<void> {
  const attentionPort = deps.attentionPort;
  if (attentionPort === undefined) {
    return;
  }
  try {
    await attentionPort.raise({
      key: 'seat-ticket-corruption/' + projectId + '/' + role,
      code: 'seat-ticket-corrupt',
      projectId,
      role,
      storedTicket: ticketRecord?.ticket ?? null,
    });
  } catch {
    // The refusal stands whatever the attention sink answers.
  }
}

/** The busy seats (D6) of one role's seats, and whether the capacity facts were incomplete. */
async function busySeatIdsOf(
  deps: GatherSeatSelectionDependencies,
  seats: readonly SeatPlanSeat[],
): Promise<{ readonly busySeats: readonly SeatPlanSeat[]; readonly busyUnknown: boolean }> {
  const hosts = deps.hosts;
  if (hosts === undefined) {
    return { busySeats: [], busyUnknown: true };
  }
  const journal = deps.executionJournal;
  if (journal === undefined) {
    return { busySeats: [], busyUnknown: true };
  }
  const reservations = await readOrNull(() => journal.listActiveReservations());
  if (reservations === null) {
    return { busySeats: [], busyUnknown: true };
  }
  const heldByHost = new Map<string, number>();
  for (const reservation of reservations) {
    if (reservation.held !== true || typeof reservation.hostName !== 'string') {
      continue;
    }
    heldByHost.set(reservation.hostName, (heldByHost.get(reservation.hostName) ?? 0) + 1);
  }
  const busySeats = new Map<string, SeatPlanSeat>();
  let busyUnknown = false;
  for (const seat of seats) {
    const matching = hosts.filter((host) => host.kind === seat.tool);
    if (matching.length === 0) {
      continue;
    }
    const declared = matching.every(
      (host) => typeof host.maxLanes === 'number' && Number.isInteger(host.maxLanes) && host.maxLanes > 0,
    );
    if (!declared) {
      busyUnknown = true;
      continue;
    }
    if (matching.every((host) => (heldByHost.get(host.name) ?? 0) >= (host.maxLanes ?? 0))) {
      busySeats.set(seatUnavailabilityKey(seat), seat);
    }
  }
  return { busySeats: [...busySeats.values()], busyUnknown };
}

/** The role's skipped seats, one entry each, cooling and observations carrying their window. */
function skippedSeatsOf(
  roleSeats: readonly SeatPlanSeat[],
  unhealthySeatIds: readonly string[],
  unavailable: ReadonlyMap<string, SeatUnavailability>,
): SeatSkipped[] {
  const skipped: SeatSkipped[] = [];
  for (const seat of roleSeats) {
    if (unhealthySeatIds.includes(seat.id)) {
      skipped.push({ id: seat.id, reason: 'unhealthy' });
      continue;
    }
    const availability = lookupSeatUnavailability(unavailable, seat);
    if (availability !== undefined) {
      skipped.push({
        id: seat.id,
        reason: availability.reason,
        ...(availability.until !== undefined ? { until: availability.until } : {}),
        ...(availability.observationId !== undefined ? { observationId: availability.observationId } : {}),
      });
    }
  }
  return skipped;
}

/**
 * Whether the shared rule for stored reviews says the receipt failed. A pin concerns this one receipt, so the
 * round given to the rule is the round of the step that asked for it, not the run's present one; 0 when no
 * intent of this run asked for it, and then the rule lifts nothing.
 */
function storedReviewFailed(
  receipt: ReviewReceiptOfKind,
  runId: string | undefined,
  entries: readonly LaneRunJournalEntryRecord[],
): boolean {
  const asked = entries.find(
    (entry) =>
      entry.kind === 'intent' && entry.runId === runId && entry.mintedId !== null && entry.mintedId === receipt.requestId,
  );
  const parsed = parseLaneRunKey(asked?.key);
  const round = parsed !== null && parsed.kind === 'step' ? parsed.round : 0;
  return decideStoredReviewOutcome(receipt, { runId: runId ?? '', round, entries }) === 'failed';
}

/** The plan seat a reviewer's model names, for a receipt-carried pin; null when it names none. */
function pinFromReviewerModel(
  roleSeats: readonly SeatPlanSeat[],
  reviewerModel: string,
  pinReason: SeatSelectionPin['pinReason'],
): SeatSelectionPin | null {
  const trimmed = reviewerModel.trim();
  const seatIndex = roleSeats.findIndex((seat) => seat.model.trim() === trimmed);
  return seatIndex >= 0 ? { seatIndex, pinReason } : null;
}
