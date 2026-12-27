import { decideConductorReviewOutcome } from './lane-run-decider.js';
import type { LaneRunJournalEntryRecord } from './lane-run-journal.js';
import { parseLaneRunKey } from './lane-run-keys.js';
import { laneRunFixRoundLimitOf, type LaneRunRecord } from './lane-run-records.js';
import { afterLaneRunFailure } from './lane-run-transitions.js';
import { readBoundedDenseArray, snapshotPlainDataRecord } from './plain-record-reads.js';
import { decideStoredReviewOutcome } from './stored-review-outcome.js';

/** A receipt with more findings than this is never read as an outside fail. */
const FINDINGS_MAX = 999;

const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/;

/** The key form of the receipt's head; null without a full 40-character head. */
function receiptHead12(receipt: unknown): string | null {
  try {
    const sha = snapshotPlainDataRecord(receipt)?.candidateHeadSha;
    return typeof sha === 'string' && FULL_SHA_PATTERN.test(sha) ? sha.slice(0, 12) : null;
  } catch {
    return null;
  }
}

/**
 * A `failed` pre-merge receipt with at least one `minor` and otherwise only `nit`
 * findings that answers a request this run never made: the recorder asked for a fix, not for a release.
 * A receipt without a request id is a manual receipt and is not one of these.
 */
export function isOutsideMinorPreMergeFail(
  receipt: unknown,
  runId: string,
  entries: readonly LaneRunJournalEntryRecord[],
): boolean {
  try {
    const snapshot = snapshotPlainDataRecord(receipt);
    const requestId = snapshot?.requestId;
    const findings = readBoundedDenseArray(snapshot?.findings, FINDINGS_MAX);
    if (
      typeof requestId !== 'string' ||
      snapshot?.verdict !== 'failed' ||
      findings === null ||
      findings.length === 0 ||
      decideConductorReviewOutcome(receipt).outcome !== 'passed' ||
      !findings.array.every((finding) => ['minor', 'nit'].includes(snapshotPlainDataRecord(finding)?.severity as string)) ||
      // A fix brief names no nit, so a fail without a minor would leave nothing to fix.
      !findings.array.some((finding) => snapshotPlainDataRecord(finding)?.severity === 'minor')
    ) {
      return false;
    }
    return !entries.some((entry) => {
      if (entry.kind !== 'intent' || entry.runId !== runId || entry.key === null || entry.mintedId !== requestId) {
        return false;
      }
      const parsed = parseLaneRunKey(entry.key);
      return parsed !== null && parsed.kind === 'step' && parsed.step === 'pre-merge';
    });
  } catch {
    return false;
  }
}

/**
 * The pre-merge receipt's outcome for one run: the stored-review rule
 * (`decideStoredReviewOutcome`: severities, and the scope its step passed it by),
 * except that an outside minor-only fail reads `failed` while a Tier 2 run
 * still has a fix round and no `premerge` success was posted in this round for
 * the receipt's own head. A success keyed at any other head releases nothing.
 */
export function preMergeOutcomeOf(
  receipt: unknown,
  record: Pick<LaneRunRecord, 'runId' | 'tier' | 'round' | 'fixRoundLimit'>,
  entries: readonly LaneRunJournalEntryRecord[],
): 'passed' | 'failed' | 'unknown' {
  const outcome = decideStoredReviewOutcome(receipt, { runId: record.runId, round: record.round, entries });
  if (
    outcome !== 'passed' ||
    record.tier !== 2 ||
    afterLaneRunFailure(record.round, 'pre-merge', laneRunFixRoundLimitOf(record)).kind !== 'enter' ||
    !isOutsideMinorPreMergeFail(receipt, record.runId, entries)
  ) {
    return outcome;
  }
  const head12 = receiptHead12(receipt);
  const released = entries.some((entry) => {
    if (entry.kind !== 'result' || entry.reasonCode !== 'premerge-success' || entry.key === null) {
      return false;
    }
    const parsed = parseLaneRunKey(entry.key);
    return parsed !== null && parsed.kind === 'premerge' && parsed.runId === record.runId && parsed.round === record.round && parsed.head12 === head12;
  });
  return released ? outcome : 'failed';
}
