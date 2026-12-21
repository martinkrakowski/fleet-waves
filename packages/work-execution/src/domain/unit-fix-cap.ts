import { snapshotPlainData, type IsProxy } from '@fleet/shared';

import { readBoundedDenseArray, readPlainRecordWithOptionalKeys } from './plain-record-reads.js';

export const DEFAULT_MAX_FIX_ATTEMPTS_PER_UNIT = 3;
export const DEFAULT_MAX_ESCALATION_ATTEMPTS_PER_UNIT = 1;

const MAX_WORK_ORDERS = 512;
const MAX_ATTEMPTS_PER_WORK_ORDER = 256;

export type UnitFixCapReason =
  | 'invalid-cap-input'
  | 'unit-fix-cap-reached'
  | 'unit-escalation-cap-reached';

export interface UnitFixCapSeatSelection {
  readonly seatId: string;
}

export interface UnitFixCapAttempt {
  readonly kind: 'initial' | 'fix';
  readonly seatSelection?: UnitFixCapSeatSelection | null;
}

export interface UnitFixCapWorkOrder {
  readonly workOrderId: string;
  readonly attempts: readonly UnitFixCapAttempt[];
}

export interface UnitFixCapInput {
  readonly workOrders: readonly UnitFixCapWorkOrder[];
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
  readonly kind: 'initial' | 'fix';
  readonly seatId: string | null;
}

interface ParsedWorkOrder {
  readonly workOrderId: string;
  readonly attempts: readonly ParsedAttempt[];
}

interface ParsedInput {
  readonly workOrders: readonly ParsedWorkOrder[];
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
  maxNodes: 600_000,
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

function readAttempt(value: unknown): ParsedAttempt | null {
  const attempt = readPlainRecordWithOptionalKeys(value, ['kind'], ['seatSelection']);
  if (attempt === null || (attempt.kind !== 'initial' && attempt.kind !== 'fix')) {
    return null;
  }
  if (!Object.hasOwn(attempt, 'seatSelection')) {
    return { kind: attempt.kind, seatId: null };
  }
  const seatId = readSeatSelection(attempt.seatSelection);
  if (seatId === undefined) {
    return null;
  }
  return { kind: attempt.kind, seatId };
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
    ['workOrders'],
    ['maxFixAttemptsPerUnit', 'maxEscalationAttemptsPerUnit', 'escalationSeatId'],
  );
  if (input === null) {
    return null;
  }
  const maxFixAttempts = readCap(input, 'maxFixAttemptsPerUnit', DEFAULT_MAX_FIX_ATTEMPTS_PER_UNIT);
  const maxEscalationAttempts = readCap(
    input,
    'maxEscalationAttemptsPerUnit',
    DEFAULT_MAX_ESCALATION_ATTEMPTS_PER_UNIT,
  );
  if (maxFixAttempts === null || maxEscalationAttempts === null) {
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
      if (attempt.kind !== 'fix') {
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
 * share its project and lane. The decision is pure and fails closed on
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
