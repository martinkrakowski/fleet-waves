/**
 * ADV10 reviewer-health invariant: did review run on a chain that names a second reviewer seat
 * and did that second seat actually answer. Pure: no port, no I/O, no clock, no randomness, no
 * model call, never an exception. Fails when the second seat has zero receipts, when unknown
 * verdicts reach 3 or more, or when provider errors reach 5 or more. A single-reviewer chain
 * stays quiet. An unreadable, unavailable or malformed reading is `unknown`, never `ok`, with a
 * code-only refusal in the evidence. The suggested action is fixed at `'none'`.
 *
 * Cost bound: O(own keys), one enumeration per object. The untrusted input is copied once
 * through `snapshotPlainData` with tight limits (at most 2048 nodes, 256 items per array, 16 keys
 * per object); every later read uses that frozen snapshot.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits, PlainDataSnapshot } from '@fleet/shared';

export const REVIEWER_HEALTH_INVARIANT_ID = 'ADV10';
export const REVIEWER_HEALTH_UNKNOWN_VERDICT_THRESHOLD = 3;
export const REVIEWER_HEALTH_PROVIDER_ERROR_THRESHOLD = 5;
export const REVIEWER_HEALTH_ALLOWED_DOCTOR_ACTION = 'none';

export const REVIEWER_HEALTH_INPUT_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 5,
  maxKeys: 16,
  maxArrayLength: 256,
  maxNodes: 2048,
  maxStringLength: 256,
});

export interface ReviewerSeatReceiptCount {
  readonly seatId: string;
  readonly receipts: number;
}

export interface ReviewerHealthInput {
  readonly reviewRan: boolean;
  readonly seatChain: readonly string[];
  readonly seatReceipts: readonly ReviewerSeatReceiptCount[];
  readonly unknownVerdicts: number;
  readonly providerErrors: number;
}

export type ReviewerHealthFailureReason =
  | 'second-seat-zero-receipts'
  | 'unknown-verdicts-threshold'
  | 'provider-errors-threshold';

export type ReviewerHealthRefusalReason =
  | 'invalid-input'
  | 'hostile-input'
  | 'malformed-record'
  | 'probe-unavailable';

export type ReviewerHealthResult =
  | {
      readonly ok: true;
      readonly verdict: 'ok' | 'fail';
      readonly reasons: readonly ReviewerHealthFailureReason[];
      readonly evidence: readonly string[];
      readonly suggestedAction: typeof REVIEWER_HEALTH_ALLOWED_DOCTOR_ACTION;
    }
  | {
      readonly ok: false;
      readonly verdict: 'unknown';
      readonly reason: ReviewerHealthRefusalReason;
      readonly evidence: readonly string[];
      readonly suggestedAction: typeof REVIEWER_HEALTH_ALLOWED_DOCTOR_ACTION;
    };

const EVIDENCE_MAX_ITEMS = 8;
const EVIDENCE_MAX_CHARS = 200;
const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const REQUIRED_KEYS: readonly string[] = ['reviewRan', 'seatChain', 'seatReceipts', 'unknownVerdicts', 'providerErrors'];
const RECEIPT_KEYS: readonly string[] = ['seatId', 'receipts'];

function refuse(reason: ReviewerHealthRefusalReason): ReviewerHealthResult {
  return {
    ok: false,
    verdict: 'unknown',
    reason,
    evidence: [`refusal:${reason}`],
    suggestedAction: REVIEWER_HEALTH_ALLOWED_DOCTOR_ACTION,
  };
}

function bound(evidence: readonly string[]): readonly string[] {
  return evidence.slice(0, EVIDENCE_MAX_ITEMS).map((item) => item.slice(0, EVIDENCE_MAX_CHARS));
}

function verdict(
  result: 'ok' | 'fail',
  reasons: readonly ReviewerHealthFailureReason[],
  evidence: readonly string[],
): ReviewerHealthResult {
  return {
    ok: true,
    verdict: result,
    reasons,
    evidence: bound(evidence),
    suggestedAction: REVIEWER_HEALTH_ALLOWED_DOCTOR_ACTION,
  };
}

function refusalFor(input: unknown, snapshot: Extract<PlainDataSnapshot, { ok: false }>): ReviewerHealthRefusalReason {
  switch (snapshot.reason) {
    case 'proxy':
    case 'accessor':
    case 'hostile':
    case 'detector-threw':
    case 'symbol-key':
    case 'not-enumerable':
    case 'cycle':
      return 'hostile-input';
    // The limits are this module's own constant, so they are refused only when the detector,
    // which `snapshotPlainData` runs on them first, throws or flags them.
    case 'invalid-limits':
      return 'hostile-input';
    case 'unsupported-type':
      return snapshot.path === null && input === undefined ? 'invalid-input' : 'malformed-record';
    default:
      return 'malformed-record';
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when any record anywhere in the (already bounded, frozen) snapshot owns a polluting key. */
function hasPollutingKey(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(hasPollutingKey);
  }
  if (!isRecord(value)) {
    return false;
  }
  return Object.keys(value).some((key) => POLLUTING_KEYS.includes(key) || hasPollutingKey(value[key]));
}

function hasExactKeys(record: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
  const own = Object.keys(record);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(record, key));
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isSeatName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim();
}

function readInput(record: Readonly<Record<string, unknown>>): ReviewerHealthInput | null {
  if (!hasExactKeys(record, REQUIRED_KEYS)) {
    return null;
  }
  const { reviewRan, seatChain, seatReceipts, unknownVerdicts, providerErrors } = record;
  if (typeof reviewRan !== 'boolean' || !isCount(unknownVerdicts) || !isCount(providerErrors)) {
    return null;
  }
  if (!Array.isArray(seatChain) || !seatChain.every(isSeatName)) {
    return null;
  }
  if (new Set(seatChain as readonly string[]).size !== seatChain.length) {
    return null;
  }
  if (!Array.isArray(seatReceipts)) {
    return null;
  }
  const receipts: ReviewerSeatReceiptCount[] = [];
  for (const entry of seatReceipts as readonly unknown[]) {
    if (!isRecord(entry) || !hasExactKeys(entry, RECEIPT_KEYS)) {
      return null;
    }
    const { seatId, receipts: count } = entry;
    if (!isSeatName(seatId) || !isCount(count)) {
      return null;
    }
    receipts.push({ seatId, receipts: count });
  }
  if (reviewRan && seatChain.length === 0) {
    return null;
  }
  return { reviewRan, seatChain: seatChain as readonly string[], seatReceipts: receipts, unknownVerdicts, providerErrors };
}

/**
 * Evaluates the reviewer-health invariant. Every failure path is a typed refusal
 * (`ok: false`, `verdict: 'unknown'`); the function never throws and never reads `input` again
 * after the one snapshot.
 */
export function evaluateReviewerHealth(input: unknown, isProxy: IsProxy): ReviewerHealthResult {
  try {
    if (typeof isProxy !== 'function') {
      return refuse('hostile-input');
    }
    const snapshot = snapshotPlainData(input, isProxy, REVIEWER_HEALTH_INPUT_LIMITS);
    if (!snapshot.ok) {
      return refuse(refusalFor(input, snapshot));
    }
    const value = snapshot.value;
    if (value === null) {
      return refuse('invalid-input');
    }
    if (!isRecord(value)) {
      return refuse('malformed-record');
    }
    if (hasPollutingKey(value)) {
      return refuse('hostile-input');
    }
    if (Object.hasOwn(value, 'unavailable') && value.unavailable === true) {
      return refuse('probe-unavailable');
    }
    const health = readInput(value);
    if (health === null) {
      return refuse('malformed-record');
    }
    if (!health.reviewRan) {
      return verdict('ok', [], ['review-ran=false']);
    }
    if (health.seatChain.length < 2) {
      return verdict('ok', [], ['chain-seats=1', 'single-reviewer-quiet']);
    }
    const secondSeat = health.seatChain[1];
    const secondSeatReceipts = health.seatReceipts
      .filter((entry) => entry.seatId === secondSeat)
      .reduce((total, entry) => total + entry.receipts, 0);
    const reasons: ReviewerHealthFailureReason[] = [];
    if (secondSeatReceipts === 0) {
      reasons.push('second-seat-zero-receipts');
    }
    if (health.unknownVerdicts >= REVIEWER_HEALTH_UNKNOWN_VERDICT_THRESHOLD) {
      reasons.push('unknown-verdicts-threshold');
    }
    if (health.providerErrors >= REVIEWER_HEALTH_PROVIDER_ERROR_THRESHOLD) {
      reasons.push('provider-errors-threshold');
    }
    return verdict(reasons.length > 0 ? 'fail' : 'ok', reasons, [
      'review-ran=true',
      `chain-seats=${health.seatChain.length}`,
      `second-seat-receipts=${secondSeatReceipts}`,
      `unknown-verdicts=${health.unknownVerdicts}`,
      `provider-errors=${health.providerErrors}`,
      ...reasons.map((reason) => `reason:${reason}`),
    ]);
  } catch {
    return refuse('hostile-input');
  }
}
