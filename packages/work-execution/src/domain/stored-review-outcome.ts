/**
 * The one rule that says whether a STORED brief-check, code-review or pre-merge receipt blocks its head, for every
 * reader after the review step: acceptance routing, the premerge status and its merge hold (`preMergeOutcomeOf`), the
 * owner's attestation, the park's findings and the status view. The receipt keeps the
 * reviewer's `fail`, so its severities alone would contradict a step that passed it by its scope. Fix
 * preparation takes its sources from the same step result (`review-failed`).
 *
 * The severity outcome decides, with one exception. A `failed` receipt reads `passed` only when all of this holds:
 * - the evidence store cleared it (`clearedByScope`): every blocking finding is resolved out-of-scope for this
 *   receipt, head and assessment, by the rule acceptance applies itself;
 * - none of its findings is a `blocker`;
 * - the run's journal holds a final `review-passed` of the step that asked for exactly this receipt (its request
 *   id), at the receipt's head and in the run's present round.
 * Anything missing or unreadable keeps `failed`. A receipt without a request id (an owner's) is never lifted, and a
 * lifted pre-merge receipt is a passed review only: a Tier 2 run still waits for the owner's own receipt.
 */

import { decideConductorReviewOutcome } from './lane-run-decider.js';
import type { LaneRunJournalEntryRecord } from './lane-run-journal.js';
import { head12Of, parseLaneRunKey } from './lane-run-keys.js';
import { readBoundedDenseArray, snapshotPlainDataRecord } from './plain-record-reads.js';

/** A receipt with more findings than this is never lifted. */
const FINDINGS_MAX = 999;

/** The run whose journal says how the review step counted the receipt. */
export interface StoredReviewRun {
  readonly runId: string;
  readonly round: number;
  readonly entries: readonly LaneRunJournalEntryRecord[];
}

/** Whether the step that requested the receipt ended `review-passed` at this head and round. */
function stepPassed(run: StoredReviewRun, requestId: string, kind: string, head12: string): boolean {
  const asked = run.entries.filter(
    (entry) => entry.kind === 'intent' && entry.runId === run.runId && entry.mintedId === requestId,
  );
  const key = asked.length === 1 ? asked[0]!.key : null;
  const parsed = key === null ? null : parseLaneRunKey(key);
  if (
    parsed === null || parsed.kind !== 'step' || parsed.step !== kind ||
    (kind !== 'brief-check' && kind !== 'code-review' && kind !== 'pre-merge') || parsed.round !== run.round || parsed.head12 !== head12
  ) {
    return false;
  }
  const results = run.entries.filter(
    (entry) => entry.kind === 'result' && entry.runId === run.runId && entry.key === key && entry.outcome !== 'ambiguous',
  );
  return results.length > 0 && results.every((entry) => entry.reasonCode === 'review-passed');
}

function passedByScope(receipt: unknown, run: StoredReviewRun): boolean {
  try {
    const stored = snapshotPlainDataRecord(receipt);
    if (stored === null || stored.clearedByScope !== true) {
      return false;
    }
    const findings = readBoundedDenseArray(stored.findings, FINDINGS_MAX);
    const { requestId, kind } = stored;
    const head12 = head12Of(stored.candidateHeadSha);
    return (
      findings !== null &&
      findings.array.every((finding) => {
        const severity = snapshotPlainDataRecord(finding)?.severity;
        return severity === 'major' || severity === 'minor' || severity === 'nit';
      }) &&
      typeof requestId === 'string' &&
      typeof kind === 'string' &&
      head12 !== null &&
      stepPassed(run, requestId, kind, head12)
    );
  } catch {
    return false;
  }
}

/** The stored receipt's outcome for the run. Pure and total: never throws, and any doubt keeps `failed`. */
export function decideStoredReviewOutcome(receipt: unknown, run: StoredReviewRun): 'passed' | 'failed' | 'unknown' {
  const { outcome } = decideConductorReviewOutcome(receipt);
  return outcome === 'failed' && passedByScope(receipt, run) ? 'passed' : outcome;
}
