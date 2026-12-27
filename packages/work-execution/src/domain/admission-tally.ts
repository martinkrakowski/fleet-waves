/**
 * The count of stored admission records by verdict. Pure: no I/O, no clock, never throws, never mutates its input.
 *
 * The input is read exactly once, through `snapshotPlainData`; every later read is of that snapshot. A list that is
 * not dense plain records of exactly `digest`, `base`, `verdict` and `reason`, or that holds a non-string `digest`
 * or `base`, an undeclared `reason` or a verdict outside the six, is refused whole: there are no partial counts. Cost: one bounded snapshot, then one pass over at most 4096
 * records; a longer list is refused before any count. No input text is echoed. `isProxy` is injected (production:
 * `types.isProxy` from `node:util`); omitted or not a function, the input is not read and is refused.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy, PlainDataLimits } from '@fleet/shared';

import type { AdmissionReason, AdmissionVerdict } from './brief-admission.js';

export type AdmissionVerdictCounts = Readonly<Record<AdmissionVerdict, number>>;

export type AdmissionTally =
  | { readonly outcome: 'reported'; readonly counts: AdmissionVerdictCounts }
  | { readonly outcome: 'unknown'; readonly reason: 'invalid-record' };

const MAX_RECORDS = 4096;
const RECORD_KEYS: readonly string[] = ['digest', 'base', 'verdict', 'reason'];

const TALLY_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 2,
  maxKeys: RECORD_KEYS.length,
  maxArrayLength: MAX_RECORDS,
  /** The list, then each record and its four fields. */
  maxNodes: 1 + MAX_RECORDS * (1 + RECORD_KEYS.length),
  maxStringLength: 64,
});

const NO_COUNTS: AdmissionVerdictCounts = Object.freeze({
  ready: 0,
  'done-evidence': 0,
  'stale-facts': 0,
  format: 0,
  'needs-owner': 0,
  unknown: 0,
});

/** Keyed by the declared type, so a new reason does not compile until it is listed. */
const REASONS: Readonly<Record<AdmissionReason, true>> = Object.freeze({
  'invalid-input': true,
  'check-unknown': true,
  'check-format': true,
  'check-needs-owner': true,
  'check-stale': true,
  'check-done': true,
  admitted: true,
  'no-checks': true,
});

const INVALID: AdmissionTally = Object.freeze({ outcome: 'unknown', reason: 'invalid-record' });

function isVerdict(value: unknown): value is AdmissionVerdict {
  return typeof value === 'string' && Object.hasOwn(NO_COUNTS, value);
}

function isReason(value: unknown): value is AdmissionReason {
  return typeof value === 'string' && Object.hasOwn(REASONS, value);
}

function verdictOf(record: unknown): AdmissionVerdict | null {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    return null;
  }
  const keys = Object.keys(record);
  if (keys.length !== RECORD_KEYS.length || !keys.every((key) => RECORD_KEYS.includes(key))) {
    return null;
  }
  const { digest, base, verdict, reason } = record as Readonly<Record<string, unknown>>;
  if (typeof digest !== 'string' || typeof base !== 'string' || !isReason(reason)) {
    return null;
  }
  return isVerdict(verdict) ? verdict : null;
}

export function tallyAdmissionVerdicts(records: unknown, isProxy?: IsProxy): AdmissionTally {
  if (typeof isProxy !== 'function') {
    return INVALID;
  }
  const snapshot = snapshotPlainData(records, isProxy, TALLY_LIMITS);
  if (!snapshot.ok || !Array.isArray(snapshot.value)) {
    return INVALID;
  }
  const counts: Record<AdmissionVerdict, number> = { ...NO_COUNTS };
  for (const record of snapshot.value) {
    const verdict = verdictOf(record);
    if (verdict === null) {
      return INVALID;
    }
    counts[verdict] += 1;
  }
  return Object.freeze({ outcome: 'reported', counts: Object.freeze(counts) });
}
