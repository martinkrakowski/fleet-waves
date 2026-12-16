/**
 * CRI C8: park labels. Every park records why it was or was not a real stop: `true-blocker`,
 * `false-positive`, `stale-base`, `no-op`, `valid-unfixed`, else `unlabelled`. The label lives in the run
 * journal (a `park-labelled` result on a `<runId>/park-label/<ULID>` key, the label as its detail),
 * recorded after the park's `parked` conduct entry; the latest one since the run's latest park wins, so
 * an operator's label overrides the code's. Pure: no I/O, never throws.
 */

import type { LaneRunJournalEntryRecord } from './lane-run-journal.js';
import { parseLaneRunKey } from './lane-run-keys.js';
import { REVIEW_CITATION_INVALID_DETAIL, REVIEW_CITATION_STANDS_DETAIL } from './review-citation.js';

export const PARK_LABELS = ['true-blocker', 'false-positive', 'stale-base', 'no-op', 'valid-unfixed'] as const;
export type ParkLabel = (typeof PARK_LABELS)[number];
export type ParkLabelView = ParkLabel | 'unlabelled';

export function parseParkLabel(value: unknown): ParkLabel | null {
  return typeof value === 'string' && (PARK_LABELS as readonly string[]).includes(value) ? (value as ParkLabel) : null;
}

/** The journal result outcome of a label entry's key, or null when it has no final result. */
function labelOfResult(entry: LaneRunJournalEntryRecord): ParkLabel | null {
  if (entry.kind !== 'result' || entry.reasonCode !== 'park-labelled') {
    return null;
  }
  return parseLaneRunKey(entry.key)?.kind === 'park-label' ? parseParkLabel(entry.detail) : null;
}

/**
 * The run's label for its current park: the latest label result after the latest `parked` conduct
 * entry, else `unlabelled`. A run that is not parked still reads its last park's label; callers show
 * it only for a parked run.
 */
export function parkLabelOf(entries: readonly LaneRunJournalEntryRecord[], runId: string): ParkLabelView {
  let parkedAt = -1;
  for (const [index, entry] of entries.entries()) {
    if (entry.runId === runId && entry.kind === 'conduct' && entry.state === 'parked') {
      parkedAt = index;
    }
  }
  let label: ParkLabel | null = null;
  for (const [index, entry] of entries.entries()) {
    if (index > parkedAt && entry.runId === runId) {
      label = labelOfResult(entry) ?? label;
    }
  }
  return label ?? 'unlabelled';
}

/**
 * C7: true when the run's latest code-review head had a citation re-review and the re-review's
 * citations resolved (the fabricated finding is gone). A re-review that repeated an invalid citation
 * (`citation-stands`) never clears it.
 */
export function citationClearedAtLatestReviewHead(
  entries: readonly LaneRunJournalEntryRecord[],
  runId: string,
): boolean {
  let head12: string | null = null;
  for (const entry of entries) {
    if (entry.kind !== 'intent' || entry.runId !== runId || entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed?.kind === 'step' && parsed.step === 'code-review') {
      head12 = parsed.head12;
    }
  }
  if (head12 === null) {
    return false;
  }
  const results: Array<{ readonly detail: string | null; readonly reasonCode: string | null }> = [];
  for (const entry of entries) {
    if (entry.kind !== 'result' || entry.runId !== runId || entry.key === null) {
      continue;
    }
    const parsed = parseLaneRunKey(entry.key);
    if (parsed?.kind === 'step' && parsed.step === 'code-review' && parsed.head12 === head12 && entry.outcome === 'completed') {
      results.push({ detail: entry.detail, reasonCode: entry.reasonCode });
    }
  }
  const askedAt = results.findIndex((result) => result.detail === REVIEW_CITATION_INVALID_DETAIL);
  if (askedAt < 0 || askedAt === results.length - 1) {
    return false;
  }
  const last = results[results.length - 1]!;
  return (last.reasonCode === 'review-passed' || last.reasonCode === 'review-failed') && last.detail !== REVIEW_CITATION_STANDS_DETAIL;
}

/** The label the code sets for a park, or null when none is known (the park stays `unlabelled`). */
export function autoParkLabel(input: {
  readonly reason: string;
  readonly citationCleared: boolean;
}): ParkLabel | null {
  if (input.reason === 'stale-base') {
    return 'stale-base';
  }
  if (input.reason === 'fix-no-progress') {
    return 'no-op';
  }
  return input.citationCleared ? 'false-positive' : null;
}
