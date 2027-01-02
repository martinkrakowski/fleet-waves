/**
 * Live `merge-pr` intents whose result at the forge is still unknown, read from
 * the keyed run journal. Pure: no store, no clock, no forge read. The journal
 * owns the attempt; the forge owns the truth about the pull request.
 */

import type { LaneRunJournalEntryRecord } from './lane-run-journal.js';
import { parseLaneRunKey } from './lane-run-keys.js';
import { mergeWriteMayStillLand } from './merge-pass-transitions.js';

/** One `merge-pr` intent with a minted id and no closing result in the journal. */
export interface OpenLiveMerge {
  readonly key: string;
  readonly pullRequest: number;
  readonly head12: string;
  readonly sinceIso: string;
}

/** What the forge says became of an open live merge. */
export interface UnsettledMerge extends OpenLiveMerge {
  readonly forge: 'merged' | 'not-merged' | 'unknown';
}

function compareTexts(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function compareTimes(leftIso: string, rightIso: string): number {
  const leftMs = Date.parse(leftIso);
  const rightMs = Date.parse(rightIso);
  const leftBad = Number.isNaN(leftMs);
  const rightBad = Number.isNaN(rightMs);
  if (leftBad && rightBad) return compareTexts(leftIso, rightIso);
  if (leftBad) return -1;
  if (rightBad) return 1;
  if (leftMs === rightMs) return 0;
  return leftMs < rightMs ? -1 : 1;
}

/**
 * One item for each `merge-pr` key (with any retry tail) that has an intent
 * with a `mintedId` and no result other than `ambiguous` or `uncertain`.
 * Sorted by the intent's time, then by key. An intent without a `mintedId`
 * and an unparseable key are left out.
 */
export function openLiveMerges(entries: readonly LaneRunJournalEntryRecord[]): readonly OpenLiveMerge[] {
  const intents = new Map<string, OpenLiveMerge>();
  const closed = new Set<string>();
  for (const entry of entries) {
    if (entry.key === null) continue;
    const parsed = parseLaneRunKey(entry.key);
    if (parsed === null || parsed.kind !== 'merge' || parsed.action !== 'merge-pr') continue;
    if (entry.kind === 'intent') {
      if (entry.mintedId !== null && !intents.has(entry.key)) {
        intents.set(entry.key, { key: entry.key, pullRequest: parsed.pullRequest, head12: parsed.head12, sinceIso: entry.recordedAtIso });
      }
    } else if (entry.kind === 'result' && entry.outcome !== 'ambiguous' && entry.outcome !== 'uncertain') {
      closed.add(entry.key);
    }
  }
  const merges = [...intents.values()].filter((merge) => !closed.has(merge.key));
  merges.sort((left, right) => compareTimes(left.sinceIso, right.sinceIso) || compareTexts(left.key, right.key));
  return merges;
}

/** Whether a merge still holds the next cutover step: ten minutes from the intent for `not-merged`, while silent for `unknown`. */
export function holdsNextStep(merge: UnsettledMerge, nowIso: string): boolean {
  if (merge.forge === 'merged') return false;
  if (merge.forge === 'unknown') return true;
  return mergeWriteMayStillLand(merge.sinceIso, nowIso);
}
