/**
 * The pure conductor review-outcome reading: the journal detail sanitizer,
 * the review receipt outcome decider and the gate infrastructure classifier.
 * Total over any runtime input: they never throw and fail closed. Moved
 * unchanged out of `lane-run-decider.ts`; the decider re-exports the public
 * names.
 */

import { readBoundedDenseArray, snapshotPlainDataRecord } from './plain-record-reads.js';
import type { IsProxy } from '@fleet/shared';
import { isPlainRecordObject } from './record-schema-version.js';

/**
 * The fixed unknown-reason codes a review journal detail may carry (RV2/RV3):
 * only declared lowercase tokens pass `sanitizeJournalDetail`; reviewer prose,
 * paths and secrets never reach the journal.
 */
const REVIEW_DETAIL_CODES: ReadonlySet<string> = new Set([
  'empty', 'unparseable-verdict', 'no-findings-on-fail',
  // CB7: the closed per-label set, mirrored from UNREADABLE_REVIEW_ANSWER_LABELS.
  'unparseable-verdict-empty',
  'unparseable-verdict-no-json',
  'unparseable-verdict-no-fence',
  'unparseable-verdict-multiple-fences',
  'unparseable-verdict-duplicate-keys',
  'unparseable-verdict-extra-keys',
  'unparseable-verdict-bad-verdict-word',
  'unparseable-verdict-bad-findings',
  'unparseable-verdict-truncated',
  'unparseable-verdict-other',
]);

const REVIEW_DETAIL_CODE_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * The fixed cause code of an unknown review answer (RV3): the value only when
 * it is a declared lowercase reason-code token with no secret shape; `null`
 * when the value is explicitly null; `'unparseable-verdict'` when it is absent
 * or not a declared token. Never throws, never copies free text.
 */
export function sanitizeJournalDetail(unknownReason: unknown): string | null {
  if (unknownReason === null) {
    return null;
  }
  if (typeof unknownReason !== 'string') {
    return 'unparseable-verdict';
  }
  return REVIEW_DETAIL_CODES.has(unknownReason) && REVIEW_DETAIL_CODE_PATTERN.test(unknownReason)
    ? unknownReason
    : 'unparseable-verdict';
}

/** One `minor`/`nit` finding a passed review carries forward (RV3). */
export interface ConductorReviewCarriedMinor {
  readonly findingId: string;
  readonly severity: 'minor' | 'nit';
  readonly filePath: string | null;
  readonly line: number | null;
}

/**
 * The severity-derived outcome of one review receipt (RV3). `passed` carries
 * the receipt's non-blocking findings; `failed` and `unknown` never carry any.
 */
export type ConductorReviewOutcomeDecision =
  | { readonly outcome: 'passed'; readonly reasonCode: 'review-passed'; readonly detail: 'minor-only-findings' | null; readonly carriedMinors: readonly ConductorReviewCarriedMinor[] }
  | { readonly outcome: 'failed'; readonly reasonCode: 'review-failed'; readonly detail: null; readonly carriedMinors: readonly [] }
  | { readonly outcome: 'unknown'; readonly reasonCode: 'review-unknown'; readonly detail: string | null; readonly carriedMinors: readonly [] };

/**
 * What `ownProp` returns for an own accessor property. Distinct from
 * `undefined` so a getter-shaped field is never mistaken for an absent one:
 * validated records never carry accessors, so every consumer that sees this
 * value fails closed.
 */
const OWN_PROP_ACCESSOR = Symbol('own-prop-accessor');

/** The receiver's own data property `key`, read without running any accessor. */
export function ownProp(source: unknown, key: string): unknown {
  try {
    if (typeof source !== 'object' || source === null) {
      return undefined;
    }
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (descriptor === undefined) {
      return undefined;
    }
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      return OWN_PROP_ACCESSOR;
    }
    return descriptor.value;
  } catch {
    return undefined;
  }
}

const SEVERITY_VALUES: readonly string[] = ['blocker', 'major', 'minor', 'nit'];
const CARRIED_MINORS_MAX = 50;

const UNKNOWN_PASSED: ConductorReviewOutcomeDecision = Object.freeze({
  outcome: 'unknown',
  reasonCode: 'review-unknown',
  detail: 'unparseable-verdict',
  carriedMinors: Object.freeze([]),
}) as ConductorReviewOutcomeDecision;
const FAILED_DECISION: ConductorReviewOutcomeDecision = Object.freeze({
  outcome: 'failed',
  reasonCode: 'review-failed',
  detail: null,
  carriedMinors: Object.freeze([]),
}) as ConductorReviewOutcomeDecision;

/**
 * The pure conductor review-outcome decider (RV3). Total over any runtime
 * input: it never throws and fails closed to `unknown` (`unparseable-verdict`)
 * on malformed receipts — a non-plain object, a non-dense `findings` array, a
 * non-plain finding, an unknown `verdict` or severity, or an unverified
 * receipt.
 *
 * 1. Malformed input or unknown enums → `unknown` / `unparseable-verdict`.
 * 2. `readOnlyVerified === false` or `verdict === 'unknown'` → `unknown` with
 *    `sanitizeJournalDetail(unknownReason)` — unknown stays unknown even when
 *    the findings are minor-only (req (e)).
 * 3. Any `blocker`/`major` finding → `failed` (req (a)), whatever the verdict
 *    word.
 * 4. `verdict === 'failed'` with zero findings → `unknown`
 *    (`sanitizeJournalDetail(unknownReason) ?? 'unparseable-verdict'`, req (c)).
 * 5. Otherwise → `passed`, carrying every `minor`/`nit` finding, with the
 *    detail `minor-only-findings` when any is carried (req (b)).
 */
export function decideConductorReviewOutcome(input: unknown): ConductorReviewOutcomeDecision {
  try {
    if (!isPlainRecordObject(input)) {
      return UNKNOWN_PASSED;
    }
    const verdict = ownProp(input, 'verdict');
    if (verdict !== 'passed' && verdict !== 'failed' && verdict !== 'unknown') {
      return UNKNOWN_PASSED;
    }
    const findings = ownProp(input, 'findings');
    if (!Array.isArray(findings)) {
      return UNKNOWN_PASSED;
    }
    for (let index = 0; index < findings.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(findings, index)) {
        return UNKNOWN_PASSED;
      }
      const finding = findings[index];
      if (!isPlainRecordObject(finding)) {
        return UNKNOWN_PASSED;
      }
      const severity = ownProp(finding, 'severity');
      if (typeof severity !== 'string' || !SEVERITY_VALUES.includes(severity)) {
        return UNKNOWN_PASSED;
      }
    }
    const verified = ownProp(input, 'readOnlyVerified');
    if (verified === false) {
      const reason = ownProp(input, 'unknownReason');
      return {
        outcome: 'unknown',
        reasonCode: 'review-unknown',
        detail: reason === undefined ? null : sanitizeJournalDetail(reason),
        carriedMinors: Object.freeze([]),
      };
    }
    if (verdict === 'unknown') {
      const reason = ownProp(input, 'unknownReason');
      return {
        outcome: 'unknown',
        reasonCode: 'review-unknown',
        detail: reason === undefined ? null : sanitizeJournalDetail(reason),
        carriedMinors: Object.freeze([]),
      };
    }
    const blocking = findings.some((finding) => {
      const severity = ownProp(finding, 'severity');
      return severity === 'blocker' || severity === 'major';
    });
    if (blocking) {
      return FAILED_DECISION;
    }
    if (verdict === 'failed' && findings.length === 0) {
      const detail = sanitizeJournalDetail(ownProp(input, 'unknownReason')) ?? 'unparseable-verdict';
      return { outcome: 'unknown', reasonCode: 'review-unknown', detail, carriedMinors: Object.freeze([]) };
    }
    const carriedMinors: ConductorReviewCarriedMinor[] = [];
    for (const finding of findings) {
      const severity = ownProp(finding, 'severity');
      if (severity !== 'minor' && severity !== 'nit') {
        continue;
      }
      if (carriedMinors.length >= CARRIED_MINORS_MAX) {
        break;
      }
      const findingId = ownProp(finding, 'findingId');
      const filePath = ownProp(finding, 'filePath');
      const line = ownProp(finding, 'line');
      carriedMinors.push({
        findingId: typeof findingId === 'string' ? findingId : '',
        severity,
        filePath: typeof filePath === 'string' ? filePath : null,
        line: typeof line === 'number' && Number.isSafeInteger(line) && line >= 0 ? line : null,
      });
    }
    return {
      outcome: 'passed',
      reasonCode: 'review-passed',
      detail: carriedMinors.length > 0 ? 'minor-only-findings' : null,
      carriedMinors: Object.freeze(carriedMinors),
    };
  } catch {
    return UNKNOWN_PASSED;
  }
}

/** The strict cap on the gate command-results array the infrastructure classifier reads. */
export const GATE_COMMAND_RESULTS_MAX = 64;

/** The result of `classifyGateCommandInfrastructureFailure`: a typed answer, never a throw. */
export type GateInfrastructureCheckResult =
  | { readonly ok: true; readonly infrastructureFailure: boolean }
  | { readonly ok: false; readonly error: 'invalid-input' };

/**
 * AB-CB17B: whether an accepted-command gate failure is an infrastructure
 * failure — the gate toolchain itself is missing (exit 127 "command not
 * found"). It is an infrastructure failure when the first acceptance command
 * (the install step) exited `127`, or when every command exited `127`. A
 * `127` from a later command after an earlier command passed is an ordinary
 * gate failure, unless the gate itself reports with it that the packages of
 * the worktree cannot be installed (`environment-not-installed`).
 *
 * The only input is the numeric exit codes the gate collector already
 * recorded from its own subprocess, but the classifier still treats the
 * input as hostile: it is read only through `readBoundedDenseArray` and
 * `snapshotPlainDataRecord` (descriptor-only reads, no `[[Get]]`, no
 * accessor invoked), bounded by `GATE_COMMAND_RESULTS_MAX`, and it never
 * throws — any malformed shape returns `{ ok: false, error: 'invalid-input' }`
 * so the collector keeps the ordinary `gate-failed` path.
 *
 * `isProxy` is the mandatory trusted Proxy detector (production:
 * `types.isProxy` from `node:util`, injected by the application caller —
 * the domain layer refuses node builtins). A transparent Proxy reports a
 * plain object's prototype, keys and descriptors, so reflection alone
 * cannot distinguish it; the results array and every element are therefore
 * refused through the detector before any reflection runs. A non-function
 * detector, a throwing detector, a Proxy `results`, or a Proxy element
 * fails closed to `{ ok: false, error: 'invalid-input' }` — never to an
 * infrastructure match.
 */
export function classifyGateCommandInfrastructureFailure(results: unknown, isProxy: IsProxy): GateInfrastructureCheckResult {
  try {
    if (typeof isProxy !== 'function' || isProxy(results) === true) {
      return { ok: false, error: 'invalid-input' };
    }
    const bounded = readBoundedDenseArray(results, GATE_COMMAND_RESULTS_MAX);
    if (bounded === null) {
      return { ok: false, error: 'invalid-input' };
    }
    let commandCount = 0;
    let firstExitCode: unknown = undefined;
    let allExited127 = true;
    let unrepairablePackages = false;
    for (const element of bounded.array) {
      if (isProxy(element) === true) {
        return { ok: false, error: 'invalid-input' };
      }
      const snap = snapshotPlainDataRecord(element);
      if (snap === null) {
        return { ok: false, error: 'invalid-input' };
      }
      if (snap.kind !== 'command') {
        continue;
      }
      commandCount += 1;
      if (commandCount === 1) {
        firstExitCode = snap.exitCode;
      }
      if (snap.exitCode !== 127) {
        allExited127 = false;
      } else if (snap.cause === 'environment-not-installed') {
        unrepairablePackages = true;
      }
    }
    if (commandCount === 0) {
      return { ok: true, infrastructureFailure: false };
    }
    return { ok: true, infrastructureFailure: firstExitCode === 127 || allExited127 || unrepairablePackages };
  } catch {
    return { ok: false, error: 'invalid-input' };
  }
}
