// The `read` function a tail stream polls for one attempt: action journal
// entries and, when a port is composed, session events. One position is kept
// per source. Journal detail arrives already screened by the journal read, and
// the stream parses every item again before it is written.
import { types } from 'node:util';
import {
  CAPACITY_RELEASE_STATES,
  JOURNAL_DETAIL_WITHHELD_PREFIX,
  parseLaneSessionCursor,
  parseLaneSessionEvent,
  type ActionJournalEntryRecord,
  type AttemptRecord,
  type LaneSessionEvent,
  type LaneSessionEventPort,
  type LaneSessionSourceKind,
  type ListAttemptJournalPort,
} from '@fleet/work-execution';
import type { TailStreamReadResult } from './tail-stream.js';

const MAX_EVENTS_PER_SOURCE = 128;
// A session read may be costly, so it has its own pace, slower than the stream poll.
const SESSION_WAIT_MIN_MS = 1_000;
const SESSION_WAIT_MAX_MS = 8_000;
// Collection and later actions are journalled after an attempt ends, so its
// tail stays open until nothing has arrived for longer than several session waits.
const FINISHED_QUIET_MS = 30_000;

export type AttemptTailControl =
  | readonly ['gap', 'other-source-restarted']
  | readonly ['unavailable', 'session-events-unavailable'];

export interface AttemptTailReaderOptions {
  /** Read on every poll: a dispatch records the session after a tail may have opened. */
  readonly loadAttempt: () => Promise<AttemptRecord | null>;
  readonly listJournal: ListAttemptJournalPort['listAttemptJournal'];
  readonly sessionEvents?: LaneSessionEventPort;
  readonly contentPolicy: 'summaries' | 'full';
  readonly onControl: (...control: AttemptTailControl) => void;
  /** Milliseconds from a clock that never goes back; `performance.now` by default. */
  readonly now?: () => number;
}

function journalEvent(entry: ActionJournalEntryRecord, seq: number): LaneSessionEvent {
  const { detail } = entry;
  return {
    schemaVersion: 1,
    source: { attemptId: entry.attemptId, kind: 'conductor' },
    seq,
    at: entry.recordedAtIso,
    kind: entry.status === 'refused' ? 'error' : 'status',
    summary: { tool: `${entry.action}:${entry.status}` },
    redaction: detail?.startsWith(JOURNAL_DETAIL_WITHHELD_PREFIX) ? 'redacted' : 'none',
    ...(detail === null || detail === undefined ? {} : { text: detail }),
  };
}

/**
 * Stands at the journal's end for a cursor that names later entries. Unlike
 * other gaps, its `seq` is the journal length, not the last missing seq: the
 * named entries, `seq + 1 .. seq + summary.missing`, do not exist.
 */
function pastEndGap(attemptId: string, length: number, missing: number): LaneSessionEvent {
  return {
    schemaVersion: 1,
    source: { attemptId, kind: 'conductor' },
    seq: length,
    at: new Date().toISOString(),
    kind: 'gap',
    summary: { missing },
    redaction: 'none',
  };
}

/**
 * The parsed page, or `null` when an event is not this attempt's runner event
 * or does not rise above the one before it. A gap alone may stand at the
 * position: the source holds nothing that far.
 */
function checkedPage(
  items: readonly unknown[],
  attemptId: string,
  position: number,
): readonly LaneSessionEvent[] | null {
  const page: LaneSessionEvent[] = [];
  let previous = position;
  for (const item of items) {
    const parsed = parseLaneSessionEvent(item, types.isProxy);
    if (!parsed.ok) {
      return null;
    }
    const { source, seq, kind } = parsed.event;
    const standsAtPosition = items.length === 1 && kind === 'gap' && seq === position;
    if (source.attemptId !== attemptId || source.kind !== 'runner' || (seq <= previous && !standsAtPosition)) {
      return null;
    }
    previous = seq;
    page.push(parsed.event);
  }
  return page;
}

function withoutText(event: LaneSessionEvent): LaneSessionEvent {
  const copy: { -readonly [K in keyof LaneSessionEvent]: LaneSessionEvent[K] } = { ...event };
  delete copy.text;
  return copy;
}

/**
 * A full page ends in one gap standing for the events that did not fit. They
 * can still be read, so that gap is dropped and the position stays before them.
 * A gap that arrives alone reports events the source no longer holds.
 */
function withoutOverflowGap(page: readonly LaneSessionEvent[]): readonly LaneSessionEvent[] {
  return page.length > 1 && page.at(-1)?.kind === 'gap' ? page.slice(0, -1) : page;
}

/**
 * Cost per read: one journal listing plus at most `MAX_EVENTS_PER_SOURCE`
 * events mapped from each source. The session source is read at most once per
 * wait, which doubles while nothing new arrives. The tail of a finished attempt
 * ends after `FINISHED_QUIET_MS` without an event.
 */
export function createAttemptTailReader(
  options: AttemptTailReaderOptions,
): (after: string | null) => Promise<TailStreamReadResult> {
  const { loadAttempt, listJournal, sessionEvents, contentPolicy, onControl } = options;
  const now = options.now ?? (() => performance.now());
  let sessionWaitMs = 0;
  let sessionDueAt = Number.NEGATIVE_INFINITY;
  let started = false;
  let journalSeq = 0;
  let sessionSeq: number | null = null;
  let sessionReported = false;
  let reportedGapSeq: number | null = null;
  // The source that started again, until its first events are returned.
  let restarted: LaneSessionSourceKind | null = null;
  let journalEndChecked = false;
  let quietSince: number | null = null;

  function start(after: string | null): void {
    started = true;
    const cursor = parseLaneSessionCursor(after);
    if (!cursor.ok) {
      return;
    }
    if (cursor.kind === 'conductor') {
      journalSeq = cursor.seq;
      restarted = 'runner';
    } else {
      sessionSeq = cursor.seq;
      restarted = 'conductor';
    }
  }

  function reportRestart(journal: readonly LaneSessionEvent[], session: readonly LaneSessionEvent[]): void {
    const page = restarted === 'conductor' ? journal : session;
    if (restarted === null || page.length === 0) {
      return;
    }
    restarted = null;
    onControl('gap', 'other-source-restarted');
  }

  async function readAttempt(): Promise<AttemptRecord | null> {
    try {
      return await loadAttempt();
    } catch {
      return null;
    }
  }

  async function readJournal(attemptId: string): Promise<LaneSessionEvent[] | null> {
    try {
      const result = await listJournal({ attemptId });
      if (result.outcome !== 'listed') {
        return null;
      }
      const { length } = result.entries;
      const missing = journalEndChecked ? 0 : journalSeq - length;
      journalEndChecked = true;
      if (missing > 0) {
        return [pastEndGap(attemptId, length, missing)];
      }
      return result.entries
        .slice(journalSeq, journalSeq + MAX_EVENTS_PER_SOURCE)
        .map((entry, index) => journalEvent(entry, journalSeq + index + 1));
    } catch {
      return null;
    }
  }

  function sessionUnavailable(): readonly LaneSessionEvent[] {
    if (!sessionReported) {
      sessionReported = true;
      onControl('unavailable', 'session-events-unavailable');
    }
    return [];
  }

  async function readSessionPage(port: LaneSessionEventPort, attempt: AttemptRecord): Promise<readonly LaneSessionEvent[]> {
    try {
      const result = await port.readEvents({
        attempt,
        after: sessionSeq === null ? null : `runner:${sessionSeq}`,
        contentPolicy,
        maxEvents: MAX_EVENTS_PER_SOURCE,
      });
      if (result.outcome !== 'read') {
        return sessionUnavailable();
      }
      const page = checkedPage(result.events.slice(0, MAX_EVENTS_PER_SOURCE), attempt.id, sessionSeq ?? 0);
      if (page === null) {
        return sessionUnavailable();
      }
      sessionReported = false;
      return withoutOverflowGap(page);
    } catch {
      return sessionUnavailable();
    }
  }

  /** A gap standing alone leaves the position behind it, so the source repeats it. */
  function withoutRepeatedGap(page: readonly LaneSessionEvent[]): readonly LaneSessionEvent[] {
    const [first] = page;
    if (page.length !== 1 || first?.kind !== 'gap') {
      return page;
    }
    if (first.seq === reportedGapSeq) {
      return [];
    }
    reportedGapSeq = first.seq;
    return page;
  }

  function isOver(attempt: AttemptRecord, eventCount: number): boolean {
    if (eventCount > 0 || !CAPACITY_RELEASE_STATES.includes(attempt.state)) {
      quietSince = null;
      return false;
    }
    quietSince ??= now();
    return now() - quietSince >= FINISHED_QUIET_MS;
  }

  async function readSession(attempt: AttemptRecord): Promise<readonly LaneSessionEvent[]> {
    if (sessionEvents === undefined) {
      return sessionUnavailable();
    }
    if (now() < sessionDueAt) {
      return [];
    }
    const page = withoutRepeatedGap(await readSessionPage(sessionEvents, attempt));
    const advanced = (page.at(-1)?.seq ?? 0) > (sessionSeq ?? 0);
    sessionWaitMs = advanced
      ? SESSION_WAIT_MIN_MS
      : Math.min(SESSION_WAIT_MAX_MS, Math.max(SESSION_WAIT_MIN_MS, sessionWaitMs * 2));
    sessionDueAt = now() + sessionWaitMs;
    return page;
  }

  return async (after) => {
    if (!started) {
      start(after);
    }
    const attempt = await readAttempt();
    const journal = attempt === null ? null : await readJournal(attempt.id);
    if (attempt === null || journal === null) {
      return { outcome: 'unavailable' };
    }
    const session = await readSession(attempt);
    journalSeq = journal.at(-1)?.seq ?? journalSeq;
    sessionSeq = session.at(-1)?.seq ?? sessionSeq;
    reportRestart(journal, session);
    const events = [...journal, ...session];
    if (isOver(attempt, events.length)) {
      return { outcome: 'ended' };
    }
    return { outcome: 'events', events: contentPolicy === 'full' ? events : events.map(withoutText) };
  };
}
