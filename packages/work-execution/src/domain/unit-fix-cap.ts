import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import { isZonedIsoDateTime } from './conductor-halt.js';
import type { LaneRunResultReasonCode } from './lane-run-step-facts.js';
import { readBoundedDenseArray, readPlainRecordWithOptionalKeys } from './plain-record-reads.js';
import type { StopReasonValue } from './value-objects/StopReason.vo.js';

export const DEFAULT_MAX_FIX_ATTEMPTS_PER_UNIT = 3;
export const DEFAULT_MAX_ESCALATION_ATTEMPTS_PER_UNIT = 1;

const MAX_WORK_ORDERS = 512;
const MAX_ATTEMPTS_PER_WORK_ORDER = 256;

/**
 * Stop reasons of a cancelled attempt that never got to work for a cause outside the unit: provider
 * billing, rate limit, or a runner that refused or could not start (a provider sign-in failure reads as
 * `runner-refused`).
 */
const OUTSIDE_STOP_REASONS: ReadonlySet<string> = new Set<StopReasonValue>([
  'payment',
  'rate-limited',
  'runner-refused',
  'runner-unavailable',
]);

/**
 * Stop results a lane run journals only under an operator's stop: the forced stop, and the record-only
 * cancel of an attempt that was never dispatched. A halt or a release cancels no attempt by itself.
 * `stop-timeout` is absent on purpose: it is the time limit or the no-progress cap, and counts.
 */
const OUTSIDE_STOP_RESULTS: ReadonlySet<string> = new Set<LaneRunResultReasonCode>([
  'stop-force',
  'stop-force-slot-held',
  'capacity-released',
  'capacity-none-held',
  'capacity-held',
]);

export type UnitFixCapReason =
  | 'invalid-cap-input'
  | 'unit-fix-cap-reached'
  | 'unit-escalation-cap-reached';

export interface UnitFixCapSeatSelection {
  readonly seatId: string;
}

export interface UnitFixCapAttempt {
  readonly kind: 'initial' | 'fix';
  readonly createdAtIso: string;
  /** The attempt record's state is `cancelled`. */
  readonly cancelled: boolean;
  /** The attempt recorded at least one commit; such an attempt always counts. */
  readonly committed: boolean;
  /** Absent or null when the work order has no seat plan: counted as a fix, never as an escalation. */
  readonly seatSelection?: UnitFixCapSeatSelection | null;
  /** The attempt record's own stop reason; absent or null when it has none. */
  readonly stopReason?: string | null;
  /**
   * The reason code of the last stop its lane run journalled for this attempt. The attempt record does
   * not say who stopped it, so the caller reads this for every cancelled attempt without a stop reason.
   */
  readonly stopResultCode?: string | null;
}

export interface UnitFixCapWorkOrder {
  readonly workOrderId: string;
  readonly attempts: readonly UnitFixCapAttempt[];
}

export interface UnitFixCapInput {
  readonly workOrders: readonly UnitFixCapWorkOrder[];
  /** Zoned ISO time the cap was switched on; only attempts created at or after it count. */
  readonly activatedAtIso: string;
  readonly maxFixAttemptsPerUnit?: number;
  readonly maxEscalationAttemptsPerUnit?: number;
  readonly escalationSeatId?: string;
}

export type UnitFixCapDecision =
  | {
      readonly allowed: true;
      readonly fixAttemptCount: number;
      readonly escalationAttemptCount: number;
    }
  | { readonly allowed: false; readonly reason: 'invalid-cap-input' }
  | {
      readonly allowed: false;
      readonly reason: 'unit-fix-cap-reached';
      readonly fixAttemptCount: number;
      readonly escalationAttemptCount: number;
    }
  | {
      readonly allowed: false;
      readonly reason: 'unit-escalation-cap-reached';
      readonly fixAttemptCount: number;
      readonly escalationAttemptCount: number;
    };

interface ParsedAttempt {
  /** False for an attempt that is no fix or was cancelled for an outside reason. */
  readonly counts: boolean;
  readonly createdAtMs: number;
  readonly seatId: string | null;
}

interface ParsedWorkOrder {
  readonly workOrderId: string;
  readonly attempts: readonly ParsedAttempt[];
}

interface ParsedInput {
  readonly workOrders: readonly ParsedWorkOrder[];
  readonly activatedAtMs: number;
  readonly maxFixAttempts: number;
  readonly maxEscalationAttempts: number;
  readonly escalationSeatId: string | null;
}

const INVALID_CAP_INPUT: UnitFixCapDecision = Object.freeze({
  allowed: false,
  reason: 'invalid-cap-input',
});

const SNAPSHOT_LIMITS = Object.freeze({
  maxDepth: 8,
  maxKeys: 16,
  maxArrayLength: MAX_WORK_ORDERS,
  maxNodes: 1_500_000,
  maxStringLength: 16_384,
});

function isPositiveCap(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function readCap(
  input: Readonly<Record<string, unknown>>,
  key: 'maxFixAttemptsPerUnit' | 'maxEscalationAttemptsPerUnit',
  fallback: number,
): number | null {
  if (!Object.hasOwn(input, key)) {
    return fallback;
  }
  const value = input[key];
  return isPositiveCap(value) ? value : null;
}

function readSeatSelection(value: unknown): string | null | undefined {
  if (value === null) {
    return null;
  }
  const selection = readPlainRecordWithOptionalKeys(value, ['seatId'], []);
  if (selection === null || typeof selection.seatId !== 'string' || selection.seatId.trim().length === 0) {
    return undefined;
  }
  return selection.seatId;
}

function readInstantMs(value: unknown): number | null {
  if (!isZonedIsoDateTime(value)) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

function isOptionalCode(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || typeof value === 'string';
}

/** Whether a cancelled attempt was stopped for an outside reason; an unknown or absent code is not one. */
function stoppedFromOutside(stopReason: string | null | undefined, stopResultCode: string | null | undefined): boolean {
  return OUTSIDE_STOP_REASONS.has(stopReason ?? '') || OUTSIDE_STOP_RESULTS.has(stopResultCode ?? '');
}

function readAttempt(value: unknown): ParsedAttempt | null {
  const attempt = readPlainRecordWithOptionalKeys(
    value,
    ['kind', 'createdAtIso', 'cancelled', 'committed'],
    ['seatSelection', 'stopReason', 'stopResultCode'],
  );
  if (attempt === null || (attempt.kind !== 'initial' && attempt.kind !== 'fix')) {
    return null;
  }
  const { cancelled, committed, stopReason, stopResultCode } = attempt;
  const createdAtMs = readInstantMs(attempt.createdAtIso);
  const seatId = Object.hasOwn(attempt, 'seatSelection') ? readSeatSelection(attempt.seatSelection) : null;
  if (createdAtMs === null || seatId === undefined || typeof cancelled !== 'boolean' || typeof committed !== 'boolean') {
    return null;
  }
  if (!isOptionalCode(stopReason) || !isOptionalCode(stopResultCode)) {
    return null;
  }
  const excused = cancelled && !committed && stoppedFromOutside(stopReason, stopResultCode);
  return { counts: attempt.kind === 'fix' && !excused, createdAtMs, seatId };
}

function readWorkOrder(value: unknown): ParsedWorkOrder | null {
  const workOrder = readPlainRecordWithOptionalKeys(value, ['workOrderId', 'attempts'], []);
  if (
    workOrder === null ||
    typeof workOrder.workOrderId !== 'string' ||
    workOrder.workOrderId.trim().length === 0
  ) {
    return null;
  }
  const attempts = readBoundedDenseArray(workOrder.attempts, MAX_ATTEMPTS_PER_WORK_ORDER);
  if (attempts === null) {
    return null;
  }
  const parsed: ParsedAttempt[] = [];
  for (const value of attempts.array) {
    const attempt = readAttempt(value);
    if (attempt === null) {
      return null;
    }
    parsed.push(attempt);
  }
  return { workOrderId: workOrder.workOrderId, attempts: parsed };
}

function readInput(rawInput: unknown, isProxy: IsProxy): ParsedInput | null {
  const snapshot = snapshotPlainData(rawInput, isProxy, SNAPSHOT_LIMITS);
  if (!snapshot.ok) {
    return null;
  }
  const input = readPlainRecordWithOptionalKeys(
    snapshot.value,
    ['workOrders', 'activatedAtIso'],
    ['maxFixAttemptsPerUnit', 'maxEscalationAttemptsPerUnit', 'escalationSeatId'],
  );
  if (input === null) {
    return null;
  }
  const activatedAtMs = readInstantMs(input.activatedAtIso);
  const maxFixAttempts = readCap(input, 'maxFixAttemptsPerUnit', DEFAULT_MAX_FIX_ATTEMPTS_PER_UNIT);
  const maxEscalationAttempts = readCap(
    input,
    'maxEscalationAttemptsPerUnit',
    DEFAULT_MAX_ESCALATION_ATTEMPTS_PER_UNIT,
  );
  if (activatedAtMs === null || maxFixAttempts === null || maxEscalationAttempts === null) {
    return null;
  }
  let escalationSeatId: string | null = null;
  if (Object.hasOwn(input, 'escalationSeatId')) {
    if (typeof input.escalationSeatId !== 'string' || input.escalationSeatId.trim().length === 0) {
      return null;
    }
    escalationSeatId = input.escalationSeatId;
  }
  const workOrders = readBoundedDenseArray(input.workOrders, MAX_WORK_ORDERS);
  if (workOrders === null) {
    return null;
  }
  const parsed: ParsedWorkOrder[] = [];
  const workOrderIds = new Set<string>();
  for (const value of workOrders.array) {
    const workOrder = readWorkOrder(value);
    if (workOrder === null || workOrderIds.has(workOrder.workOrderId)) {
      return null;
    }
    workOrderIds.add(workOrder.workOrderId);
    parsed.push(workOrder);
  }
  return {
    workOrders: parsed,
    activatedAtMs,
    maxFixAttempts,
    maxEscalationAttempts,
    escalationSeatId,
  };
}

function countAttempts(input: ParsedInput): { readonly fix: number; readonly escalation: number } {
  let fix = 0;
  let escalation = 0;
  for (const workOrder of input.workOrders) {
    for (const attempt of workOrder.attempts) {
      if (!attempt.counts || attempt.createdAtMs < input.activatedAtMs) {
        continue;
      }
      fix += 1;
      if (input.escalationSeatId !== null && attempt.seatId === input.escalationSeatId) {
        escalation += 1;
      }
    }
  }
  return { fix, escalation };
}

/**
 * Decide whether one unit may create another fix attempt. Every provided work
 * order belongs to the same unit; the caller supplies only work orders that
 * share its project and lane. Only fix attempts created at or after the
 * activation time count, and a cancelled one counts unless its recorded code is
 * a known outside reason or it left a commit. A missing or malformed activation
 * time answers `invalid-cap-input`, never a count. The decision is pure and fails closed on
 * malformed or hostile input. The trusted Proxy detector is required; there
 * is no neutral default because one would let the snapshot reflect on a Proxy.
 */
export function evaluateUnitFixCap(rawInput: unknown, isProxy: IsProxy): UnitFixCapDecision {
  try {
    const input = readInput(rawInput, isProxy);
    if (input === null) {
      return INVALID_CAP_INPUT;
    }
    const counts = countAttempts(input);
    if (counts.fix >= input.maxFixAttempts) {
      return {
        allowed: false,
        reason: 'unit-fix-cap-reached',
        fixAttemptCount: counts.fix,
        escalationAttemptCount: counts.escalation,
      };
    }
    if (input.escalationSeatId !== null && counts.escalation >= input.maxEscalationAttempts) {
      return {
        allowed: false,
        reason: 'unit-escalation-cap-reached',
        fixAttemptCount: counts.fix,
        escalationAttemptCount: counts.escalation,
      };
    }
    return {
      allowed: true,
      fixAttemptCount: counts.fix,
      escalationAttemptCount: counts.escalation,
    };
  } catch {
    return INVALID_CAP_INPUT;
  }
}
