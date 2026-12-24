import { decideConductorReviewOutcome } from './lane-run-decider.js';
import type { LaneRunJournalEntryRecord } from './lane-run-journal.js';
import { parseLaneRunKey } from './lane-run-keys.js';
import type { LaneRunRecord } from './lane-run-records.js';
import { afterLaneRunFailure } from './lane-run-transitions.js';

/** An own data property of `source`; a getter is never run. */
function dataOf(source: unknown, key: string): unknown {
  if (source === null || typeof source !== 'object') {
    return undefined;
  }
  return Object.getOwnPropertyDescriptor(source, key)?.value;
}

/**
 * A `failed` pre-merge receipt with only `minor`/`nit` findings that answers a
 * request this run never made: the recorder asked for a fix, not for a release.
 * A receipt without a request id is a manual receipt and is not one of these.
 */
export function isOutsideMinorPreMergeFail(
  receipt: unknown,
  runId: string,
  entries: readonly LaneRunJournalEntryRecord[],
): boolean {
  try {
    const requestId = dataOf(receipt, 'requestId');
    const findings = dataOf(receipt, 'findings');
    if (
      typeof requestId !== 'string' ||
      dataOf(receipt, 'verdict') !== 'failed' ||
      !Array.isArray(findings) ||
      findings.length === 0 ||
      decideConductorReviewOutcome(receipt).outcome !== 'passed' ||
      !findings.every((finding) => ['minor', 'nit'].includes(dataOf(finding, 'severity') as string))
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
  record: Pick<LaneRunRecord, 'runId' | 'tier' | 'round'>,
  entries: readonly LaneRunJournalEntryRecord[],
): 'passed' | 'failed' | 'unknown' {
  const outcome = decideConductorReviewOutcome(receipt).outcome;
  if (
    outcome !== 'passed' ||
    record.tier !== 2 ||
    afterLaneRunFailure(record.round, 'pre-merge').kind !== 'enter' ||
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
