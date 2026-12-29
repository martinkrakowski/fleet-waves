/**
 * The pure typed failure classifier (AB-TP5A22): it maps a typed gate or
 * review failure result to either `infrastructure` — an UNCHARGED RETRY of a
 * typed infrastructure cause, named by `InfrastructureFailureKind` — or
 * `defect`, with a closed `FailureClassificationError`. Unknown or ambiguous
 * states fail closed to `defect`; nothing here is ever treated as success.
 *
 * Classification is strictly from typed fields: `cause` and `verdict` on gate
 * results, and the typed review verdict / outcome / reason fields. The
 * classifier NEVER performs substring matching on lane-controlled output or
 * free text (`reason`, `detail`, `outputTail`): a lane-controlled tail that
 * merely mentions `.next/types` or a timeout is never infrastructure.
 *
 * Two dispositions this module must NOT be confused with, both kept by
 * AB-TP5B:
 * - `classifyGateCommandInfrastructureFailure` (lane-run-decider.ts) is the
 *   exit-127 park path (`gate-infrastructure` park reason); the two never
 *   share a code path, and `kind: 'infrastructure'` here is an uncharged
 *   retry of a typed cause, a different disposition.
 * - `isCongestionCause` (RequestAttemptAcceptanceUseCase) is the congestion
 *   path: `environment-not-installed` and `gate-slot-wait-limit` stay
 *   `{ kind: 'defect', error: 'unknown-failure-kind' }` here by design (fail
 *   closed: the classifier's infrastructure set is exactly the five named
 *   kinds); AB-TP5B, which wires this module in, must keep the congestion
 *   check ahead of the classifier.
 *
 * Wiring note for AB-TP5B: the input is the typed projection, not the raw
 * host record. A raw `GatePredicateResult` may carry `outputTail` (up to
 * 32 KiB), which exceeds the kernel's 16 384-character string limit and
 * would be refused as hostile input; pass a projection
 * `{ source, verdict, cause, exitCode }` (or `results` of such) with no
 * `outputTail` and no `detail`. The projection carries no credential text.
 *
 * Pure: no I/O, never throws. Untrusted values are read only through
 * `snapshotPlainData` from `@fleet/shared`, whose injected `isProxy` detector
 * is the second positional argument; the classifiers take no `limits`
 * parameter and always use the kernel defaults, whose `maxArrayLength` is
 * 1024, so both `classifyFailure`'s loop over `results` and
 * `classifyGateCauses`'s loop over `snapshot.value` are `O(N)` with
 * `N <= DEFAULT_PLAIN_DATA_LIMITS.maxArrayLength = 1024` and `O(1)` per
 * element — no caller can raise the bound, and there are no nested loops
 * over input. Domain code, so nothing is imported from `application/ports`:
 * gate cause literals are compared as strings.
 */

import { snapshotPlainData } from '@fleet/shared';
import type { IsProxy } from '@fleet/shared';

/** The five typed infrastructure kinds an uncharged retry may carry. */
export const INFRASTRUCTURE_FAILURE_KINDS = [
  'missing-generated-types',
  'lint-arch-timeout',
  'resource-exhausted',
  'unparseable-verdict',
  'sandbox-start-failed',
] as const;
export type InfrastructureFailureKind = (typeof INFRASTRUCTURE_FAILURE_KINDS)[number];

/** The closed set of defect errors the classifier may report. */
export const FAILURE_CLASSIFICATION_ERRORS = [
  'hostile-input',
  'malformed-input',
  'unknown-source',
  'unknown-failure-kind',
  'defect',
] as const;
export type FailureClassificationError = (typeof FAILURE_CLASSIFICATION_ERRORS)[number];

export type FailureClassification =
  | { readonly kind: 'infrastructure'; readonly infraKind: InfrastructureFailureKind }
  | { readonly kind: 'defect'; readonly error: FailureClassificationError };

/** Whether `value` is one of the five typed infrastructure kinds. */
export function isInfrastructureFailureKind(value: unknown): value is InfrastructureFailureKind {
  return (
    typeof value === 'string' &&
    (INFRASTRUCTURE_FAILURE_KINDS as readonly string[]).includes(value)
  );
}

/**
 * The closed set of unknown-reason codes that mean the reviewer's verdict
 * could not be parsed: `unparseable-verdict` itself, `empty`, and the ten
 * per-label `unparseable-verdict-*` codes of `REVIEW_DETAIL_CODES`
 * (lane-run-decider.ts). `no-findings-on-fail` is deliberately excluded: it
 * is an explicit review outcome, not an unparseable verdict, and classifies
 * as a defect.
 */
const UNPARSEABLE_VERDICT_CODES: ReadonlySet<string> = new Set([
  'unparseable-verdict',
  'empty',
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

/** The typed gate causes that are uncharged-retry infrastructure. Compared as
 * string literals: the domain never imports `application/ports`. Note the
 * congestion causes (`gate-slot-wait-limit`, `environment-not-installed`) are
 * absent on purpose — they belong to the congestion path, not this classifier. */
const GATE_INFRA_CAUSES: ReadonlySet<string> = new Set([
  'missing-generated-types',
  'lint-arch-timeout',
  'resource-exhausted',
  'sandbox-start-failed',
]);

const INFRA_RESULT: (
  infraKind: InfrastructureFailureKind,
) => FailureClassification = (infraKind) => ({ kind: 'infrastructure', infraKind });

const DEFECT: (error: FailureClassificationError) => FailureClassification = (error) => ({
  kind: 'defect',
  error,
});

/** Whether `value` is a non-null, non-array object (a record shape). */
function isRecordShape(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether `verdict` is one of the two verdicts the host attaches an
 * infrastructure cause to (`fail` for the generated-types gap and the
 * architecture-budget timeout, `unknown` for the killed and congestion
 * results). An infra cause is honoured on either; never gated on `fail`. */
function isInfraCarrierVerdict(verdict: unknown): boolean {
  return verdict === 'fail' || verdict === 'unknown';
}

/** Classifies one gate results element's typed `cause`/`verdict` pair.
 * Total; `element` is a plain snapshot record. */
function classifyGateElement(cause: unknown, verdict: unknown): FailureClassification {
  if (GATE_INFRA_CAUSES.has(cause as string) && isInfraCarrierVerdict(verdict)) {
    return INFRA_RESULT(cause as InfrastructureFailureKind);
  }
  if (verdict === 'fail') {
    return DEFECT('defect');
  }
  return DEFECT('unknown-failure-kind');
}

/** Classifies the top-level `cause`/`verdict` of a gate record without
 * `results`. Total; `record` is a plain snapshot record. */
function classifyGateTopLevel(record: Record<string, unknown>): FailureClassification {
  const classification = classifyGateElement(record.cause, record.verdict);
  if (classification.kind === 'infrastructure') {
    return classification;
  }
  // The command result shape reports `verdict: 'failed'`; a plain failing
  // command is an explicit defect either way.
  if (record.verdict === 'failed') {
    return DEFECT('defect');
  }
  return classification;
}

/** The class of a typed gate or review failure result. Total. */
export function classifyFailure(input: unknown, isProxy: IsProxy): FailureClassification {
  const snapshot = snapshotPlainData(input, isProxy);
  if (!snapshot.ok) {
    return DEFECT('hostile-input');
  }
  const value = snapshot.value;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return DEFECT('malformed-input');
  }
  const record = value as Record<string, unknown>;
  const source = record.source;
  if (source !== 'gate' && source !== 'review') {
    return DEFECT('unknown-source');
  }
  if (source === 'gate') {
    if ('results' in record && record.results !== undefined) {
      const results = record.results;
      if (!Array.isArray(results)) {
        return DEFECT('malformed-input');
      }
      // Single pass in declared order; length is bounded by the kernel's
      // maxArrayLength (1024), which the classifiers never override.
      for (let i = 0; i < results.length; i += 1) {
        const element = results[i];
        if (element === null || typeof element !== 'object' || Array.isArray(element) || element.verdict !== 'pass') {
          if (!isRecordShape(element)) {
            return DEFECT('malformed-input');
          }
          return classifyGateElement(element.cause, element.verdict);
        }
      }
      return DEFECT('unknown-failure-kind');
    }
    return classifyGateTopLevel(record);
  }
  // source === 'review'
  let review = record;
  if (review.outcome === 'receipt') {
    const receipt = review.receipt;
    if (!isRecordShape(receipt)) {
      return DEFECT('malformed-input');
    }
    review = receipt;
  }
  if (review.outcome === 'no-receipt') {
    if (typeof review.reason !== 'string') {
      return DEFECT('malformed-input');
    }
    return review.reason === 'invalid-receipt'
      ? INFRA_RESULT('unparseable-verdict')
      : DEFECT('unknown-failure-kind');
  }
  if (review.reasonCode === 'review-unknown' || review.verdict === 'unknown') {
    const code =
      typeof review.unknownReason === 'string'
        ? review.unknownReason
        : typeof review.detail === 'string'
          ? review.detail
          : undefined;
    if (code !== undefined && UNPARSEABLE_VERDICT_CODES.has(code)) {
      return INFRA_RESULT('unparseable-verdict');
    }
    if (code === 'no-findings-on-fail') {
      return DEFECT('defect');
    }
    return DEFECT('unknown-failure-kind');
  }
  if (
    review.verdict === 'passed' ||
    review.verdict === 'failed' ||
    ((review.outcome === 'passed' || review.outcome === 'failed') &&
      (review.reasonCode === 'review-passed' || review.reasonCode === 'review-failed'))
  ) {
    return DEFECT('defect');
  }
  return DEFECT('unknown-failure-kind');
}

/** Classifies a list of typed gate causes: the first non-null entry decides.
 * Total; `causes` is validated through `snapshotPlainData` before any array
 * read, so a Proxy or a throwing getter is refused before a single trap. */
export function classifyGateCauses(
  causes: readonly unknown[],
  isProxy: IsProxy,
): FailureClassification {
  const snapshot = snapshotPlainData(causes, isProxy);
  if (!snapshot.ok) {
    return DEFECT('hostile-input');
  }
  if (!Array.isArray(snapshot.value)) {
    return DEFECT('malformed-input');
  }
  const entries = snapshot.value as readonly unknown[];
  // Single pass; length is bounded by the kernel's maxArrayLength (1024),
  // which the classifiers never override.
  for (let i = 0; i < entries.length; i += 1) {
    const cause = entries[i];
    if (cause === null) {
      continue;
    }
    if (GATE_INFRA_CAUSES.has(cause as string)) {
      return INFRA_RESULT(cause as InfrastructureFailureKind);
    }
    return DEFECT('unknown-failure-kind');
  }
  return DEFECT('unknown-failure-kind');
}

/** Classifies a review no-receipt reason on its own: it matches
 * `classifyFailure` for `{ source: 'review', outcome: 'no-receipt', reason }`
 * including its refusals. Total. */
export function classifyReviewNoReceipt(reason: unknown, isProxy: IsProxy): FailureClassification {
  const snapshot = snapshotPlainData(reason, isProxy);
  if (!snapshot.ok) {
    return DEFECT('hostile-input');
  }
  if (typeof snapshot.value !== 'string') {
    return DEFECT('malformed-input');
  }
  return snapshot.value === 'invalid-receipt'
    ? INFRA_RESULT('unparseable-verdict')
    : DEFECT('unknown-failure-kind');
}
