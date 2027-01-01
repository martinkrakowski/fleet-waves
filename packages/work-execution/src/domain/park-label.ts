/**
 * CRI C8: park labels. Every park records why it was or was not a real stop: `true-blocker`,
 * `false-positive`, `stale-base`, `no-op`, `valid-unfixed`, `robustness`, else `unlabelled`. The label lives in the run
 * journal (a `park-labelled` result on a `<runId>/park-label/<ULID>` key, the label as its detail),
 * recorded after the park's `parked` conduct entry; the latest one since the run's latest park wins, so
 * an operator's label overrides the code's. Pure: no I/O, never throws.
 */

import type { LaneRunJournalEntryRecord } from './lane-run-journal.js';
import { parseLaneRunKey } from './lane-run-keys.js';
import { REVIEW_CITATION_INVALID_DETAIL, REVIEW_CITATION_STANDS_DETAIL } from './review-citation.js';

export const PARK_LABELS = [
  'true-blocker', 'false-positive', 'stale-base', 'no-op', 'valid-unfixed',
  // A code-written label older records may carry; nothing writes it now.
  'robustness',
  // Seat-unavailable parks, one label per park the code writes: the journal evidence the cap counts.
  'seat-park-review', 'seat-park-second',
  // The park that reached `policy.conductor.maxSeatParks` for its reason: blocks any further automatic resume.
  'seat-park-cap-review', 'seat-park-cap-second',
  'git-folder-changed', // written by the code: someone looks at the worktree's `.git` folder before the run goes on
] as const;
export type ParkLabel = (typeof PARK_LABELS)[number];
export type ParkLabelView = ParkLabel | 'unlabelled';

/**
 * The labels an operator may set, and the only ones that release a park for a same-unit redispatch. The
 * seat-park labels are the code's own, and so is `robustness`: an operator never writes it.
 */
export const OPERATOR_PARK_LABELS = PARK_LABELS.filter(
  (label) => !label.startsWith('seat-park-') && label !== 'robustness' && label !== 'git-folder-changed',
);

export function parseOperatorParkLabel(value: unknown): ParkLabel | null {
  return typeof value === 'string' && (OPERATOR_PARK_LABELS as readonly string[]).includes(value) ? (value as ParkLabel) : null;
}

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
 * citations resolved and it passed (the fabricated finding is gone). A re-review that failed on valid
 * blockers, or repeated an invalid citation (`citation-stands`), never clears it.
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
  // A re-review that fails on valid blockers did not clear anything: only a passing one does.
  return last.reasonCode === 'review-passed' && last.detail !== REVIEW_CITATION_STANDS_DETAIL;
}

/** The park reasons a review verdict causes: only these can be a citation-cleared false positive. */
const REVIEW_CAUSED_PARK_REASONS: readonly string[] = ['blocker-after-round-2', 'acceptance-rejected'];

/** The park reasons the cap counts, each with its own label. */
export const SEAT_PARK_DEFAULT_CAP = 3;
const SEAT_PARK_LABEL = { review: 'seat-park-review', second: 'seat-park-second' } as const;
const SEAT_PARK_CAP_LABEL = { review: 'seat-park-cap-review', second: 'seat-park-cap-second' } as const;
type SeatParkKind = keyof typeof SEAT_PARK_LABEL;

function seatParkKindOf(reason: unknown): SeatParkKind | null {
  return reason === 'review-seat-unavailable' ? 'review' : reason === 'second-review-unavailable' ? 'second' : null;
}

/** A cap that is not an integer 1..20 reads as the default. */
function capOf(max: unknown): number {
  return typeof max === 'number' && Number.isSafeInteger(max) && max >= 1 && max <= 20 ? max : SEAT_PARK_DEFAULT_CAP;
}

/** Whether a label is the cap label of a seat-unavailable park. */
export function isSeatParkCapLabel(label: unknown): boolean {
  return label === 'seat-park-cap-review' || label === 'seat-park-cap-second';
}

/**
 * How many parks of `reason` the run's journal records: the code-written seat-park labels (and cap
 * labels) of that reason, over the whole run. Operator resumes never reset it.
 */
export function seatParkCountOf(entries: readonly LaneRunJournalEntryRecord[], runId: string, reason: string): number {
  const kind = seatParkKindOf(reason);
  if (kind === null) {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (entry.runId !== runId) {
      continue;
    }
    const read = labelOfResult(entry);
    if (read !== null && !read.operator && (read.label === SEAT_PARK_LABEL[kind] || read.label === SEAT_PARK_CAP_LABEL[kind])) {
      count += 1;
    }
  }
  return count;
}

/**
 * What the journal says about the current park of a seat-unavailable reason, read from the code's own
 * labels only (an operator relabel never hides them): `capped` (a cap label), `counted` (a seat-park
 * label), `unknown` (neither: the label write or the journal read failed, or the park predates the cap).
 * Anything but `counted` must never be auto-resumed: a park whose count is unknown fails closed.
 */
export function seatParkStateOf(entries: readonly LaneRunJournalEntryRecord[], runId: string): 'capped' | 'counted' | 'unknown' {
  let parkedAt = -1;
  for (const [index, entry] of entries.entries()) {
    if (entry.runId === runId && entry.kind === 'conduct' && entry.state === 'parked') {
      parkedAt = index;
    }
  }
  let state: 'capped' | 'counted' | 'unknown' = 'unknown';
  for (const [index, entry] of entries.entries()) {
    if (index > parkedAt && entry.runId === runId) {
      const read = labelOfResult(entry);
      if (read !== null && !read.operator) {
        if (isSeatParkCapLabel(read.label)) {
          return 'capped';
        }
        if (read.label === 'seat-park-review' || read.label === 'seat-park-second') {
          state = 'counted';
        }
      }
    }
  }
  return state;
}

/** The label the code sets for a park, or null when none is known (the park stays `unlabelled`). */
export function autoParkLabel(input: {
  readonly reason: string;
  readonly citationCleared: boolean;
  /** Seat-unavailable parks of this reason already in the journal (see `seatParkCountOf`); absent reads as 0. */
  readonly priorSeatParks?: number;
  /** `policy.conductor.maxSeatParks`; absent reads as the default. */
  readonly maxSeatParks?: number;
  readonly gitFolderChanged?: boolean;
}): ParkLabel | null {
  if (input.reason === 'gate-infrastructure') {
    return input.gitFolderChanged === true ? 'git-folder-changed' : null;
  }
  const seat = seatParkKindOf(input.reason);
  if (seat !== null) {
    const count = (input.priorSeatParks ?? 0) + 1;
    return count >= capOf(input.maxSeatParks) ? SEAT_PARK_CAP_LABEL[seat] : SEAT_PARK_LABEL[seat];
  }
  if (input.reason === 'stale-base') {
    return 'stale-base';
  }
  if (input.reason === 'fix-no-progress') {
    return 'no-op';
  }
  if (!REVIEW_CAUSED_PARK_REASONS.includes(input.reason)) {
    return null;
  }
  return input.citationCleared ? 'false-positive' : null;
}

/** The park reasons whose status detail may carry a refused seat escalation: the escalatable ones, and the park an already-escalated run takes when its seat is gone. */
export const ESCALATION_REFUSAL_PARK_REASONS: readonly string[] = [
  'blocker-after-round-2', 'fix-no-progress', 'seat-plan-exhausted', 'fix-seats-exhausted', 'escalation-seat-unavailable',
];

/**
 * The reason the run's seat escalation was refused for its current park, or null. It is the detail of
 * the latest `escalation-refused` result on a park-label key after the latest `parked` conduct entry,
 * when that detail is a bounded lowercase token. Pure: no I/O, never throws.
 */
export function escalationRefusalOf(entries: readonly LaneRunJournalEntryRecord[], runId: string): string | null {
  let parkedAt = -1;
  for (const [index, entry] of entries.entries()) {
    if (entry.runId === runId && entry.kind === 'conduct' && entry.state === 'parked') {
      parkedAt = index;
    }
  }
  let refusal: string | null = null;
  for (const [index, entry] of entries.entries()) {
    if (
      index > parkedAt &&
      entry.runId === runId &&
      entry.kind === 'result' &&
      entry.reasonCode === 'escalation-refused' &&
      parseLaneRunKey(entry.key)?.kind === 'park-label' &&
      typeof entry.detail === 'string' &&
      /^[a-z][a-z0-9-]{0,63}$/u.test(entry.detail)
    ) {
      refusal = entry.detail;
    }
  }
  return refusal;
}

/** A park detail: CI checks of the head did not finish within the wait limit. */
export const CHECKS_DID_NOT_FINISH = 'checks-did-not-finish';
/** A park detail: the open pull request conflicts with its base branch. */
export const PR_MERGE_CONFLICT = 'pr-merge-conflict';
export const PARK_DETAIL_CODES = [CHECKS_DID_NOT_FINISH, PR_MERGE_CONFLICT] as const;
export type ParkDetailCode = (typeof PARK_DETAIL_CODES)[number];

/** The park reasons whose status detail and notice may carry a `ParkDetailCode`. */
export const PARK_DETAIL_REASONS: readonly string[] = ['ci-failed-no-rounds', 'branch-behind'];

/**
 * The detail code of the run's current park, or null. It is the detail of a `park-labelled` result on a park-label
 * key after the latest `parked` conduct entry; it is no label, so `parkLabelOf` skips it. Pure: never throws.
 */
export function parkDetailCodeOf(entries: readonly LaneRunJournalEntryRecord[], runId: string): ParkDetailCode | null {
  let parked = false;
  let found: ParkDetailCode | null = null;
  for (const entry of entries) {
    if (entry.runId !== runId) {
      continue;
    }
    if (entry.kind === 'conduct') {
      parked = entry.state === 'parked';
      found = null;
    } else if (parked) {
      found = parkDetailOfEntry(entry) ?? found;
    }
  }
  return found;
}

function parkDetailOfEntry(entry: LaneRunJournalEntryRecord): ParkDetailCode | null {
  return entry.kind === 'result' && entry.reasonCode === 'park-labelled' && parseLaneRunKey(entry.key)?.kind === 'park-label'
    ? PARK_DETAIL_CODES.find((code) => code === entry.detail) ?? null
    : null;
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
