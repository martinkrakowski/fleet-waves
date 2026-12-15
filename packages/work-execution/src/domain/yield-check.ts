/**
 * ADV7 yield-check invariant (B4): over a 3-hour window the lanes spent real
 * time, nothing was merged by the conductor, and the review rejected nearly
 * every head for mostly one reason. Pure: no port, no I/O, no clock, no
 * randomness, and it never throws. A window that cannot be read is `unknown`
 * with a code-only refusal, never `ok`.
 *
 * Untrusted input and thresholds are each read ONCE through `snapshotPlainData`
 * (the detector is the second positional argument), so no getter and no Proxy
 * trap runs and every later read uses the frozen snapshot. No refusal echoes
 * the rejected value. The input is read before the thresholds, so a window that
 * is both hostile and paired with bad thresholds reports the window.
 *
 * The detector is required and must be a trusted, accurate, side-effect-free
 * `isProxy` (in production `types.isProxy`). There is no default: a missing or
 * non-function detector makes `snapshotPlainData` refuse, so the result is a
 * `hostile-input` refusal and no input is ever read without a detector.
 *
 * Suggest-only: nothing here mutates state. `suggestedAction` is a fixed name
 * from `DOCTOR_ACTION_MENU` and is always `none`.
 *
 * Cost bound: O(own keys + items). One bounded enumeration through
 * `snapshotPlainData` (at most 2048 nodes, 512 items per array, 32 keys per
 * record), then one linear pass over at most 512 `heads` items.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits, PlainDataSnapshot } from '@fleet/shared';

import { INVARIANT_EVIDENCE_MAX_CHARS, INVARIANT_EVIDENCE_MAX_ITEMS } from './invariant-checks.js';
import type { InvariantVerdict } from './invariant-checks.js';
import type { DoctorSuggestedAction } from './invariant-doctor.js';

export interface YieldCheckThresholds {
  /** The length of the window the input describes, in hours. Recorded; the caller cuts the window. */
  readonly windowHours: number;
  /** The window can fail only once the lanes spent at least this many hours. */
  readonly minLaneHours: number;
  /** The window can fail only once at least this many heads were reviewed. */
  readonly minHeads: number;
  /** The share of reviewed heads that failed review at or above which the window can fail. */
  readonly minReviewFailRate: number;
  /** The share of failed heads one reason must account for, at or above which the window can fail. */
  readonly minDominantReasonShare: number;
}

export const DEFAULT_YIELD_CHECK_THRESHOLDS: YieldCheckThresholds = Object.freeze({
  windowHours: 3,
  minLaneHours: 4,
  minHeads: 10,
  minReviewFailRate: 0.7,
  minDominantReasonShare: 0.5,
});

export interface YieldHeadRecord {
  readonly outcome: 'pass' | 'fail';
  /** The review stage token the head was decided at. */
  readonly stage: string;
  /** The failure reason token; required when `outcome` is `fail`. */
  readonly reason?: string;
}

export interface YieldWindowInput {
  readonly laneHours: number;
  readonly conductedMerges: number;
  readonly heads: readonly YieldHeadRecord[];
}

export type YieldCheckRefusalReason =
  | 'invalid-input'
  | 'malformed-record'
  | 'hostile-input'
  | 'invalid-thresholds';

export type YieldCheckResult =
  | {
      readonly verdict: Extract<InvariantVerdict, 'ok' | 'fail'>;
      /** At most 8 entries of at most 200 characters: counts and tokens only. */
      readonly evidence: readonly string[];
      /** The failed window's stage counts, keys sorted; `null` when the window is `ok`. */
      readonly stageHistogram: Readonly<Record<string, number>> | null;
      readonly suggestedAction: DoctorSuggestedAction;
    }
  | {
      readonly verdict: 'unknown';
      readonly refusalReason: YieldCheckRefusalReason;
      readonly evidence: readonly string[];
      readonly stageHistogram: null;
      readonly suggestedAction: DoctorSuggestedAction;
    };

const LIMITS: PlainDataLimits = {
  maxDepth: 5,
  maxKeys: 32,
  maxArrayLength: 512,
  maxNodes: 2048,
  maxStringLength: 256,
};

const STAGE_TOKEN = /^[a-z][a-z0-9-]{0,31}$/;
const REASON_TOKEN = /^[a-z][a-z0-9-]{0,63}$/;
const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
const INPUT_KEYS: readonly string[] = ['laneHours', 'conductedMerges', 'heads'];
const HEAD_KEYS: readonly string[] = ['outcome', 'stage', 'reason'];
const THRESHOLD_KEYS: readonly string[] = [
  'windowHours',
  'minLaneHours',
  'minHeads',
  'minReviewFailRate',
  'minDominantReasonShare',
];
const FIXED_EVIDENCE = 4;

type Rec = Readonly<Record<string, unknown>>;

function refusal(reason: YieldCheckRefusalReason): YieldCheckResult {
  return {
    verdict: 'unknown',
    refusalReason: reason,
    evidence: [`refusal:${reason}`],
    stageHistogram: null,
    suggestedAction: 'none',
  };
}

function isRec(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(rec: Rec, key: string): unknown {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isNonNegFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isShare(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1;
}

function hasPollutingKey(rec: Rec): boolean {
  return Object.keys(rec).some((key) => POLLUTING_KEYS.includes(key));
}

function hasOnlyKeys(rec: Rec, allowed: readonly string[]): boolean {
  return Object.keys(rec).every((key) => allowed.includes(key));
}

/**
 * A snapshot refusal that says the value had the wrong shape (a number that is
 * not a finite, non-negative-zero number; a value of an unsupported type) is a
 * malformed record. Every other refusal is an unreadable or hostile value.
 */
function snapshotRefusalReason(snapshot: Extract<PlainDataSnapshot, { ok: false }>): YieldCheckRefusalReason {
  switch (snapshot.reason) {
    case 'non-finite-number':
    case 'negative-zero':
    case 'unsupported-type':
      return 'malformed-record';
    default:
      return 'hostile-input';
  }
}

function readThresholds(
  thresholds: Partial<YieldCheckThresholds> | undefined,
  isProxy: IsProxy,
): YieldCheckThresholds | null {
  if (thresholds === undefined) {
    return DEFAULT_YIELD_CHECK_THRESHOLDS;
  }
  const snapshot = snapshotPlainData(thresholds, isProxy, LIMITS);
  if (!snapshot.ok || !isRec(snapshot.value)) {
    return null;
  }
  const rec = snapshot.value;
  if (!hasOnlyKeys(rec, THRESHOLD_KEYS)) {
    return null;
  }
  const resolved: { -readonly [K in keyof YieldCheckThresholds]: number } = { ...DEFAULT_YIELD_CHECK_THRESHOLDS };
  const windowHours = own(rec, 'windowHours');
  if (windowHours !== undefined) {
    if (typeof windowHours !== 'number' || !Number.isFinite(windowHours) || windowHours <= 0) return null;
    resolved.windowHours = windowHours;
  }
  const minLaneHours = own(rec, 'minLaneHours');
  if (minLaneHours !== undefined) {
    if (!isNonNegFinite(minLaneHours)) return null;
    resolved.minLaneHours = minLaneHours;
  }
  const minHeads = own(rec, 'minHeads');
  if (minHeads !== undefined) {
    if (!isNonNegInt(minHeads) || minHeads < 1 || minHeads > LIMITS.maxArrayLength) return null;
    resolved.minHeads = minHeads;
  }
  const minReviewFailRate = own(rec, 'minReviewFailRate');
  if (minReviewFailRate !== undefined) {
    if (!isShare(minReviewFailRate)) return null;
    resolved.minReviewFailRate = minReviewFailRate;
  }
  const minDominantReasonShare = own(rec, 'minDominantReasonShare');
  if (minDominantReasonShare !== undefined) {
    if (!isShare(minDominantReasonShare)) return null;
    resolved.minDominantReasonShare = minDominantReasonShare;
  }
  return resolved;
}

interface ReadWindow {
  readonly laneHours: number;
  readonly conductedMerges: number;
  readonly heads: readonly YieldHeadRecord[];
}

function readHead(raw: unknown): YieldHeadRecord | null {
  if (!isRec(raw) || !hasOnlyKeys(raw, HEAD_KEYS)) {
    return null;
  }
  const outcome = own(raw, 'outcome');
  const stage = own(raw, 'stage');
  const reason = own(raw, 'reason');
  if (outcome !== 'pass' && outcome !== 'fail') return null;
  if (typeof stage !== 'string' || !STAGE_TOKEN.test(stage)) return null;
  if (reason === undefined) {
    return outcome === 'fail' ? null : { outcome, stage };
  }
  if (typeof reason !== 'string' || !REASON_TOKEN.test(reason)) return null;
  return { outcome, stage, reason };
}

function readWindow(rec: Rec): ReadWindow | null {
  if (!hasOnlyKeys(rec, INPUT_KEYS)) {
    return null;
  }
  const laneHours = own(rec, 'laneHours');
  const conductedMerges = own(rec, 'conductedMerges');
  const rawHeads = own(rec, 'heads');
  if (!isNonNegFinite(laneHours) || !isNonNegInt(conductedMerges) || !Array.isArray(rawHeads)) {
    return null;
  }
  const heads: YieldHeadRecord[] = [];
  for (const raw of rawHeads as unknown[]) {
    const head = readHead(raw);
    if (head === null) {
      return null;
    }
    heads.push(head);
  }
  return { laneHours, conductedMerges, heads };
}

/** Whether the top-level record or any `heads` entry carries a prototype-polluting own key. */
function isPolluted(rec: Rec): boolean {
  if (hasPollutingKey(rec)) {
    return true;
  }
  const heads = own(rec, 'heads');
  if (!Array.isArray(heads)) {
    return false;
  }
  return (heads as unknown[]).some((head) => isRec(head) && hasPollutingKey(head));
}

function ok(): YieldCheckResult {
  return { verdict: 'ok', evidence: ['check=yield-check'], stageHistogram: null, suggestedAction: 'none' };
}

function failure(window: ReadWindow, failedHeads: number): YieldCheckResult {
  const counts = new Map<string, number>();
  for (const head of window.heads) {
    counts.set(head.stage, (counts.get(head.stage) ?? 0) + 1);
  }
  const names = [...counts.keys()].sort();
  const histogram: Record<string, number> = {};
  for (const name of names) {
    // `defineProperty` keeps a stage token such as `constructor` an own data property.
    Object.defineProperty(histogram, name, {
      value: counts.get(name),
      writable: false,
      enumerable: true,
      configurable: false,
    });
  }
  Object.freeze(histogram);
  const stageEvidence = [...names]
    .sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0) || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, INVARIANT_EVIDENCE_MAX_ITEMS - FIXED_EVIDENCE)
    .map((name) => `stage:${name}=${counts.get(name) ?? 0}`);
  const evidence = [
    'check=yield-check',
    `lane-hours=${window.laneHours}`,
    `heads=${window.heads.length}`,
    `failed=${failedHeads}`,
    ...stageEvidence,
  ]
    .slice(0, INVARIANT_EVIDENCE_MAX_ITEMS)
    .map((entry) => entry.slice(0, INVARIANT_EVIDENCE_MAX_CHARS));
  return Object.freeze({
    verdict: 'fail',
    evidence: Object.freeze(evidence),
    stageHistogram: histogram,
    suggestedAction: 'none',
  });
}

function decide(window: ReadWindow, thresholds: YieldCheckThresholds): YieldCheckResult {
  if (window.laneHours === 0 || window.laneHours < thresholds.minLaneHours) return ok();
  if (window.conductedMerges > 0) return ok();
  const total = window.heads.length;
  if (total === 0 || total < thresholds.minHeads) return ok();
  const reasons = new Map<string, number>();
  let failedHeads = 0;
  for (const head of window.heads) {
    if (head.outcome === 'fail') {
      failedHeads += 1;
      const reason = head.reason ?? '';
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    }
  }
  if (failedHeads === 0 || failedHeads / total < thresholds.minReviewFailRate) return ok();
  const dominant = Math.max(...reasons.values());
  if (dominant / failedHeads < thresholds.minDominantReasonShare) return ok();
  return failure(window, failedHeads);
}

export function evaluateYieldCheck(
  input: unknown,
  isProxy: IsProxy,
  thresholds?: Partial<YieldCheckThresholds>,
): YieldCheckResult {
  try {
    if (input === null || input === undefined) {
      return refusal('invalid-input');
    }
    const snapshot = snapshotPlainData(input, isProxy, LIMITS);
    if (!snapshot.ok) {
      return refusal(snapshotRefusalReason(snapshot));
    }
    if (!isRec(snapshot.value)) {
      return refusal('malformed-record');
    }
    if (isPolluted(snapshot.value)) {
      return refusal('hostile-input');
    }
    const window = readWindow(snapshot.value);
    if (window === null) {
      return refusal('malformed-record');
    }
    const resolved = readThresholds(thresholds, isProxy);
    if (resolved === null) {
      return refusal('invalid-thresholds');
    }
    return decide(window, resolved);
  } catch {
    return refusal('hostile-input');
  }
}
