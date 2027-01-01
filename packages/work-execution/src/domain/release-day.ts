import { isZonedIsoDateTime } from './conductor-halt.js';
import { readExactPlainRecord } from './plain-record-reads.js';

const SHA_PATTERN = /^[0-9a-f]{40}$/;
const MAX_CHANGES = 20_000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ReleaseDayChange {
  readonly sha: string;
  readonly startedAtIso: string;
  readonly finishedAtIso: string | null;
}

export type ReleaseDayKnown = { readonly outcome: 'known'; readonly releases: readonly string[] };
export type ReleaseDayUnknownReason = 'invalid-input' | 'history-incomplete' | 'current-differs' | 'change-open';
export type ReleaseDayResult = ReleaseDayKnown | { readonly outcome: 'unknown'; readonly reason: ReleaseDayUnknownReason };

type FinishedChange = {
  readonly sha: string;
  readonly startedAtIso: string;
  readonly finishedAtIso: string;
  readonly startedMs: number;
  readonly finishedMs: number;
};

const INVALID: ReleaseDayResult = { outcome: 'unknown', reason: 'invalid-input' };

function compareBytewise(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function compareFinishedChanges(left: FinishedChange, right: FinishedChange): number {
  if (left.finishedMs < right.finishedMs) return -1;
  if (left.finishedMs > right.finishedMs) return 1;
  if (left.startedMs < right.startedMs) return -1;
  if (left.startedMs > right.startedMs) return 1;
  return compareBytewise(left.sha, right.sha);
}

function isSha(value: unknown): value is string {
  return typeof value === 'string' && SHA_PATTERN.test(value);
}

function readChange(value: unknown): ReleaseDayChange | null {
  const record = readExactPlainRecord(value, ['sha', 'startedAtIso', 'finishedAtIso']);
  if (record === null) return null;
  const { sha, startedAtIso, finishedAtIso } = record;
  if (!isSha(sha) || !isZonedIsoDateTime(startedAtIso)) return null;
  if (finishedAtIso !== null && !isZonedIsoDateTime(finishedAtIso)) return null;
  return { sha, startedAtIso, finishedAtIso };
}

type SplitChanges = { readonly finished: readonly FinishedChange[]; readonly open: readonly ReleaseDayChange[] };

/** The finished changes in order and the open ones; null when one has a wrong form. */
function splitChanges(changes: unknown): SplitChanges | null {
  if (!Array.isArray(changes) || changes.length > MAX_CHANGES) return null;
  const finished: FinishedChange[] = [];
  const open: ReleaseDayChange[] = [];
  for (const item of changes) {
    const change = readChange(item);
    if (change === null) return null;
    const { sha, startedAtIso, finishedAtIso } = change;
    if (finishedAtIso === null) {
      open.push(change);
      continue;
    }
    const startedMs = Date.parse(startedAtIso);
    const finishedMs = Date.parse(finishedAtIso);
    if (finishedMs < startedMs - 1000) return null;
    finished.push({ sha, startedAtIso, finishedAtIso, startedMs, finishedMs });
  }
  finished.sort(compareFinishedChanges);
  return { finished, open };
}

/** Each change counts from its start until the finish of the next one. */
function releasesBetween(finished: readonly FinishedChange[], dayStartMs: number, dayEndMs: number): readonly string[] {
  const inDay = finished.filter((change, index) => {
    const next = finished[index + 1];
    return change.startedMs < dayEndMs && (next === undefined || next.finishedMs >= dayStartMs);
  });
  return [...new Set(inDay.map((change) => change.sha))];
}

function judgeDay(current: string, changes: SplitChanges, dayStartMs: number, dayEndMs: number): ReleaseDayResult {
  const { finished, open } = changes;
  if (open.some((change) => Date.parse(change.startedAtIso) < dayEndMs)) {
    return { outcome: 'unknown', reason: 'change-open' };
  }
  if (!finished.some((change) => change.finishedMs <= dayStartMs)) {
    return { outcome: 'unknown', reason: 'history-incomplete' };
  }
  // Every open change left here started after the day; `current` may already be its sha.
  if (finished.at(-1)?.sha !== current && !open.some((change) => change.sha === current)) {
    return { outcome: 'unknown', reason: 'current-differs' };
  }
  return { outcome: 'known', releases: releasesBetween(finished, dayStartMs, dayEndMs) };
}

export function releasesOfDay(input: unknown): ReleaseDayResult {
  try {
    const record = readExactPlainRecord(input, ['current', 'changes', 'dayStartIso', 'dayEndIso']);
    if (record === null) return INVALID;
    const { current, dayStartIso, dayEndIso } = record;
    if (!isSha(current) || !isZonedIsoDateTime(dayStartIso) || !isZonedIsoDateTime(dayEndIso)) return INVALID;
    const dayStartMs = Date.parse(dayStartIso);
    const dayEndMs = Date.parse(dayEndIso);
    if (!(dayEndMs > dayStartMs) || dayEndMs - dayStartMs > DAY_MS) return INVALID;
    const changes = splitChanges(record.changes);
    return changes === null ? INVALID : judgeDay(current, changes, dayStartMs, dayEndMs);
  } catch {
    return INVALID;
  }
}
