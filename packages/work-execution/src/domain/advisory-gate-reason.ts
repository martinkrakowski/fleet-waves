/**
 * ADV11: the advisory gate-reason-codes and flake-detection invariant (B8) as a
 * pure domain check. Untrusted input is read ONCE through `snapshotPlainData`
 * with tight limits, so no getter and no Proxy trap ever runs and no later read
 * leaves the frozen snapshot. An unknown or refused state is never `ok`: an
 * unavailable upstream probe is `verdict: 'unknown'` with a code-only refusal
 * in the evidence, malformed input is a typed refusal (`invalid-input` or
 * `hostile-input`), and `detail` / `matchedText` are never copied or echoed.
 * A `code` and a `sha` must be plain ASCII tokens, so an evidence line can
 * never be split by an injected newline. Secret-shaped codes are redacted to a
 * marker that names the matched rule only. The dominant reason and the flaky
 * shas are ordered deterministically, so a permuted observation list yields
 * the same result and the same digest. No I/O, no clock read, never an
 * exception.
 *
 * Cost bound: O(own keys) during the single `snapshotPlainData` enumeration
 * with the tight `ADV11_LIMITS`, followed by an O(N) single-pass aggregation
 * over at most 512 items per array and an O(N log N) sort of the results.
 */

import {
  containsSecretShape,
  LANE_DIFF_SECRET_PATTERNS,
  snapshotPlainData,
  type IsProxy,
  type PlainDataLimits,
  type PlainDataSnapshot,
} from '@fleet/shared';

import { DOCTOR_ACTION_MENU, type DoctorSuggestedAction } from './invariant-doctor.js';

/** The minimum number of gate failures before a dominant reason is considered. */
export const ADV11_MIN_GATE_FAILURES = 4;

/** A non-test reason is dominant when its share of all failures reaches this. */
export const ADV11_MIN_DOMINANT_SHARE = 0.5;

/** Both a pass and a fail count per sha must reach this before it is flaky. */
export const ADV11_FLAKE_MIN_PASS_FAIL_PAIRS = 3;

/** The closed set of test-only gate reason codes, never candidates for a dominant non-test reason. */
export const TEST_GATE_REASON_CODES = ['test-failure', 'unit-test-failure', 'e2e-test-failure'] as const;

export type TestGateReasonCode = (typeof TEST_GATE_REASON_CODES)[number];

export interface AdvisoryGateFailureInput {
  readonly code: string;
  readonly detail?: string;
  readonly matchedText?: string;
}

export interface AdvisoryShaOutcomeInput {
  readonly sha: string;
  readonly verdict: 'pass' | 'fail';
}

export interface AdvisoryGateReasonInput {
  readonly gateFailures: readonly AdvisoryGateFailureInput[];
  readonly shaOutcomes: readonly AdvisoryShaOutcomeInput[];
  readonly gateAfterReviewMs: number | null;
}

export interface AdvisoryDominantReason {
  readonly code: string;
  readonly count: number;
}

export interface AdvisoryFlakySha {
  readonly sha: string;
  readonly passCount: number;
  readonly failCount: number;
}

export interface AdvisoryCostLine {
  readonly kind: 'gate-after-review';
  readonly durationMs: number | null;
}

export type AdvisoryGateReasonVerdict = 'ok' | 'fail' | 'unknown';

export type AdvisoryGateReasonResult =
  | {
      readonly ok: true;
      readonly verdict: AdvisoryGateReasonVerdict;
      readonly dominantReason: AdvisoryDominantReason | null;
      readonly flakyShas: readonly AdvisoryFlakySha[];
      readonly requestedReGate: false;
      readonly action: DoctorSuggestedAction;
      readonly costLines: readonly AdvisoryCostLine[];
      readonly evidence: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: 'invalid-input' | 'hostile-input';
    };

/**
 * The snapshot limits. The snapshot reads every field of every item BEFORE
 * `detail` and `matchedText` are dropped, so the node budget must cover the
 * worst case of two full arrays: 512 failures of three fields plus 512
 * outcomes of two fields is 3588 nodes, and the string budget must cover a
 * stack trace in `detail`. The per-field caps on `code` and `sha` below keep
 * the evidence bounded whatever these budgets allow.
 */
const ADV11_LIMITS: PlainDataLimits = Object.freeze({
  maxDepth: 4,
  maxKeys: 16,
  maxArrayLength: 512,
  maxNodes: 8192,
  maxStringLength: 4096,
});

const POLLUTING_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

const MAX_EVIDENCE_ENTRIES = 8;
const MAX_EVIDENCE_ENTRY_LENGTH = 200;

/** The root keys of the unavailable marker: the probe never answered. */
const UNAVAILABLE_KEYS: readonly string[] = ['unavailable', 'reason'];

/** The root keys of a well-formed input: exactly these, all required. */
const ROOT_KEYS: readonly string[] = ['gateFailures', 'shaOutcomes', 'gateAfterReviewMs'];

/** The keys of one gate-failure record: `code` required, the redacted-on-sight fields optional. */
const FAILURE_KEYS: readonly string[] = ['code', 'detail', 'matchedText'];

/** The exact keys of one sha-outcome record. */
const SHA_OUTCOME_KEYS: readonly string[] = ['sha', 'verdict'];

/** Maps a snapshot refusal to the module's two typed refusal reasons, never echoing the value. */
function refusalFor(snapshot: Extract<PlainDataSnapshot, { ok: false }>): 'invalid-input' | 'hostile-input' {
  switch (snapshot.reason) {
    case 'proxy':
    case 'accessor':
    case 'hostile':
    case 'detector-threw':
    case 'symbol-key':
    case 'not-enumerable':
    case 'sparse-array':
    case 'cycle':
    case 'too-deep':
    case 'too-many-keys':
    case 'too-many-items':
    case 'too-many-nodes':
    case 'too-long':
      return 'hostile-input';
    default:
      return 'invalid-input';
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const CANONICAL_INDEX = /^(0|[1-9][0-9]*)$/;

type ProbeField =
  | { readonly kind: 'value'; readonly value: unknown }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'refused'; readonly reason: 'invalid-input' | 'hostile-input' };

/** Whether `record` is a well-formed unavailable marker: `unavailable: true` and an optional string `reason`. */
function isUnavailableMarker(record: Record<string, unknown>): boolean {
  const keys = Object.keys(record);
  return record.unavailable === true
    && keys.every((key) => UNAVAILABLE_KEYS.includes(key))
    && (!keys.includes('reason') || typeof record.reason === 'string');
}

/**
 * Whether a non-array record imitates an array: it carries an own `length` or
 * an own canonical index key. Such a value is never read as a list and its
 * `length` is never trusted.
 */
function isArrayLike(record: Record<string, unknown>): boolean {
  return Object.keys(record).some((key) => key === 'length' || CANONICAL_INDEX.test(key));
}

/**
 * Classifies one probe field of the snapshot: a plain value, an unavailable
 * marker (`unknown`, never `ok`), or a typed refusal. An array-like object is
 * hostile; a marker with extra keys is malformed.
 */
function classifyProbeField(value: unknown, expectArray: boolean): ProbeField {
  if (isPlainRecord(value)) {
    if (hasPollutingKey(value)) {
      return { kind: 'refused', reason: 'hostile-input' };
    }
    if (Object.prototype.hasOwnProperty.call(value, 'unavailable')) {
      return isUnavailableMarker(value) ? { kind: 'unavailable' } : { kind: 'refused', reason: 'invalid-input' };
    }
    if (expectArray) {
      return { kind: 'refused', reason: isArrayLike(value) ? 'hostile-input' : 'invalid-input' };
    }
  }
  if (expectArray && !Array.isArray(value)) {
    return { kind: 'refused', reason: 'invalid-input' };
  }
  return { kind: 'value', value };
}

function hasPollutingKey(record: Record<string, unknown>): boolean {
  return POLLUTING_KEYS.some((key) => Object.prototype.hasOwnProperty.call(record, key));
}

function isTestReasonCode(code: string): boolean {
  return (TEST_GATE_REASON_CODES as readonly string[]).includes(code);
}

/** The longest `code` or `sha` token that may reach the evidence. */
const MAX_TOKEN_LENGTH = 128;

/**
 * Whether `value` is a plain ASCII token: non-empty, free of whitespace and
 * of every control character, and short enough to bound the evidence line. A
 * token never carries a newline, so an evidence line can never be split, and
 * an empty token can never produce an empty `code:` field.
 */
function isToken(value: string): boolean {
  if (value.length === 0 || value.length > MAX_TOKEN_LENGTH) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const point = value.charCodeAt(index);
    // Printable ASCII without the space: no C0 control, no DEL, no non-ASCII.
    if (point < 0x21 || point > 0x7e) {
      return false;
    }
  }
  return true;
}

/** The name of the first secret rule matching `text`, or null. Never returns matched text. */
function secretRuleName(text: string): string | null {
  const squeezed = text.replace(/\s+/g, '');
  for (const rule of LANE_DIFF_SECRET_PATTERNS) {
    if (rule.regex.test(text) || rule.regex.test(squeezed)) {
      return rule.name;
    }
  }
  return containsSecretShape(text) || containsSecretShape(squeezed) ? 'secret-shape' : null;
}

/** Redacts a secret-shaped identifier (a code or a sha) to a marker naming the rule, never the matched text. */
function redactIdentifier(identifier: string): string {
  const rule = secretRuleName(identifier);
  return rule === null ? identifier : `[withheld: secret-shaped (${rule})]`;
}

function boundEvidence(entries: readonly string[]): readonly string[] {
  return entries.slice(0, MAX_EVIDENCE_ENTRIES).map((entry) =>
    entry.length > MAX_EVIDENCE_ENTRY_LENGTH ? `${entry.slice(0, MAX_EVIDENCE_ENTRY_LENGTH - 3)}...` : entry,
  );
}

function unknownResult(costLines: readonly AdvisoryCostLine[]): AdvisoryGateReasonResult {
  return {
    ok: true,
    verdict: 'unknown',
    dominantReason: null,
    flakyShas: [],
    requestedReGate: false,
    action: 'none',
    costLines,
    evidence: ['refusal:probe-unavailable'],
  };
}

/** The suggested action, always a member of the doctor's closed menu; nothing here executes one. */
function actionFor(verdict: AdvisoryGateReasonVerdict): DoctorSuggestedAction {
  const chosen: DoctorSuggestedAction = verdict === 'fail' ? 'DA-inspect-host' : 'none';
  return (DOCTOR_ACTION_MENU as readonly DoctorSuggestedAction[]).includes(chosen) ? chosen : 'none';
}

/**
 * Evaluates the ADV11 advisory gate-reason check. Never throws; every refusal
 * is a typed result, never an exception, and an unavailable probe is never `ok`.
 */
export function evaluateAdvisoryGateReason(input: unknown, isProxy: IsProxy): AdvisoryGateReasonResult {
  const snapshot = snapshotPlainData(input, isProxy, ADV11_LIMITS);
  if (!snapshot.ok) {
    return { ok: false, reason: refusalFor(snapshot) };
  }
  const value = snapshot.value;
  if (!isPlainRecord(value)) {
    return { ok: false, reason: 'invalid-input' };
  }
  if (hasPollutingKey(value)) {
    return { ok: false, reason: 'hostile-input' };
  }

  const costLineFor = (durationMs: number | null): AdvisoryCostLine[] => [
    { kind: 'gate-after-review', durationMs },
  ];

  // An unavailable upstream probe (failed or empty command, unreadable file,
  // timeout, exhausted budget, missing optional port method) is unknown, never ok.
  if (Object.prototype.hasOwnProperty.call(value, 'unavailable')) {
    return isUnavailableMarker(value) ? unknownResult(costLineFor(null)) : { ok: false, reason: 'invalid-input' };
  }

  for (const key of Object.keys(value)) {
    if (!ROOT_KEYS.includes(key)) {
      return { ok: false, reason: 'invalid-input' };
    }
  }
  for (const key of ROOT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      return { ok: false, reason: 'invalid-input' };
    }
  }

  // The unavailable marker may also stand in for a probe field. Every field is
  // classified first, so a refusal in any field wins over an unavailable one.
  const failuresField = classifyProbeField(value.gateFailures, true);
  const outcomesField = classifyProbeField(value.shaOutcomes, true);
  const durationField = classifyProbeField(value.gateAfterReviewMs, false);
  for (const field of [failuresField, outcomesField, durationField]) {
    if (field.kind === 'refused') {
      return { ok: false, reason: field.reason };
    }
  }
  let rawDuration: unknown = null;
  if (durationField.kind === 'value') {
    rawDuration = durationField.value;
    if (rawDuration !== null && (typeof rawDuration !== 'number' || !Number.isFinite(rawDuration) || rawDuration < 0)) {
      return { ok: false, reason: 'invalid-input' };
    }
  }
  const probeUnavailable = failuresField.kind === 'unavailable'
    || outcomesField.kind === 'unavailable'
    || durationField.kind === 'unavailable';
  const costLines = costLineFor(probeUnavailable ? null : (rawDuration as number | null));
  const failures = failuresField.kind === 'value' ? (failuresField.value as readonly unknown[]) : [];
  const outcomes = outcomesField.kind === 'value' ? (outcomesField.value as readonly unknown[]) : [];

  // One pass over at most 512 items per array: validate and aggregate together.
  const countsByCode = new Map<string, number>();
  const outcomeCountsBySha = new Map<string, { passCount: number; failCount: number }>();
  for (const failure of failures) {
    if (!isPlainRecord(failure)) {
      return { ok: false, reason: 'invalid-input' };
    }
    if (hasPollutingKey(failure)) {
      return { ok: false, reason: 'hostile-input' };
    }
    for (const key of Object.keys(failure)) {
      if (!FAILURE_KEYS.includes(key)) {
        return { ok: false, reason: 'invalid-input' };
      }
    }
    if (
      !Object.prototype.hasOwnProperty.call(failure, 'code')
      || typeof failure.code !== 'string'
      || !isToken(failure.code)
    ) {
      return { ok: false, reason: 'invalid-input' };
    }
    if (
      (Object.prototype.hasOwnProperty.call(failure, 'detail') && typeof failure.detail !== 'string')
      || (Object.prototype.hasOwnProperty.call(failure, 'matchedText') && typeof failure.matchedText !== 'string')
    ) {
      return { ok: false, reason: 'invalid-input' };
    }
    // `detail` and `matchedText` are never read further and never echoed.
    const code = failure.code;
    countsByCode.set(code, (countsByCode.get(code) ?? 0) + 1);
  }
  for (const outcome of outcomes) {
    if (!isPlainRecord(outcome)) {
      return { ok: false, reason: 'invalid-input' };
    }
    if (hasPollutingKey(outcome)) {
      return { ok: false, reason: 'hostile-input' };
    }
    for (const key of Object.keys(outcome)) {
      if (!SHA_OUTCOME_KEYS.includes(key)) {
        return { ok: false, reason: 'invalid-input' };
      }
    }
    if (
      !Object.prototype.hasOwnProperty.call(outcome, 'sha')
      || typeof outcome.sha !== 'string'
      || !isToken(outcome.sha)
    ) {
      return { ok: false, reason: 'invalid-input' };
    }
    if (outcome.verdict !== 'pass' && outcome.verdict !== 'fail') {
      return { ok: false, reason: 'invalid-input' };
    }
    const counts = outcomeCountsBySha.get(outcome.sha) ?? { passCount: 0, failCount: 0 };
    if (outcome.verdict === 'pass') {
      counts.passCount += 1;
    } else {
      counts.failCount += 1;
    }
    outcomeCountsBySha.set(outcome.sha, counts);
  }

  if (probeUnavailable) {
    return unknownResult(costLines);
  }

  const evidence: string[] = [];
  let verdict: AdvisoryGateReasonVerdict = 'ok';
  let dominantReason: AdvisoryDominantReason | null = null;

  const totalFailures = failures.length;
  if (totalFailures >= ADV11_MIN_GATE_FAILURES) {
    let best: { code: string; count: number } | null = null;
    for (const [code, count] of countsByCode) {
      if (isTestReasonCode(code)) {
        continue;
      }
      // An equal count breaks on the lexicographically smaller code, so a
      // permuted observation list always yields the same dominant reason.
      const wins = best === null
        || count > best.count
        || (count === best.count && code < best.code);
      if (count >= totalFailures * ADV11_MIN_DOMINANT_SHARE && wins) {
        best = { code, count };
      }
    }
    if (best !== null) {
      verdict = 'fail';
      const code = redactIdentifier(best.code);
      dominantReason = { code, count: best.count };
      evidence.push(`code:${code} count:${best.count}`);
    }
  }

  // The flaky shas are sorted, so a permuted observation list produces the
  // same order, the same evidence, and the same digest.
  const flakyCandidates = [...outcomeCountsBySha.entries()]
    .filter(([, counts]) =>
      counts.passCount >= ADV11_FLAKE_MIN_PASS_FAIL_PAIRS && counts.failCount >= ADV11_FLAKE_MIN_PASS_FAIL_PAIRS)
    .map(([sha, counts]) => ({
      rawSha: sha,
      sha: redactIdentifier(sha),
      passCount: counts.passCount,
      failCount: counts.failCount,
    }))
    .sort((left, right) => {
      if (left.sha !== right.sha) {
        return left.sha < right.sha ? -1 : 1;
      }
      if (left.rawSha !== right.rawSha) {
        return left.rawSha < right.rawSha ? -1 : 1;
      }
      return left.passCount - right.passCount;
    });
  const flakyShas: AdvisoryFlakySha[] = flakyCandidates.map((flaky) => ({
    sha: flaky.sha,
    passCount: flaky.passCount,
    failCount: flaky.failCount,
  }));
  if (flakyShas.length > 0) {
    verdict = 'fail';
    for (const flaky of flakyShas) {
      evidence.push(`flaky:${flaky.sha} pass:${flaky.passCount} fail:${flaky.failCount}`);
    }
  }

  return {
    ok: true,
    verdict,
    dominantReason,
    flakyShas,
    // A flake observation never requests a re-gate; the advisory only reports.
    requestedReGate: false,
    action: actionFor(verdict),
    costLines,
    evidence: boundEvidence(evidence),
  };
}
