import { decideConductorReviewOutcome } from './lane-run-decider.js';
import type { LaneRunJournalEntryRecord } from './lane-run-journal.js';
import { parseLaneRunKey } from './lane-run-keys.js';
import { laneRunFixRoundLimitOf, type LaneRunRecord } from './lane-run-records.js';
import { afterLaneRunFailure } from './lane-run-transitions.js';
import { readBoundedDenseArray, snapshotPlainDataRecord } from './plain-record-reads.js';

/** A receipt with more findings than this is never read as an outside fail. */
const FINDINGS_MAX = 999;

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
 * The pre-merge receipt's outcome for one run: the severity-derived outcome,
 * except that an outside minor-only fail reads `failed` while a Tier 2 run
 * still has a fix round and no `premerge` success was posted in this round.
 */
export function preMergeOutcomeOf(
  receipt: unknown,
  record: Pick<LaneRunRecord, 'runId' | 'tier' | 'round' | 'fixRoundLimit'>,
  entries: readonly LaneRunJournalEntryRecord[],
): 'passed' | 'failed' | 'unknown' {
  const outcome = decideConductorReviewOutcome(receipt).outcome;
  if (
    outcome !== 'passed' ||
    record.tier !== 2 ||
    afterLaneRunFailure(record.round, 'pre-merge', laneRunFixRoundLimitOf(record)).kind !== 'enter' ||
    !isOutsideMinorPreMergeFail(receipt, record.runId, entries)
  ) {
    return outcome;
  }
  const released = entries.some((entry) => {
    if (entry.kind !== 'result' || entry.reasonCode !== 'premerge-success' || entry.key === null) {
      return false;
    }
    const parsed = parseLaneRunKey(entry.key);
    return parsed !== null && parsed.kind === 'premerge' && parsed.runId === record.runId && parsed.round === record.round;
  });
  return released ? outcome : 'failed';
}
