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

/** A label result entry: the label and whether an operator set it. Null for any other entry. */
function labelOfResult(entry: LaneRunJournalEntryRecord): { readonly label: ParkLabel; readonly operator: boolean } | null {
  if (entry.kind !== 'result' || (entry.reasonCode !== 'park-labelled' && entry.reasonCode !== 'park-labelled-by-operator')) {
    return null;
  }
  const label = parseLaneRunKey(entry.key)?.kind === 'park-label' ? parseParkLabel(entry.detail) : null;
  return label === null ? null : { label, operator: entry.reasonCode === 'park-labelled-by-operator' };
}

/**
 * The run's label for its current park: among the label results after the latest `parked` conduct
 * entry, the latest operator label, else the latest code label, else `unlabelled`. An operator label
 * always beats a code label for the same park, whatever the order they were written in.
 */
export function parkLabelOf(entries: readonly LaneRunJournalEntryRecord[], runId: string): ParkLabelView {
  let parkedAt = -1;
  for (const [index, entry] of entries.entries()) {
    if (entry.runId === runId && entry.kind === 'conduct' && entry.state === 'parked') {
      parkedAt = index;
    }
  }
  let operator: ParkLabel | null = null;
  let code: ParkLabel | null = null;
  for (const [index, entry] of entries.entries()) {
    if (index > parkedAt && entry.runId === runId) {
      const read = labelOfResult(entry);
      if (read !== null) {
        if (read.operator) {
          operator = read.label;
        } else {
          code = read.label;
        }
      }
    }
  }
  return operator ?? code ?? 'unlabelled';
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

/** The park reasons a review verdict causes: only these can be a citation-cleared false positive. */
const REVIEW_CAUSED_PARK_REASONS: readonly string[] = ['blocker-after-round-2', 'acceptance-rejected'];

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
  return input.citationCleared && REVIEW_CAUSED_PARK_REASONS.includes(input.reason) ? 'false-positive' : null;
}

/** The entry id of the run's latest conduct entry when it is a `parked` one, else null: the park's identity. */
export function latestParkedConductId(entries: readonly LaneRunJournalEntryRecord[], runId: string): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.runId === runId && entry.kind === 'conduct') {
      return entry.state === 'parked' ? entry.entryId : null;
    }
  }
  return null;
}
