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

export function releasesOfDay(input: unknown): ReleaseDayResult {
  try {
    const record = readExactPlainRecord(input, ['current', 'changes', 'dayStartIso', 'dayEndIso']);
    if (record === null) return INVALID;
    const { current, changes, dayStartIso, dayEndIso } = record;
    if (!isSha(current) || !isZonedIsoDateTime(dayStartIso) || !isZonedIsoDateTime(dayEndIso)) return INVALID;
    const dayStartMs = Date.parse(dayStartIso);
    const dayEndMs = Date.parse(dayEndIso);
    if (!(dayEndMs > dayStartMs) || dayEndMs - dayStartMs > DAY_MS) return INVALID;
    if (!Array.isArray(changes) || changes.length > MAX_CHANGES) return INVALID;

    const finished: FinishedChange[] = [];
    const open: ReleaseDayChange[] = [];
    for (const item of changes) {
      const change = readChange(item);
      if (change === null) return INVALID;
      if (change.finishedAtIso === null) {
        open.push(change);
      } else {
        const startedMs = Date.parse(change.startedAtIso);
        const finishedMs = Date.parse(change.finishedAtIso);
        if (finishedMs < startedMs - 1000) return INVALID;
        finished.push({ sha: change.sha, startedAtIso: change.startedAtIso, finishedAtIso: change.finishedAtIso, startedMs, finishedMs });
      }
    }

    for (const change of open) {
      if (Date.parse(change.startedAtIso) < dayEndMs) return { outcome: 'unknown', reason: 'change-open' };
    }

    finished.sort(compareFinishedChanges);
    const hasBeforeOrAtDayStart = finished.some((change) => change.finishedMs <= dayStartMs);
    if (!hasBeforeOrAtDayStart) return { outcome: 'unknown', reason: 'history-incomplete' };
    const lastFinished = finished[finished.length - 1];
    if (lastFinished === undefined) return { outcome: 'unknown', reason: 'history-incomplete' };

    const currentExcusedByLaterOpen = open.some((change) => Date.parse(change.startedAtIso) >= dayEndMs && change.sha === current);
    if (lastFinished.sha !== current && !currentExcusedByLaterOpen) return { outcome: 'unknown', reason: 'current-differs' };

    const releases: string[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < finished.length; index += 1) {
      const change = finished[index];
      if (change === undefined || change.startedMs >= dayEndMs) continue;
      const next = finished[index + 1];
      if (next !== undefined && next.finishedMs < dayStartMs) continue;
      if (!seen.has(change.sha)) {
        seen.add(change.sha);
        releases.push(change.sha);
      }
    }
    return { outcome: 'known', releases };
  } catch {
    return INVALID;
  }
}
